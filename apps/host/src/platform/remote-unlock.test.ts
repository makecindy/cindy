import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';
import { createRemoteUnlockWindow } from '../../../desktop/src/main/remote-desktop/remoteUnlockCore.js';
import { sharedProfileFingerprint } from '../agent/retirement-coordinator.js';
import { createHostRemoteDesktop } from '../device-link/remoteDesktopCore.js';
import { createHostRemoteUnlock } from '../device-link/remoteUnlockCore.js';
import { createHostServer } from '../server.mjs';
import { createPlatformClientBridge } from './client-bridge.js';

const OWNER = { realm: 'global' as 'cn' | 'global', membership: 'owner', authDevice: 'computer' };
const status = { op: 'credential', version: 1, kind: 'status' };
const prepare = { op: 'credential', version: 1, kind: 'prepare' };
const open = { op: 'credential', version: 1, kind: 'open', offer: 'offer', descriptor: 'viewer' };
const exchange = { op: 'credential', version: 1, kind: 'exchange', handle: '0'.repeat(36), ciphertext: 'encrypted-password' };

async function setup(t: TestContext, options: { platform?: NodeJS.Platform; olderWindow?: boolean } = {}) {
  const state = {
    hostAccount: { ...OWNER } as typeof OWNER | null, windowAccount: { ...OWNER } as typeof OWNER | null,
    allowed: (_peer: string) => true as boolean,
    request: async (_peer: string, _value: unknown): Promise<unknown> => ({ ciphertext: 'encrypted-answer' }),
    closed: () => {},
    prepare: async () => {},
    allClosed: () => {},
    readAccount: () => state.hostAccount,
  };
  const helper: string[] = [];
  let epoch = 0;
  const messages: unknown[] = [];
  const window = createRemoteUnlockWindow({
    currentIdentity: () => state.windowAccount,
    configure: async (realm, membership, authDevice) => { helper.push(`configure ${realm} ${membership} ${authDevice}`); await state.prepare(); return 'descriptor'; },
    request: async (peer, value) => { helper.push(`request ${peer}`); messages.push(value); return state.request(peer, value); },
    async close(peer) {
      const started = ++epoch;
      await Promise.resolve();
      if (started !== epoch) throw new Error('CREDENTIAL_CANCELLED');
      helper.push(`close ${peer}`);
      state.closed();
    },
    closeAll: async () => { helper.push('close all'); state.allClosed(); },
    dispose() { helper.push('dispose'); },
  }, async () => 'locked');
  const bridge = createPlatformClientBridge({ ownerId: 'owner', assertCurrent() {} });
  const server = createHostServer({ instanceId: 'fixture', token: 'fixture', platformClient: () => bridge });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/control/platform/socket`,
    { headers: { authorization: 'Bearer fixture', 'x-cindy-host-instance': 'fixture' } });
  const answered: Promise<unknown>[] = [];
  const rpc = createHostPlatformRpc(socket, {
    assertCurrent() {},
    async execute(op, signal) {
      const { method } = op as { method: string };
      if (method === 'identity') return { pid: process.pid, id: 'desktop', protocol: 1, ...(!options.olderWindow && { remoteUnlock: true }) };
      if (method === 'ready') return true;
      assert.equal(method, 'remoteDesktop.unlock');
      const answer = window.answer(op, signal);
      answered.push(answer.catch(() => {}));
      return answer;
    },
  });
  t.after(() => { rpc.close(); bridge.close(); server.close(); });
  await bridge.call({ method: 'ready' });
  const unlock = createHostRemoteUnlock({
    platform: options.platform ?? 'darwin', window: () => bridge.captureUnlockWindow(),
    account: () => state.readAccount(), allowed: peer => state.allowed(peer),
  });
  return {
    state, helper, messages, unlock, bridge, window, server, answered,
    async windowIdle() { await bridge.call({ method: 'ready' }); await Promise.all(answered); },
  };
}

test('a password unlock from another device reaches the signed helper through the window, still encrypted', { timeout: 10_000 }, async t => {
  const f = await setup(t);
  assert.deepEqual(await f.unlock.request('phone', status), { version: 1, state: 'locked' });
  assert.deepEqual(await f.unlock.request('phone', prepare), { version: 1, ready: true, descriptor: 'descriptor' });
  assert.deepEqual(await f.unlock.request('phone', { ...open, extra: 'dropped' }), { ciphertext: 'encrypted-answer' });
  assert.deepEqual(await f.unlock.request('phone', exchange), { ciphertext: 'encrypted-answer' });
  assert.deepEqual(f.helper, ['configure global owner computer', 'request phone', 'request phone']);
  assert.deepEqual(f.messages, [open, exchange]);
  await assert.rejects(f.unlock.request('phone', { ...exchange, handle: 'wrong' }), /CREDENTIAL_INVALID_MESSAGE/);
});

test('removing one device ends its unlock at once and leaves the other device alone', { timeout: 10_000 }, async t => {
  const f = await setup(t);
  const answer = Promise.withResolvers<unknown>();
  const both = Promise.withResolvers<void>();
  f.state.request = async () => { if (f.messages.length === 2) both.resolve(); return answer.promise; };
  const removed = f.unlock.request('phone', exchange);
  const kept = f.unlock.request('tablet', exchange);
  await both.promise;
  f.state.allowed = peer => peer !== 'phone';
  f.unlock.settingsChanged();
  await assert.rejects(removed, /CREDENTIAL_CANCELLED/);
  answer.resolve({ ciphertext: 'encrypted-answer' });
  assert.deepEqual(await kept, { ciphertext: 'encrypted-answer' });
  await f.windowIdle();
  assert.deepEqual(new Set(f.helper.slice(2)), new Set(['close phone']));
  await assert.rejects(f.unlock.request('phone', prepare), /DESKTOP_UNAVAILABLE/);
});

test('closing Host waits until a running unlock has ended, so the profile stays as Host recorded it', { timeout: 10_000 }, async t => {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'cindy-unlock-close-')));
  t.after(() => rm(profile, { recursive: true, force: true }));
  await writeFile(path.join(profile, 'settings.json'), '{}');
  const before = await sharedProfileFingerprint(profile);
  const f = await setup(t);
  const identity = path.join(profile, 'remote-desktop/credential-identity');
  const asked = Promise.withResolvers<void>();
  const told = Promise.withResolvers<void>();
  const writing = Promise.withResolvers<void>();
  f.state.prepare = async () => {
    asked.resolve();
    await writing.promise;
    await mkdir(identity, { recursive: true });
    await writeFile(path.join(identity, 'installation-id'), 'saved');
  };
  f.state.allClosed = told.resolve;
  const settings = { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [], agentNetEnabled: true, agentNetOnlyEncrypted: false };
  const desktop = createHostRemoteDesktop({
    profile, installDir: '/app', serviceName: 'cindy',
    account: () => ({ ownerId: OWNER.membership, deviceId: OWNER.authDevice, realm: OWNER.realm, agentNetBase: 'https://net.invalid' }),
    savedSettings: () => settings, service: () => null, serviceOwnsConnection: async () => false,
    startStandby: () => Object.assign(() => {}, { settled: async () => {} }),
    turn: () => ({ provision: async config => config, revoke: async () => {}, settled: async () => {} }),
    loadIce: async () => ({ kind: 'stun' }),
    unlockPlatform: 'darwin', unlockWindow: () => f.bridge.captureUnlockWindow(),
    stopCommands() {}, activityChanged() {}, permissionsNeeded() {},
  });
  desktop.bind({
    settings: () => settings, identityRefused: () => false, edgeConfig: async () => null, agentNetClient: () => null,
    turnOff: async () => {}, connect() {},
  });
  const unlocking = assert.rejects(desktop.request('phone', prepare), { message: 'CREDENTIAL_CANCELLED' });
  await asked.promise;
  const closed = desktop.close(5_000);
  let ended = false;
  const unlockEnded = desktop.unlockEnded().then(() => { ended = true; });
  await Promise.all([unlocking, told.promise]);
  await f.bridge.call({ method: 'ready' });
  assert.equal(ended, false, 'the helper is still writing');
  writing.resolve();
  await unlockEnded;
  await f.server.stopAccepting(Promise.resolve());
  await closed;
  const recorded = await sharedProfileFingerprint(profile);
  await Promise.all(f.answered);
  assert.equal(await sharedProfileFingerprint(profile), recorded);
  assert.notEqual(recorded, before);
  assert.equal(await readFile(path.join(identity, 'installation-id'), 'utf8'), 'saved');
});

test('an unlock that takes too long is cancelled in the helper too', { timeout: 10_000 }, async t => {
  const f = await setup(t);
  const asked = Promise.withResolvers<void>();
  const limit = new AbortController();
  f.state.request = () => new Promise((_resolve, reject) => {
    f.state.closed = () => reject(new Error('CREDENTIAL_CANCELLED'));
    asked.resolve();
  });
  const waiting = f.bridge.captureUnlockWindow()!.call({ action: 'request', peer: 'phone', identity: OWNER, message: exchange }, limit.signal);
  await asked.promise;
  limit.abort();
  await assert.rejects(waiting);
  await f.windowIdle();
  assert.deepEqual(f.helper, ['request phone', 'close phone']);
});

test('cancelling an unlock and closing its device at the same moment keeps the helper running for other devices', { timeout: 10_000 }, async t => {
  const f = await setup(t);
  const cancelled = new AbortController();
  const asked = Promise.withResolvers<void>();
  f.state.request = () => new Promise((_resolve, reject) => {
    f.state.closed = () => reject(new Error('CREDENTIAL_CANCELLED'));
    asked.resolve();
  });
  const waiting = assert.rejects(f.window.answer({ action: 'request', peer: 'phone', identity: OWNER, message: exchange }, cancelled.signal));
  await asked.promise;
  cancelled.abort();
  const signal = new AbortController().signal;
  await Promise.all([
    f.window.answer({ action: 'close', peer: 'phone' }, signal), f.window.answer({ action: 'close', peer: 'tablet' }, signal),
  ]);
  await waiting;
  assert.deepEqual(f.helper, ['request phone', 'close phone', 'close phone', 'close tablet']);
});

test('an unlock that was cancelled before it began never reaches the helper, and a new one waits for the old one to end', { timeout: 10_000 }, async t => {
  const f = await setup(t);
  const signal = new AbortController().signal;
  const ask = (stop: AbortSignal) => f.window.answer({ action: 'request', peer: 'phone', identity: OWNER, message: exchange }, stop);
  const cancelled = new AbortController();
  const waiting = assert.rejects(ask(cancelled.signal), { message: 'CREDENTIAL_CANCELLED' });
  cancelled.abort();
  await waiting;
  const ending = f.window.answer({ action: 'close', peer: 'phone' }, signal);
  await Promise.all([ending, ask(signal)]);
  assert.deepEqual(f.helper, ['close phone', 'close phone', 'request phone']);
});

test('an unlock never crosses accounts', { timeout: 10_000 }, async t => {
  const f = await setup(t);
  f.state.windowAccount = { ...OWNER, membership: 'someone-else' };
  await assert.rejects(f.unlock.request('phone', prepare), /CREDENTIAL_INVALID_IDENTITY/);
  f.state.windowAccount = { ...OWNER, realm: 'cn' };
  await assert.rejects(f.unlock.request('phone', prepare), /CREDENTIAL_INVALID_IDENTITY/);
  assert.deepEqual(f.helper, []);
  f.state.windowAccount = OWNER;
  f.state.request = async () => { f.state.hostAccount = { ...OWNER, membership: 'next' }; return { ciphertext: 'late' }; };
  await assert.rejects(f.unlock.request('phone', exchange), /CREDENTIAL_CANCELLED/, 'the account changed while the helper was answering');
  f.state.hostAccount = null;
  await assert.rejects(f.unlock.request('phone', exchange), /DESKTOP_UNAVAILABLE/);
  f.state.readAccount = () => { throw new Error('ENOENT /private/endpoints.json'); };
  await assert.rejects(f.unlock.request('phone', exchange), { message: 'DESKTOP_UNAVAILABLE' });
  await f.windowIdle();
  assert.deepEqual(f.helper, ['request phone', 'close phone']);
});

test('the other device learns the helper\'s reason and nothing else', { timeout: 10_000 }, async t => {
  const f = await setup(t);
  f.state.request = async () => { throw new Error('CREDENTIAL_AUTHENTICATION_FAILED'); };
  await assert.rejects(f.unlock.request('phone', exchange), { message: 'CREDENTIAL_AUTHENTICATION_FAILED' });
  f.state.request = async () => { throw new Error('/private/helper/path failed'); };
  await assert.rejects(f.unlock.request('phone', exchange), { message: 'CREDENTIAL_UNAVAILABLE' });
});

test('only a few unlocks run at the same time', { timeout: 10_000 }, async t => {
  const f = await setup(t);
  const answer = Promise.withResolvers<unknown>();
  f.state.request = () => answer.promise;
  const running = Array.from({ length: 8 }, (_item, index) => f.unlock.request(`phone-${index}`, exchange));
  await assert.rejects(f.unlock.request('phone-8', exchange), /CREDENTIAL_AUTHENTICATION_BUSY/);
  answer.resolve({ ciphertext: 'encrypted-answer' });
  assert.equal((await Promise.all(running)).length, 8);
});

test('without a window that can unlock, the computer says so', { timeout: 10_000 }, async t => {
  const older = await setup(t, { olderWindow: true });
  await assert.rejects(older.unlock.request('phone', status), /CREDENTIAL_UNLOCK_UNAVAILABLE/);
  const closed = await setup(t);
  closed.bridge.close();
  await assert.rejects(closed.unlock.request('phone', prepare), /CREDENTIAL_UNLOCK_UNAVAILABLE/);
  for (const platform of ['linux', 'win32'] as const) {
    const f = await setup(t, { platform });
    assert.deepEqual(await f.unlock.request('phone', status), { version: 1, state: 'unavailable' });
    await assert.rejects(f.unlock.request('phone', prepare), /CREDENTIAL_UNLOCK_UNAVAILABLE/);
    assert.deepEqual(f.helper, []);
  }
});
