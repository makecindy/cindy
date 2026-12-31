import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { PROTOCOL_VERSION, PROVIDER_SHARE_RELAY_CAPABILITY, parseProviderSharePeer, providerShareGuestPeer, providerShareHostPeer } from '@cindy/device-link';
import { commitVolatileAppSession } from '../../desktop/src/main/appSessionState.ts';
import { MAKER_PUSH } from '../../desktop/src/main/maker-ipc/channels.js';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from './agent/worktree-lifecycle.ts';
import { createHostDeviceLink } from './device-link.ts';
import type { SharePeerPushSource } from './device-link/sharePeerPushCore.ts';
import { lifoCleanup } from './test-support/cleanup.mjs';

const OWNER = 'share-peer-push-owner';
const HOST_PEER = providerShareHostPeer('share-1', 'owner-pc');
const GUEST_PEER = providerShareGuestPeer('share-1', 'member-1', 'host');

async function until(condition: () => boolean) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('loopback fixture did not settle');
    await new Promise(resolve => setImmediate(resolve));
  }
}

async function harness(input: TestContext, inject = true) {
  const t = lifoCleanup(input);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-share-push-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureAppDataDir(path.join(profile, 'app-data'));
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  commitVolatileAppSession('cloud', OWNER, true);

  const sockets = new Map<string, WebSocket>();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  t.after(async () => { for (const socket of wss.clients) socket.terminate(); await new Promise(resolve => wss.close(resolve)); });
  wss.on('connection', (socket, request) => {
    const id = /^Bearer synthetic-(host)$/.exec(request.headers.authorization ?? '')?.[1];
    if (!id) { socket.close(1008); return; }
    sockets.set(id, socket);
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
          serverProtocolVersion: PROTOCOL_VERSION, deviceId: id, userId: 'synthetic-user', capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY] } }));
      } else if (frame.kind === 'ping') socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}`;

  const handed: Array<{ src: string; channel: string; deliveryId?: string; args: number }> = [];
  const seen = new Set<string>();
  let currents: Array<() => boolean> = [];
  const source: SharePeerPushSource = {
    createInboundPeerPushHandler(current) {
      currents.push(current);
      return (...args: [string, string, string?]) => {
        if (!current()) return false;
        handed.push({ src: args[0], channel: args[1], ...(args.length > 2 ? { deliveryId: args[2] } : {}), args: args.length });
        const key = args[2] === undefined ? null : JSON.stringify([args[0], args[1], args[2]]);
        if (key && seen.has(key)) return false;
        if (key) seen.add(key);
        return true;
      };
    },
  };
  const host = createHostDeviceLink({
    profileHoldGeneration: () => 0,
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', sessionInTurn: () => false,
    getWsUrl: () => url, getToken: async () => 'synthetic-host', canRegister: () => true,
    invoke: async (route: string) => ({ status: 404, body: { message: `unexpected ${route}` } }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('Not part of this test'); },
    closeRuntimeSession: async () => { throw new Error('Not part of this test'); },
    disableShareAvailability: async () => { throw new Error('This fixture owns no standby grants'); },
    ...(inject ? { sharePeerPush: () => source } : {}),
  } as unknown as Parameters<typeof createHostDeviceLink>[0]);
  t.after(() => host.stop());
  const ordinary: Array<{ deviceId: string; channel: string }> = [];
  t.after(host.onRemotePushChannel((deviceId, channel) => { ordinary.push({ deviceId, channel }); }));
  await host.setEnabled(true);
  await until(() => host.state().status === 'online' && sockets.has('host'));

  const relayPush = (frame: { src: string; dst?: string; id?: string; channel: string }) => {
    const { channel, ...rest } = frame;
    const remote = parseProviderSharePeer(frame.src);
    const local = parseProviderSharePeer(frame.dst);
    const wire = remote && local ? { ...rest, src: remote.deviceId, dst: local.deviceId, providerShare: {
      shareId: remote.shareId,
      source: remote.role === 'host' ? { role: 'host' } : { role: 'guest', memberId: remote.memberId },
      target: local.role === 'host' ? { role: 'host' } : { role: 'guest', memberId: local.memberId },
    } } : { ...rest, dst: 'host' };
    sockets.get('host')!.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'push', ...wire, payload: { channel, payload: {} } }));
  };
  const settle = async () => {
    const marker = `settle-${Math.random()}`;
    relayPush({ src: 'phone', id: marker, channel: marker });
    await until(() => ordinary.some(row => row.channel === marker));
    ordinary.splice(ordinary.findIndex(row => row.channel === marker), 1);
  };
  const delegate = () => host.setDelegatedToDaemon(true, null, { currentPresenceSnapshots: () => [] } as never);
  return { host, handed, ordinary, currents: () => currents, resetCurrents: () => { currents = []; }, relayPush, settle, delegate };
}

test('direct and daemon entries hand the same raw frame id to the share handler and never leak scoped pushes into ordinary pushes', async t => {
  const h = await harness(t);

  h.relayPush({ src: HOST_PEER, dst: GUEST_PEER, id: 'frame-1', channel: MAKER_PUSH.PROVIDER_CHANGED });
  h.relayPush({ src: HOST_PEER, dst: GUEST_PEER, id: 'frame-1', channel: MAKER_PUSH.PROVIDER_CHANGED });
  h.relayPush({ src: HOST_PEER, dst: GUEST_PEER, channel: MAKER_PUSH.PROVIDER_CHANGED });
  h.relayPush({ src: providerShareGuestPeer('share-1', 'member-2', 'other'), dst: providerShareHostPeer('share-1', 'host'), id: 'frame-role', channel: MAKER_PUSH.PROVIDER_CHANGED });
  h.relayPush({ src: HOST_PEER, dst: GUEST_PEER, id: 'frame-channel', channel: 'sessions:changed' });
  h.relayPush({ src: HOST_PEER, dst: providerShareGuestPeer('share-1', 'member-1', 'someone-else'), id: 'frame-dst', channel: MAKER_PUSH.PROVIDER_CHANGED });
  h.relayPush({ src: 'phone', id: 'frame-ordinary', channel: 'sessions:changed' });
  await h.settle();
  assert.deepEqual(h.handed, [
    { src: HOST_PEER, channel: MAKER_PUSH.PROVIDER_CHANGED, deliveryId: 'frame-1', args: 3 },
    { src: HOST_PEER, channel: MAKER_PUSH.PROVIDER_CHANGED, deliveryId: 'frame-1', args: 3 },
    { src: HOST_PEER, channel: MAKER_PUSH.PROVIDER_CHANGED, args: 2 },
  ]);
  assert.deepEqual(h.ordinary, [{ deviceId: 'phone', channel: 'sessions:changed' }]);

  h.host.handleDaemonRemotePush({ srcDeviceId: HOST_PEER, channel: MAKER_PUSH.PROVIDER_CHANGED, payload: {}, id: 'frame-1' });
  assert.equal(h.handed.length, 3, 'the daemon entry stays closed until the daemon bridge is attached');

  h.delegate();
  h.host.handleDaemonRemotePush({ srcDeviceId: HOST_PEER, channel: MAKER_PUSH.PROVIDER_CHANGED, payload: {}, id: 'frame-1' });
  h.host.handleDaemonRemotePush({ srcDeviceId: HOST_PEER, channel: MAKER_PUSH.PROVIDER_CHANGED, payload: {} });
  h.host.handleDaemonRemotePush({ srcDeviceId: providerShareGuestPeer('share-1', 'member-2', 'other'), channel: MAKER_PUSH.PROVIDER_CHANGED, payload: {}, id: 'frame-role' });
  h.host.handleDaemonRemotePush({ srcDeviceId: HOST_PEER, channel: 'sessions:changed', payload: {}, id: 'frame-channel' });
  h.host.handleDaemonRemotePush({ srcDeviceId: 'phone', channel: 'sessions:changed', payload: {}, id: 'frame-ordinary-daemon' });
  assert.deepEqual(h.handed.slice(3), [
    { src: HOST_PEER, channel: MAKER_PUSH.PROVIDER_CHANGED, deliveryId: 'frame-1', args: 3 },
    { src: HOST_PEER, channel: MAKER_PUSH.PROVIDER_CHANGED, args: 2 },
  ]);
  assert.deepEqual(h.ordinary, [{ deviceId: 'phone', channel: 'sessions:changed' }, { deviceId: 'phone', channel: 'sessions:changed' }]);
  assert.equal(h.currents().length, 1);
  assert.equal(h.currents()[0](), true);

  commitVolatileAppSession('cloud', 'share-peer-push-next-owner', true);
  assert.equal(h.currents()[0](), false, 'the handler is bound to the device link current check');
  h.host.handleDaemonRemotePush({ srcDeviceId: HOST_PEER, channel: MAKER_PUSH.PROVIDER_CHANGED, payload: {}, id: 'frame-after-switch' });
  assert.equal(h.handed.length, 5);
});

test('without an injected share handler a scoped push is dropped exactly as before', async t => {
  const h = await harness(t, false);
  h.relayPush({ src: HOST_PEER, dst: GUEST_PEER, id: 'frame-1', channel: MAKER_PUSH.PROVIDER_CHANGED });
  h.relayPush({ src: 'phone', id: 'frame-ordinary', channel: 'sessions:changed' });
  await h.settle();
  h.delegate();
  h.host.handleDaemonRemotePush({ srcDeviceId: HOST_PEER, channel: MAKER_PUSH.PROVIDER_CHANGED, payload: {}, id: 'frame-2' });
  assert.deepEqual(h.handed, []);
  assert.deepEqual(h.ordinary, [{ deviceId: 'phone', channel: 'sessions:changed' }]);
});

test('only the share activation and the cutover inject sharePeerPush, and the router only lives behind device-link.ts', () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../..');
  const allowed = new Set(['apps/host/src/device-link.ts', 'apps/host/src/device-link/sharePeerPushCore.ts']);
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx|mts|mjs|js)$/.test(entry.name) && !/\.test\.|__tests__/.test(entry.name)) {
        const rel = path.relative(repoRoot, full).replaceAll('\\', '/');
        if (allowed.has(rel)) continue;
        if (/\bsharePeerPush\b|sharePeerPushCore|createSharePeerPushRouter/.test(fs.readFileSync(full, 'utf8'))) offenders.push(rel);
      }
    }
  };
  for (const root of ['apps/host/src', 'apps/desktop/src', 'apps/remote-daemon/src', 'packages']) walk(path.join(repoRoot, root));
  assert.deepEqual(offenders.sort(), ['provider-share-activation.ts', 'provider-share-cutover.ts'].map(file => 'apps/host/src/assembly/' + file));
});
