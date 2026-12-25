import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { DeviceLinkClient, PLUGIN_SYNC_CHANNEL } from '@cindy/device-link';
import WebSocket from 'ws';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { PluginDeviceSync } from '../../../desktop/src/main/cindy-brain/deviceSyncSlot.js';
import { PluginSyncAccess } from '../../../desktop/src/main/device-link/pluginSyncAccess.js';
import { DEVICE_SYNC_KEY_FILE_NAME, DeviceSyncKeyStore } from '../../../desktop/src/main/device-sync-keys/keyStoreCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';
import { attachHostPluginDeviceSync } from './pluginDeviceSyncAssembly.js';
import { createHostPluginDeviceSync, type HostPluginDeviceSync } from './pluginDeviceSyncCore.js';

const HOLD_REASON = 'HOST_PROFILE_IN_USE_BY_DESKTOP: The desktop window is using this profile.';
const mask = (bytes: Buffer) => Buffer.from(bytes.map(byte => byte ^ 0x5a));
const codec = {
  encrypt: (value: string) => mask(Buffer.from(value, 'utf8')).toString('base64'),
  decrypt: (value: string) => mask(Buffer.from(value, 'base64')).toString('utf8'),
};

function plugin(id: string, deviceSync = true): InstalledGhost {
  return {
    manifest: {
      schemaVersion: 3, id, name: id, version: '1.0.0', minCindyVersion: '0.1.97', entry: 'main.js',
      ...(deviceSync ? { deviceSync: true } : {}),
    },
    enabled: true, namespace: null, namespaceState: 'confirmed', instanceKey: id,
    approval: { state: 'approved', revision: '1' },
  } as unknown as InstalledGhost;
}

async function until(condition: () => boolean) {
  for (let turn = 0; turn < 200_000; turn++) {
    if (condition()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('Condition was not reached');
}

async function awaitHostHello(hello: Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    // real-wait: a deadline, not a wait; it fires only when the Host never says hello and is cleared otherwise.
    timer = setTimeout(() => reject(new Error('Host hello was not received within 20 s')), 20_000);
  });
  try {
    await Promise.race([hello, expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function setup(t: TestContext) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-plugin-sync-')));
  const profile = path.join(base, 'host');
  fs.mkdirSync(profile);
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'sync-owner' });
  const hostHello = Promise.withResolvers<void>();
  const relay = await startClassicDeviceLinkRelay({
    devices: ['host', 'desktop', 'phone'],
    onHello: (id: string) => { if (id === 'host') hostHello.resolve(); },
  } as never);
  const state = { held: null as string | null, received: 0 };
  const host = createHostDeviceLink({
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', sessionInTurn: () => false,
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-host', canRegister: () => true,
    invoke: async (route: string) => ({ status: 404, body: { message: `unexpected ${route}` } }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('Not part of this test'); },
    closeRuntimeSession: async () => { throw new Error('Not part of this test'); },
    disableShareAvailability: async () => { throw new Error('This fixture owns no standby grants'); },
    profileHold: () => state.held,
  } as never);
  const keyFile = path.join(profile, 'owners', 'sync-owner', DEVICE_SYNC_KEY_FILE_NAME);
  const hostGhosts = [plugin('notes'), plugin('plain', false)];
  const sync = createHostPluginDeviceSync({
    scope: () => 'sync-owner',
    active: () => !state.held,
    keyFile: () => keyFile,
    codec,
    getGhost: id => hostGhosts.find(ghost => ghost.instanceKey === id) ?? null,
    listGhosts: () => hostGhosts,
    deliver: async (_ghost, _message, isCurrent) => isCurrent(),
    log: { warn() {} },
  });
  const observed: HostPluginDeviceSync = {
    ...sync,
    receive(peer, payload) { state.received++; sync.receive(peer, payload); },
  };
  const detach = attachHostPluginDeviceSync(observed);

  const clients: DeviceLinkClient[] = [];
  const connect = (id: string, platform: string) => {
    const client = new DeviceLinkClient({
      getWsUrl: () => relay.url, getToken: async () => `synthetic-${id}`,
      getHello: () => ({ deviceName: id, platform, appVersion: 'test', remoteControlEnabled: false }),
      createWebSocket: (address: string, headers: Record<string, string>) => new WebSocket(address, { headers }),
    } as never);
    clients.push(client);
    client.start();
    return client;
  };
  const desktop = connect('desktop', 'darwin');
  const desktopGhost = plugin('notes');
  const delivered: Array<{ type: string; requestId: string; peer: string; data: unknown }> = [];
  const desktopKeys = new DeviceSyncKeyStore({
    filePath: () => path.join(base, 'desktop', DEVICE_SYNC_KEY_FILE_NAME),
    isEncryptionAvailable: () => true,
    encrypt: value => mask(Buffer.from(value, 'utf8')),
    decrypt: bytes => mask(bytes).toString('utf8'),
  });
  const desktopSync = new PluginDeviceSync({
    scope: () => 'desktop-owner',
    keys: desktopKeys,
    getGhost: id => (id === 'notes' ? desktopGhost : null),
    listGhosts: () => [desktopGhost],
    deliver: async (_ghost, message, isCurrent) => {
      if (!isCurrent()) return false;
      delivered.push(message as typeof delivered[number]);
      return true;
    },
    log: { warn() {} },
  });
  const sendToHost = (peer: string, frame: unknown) => desktop.sendPush(peer, PLUGIN_SYNC_CHANNEL, frame);
  const desktopAccess = new PluginSyncAccess({
    eligible: peer => peer === 'host', revokedByRemote: () => false,
    invalidate: peer => desktopSync.invalidatePeer(peer), send: sendToHost,
  });
  desktopSync.connect({
    self: () => 'desktop', peers: () => [{ deviceId: 'host', deviceName: 'host' }],
    allowed: peer => desktopAccess.allowed(peer), send: sendToHost,
  });
  desktopSync.setActive(true);
  desktop.onFrame(env => {
    const push = env.kind === 'push' ? env.payload as { channel?: unknown; payload?: unknown } : null;
    if (!env.src || push?.channel !== PLUGIN_SYNC_CHANNEL) return;
    if (!desktopAccess.receive(env.src, push.payload)) void desktopSync.receive(env.src, push.payload);
  });
  const phone = connect('phone', 'ios');

  t.after(async () => {
    detach();
    desktopSync.reset();
    for (const client of clients) client.stop();
    await host.stop();
    await relay.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(base, { recursive: true, force: true });
  });
  await host.setEnabled(true);
  await awaitHostHello(hostHello.promise);
  await until(() => host.state().status === 'online' && desktop.getStatus() === 'online' && phone.getStatus() === 'online');
  const status = () => sync.handle('notes', { op: 'status' }) as Promise<{ online: boolean; peers: Array<{ deviceId: string }> }>;
  const request = (data: unknown) => sync.handle('notes', { op: 'request', peer: 'desktop', data });
  const pinned = () => {
    if (!fs.existsSync(keyFile)) return null;
    return JSON.parse(codec.decrypt(fs.readFileSync(keyFile, 'utf8'))) as { peers: Record<string, string> };
  };
  let peers: Array<{ deviceId: string }> = [];
  for (let turn = 0; turn < 200_000 && !peers.length; turn++) {
    peers = (await status()).peers;
    await new Promise(resolve => setImmediate(resolve));
  }
  const pair = async () => {
    assert.deepEqual(await request({ hello: true }), { ok: false, errorCode: 'SYNC_CONNECTING' });
    await until(() => !!pinned()?.peers.desktop && !!desktopKeys.getPeerPublicKey('host'));
  };
  const settledPromptly = async (pending: Promise<unknown>) => {
    let result: unknown;
    void pending.then(value => { result = value; });
    await until(() => result !== undefined);
    return result;
  };
  return { host, sync, state, keyFile, delivered, desktop, desktopSync, status, request, pinned, pair, settledPromptly };
}

test('a Host plugin pairs with a desktop over the device link and completes a request with only an encrypted key on disk', async t => {
  const f = await setup(t);
  const status = await f.status();
  assert.equal(status.online, true);
  assert.deepEqual(status.peers, [{ deviceId: 'desktop', deviceName: 'desktop' }], 'only desktop peers are offered');
  assert.deepEqual(await f.sync.handle('plain', { op: 'status' }), { ok: false, errorCode: 'SYNC_NOT_ALLOWED' });
  assert.deepEqual(await f.sync.handle('notes', { op: 'automationHost' }), { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
  assert.deepEqual(
    await f.sync.handle('notes', { op: 'request', peer: 'phone', data: {} }),
    { ok: false, errorCode: 'SYNC_OFFLINE' },
  );

  await f.pair();
  const disk = fs.readFileSync(f.keyFile, 'utf8');
  const stored = JSON.parse(codec.decrypt(disk)) as { privateKey: string; publicKey: string };
  assert.ok(!disk.includes(stored.privateKey) && !disk.includes('privateKey'), 'the key file holds only codec output');

  const reply = f.request({ ask: 'notes' });
  await until(() => f.delivered.length === 1);
  const incoming = f.delivered[0]!;
  assert.deepEqual({ type: incoming.type, peer: incoming.peer, data: incoming.data },
    { type: 'device-sync-request', peer: 'host', data: { ask: 'notes' } });
  assert.deepEqual(await f.desktopSync.handle('notes', { op: 'reply', requestId: incoming.requestId, data: { notes: 2 } }), { ok: true });
  assert.deepEqual(await reply, { ok: true, data: { notes: 2 } });
});

test('a profile hold takes plugin sync offline, drops inbound key frames without touching disk and resumes after release', async t => {
  const f = await setup(t);
  f.state.held = HOLD_REASON;
  f.sync.refresh();
  const held = await f.status();
  assert.deepEqual({ online: held.online, peers: held.peers }, { online: false, peers: [] });
  assert.deepEqual(await f.request({}), { ok: false, errorCode: 'SYNC_OFFLINE' });

  const before = f.state.received;
  assert.deepEqual(await f.desktopSync.handle('notes', { op: 'request', peer: 'host', data: {} }), { ok: false, errorCode: 'SYNC_CONNECTING' });
  await until(() => f.state.received > before);
  assert.equal(fs.existsSync(f.keyFile), false, 'a held Host must not create or pin device keys');

  f.state.held = null;
  f.sync.refresh();
  assert.equal((await f.status()).online, true);
  await f.pair();
});

test('revoking the desktop settles an in-flight request as unknown and removes the peer', async t => {
  const f = await setup(t);
  await f.pair();
  const pending = f.request({ slow: true });
  await until(() => f.delivered.length === 1);
  await f.host.revoke('desktop');
  assert.deepEqual(await f.settledPromptly(pending), { ok: false, errorCode: 'SYNC_RESULT_UNKNOWN' });
  assert.deepEqual((await f.status()).peers, []);
  assert.deepEqual(await f.request({}), { ok: false, errorCode: 'SYNC_OFFLINE' });
});

test('a desktop that revoked this Host must answer a fresh authorization before requests flow again', async t => {
  const f = await setup(t);
  await f.pair();
  const pending = f.request({ slow: true });
  await until(() => f.delivered.length === 1);
  f.desktop.closeLink('host', 'revoked');
  assert.deepEqual(await f.settledPromptly(pending), { ok: false, errorCode: 'SYNC_RESULT_UNKNOWN' });
  assert.deepEqual(await f.request({}), { ok: false, errorCode: 'SYNC_OFFLINE' });

  let peers: Array<{ deviceId: string }> = [];
  for (let turn = 0; turn < 200_000 && !peers.length; turn++) {
    peers = (await f.status()).peers;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(peers.map(peer => peer.deviceId), ['desktop']);
  const reply = f.request({ again: true });
  await until(() => f.delivered.length === 2);
  assert.deepEqual(await f.desktopSync.handle('notes', { op: 'reply', requestId: f.delivered[1]!.requestId, data: 'ok' }), { ok: true });
  assert.deepEqual(await reply, { ok: true, data: 'ok' });
});
