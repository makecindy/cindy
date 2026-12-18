import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  contributionHandoffMessage,
  contributionJournalDigest,
  type ContributionHandoffReceipt,
} from '../../../../../desktop/src/main/plugin-contributions/contributionHandoffProofCore.js';
import { createContributionWriterHandoff } from '../../../../../desktop/src/main/plugin-contributions/contributionWriterHandoffCore.js';
import { createContributionHandoffReceipts, type ContributionHandoffOwner } from './contributionHandoffReceiptCore.js';

const accountDigest = 'c'.repeat(64);

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'contribution-receipt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const keys = generateKeyPairSync('ed25519');
  const journal = path.join(root, 'owner', 'plugin-contributions', `pending-${accountDigest}.v1.json`);
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(journal, JSON.stringify([{ operationId: 'op-1' }]));
  const owner: ContributionHandoffOwner = { dataOwnerId: 'owner-1', ownerGeneration: 2, accountDigest, profile: 'profile-1', holdGeneration: 0 };
  const doc = new AbortController();
  const document = { signal: doc.signal, documentId: 'doc-1', streamId: 'stream-1', connectionGeneration: 1, windowRole: 'main' as 'main' | 'secondary' };
  const markerFile = path.join(root, 'plugin-contributions', 'writer-handoff.v1.json');
  const desktop = createContributionWriterHandoff({
    markerFile: () => markerFile,
    journalFile: () => journal, now: () => 5, randomId: () => 'handoff-1',
  });
  const window = {
    assertCurrent() {},
    binding: () => ({ instance: 'host-1', streamId: 'stream-1', connectionGeneration: 1, documentId: 'doc-1',
      windowRole: 'main' as const, dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration }),
    signContributionHandoff: (unsigned: Omit<ContributionHandoffReceipt, 'proof'>) =>
      sign(null, Buffer.from(contributionHandoffMessage(unsigned)), keys.privateKey).toString('base64url'),
  };
  const host = (instance = 'host-1') => createContributionHandoffReceipts({
    instance,
    verify: (message, proof) => verify(null, Buffer.from(message), keys.publicKey, Buffer.from(proof, 'base64url')),
    current: () => ({ ...owner }),
    journalDigest: () => contributionJournalDigest(journal),
  });
  const seal = () => desktop.seal(window, { accountDigest, profile: 'profile-1' });
  return { owner, doc, document, desktop, host, seal, journal, markerFile };
}

test('Host writes only behind a verified Desktop receipt, and Desktop reopens only after that Host drains and hands back', async t => {
  const { desktop, host, seal, document } = fixture(t);
  const receipts = host();
  assert.throws(() => receipts.assertDesktopDrained(), /have not been handed off/);
  const receipt = await seal();
  assert.throws(() => desktop.enter(), /moved to the execution Host/);
  assert.equal(receipts.accept(receipt, document), true);
  receipts.assertDesktopDrained();
  let drained = false;
  const ack = await receipts.handback(receipt.handoffId, async () => {
    assert.throws(() => receipts.assertDesktopDrained(), /have not been handed off/);
    await new Promise(resolve => setTimeout(resolve, 5));
    drained = true;
  });
  assert.equal(drained, true);
  assert.deepEqual(ack, { version: 1, handoffId: 'handoff-1', instance: 'host-1', drained: true });
  assert.equal(desktop.handback(ack), true);
  desktop.enter()();
  assert.equal(receipts.accept(receipt, document), false, 'a late copy of a returned receipt must not reopen Host writes');
  assert.throws(() => receipts.assertDesktopDrained(), /have not been handed off/);
});

test('Host rejects receipts bound to another Host, stream, window, account, profile, owner generation or journal state', async t => {
  const { host, seal, document, journal } = fixture(t);
  const receipt = await seal();
  const receipts = host();
  const tampered: Array<[string, unknown, typeof document?]> = [
    ['instance', { ...receipt, instance: 'host-2' }],
    ['stream', receipt, { ...document, streamId: 'stream-2' }],
    ['generation', receipt, { ...document, connectionGeneration: 2 }],
    ['document', receipt, { ...document, documentId: 'doc-2' }],
    ['role', receipt, { ...document, windowRole: 'secondary' as const }],
    ['account', { ...receipt, accountDigest: 'd'.repeat(64) }],
    ['profile', { ...receipt, profile: 'profile-2' }],
    ['owner generation', { ...receipt, ownerGeneration: 3 }],
    ['signature', { ...receipt, journalDigest: 'none' }],
    ['shape', { ...receipt, extra: true }],
  ];
  for (const [label, value, doc] of tampered) {
    assert.equal(receipts.accept(value, doc ?? document), false, label);
    assert.throws(() => receipts.assertDesktopDrained(), /have not been handed off/, label);
  }
  fs.writeFileSync(journal, JSON.stringify([]));
  assert.equal(receipts.accept(receipt, document), false, 'journal changed after the Desktop flush');
  assert.equal(host('host-2').accept(receipt, document), false, 'a restarted Host instance must not adopt the receipt');
});

test('Host stops writing when the original window retires, the account generation moves or a hold starts', async t => {
  for (const change of ['window', 'owner', 'hold'] as const) {
    const { owner, doc, document, host, seal } = fixture(t);
    const receipt = await seal();
    const receipts = host();
    assert.equal(receipts.accept(receipt, document), true, change);
    receipts.assertDesktopDrained();
    if (change === 'window') doc.abort();
    if (change === 'owner') owner.ownerGeneration++;
    if (change === 'hold') owner.holdGeneration++;
    assert.throws(() => receipts.assertDesktopDrained(), /have not been handed off/, change);
  }
});

test('a Desktop restarted before the handback stays sealed until the original Host instance drains and answers', async t => {
  const { host, seal, document, markerFile, journal } = fixture(t);
  const receipt = await seal();
  const original = host();
  assert.equal(original.accept(receipt, document), true);
  const restarted = createContributionWriterHandoff({ markerFile: () => markerFile, journalFile: () => journal,
    now: () => 6, randomId: () => 'handoff-2' });
  assert.throws(() => restarted.enter(), /moved to the execution Host/);
  const foreignAck = await host('host-2').handback(receipt.handoffId, async () => {});
  assert.ok(foreignAck);
  assert.equal(restarted.handback(foreignAck), false, 'another Host instance cannot vouch for the original writer');
  assert.equal(await original.handback('handoff-other', async () => {}), null);
  original.assertDesktopDrained();
  const ack = await original.handback(receipt.handoffId, async () => {});
  assert.ok(ack);
  assert.equal(restarted.handback(ack), true);
  restarted.enter()();
  assert.equal(fs.existsSync(markerFile), false);
});
