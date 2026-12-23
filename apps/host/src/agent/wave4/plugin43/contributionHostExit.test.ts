import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import {
  isProcessAliveStrict,
  isProfileLockFreeSync,
  physicalDirectoryScope,
  readEndpointFileSafe,
} from '../../../../../desktop/src/main/hostAttachConsistencyCore.js';
import { contributionHandoffMessage } from '../../../../../desktop/src/main/plugin-contributions/contributionHandoffProofCore.js';
import { createContributionHostExit } from '../../../../../desktop/src/main/plugin-contributions/contributionHostExitCore.js';
import {
  createContributionWriterHandoff,
  type ContributionHandoffWindow,
} from '../../../../../desktop/src/main/plugin-contributions/contributionWriterHandoffCore.js';
import { lifoCleanup } from '../../../test-support/cleanup.mjs';

const peer = fileURLToPath(new URL('../../../test-support/contribution-host-exit-peer.ts', import.meta.url));
const keys = generateKeyPairSync('ed25519');
const account = { accountDigest: 'a'.repeat(64), profile: 'profile-1' };
const challenge = 'H'.repeat(43);
const SEALED = /Contribution writes moved to the execution Host/;

interface HostProcess { instanceId: string; pid: number; stop(): Promise<void>; crash(): Promise<void> }

async function startHost(context: TestContext, profile: string, mode: 'host' | 'lock-only' = 'host'): Promise<HostProcess> {
  const child = spawn(process.execPath, [...process.execArgv, peer, profile, mode], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  context.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const line = await new Promise<string>((resolve, reject) => {
    let text = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      text += chunk;
      if (text.includes('\n')) resolve(text.slice(0, text.indexOf('\n')));
    });
    child.once('exit', code => reject(new Error(`Host peer exited early (${code})`)));
  });
  const ready = JSON.parse(line) as { held: boolean; instanceId: string; pid: number };
  assert.equal(ready.held, true, line);
  return {
    instanceId: ready.instanceId,
    pid: ready.pid,
    async stop() { child.stdin.write('stop\n'); await exited; },
    async crash() { child.kill('SIGKILL'); await exited; },
  };
}

function harness(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'contrib-host-exit-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const profile = path.join(root, 'CindyHost');
  fs.mkdirSync(profile, { recursive: true });
  const markerFile = path.join(root, 'desktop', 'plugin-contributions', 'writer-handoff.v1.json');
  const journal = path.join(root, 'desktop', 'owners', 'o', 'plugin-contributions', 'pending.v1.json');
  const host = createContributionHostExit({
    profile: () => profile,
    scope: physicalDirectoryScope,
    endpoint: readEndpointFileSafe,
    pidAlive: isProcessAliveStrict,
    lockFree: isProfileLockFreeSync,
  });
  const desktop = () => createContributionWriterHandoff({
    markerFile: () => markerFile, journalFile: () => journal, now: () => Date.now(), randomId: () => randomUUID(), host,
  });
  const window = (instance: string): ContributionHandoffWindow => ({
    assertCurrent() {},
    binding: () => ({ instance, streamId: 'stream-1', connectionGeneration: 1, documentId: 'doc-1',
      windowRole: 'main', dataOwnerId: 'owner-1', ownerGeneration: 1 }),
    signContributionHandoff: unsigned => sign(null, Buffer.from(contributionHandoffMessage(unsigned)), keys.privateKey).toString('base64url'),
  });
  return { root, profile, markerFile, desktop, window };
}

test('a live Host that only lost its connection keeps Desktop sealed across restarts until its process and profile lock are gone', async t => {
  const h = harness(t);
  const a = await startHost(t, h.profile);
  const desktop = h.desktop();
  const receipt = await desktop.seal(h.window(a.instanceId), account, challenge);
  assert.equal(desktop.hostExited(a.instanceId), false);
  assert.throws(() => desktop.enter(), SEALED);
  const restarted = h.desktop();
  assert.throws(() => restarted.enter(), SEALED);
  assert.deepEqual(restarted.current().receipt, receipt);

  await a.crash();
  assert.ok(fs.existsSync(path.join(h.profile, 'host-endpoint.json')), 'a crashed Host leaves its endpoint behind');
  restarted.enter()();
  assert.equal(fs.existsSync(h.markerFile), false);
});

test('a Host that exits while Desktop drains never receives a seal, with or without an exit notice', async t => {
  const h = harness(t);
  const a = await startHost(t, h.profile);
  const desktop = h.desktop();
  let leave = desktop.enter();
  let sealing = desktop.seal(h.window(a.instanceId), account, challenge).then(() => 'sealed', (error: Error) => error.message);
  await a.crash();
  assert.equal(desktop.hostExited(a.instanceId), true);
  assert.throws(() => desktop.enter(), SEALED);
  leave();
  assert.match(await sealing, /The execution Host exited before the writer handoff$/);
  assert.deepEqual(desktop.current(), { state: 'open', receipt: null });

  const b = await startHost(t, h.profile);
  leave = desktop.enter();
  sealing = desktop.seal(h.window(b.instanceId), account, challenge).then(() => 'sealed', (error: Error) => error.message);
  await b.stop();
  leave();
  assert.match(await sealing, /The execution Host identity could not be verified$/);
  assert.equal(fs.existsSync(h.markerFile), false);
  desktop.enter()();
});

test('a successor Host takes over only after the old Host is gone, and a late old exit never reopens the successor seal', async t => {
  const h = harness(t);
  const a = await startHost(t, h.profile);
  await h.desktop().seal(h.window(a.instanceId), account, challenge);
  await a.stop();
  const b = await startHost(t, h.profile);

  const restarted = h.desktop();
  restarted.enter()();
  const next = await restarted.seal(h.window(b.instanceId), account, challenge);
  assert.equal(restarted.hostExited(a.instanceId), false, 'a late exit of the old Host is ignored');
  assert.equal(restarted.hostExited(), false, 'the live successor keeps its seal');
  assert.throws(() => restarted.enter(), SEALED);
  assert.deepEqual(h.desktop().current().receipt, next);

  await b.crash();
  assert.equal(restarted.hostExited(b.instanceId), true);
  restarted.enter()();
});

test('a dead Host pid alone does not reopen writes while another process holds the Host profile, nor after the profile is replaced', async t => {
  const h = harness(t);
  const a = await startHost(t, h.profile);
  await h.desktop().seal(h.window(a.instanceId), account, challenge);
  await a.crash();
  const holder = await startHost(t, h.profile, 'lock-only');
  const desktop = h.desktop();
  assert.equal(desktop.hostExited(a.instanceId), false, 'the profile lock is still held');
  assert.throws(() => desktop.enter(), SEALED);
  await holder.stop();

  fs.renameSync(h.profile, `${h.profile}.old`);
  fs.mkdirSync(h.profile);
  assert.equal(desktop.hostExited(a.instanceId), false, 'another profile directory cannot vouch for the old Host');
  assert.throws(() => desktop.enter(), SEALED);
  fs.rmSync(h.profile, { recursive: true });
  fs.renameSync(`${h.profile}.old`, h.profile);
  assert.equal(desktop.hostExited(a.instanceId), true);
  desktop.enter()();
});
