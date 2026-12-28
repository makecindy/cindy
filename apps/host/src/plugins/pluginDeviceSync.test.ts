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

async function setup(t: TestContext, options: { extraDesktops?: string[] } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-plugin-sync-')));
  const profile = path.join(base, 'host');
  fs.mkdirSync(profile);
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'sync-owner' });
  const hostHello = Promise.withResolvers<void>();
  const relay = await startClassicDeviceLinkRelay({
    devices: ['host', 'desktop', 'phone', ...(options.extraDesktops ?? [])],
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
  const hostDelivered: Array<{ type: string; requestId: string; peer: string; data: unknown }> = [];
  const sync = createHostPluginDeviceSync({
    scope: () => 'sync-owner',
    active: () => !state.held,
    keyFile: () => keyFile,
    codec,
    getGhost: id => hostGhosts.find(ghost => ghost.instanceKey === id) ?? null,
    listGhosts: () => hostGhosts,
    deliver: async (_ghost, message, isCurrent) => {
      if (!isCurrent()) return false;
      hostDelivered.push(message as typeof hostDelivered[number]);
      return true;
    },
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
  const desktopSyncs: PluginDeviceSync[] = [];
  const createDesktopPeer = (id: string) => {
    const peerClient = connect(id, 'darwin');
    const peerGhost = plugin('notes');
    const peerDelivered: Array<{ type: string; requestId: string; peer: string; data: unknown }> = [];
    const peerKeys = new DeviceSyncKeyStore({
      filePath: () => path.join(base, id, DEVICE_SYNC_KEY_FILE_NAME),
      isEncryptionAvailable: () => true,
      encrypt: value => mask(Buffer.from(value, 'utf8')),
      decrypt: bytes => mask(bytes).toString('utf8'),
    });
    const peerSync = new PluginDeviceSync({
      scope: () => `${id}-owner`,
      keys: peerKeys,
      getGhost: ghostId => (ghostId === 'notes' ? peerGhost : null),
      listGhosts: () => [peerGhost],
      deliver: async (_ghost, message, isCurrent) => {
        if (!isCurrent()) return false;
        peerDelivered.push(message as typeof peerDelivered[number]);
        return true;
      },
      log: { warn() {} },
    });
    desktopSyncs.push(peerSync);
    const sendToHost = (peer: string, frame: unknown) => peerClient.sendPush(peer, PLUGIN_SYNC_CHANNEL, frame);
    const peerAccess = new PluginSyncAccess({
      eligible: peer => peer === 'host', revokedByRemote: () => false,
      invalidate: peer => peerSync.invalidatePeer(peer), send: sendToHost,
    });
    peerSync.connect({
      self: () => id, peers: () => [{ deviceId: 'host', deviceName: 'host' }],
      allowed: peer => peerAccess.allowed(peer), send: sendToHost,
    });
    peerSync.setActive(true);
    peerClient.onFrame(env => {
      const push = env.kind === 'push' ? env.payload as { channel?: unknown; payload?: unknown } : null;
      if (!env.src || push?.channel !== PLUGIN_SYNC_CHANNEL) return;
      if (!peerAccess.receive(env.src, push.payload)) void peerSync.receive(env.src, push.payload);
    });
    return { client: peerClient, keys: peerKeys, sync: peerSync, delivered: peerDelivered };
  };
  const { client: desktop, keys: desktopKeys, sync: desktopSync, delivered } = createDesktopPeer('desktop');
  const phone = connect('phone', 'ios');

  t.after(async () => {
    detach();
    for (const peerSync of desktopSyncs) peerSync.reset();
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
  return {
    host, sync, state, keyFile, delivered, hostDelivered, desktop, desktopSync, createDesktopPeer,
    status, request, pinned, pair, settledPromptly,
  };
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

test('resuming after a profile hold reloads peer keys pinned by desktop on disk so paired peers can sync immediately', async t => {
  const f = await setup(t, { extraDesktops: ['desktop-two'] });
  const peerTwo = f.createDesktopPeer('desktop-two');
  await until(() => peerTwo.client.getStatus() === 'online');
  await f.pair();

  f.state.held = HOLD_REASON;
  f.sync.refresh();
  assert.equal((await f.status()).online, false);

  const localDesktopKeys = new DeviceSyncKeyStore({
    filePath: () => f.keyFile,
    isEncryptionAvailable: () => true,
    encrypt: value => Buffer.from(codec.encrypt(value), 'base64'),
    decrypt: bytes => codec.decrypt(bytes.toString('base64')),
  });
  await localDesktopKeys.prepare();
  await peerTwo.keys.prepare();
  await localDesktopKeys.pinPeerPublicKey('desktop-two', peerTwo.keys.getIdentity().publicKey);
  await peerTwo.keys.pinPeerPublicKey('host', localDesktopKeys.getIdentity().publicKey);

  f.state.held = null;
  f.sync.refresh();
  assert.equal((await f.status()).online, true);
  let peerIds: string[] = [];
  for (let turn = 0; turn < 200_000 && !peerIds.includes('desktop-two'); turn++) {
    peerIds = (await f.status()).peers.map(peer => peer.deviceId);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok(peerIds.includes('desktop-two'));

  const inbound = peerTwo.sync.handle('notes', { op: 'request', peer: 'host', data: { ask: 'from-peer-two' } });
  await until(() => f.hostDelivered.length === 1);
  const incoming = f.hostDelivered[0]!;
  assert.deepEqual(
    { type: incoming.type, peer: incoming.peer, data: incoming.data },
    { type: 'device-sync-request', peer: 'desktop-two', data: { ask: 'from-peer-two' } },
  );
  assert.deepEqual(await f.sync.handle('notes', { op: 'reply', requestId: incoming.requestId, data: { notes: 3 } }), { ok: true });
  assert.deepEqual(await inbound, { ok: true, data: { notes: 3 } });

  const outbound = f.sync.handle('notes', { op: 'request', peer: 'desktop-two', data: { ask: 'from-host' } });
  await until(() => peerTwo.delivered.length === 1);
  assert.deepEqual(
    await peerTwo.sync.handle('notes', { op: 'reply', requestId: peerTwo.delivered[0]!.requestId, data: { ok: 1 } }),
    { ok: true },
  );
  assert.deepEqual(await outbound, { ok: true, data: { ok: 1 } });
});
