import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createContributionHandoffClient } from '../contributionHandoffClientCore';
import { createIpcError } from '../../../shared/ipc-errors';
import { CONTRIBUTION_HANDOFF_REQUIRED, contributionHandoffMessage, type ContributionHandoffReceipt } from '../contributionHandoffProofCore';
import { createContributionWriterHandoff, type ContributionHandoffWindow } from '../contributionWriterHandoffCore';

let root = '';
let ids = 0;
const keys = generateKeyPairSync('ed25519');
const account = { accountDigest: 'a'.repeat(64), profile: 'profile-1' };

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'contribution-handoff-client-')); ids = 0; });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function writers() {
  return createContributionWriterHandoff({
    markerFile: () => path.join(root, 'plugin-contributions', 'writer-handoff.v1.json'),
    journalFile: () => path.join(root, 'owner', 'plugin-contributions', `pending-${account.accountDigest}.v1.json`),
    now: () => 1_000,
    randomId: () => `handoff-${++ids}`,
  });
}

function window(documentId = 'doc-1'): ContributionHandoffWindow {
  return {
    assertCurrent() {},
    binding: () => ({ instance: 'host-1', streamId: 'stream-1', connectionGeneration: 1, documentId,
      windowRole: 'main', dataOwnerId: 'owner-1', ownerGeneration: 3 }),
    signContributionHandoff: unsigned => sign(null, Buffer.from(contributionHandoffMessage(unsigned)), keys.privateKey).toString('base64url'),
  };
}

function host(options: { accept?: boolean; drained?: boolean } = {}) {
  const calls: string[] = [];
  let challenges = 0;
  const call = async (channel: string, arg?: unknown) => {
    calls.push(channel);
    await new Promise(resolve => setTimeout(resolve, 1));
    if (channel === 'plugin-contributions:handoff-issue')
      return { version: 1, instance: 'host-1', challenge: String(++challenges).padStart(43, 'C') };
    if (channel === 'plugin-contributions:handoff-accept') return { accepted: options.accept ?? true };
    return { version: 1, handoffId: arg, instance: 'host-1', drained: options.drained ?? true };
  };
  return { calls, call };
}

it('concurrent original-window calls share one sealed handoff instead of racing two receipts', async () => {
  const desktop = writers();
  const client = createContributionHandoffClient({ writers: desktop, account: () => account });
  const peer = host();
  await Promise.all([client.ensure(window(), peer.call), client.ensure(window(), peer.call), client.ensure(window(), peer.call)]);
  expect(peer.calls).toEqual(['plugin-contributions:handoff-issue', 'plugin-contributions:handoff-accept']);
  expect(desktop.current().receipt?.handoffId).toBe('handoff-1');
  expect(() => desktop.enter()).toThrow('Contribution writes moved to the execution Host');
});

it('a refused receipt reopens Desktop writes only after the Host confirms its drain', async () => {
  const desktop = writers();
  const refusing = host({ accept: false, drained: false });
  const client = createContributionHandoffClient({ writers: desktop, account: () => account });
  await expect(client.ensure(window(), refusing.call)).rejects.toThrow('refused the writer handoff');
  expect(() => desktop.enter()).toThrow('Contribution writes moved to the execution Host');
  const confirming = host();
  expect(await client.reclaim(confirming.call)).toBe(true);
  desktop.enter()();
});

it('only a lost-handoff refusal hands writes back; other refusals keep the Host executing', async () => {
  const desktop = writers();
  const client = createContributionHandoffClient({ writers: desktop, account: () => account });
  const peer = host();
  await client.ensure(window(), peer.call);
  const held = desktop.current().receipt as ContributionHandoffReceipt;
  await client.recover(Object.assign(new Error('The plugin package changed'), { code: 'PRECONDITION_FAILED' }), peer.call);
  expect(desktop.current().receipt).toEqual(held);
  await client.recover(createIpcError('INTERNAL', CONTRIBUTION_HANDOFF_REQUIRED), peer.call);
  expect(desktop.current().receipt).toEqual(held);
  await client.recover(createIpcError('PRECONDITION_FAILED', CONTRIBUTION_HANDOFF_REQUIRED), peer.call);
  expect(desktop.current().state).toBe('open');

  await client.ensure(window('doc-2'), peer.call);
  expect(desktop.current().receipt?.documentId).toBe('doc-2');
  expect(peer.calls.filter(channel => channel.endsWith('handoff-return'))).toHaveLength(1);
});

it('a window that goes stale before the Host answers is refused as unavailable and keeps Desktop writes sealed', async () => {
  const desktop = writers();
  const client = createContributionHandoffClient({ writers: desktop, account: () => account });
  const unavailable = { code: 'PERMISSION_DENIED', message: expect.stringContaining('Original Host window unavailable') };

  const issueDropped = host();
  await expect(client.ensure(window(), async (channel, arg) => {
    if (channel === 'plugin-contributions:handoff-issue') return undefined;
    return issueDropped.call(channel, arg);
  })).rejects.toMatchObject(unavailable);
  expect(desktop.current().state).toBe('open');

  const acceptDropped = host();
  await expect(client.ensure(window(), async (channel, arg) => {
    if (channel === 'plugin-contributions:handoff-issue') return acceptDropped.call(channel, arg);
    acceptDropped.calls.push(channel);
    return undefined;
  })).rejects.toMatchObject(unavailable);
  expect(acceptDropped.calls).toEqual(['plugin-contributions:handoff-issue', 'plugin-contributions:handoff-accept',
    'plugin-contributions:handoff-return']);
  expect(() => desktop.enter()).toThrow('Contribution writes moved to the execution Host');
});
