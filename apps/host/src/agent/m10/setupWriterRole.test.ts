import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  claimSetupApplyWriter, createSetupApplyFence, readSetupWriter, type SetupWriterRetirement,
} from '../../../../desktop/src/main/setup-migration/setupApplyWriterCore.js';

function owners(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'setup-role-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = path.join(dir, 'a');
  const b = path.join(dir, 'b');
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  const file = (root: string) => path.join(root, 'setup-migration-writer.json');
  const bind = (owner: string) => ({ owner, profile: owner, instance: 'instance', document: 'document' });
  return { a, b, file, bind };
}
const open = () => {};

test('switching owners while the desktop drains refuses the handoff and leaves both directories untouched', async t => {
  const { a, b, file, bind } = owners(t);
  for (const accountCheck of [false, true]) {
    let active = a;
    const fence = createSetupApplyFence(() => active);
    let finish!: () => void;
    const work = fence.admit(() => new Promise<void>(resolve => { finish = resolve; }));
    const sealing = fence.seal(bind('a'), accountCheck ? () => assert.equal(active, a) : open);
    active = b;
    finish();
    await work;
    await assert.rejects(sealing, accountCheck ? { code: 'ERR_ASSERTION' } : { code: 'PRECONDITION_FAILED' });
    assert.equal(fs.existsSync(file(a)), false);
    assert.equal(fs.existsSync(file(b)), false);
  }
  const fence = createSetupApplyFence(() => a);
  let finish!: () => void;
  const work = fence.admit(() => new Promise<void>(resolve => { finish = resolve; }));
  const sealing = fence.seal(bind('a'), open);
  finish();
  await work;
  assert.equal((await sealing).epoch, 1);
  assert.equal(readSetupWriter(a).writer, 'host');
  assert.equal(fs.existsSync(file(b)), false);
});

test('withdrawing one handoff never touches another owner with the same epoch', async t => {
  const { a, b, bind } = owners(t);
  let active = a;
  const fence = createSetupApplyFence(() => active);
  const offerA = await fence.seal(bind('a'), open);
  const offerB = await createSetupApplyFence(() => b).seal(bind('b'), open);
  assert.equal(offerA.epoch, offerB.epoch);
  active = b;
  await assert.rejects(fence.withdraw(offerA.offer, () => assert.equal(active, a)));
  await assert.rejects(fence.withdraw(offerB.offer, open));
  await assert.rejects(fence.recover({ owner: 'a', profile: 'a' }, open));
  assert.equal(readSetupWriter(b).writer, 'host');
  active = a;
  await fence.withdraw(offerA.offer, open);
  assert.deepEqual(readSetupWriter(a), { writer: 'desktop', epoch: 2 });
  await assert.rejects(fence.withdraw(offerA.offer, open));
  const lease = await claimSetupApplyWriter(b, bind('b'), offerB.token, open);
  lease.assertCurrent();
});

test('a restarted desktop recovers an unclaimed handoff only for the original account', async t => {
  const { a, bind } = owners(t);
  const sealed = await createSetupApplyFence(() => a).seal(bind('a'), open);
  const restarted = createSetupApplyFence(() => a);
  await assert.rejects(restarted.withdraw(sealed.offer, open));
  await assert.rejects(restarted.recover({ owner: 'b', profile: 'a' }, open));
  await assert.rejects(restarted.recover({ owner: 'a', profile: 'a' }, () => { throw new Error('account changed'); }));
  await restarted.recover({ owner: 'a', profile: 'a' }, open);
  assert.equal(await restarted.admit(async () => 1), 1);
  await assert.rejects(claimSetupApplyWriter(a, bind('a'), sealed.token, open));
});

test('a failed hand-back keeps the host role, and a late or stale holder never shadows a new one', async t => {
  const { a, file, bind } = owners(t);
  const fence = createSetupApplyFence(() => a);
  const first = await fence.seal(bind('a'), open);
  const oldLease = await claimSetupApplyWriter(a, bind('a'), first.token, open);
  const rename = fs.renameSync;
  let refused = 0;
  const mock = t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (to === file(a)) {
      refused++;
      throw Object.assign(new Error('replace refused'), { code: 'EPERM' });
    }
    return rename(from, to);
  });
  await assert.rejects(oldLease.release(), { code: 'EPERM' });
  assert.ok(refused >= 1);
  assert.equal(fs.existsSync(file(a) + '.bak'), false);
  assert.equal(readSetupWriter(a).writer, 'host');
  assert.deepEqual(fs.readdirSync(a).filter(name => name.endsWith('.tmp')), []);
  await assert.rejects(fence.admit(async () => 1));
  oldLease.assertCurrent();
  mock.mock.restore();
  await oldLease.release();
  assert.equal(await fence.admit(async () => 1), 1);
  const second = await fence.seal(bind('a'), open);
  const newLease = await claimSetupApplyWriter(a, bind('a'), second.token, open);
  assert.throws(() => oldLease.assertCurrent());
  await assert.rejects(oldLease.release());
  newLease.assertCurrent();
  assert.equal(readSetupWriter(a).writer, 'host');
});

test('a lost role record never resets to the desktop when only a backup is left, and epochs cannot revive a lease', async t => {
  const { a, file, bind } = owners(t);
  const fence = createSetupApplyFence(() => a);
  const first = await fence.seal(bind('a'), open);
  const oldLease = await claimSetupApplyWriter(a, bind('a'), first.token, open);
  fs.renameSync(file(a), file(a) + '.bak');
  assert.throws(() => readSetupWriter(a), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(fence.admit(async () => 1));
  await assert.rejects(fence.seal(bind('a'), open));
  assert.throws(() => oldLease.assertCurrent());
  fs.rmSync(file(a) + '.bak');
  const second = await fence.seal(bind('a'), open);
  assert.equal(second.epoch, first.epoch);
  const newLease = await claimSetupApplyWriter(a, bind('a'), second.token, open);
  assert.equal(newLease.epoch, oldLease.epoch);
  assert.throws(() => oldLease.assertCurrent());
  await assert.rejects(oldLease.release());
  newLease.assertCurrent();
});

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
function ledger(root: string, effects: { key: string; target?: string; result: string }[], settled: boolean) {
  const run = randomUUID();
  const resolved = effects.map(entry => entry.target === 'run' ? { ...entry, target: sha(run) } : entry);
  fs.writeFileSync(path.join(root, 'setup-migration-apply.json'),
    JSON.stringify({ current: { run, source: sha('peer'), effects: resolved, settled } }));
  return run;
}

async function claimed(t: TestContext, before?: (root: string) => void) {
  const { a, b } = owners(t);
  before?.(a);
  const binding = { owner: 'a', profile: a, instance: 'instance', document: 'document' };
  const fence = createSetupApplyFence(() => a);
  const sealed = await fence.seal(binding, open);
  const lease = await claimSetupApplyWriter(a, binding, sealed.token, open);
  const retire = (input: Partial<SetupWriterRetirement> = {}) =>
    lease.retire({ root: a, account: binding, admission: open, summary: () => null, ...input });
  const claimedRole = () => (readSetupWriter(a) as { claimed?: boolean }).claimed === true;
  return { a, b, binding, fence, lease, retire, claimedRole };
}

test('a drained host lease returns the role only for its own account, root and live admission', async t => {
  const { a, b, fence, lease, retire, claimedRole } = await claimed(t);
  await assert.rejects(retire({ account: { owner: 'b', profile: a } }), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(retire({ root: b }), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(retire({ account: { owner: 'a', profile: b } }), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(retire({ admission: () => { throw Object.assign(new Error('held'), { code: 'HOST_HOLD' }); } }),
    { code: 'HOST_HOLD' });
  assert.ok(claimedRole());
  await assert.rejects(fence.admit(async () => 1));
  lease.assertCurrent();
  await retire();
  assert.deepEqual(readSetupWriter(a), { writer: 'desktop', epoch: 2 });
  assert.throws(() => lease.assertCurrent());
  await assert.rejects(retire());
  assert.equal(await fence.admit(async () => 1), 1);
});

test('a host run with an unresolved effect or an unconfirmed summary keeps the role, and an interrupted resolved run hands back', async t => {
  const prior = await claimed(t, root => { ledger(root, [{ key: sha('skill:old'), result: 'pending' }], false); });
  await prior.retire();
  assert.equal(readSetupWriter(prior.a).writer, 'desktop');
  const empty = await claimed(t);
  ledger(empty.a, [], false);
  await empty.retire();
  assert.equal(readSetupWriter(empty.a).writer, 'desktop');
  const interrupted = await claimed(t);
  ledger(interrupted.a, [{ key: sha('skill:x'), result: 'returned' }], false);
  await interrupted.retire();
  assert.deepEqual(readSetupWriter(interrupted.a), { writer: 'desktop', epoch: 2 });
  const cancelled = await claimed(t);
  ledger(cancelled.a, [{ key: sha('transfer|secrets'), result: 'returned' }], true);
  await cancelled.retire();
  assert.deepEqual(readSetupWriter(cancelled.a), { writer: 'desktop', epoch: 2 });
  const { a, retire, claimedRole } = await claimed(t);
  for (const result of ['pending', 'unknown']) {
    ledger(a, [{ key: sha('skill:x'), result: 'returned' }, { key: sha('skill:y'), result }], false);
    await assert.rejects(retire(), { code: 'PRECONDITION_FAILED' });
  }
  ledger(a, [{ key: sha('skill:x'), result: 'returned' }, { key: sha('summary'), target: 'run', result: 'pending' }], false);
  await assert.rejects(retire(), { code: 'PRECONDITION_FAILED' });
  const run = ledger(a, [{ key: sha('skill:x'), result: 'returned' }, { key: sha('summary'), target: 'run', result: 'returned' }], true);
  await assert.rejects(retire(), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(retire({ summary: () => 'another-run' }), { code: 'PRECONDITION_FAILED' });
  assert.ok(claimedRole());
  await retire({ summary: () => run });
  assert.deepEqual(readSetupWriter(a), { writer: 'desktop', epoch: 2 });
});

test('concurrent hand-backs publish once and an old lease never displaces a newer holder', async t => {
  const { a, binding, fence, retire } = await claimed(t);
  const both = await Promise.allSettled([retire(), retire()]);
  assert.equal(both.filter(item => item.status === 'fulfilled').length, 1);
  assert.deepEqual(readSetupWriter(a), { writer: 'desktop', epoch: 2 });
  const next = await fence.seal(binding, open);
  const newer = await claimSetupApplyWriter(a, binding, next.token, open);
  await assert.rejects(retire());
  newer.assertCurrent();
  assert.equal(readSetupWriter(a).epoch, 3);
});

test('admit reclaims a stranded host role only for the same account and never while this process still waits on it', async t => {
  const { a, bind } = owners(t);
  const account = (owner: string) => () => ({ owner, profile: 'a' });
  const first = createSetupApplyFence(() => a, account('a'));
  const sealed = await first.seal(bind('a'), open);
  const lease = await claimSetupApplyWriter(a, bind('a'), sealed.token, open);
  await assert.rejects(first.admit(async () => 1), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(createSetupApplyFence(() => a, account('b')).admit(async () => 1), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(createSetupApplyFence(() => a).admit(async () => 1), { code: 'PRECONDITION_FAILED' });
  lease.assertCurrent();
  first.settled(sealed.offer);
  assert.equal(await first.admit(async () => 1), 1);
  assert.deepEqual(readSetupWriter(a), { writer: 'desktop', epoch: 2 });
  assert.throws(() => lease.assertCurrent(), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(lease.release(), { code: 'PRECONDITION_FAILED' });
  const next = await first.seal(bind('a'), open);
  assert.equal(next.epoch, 3);
  await assert.rejects(claimSetupApplyWriter(a, bind('a'), sealed.token, open));
});
