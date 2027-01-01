import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  PROTOCOL_VERSION,
  REMOTE_DESKTOP_CHANNEL,
} from '@cindy/device-link';
import { DaemonApiChannel } from '../../remote-daemon/src/bridgeAuth.ts';
import { openDaemonApi } from '../../remote-daemon/src/bridgeClient.ts';
import { RemoteDaemonServer } from '../../remote-daemon/src/edge/daemonServer.ts';
import { RemoteDaemonEdgeManager } from '../../remote-daemon/src/edge/edgeManager.ts';
import { createHostEdgeRetirement } from './agent/remote-daemon-revocation.ts';
import { attachHostToRemoteDaemon } from './remote-daemon-bridge.ts';

test('attachHostToRemoteDaemon advertises capabilities, tracks inbound links, and delivers guarded pushes', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-rd-caps-'));
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => wss.once('listening', () => resolve()));
  const addr = wss.address();
  assert.ok(addr && typeof addr !== 'string');
  const relayEvents = new EventEmitter();
  let relaySock = null;
  wss.on('connection', (sock) => {
    relaySock = sock;
    sock.on('message', (raw) => {
      const env = JSON.parse(raw.toString('utf8'));
      relayEvents.emit('frame', env);
      if (env.kind === 'hello') {
        sock.send(
          JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'hello-ack',
            payload: {
              serverProtocolVersion: PROTOCOL_VERSION,
              deviceId: 'host-daemon-caps-1',
              userId: 'user-dash',
              serverTime: Date.now(),
            },
          }),
        );
      }
    });
  });

  const daemon = new RemoteDaemonServer({
    rootDir: tmpRoot,
    version: '0.1.0',
    adapter: { platform: 'linux', listDisplays: async () => [], canControl: async () => false },
  });
  const edgeManager = new RemoteDaemonEdgeManager({ daemon });
  daemon.attachEdgeManager(edgeManager);
  let host = null;
  try {
    await daemon.start();
    const events = new EventEmitter();
    host = await attachHostToRemoteDaemon({
      rootDir: tmpRoot,
      hostVersion: '2.1.0',
      capabilities: [DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
      onInvoke: async () => ({ ok: true }),
      onEdgeStateChanged: (state) => {
        if (state.connected) events.emit('edge-online', state);
      },
      onInboundLinkAccepted: (link) => events.emit('inbound-accepted', link),
      onInboundLinkClosed: (ev) => events.emit('inbound-closed', ev),
    });
    assert.ok(host);

    const online = once(events, 'edge-online', { signal: AbortSignal.timeout(4_000) });
    host.syncSettings({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] });
    host.syncEdgeConfig({
      mode: 'delegated-relay',
      deviceName: 'Cloud-Host',
      wsUrl: `ws://127.0.0.1:${addr.port}`,
      accessToken: 'host-caps-jwt',
    });
    await online;

    const acceptFramePromise = new Promise((resolve) => {
      const onFrame = (env) => {
        if (env.kind === 'link-accept' && env.dst === 'mobile-1') {
          relayEvents.off('frame', onFrame);
          resolve(env);
        }
      };
      relayEvents.on('frame', onFrame);
    });
    const acceptedEventPromise = once(events, 'inbound-accepted', { signal: AbortSignal.timeout(4_000) });
    relaySock.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        id: 'open-host-1',
        src: 'mobile-1',
        dst: 'host-daemon-caps-1',
        payload: { controllerName: 'iPhone', protocolVersion: PROTOCOL_VERSION, appVersion: '2.0.0', capabilities: [] },
      }),
    );
    const [acceptFrame, [acceptedLink]] = await Promise.all([acceptFramePromise, acceptedEventPromise]);
    assert.deepEqual(acceptFrame.payload.capabilities, [
      DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
      DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
    ]);
    assert.equal(acceptedLink.srcDeviceId, 'mobile-1');

    const pushFramePromise = new Promise((resolve) => {
      const onFrame = (env) => {
        if (env.kind === 'push' && env.dst === 'mobile-1') {
          relayEvents.off('frame', onFrame);
          resolve(env);
        }
      };
      relayEvents.on('frame', onFrame);
    });
    host.sendPush('mobile-1', 'sessions:changed', { stale: true }, {
      connectionEpoch: acceptedLink.connectionEpoch,
      linkGeneration: acceptedLink.linkGeneration + 5,
    });
    const ownerStamp = { dataOwnerId: 'account-user', ownerGeneration: 3 };
    host.sendPush('mobile-1', 'sessions:changed', { fresh: true }, {
      connectionEpoch: acceptedLink.connectionEpoch,
      linkGeneration: acceptedLink.linkGeneration,
    }, ownerStamp);
    const pushFrame = await pushFramePromise;
    assert.deepEqual(pushFrame.payload, { channel: 'sessions:changed', payload: { fresh: true }, ownerStamp });

    const closedEventPromise = once(events, 'inbound-closed', { signal: AbortSignal.timeout(4_000) });
    relaySock.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        kind: 'link-close',
        src: 'mobile-1',
        dst: 'host-daemon-caps-1',
        payload: { reason: 'user' },
      }),
    );
    const [closedEvent] = await closedEventPromise;
    assert.equal(closedEvent.srcDeviceId, 'mobile-1');
    assert.equal(closedEvent.linkGeneration, acceptedLink.linkGeneration);
  } finally {
    host?.dispose();
    edgeManager.dispose();
    await daemon.close();
    for (const sock of wss.clients) sock.terminate();
    await new Promise((resolve) => wss.close(resolve));
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('attachHostToRemoteDaemon returns null cleanly when no remote daemon is running', async () => {
  const emptyRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-rd-empty-'));
  try {
    const attached = await attachHostToRemoteDaemon({
      rootDir: emptyRoot,
      hostVersion: '2.0.0',
      onInvoke: async () => ({ ok: true }),
    });
    assert.equal(attached, null);
  } finally {
    await fs.rm(emptyRoot, { recursive: true, force: true });
  }
});

test('legacy welcome revokes the delegated relay before the next owner and on immediate logout disposal without claiming confirmation', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-legacy-'));
  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const daemon = new RemoteDaemonServer({
    rootDir, version: '0.1.0',
    adapter: { platform: 'linux', listDisplays: async () => [], canControl: async () => false },
  });
  daemon.attachEdgeManager(new RemoteDaemonEdgeManager({ daemon }));
  const send = daemon.sendToUpstream.bind(daemon);
  daemon.sendToUpstream = (message) => {
    if (message.type === 'welcome') {
      delete message.revokeScope;
      delete message.durableRevocation;
    }
    send(message);
  };
  const events = new EventEmitter();
  let host;
  try {
    await once(relay, 'listening');
    await daemon.start();
    host = await attachHostToRemoteDaemon({
      rootDir, hostVersion: '2.0.0', onInvoke: async () => null,
      onEdgeStateChanged: state => { if (state.connected) events.emit('online'); },
    });
    assert.ok(host);
    host.syncSettings({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] });
    const connect = async owner => {
      const connection = once(relay, 'connection', { signal: AbortSignal.timeout(4000) });
      host.syncEdgeConfig({
        mode: 'delegated-relay', deviceName: 'same-device',
        wsUrl: `ws://127.0.0.1:${relay.address().port}`, accessToken: owner,
      });
      const [socket] = await connection;
      const [raw] = await once(socket, 'message', { signal: AbortSignal.timeout(4000) });
      assert.equal(JSON.parse(raw).kind, 'hello');
      const online = once(events, 'online', { signal: AbortSignal.timeout(4000) });
      socket.send(JSON.stringify({
        v: PROTOCOL_VERSION, kind: 'hello-ack',
        payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: 'device', userId: owner, serverTime: Date.now() },
      }));
      await online;
      assert.equal(daemon.getStatus().deviceLinkConnected, true);
      return socket;
    };
    const a = await connect('owner-a');
    const closedA = once(a, 'close', { signal: AbortSignal.timeout(4000) });
    const unconfirmed = { status: 'failed', reason: 'unconfirmed' };
    assert.deepEqual(await host.client.revokeEdgeAndWait('account-switch', { receipt: true }), unconfirmed);
    const [b] = await Promise.all([connect('owner-b'), closedA]);
    const closedB = once(b, 'close', { signal: AbortSignal.timeout(4000) });
    const warnings = [];
    const retirement = createHostEdgeRetirement(rootDir, message => warnings.push(message));
    assert.deepEqual(await retirement.retire(host, 'logout'), unconfirmed);
    assert.deepEqual(warnings, ['Remote daemon revocation failed/unconfirmed']);
    await closedB;
    assert.equal(daemon.getStatus().deviceLinkConnected, false);
    assert.equal(daemon.getStatus().edgeAuthMode, null);
  } finally {
    host?.dispose();
    await daemon.close();
    for (const socket of relay.clients) socket.terminate();
    await new Promise(resolve => relay.close(resolve));
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('attachHostToRemoteDaemon attaches as host upstream, syncs/revokes edge config, and keeps remote desktop live across host upgrade', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-rd-live-'));
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => wss.once('listening', resolve));
  const addr = wss.address();
  assert.ok(addr && typeof addr !== 'string');
  wss.on('connection', (sock) => {
    sock.on('message', (raw) => {
      const env = JSON.parse(raw.toString('utf8'));
      if (env.kind === 'hello') {
        sock.send(
          JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'hello-ack',
            payload: {
              serverProtocolVersion: PROTOCOL_VERSION,
              deviceId: 'host-daemon-1',
              userId: 'user-dash',
              serverTime: Date.now(),
            },
          }),
        );
      }
    });
  });

  const daemon = new RemoteDaemonServer({
    rootDir: tmpRoot,
    version: '0.1.0',
    adapter: {
      platform: 'linux',
      listDisplays: async () => [{ id: 'cloud-1', name: 'Virtual Display', width: 1280, height: 720 }],
      canControl: async () => true,
    },
  });
  const edgeManager = new RemoteDaemonEdgeManager({ daemon });
  daemon.attachEdgeManager(edgeManager);
  let hostV1 = null;
  let hostV2 = null;
  let replacement = null;
  let reattached = null;
  const edgeEvents = new EventEmitter();
  let disconnectCount = 0;
  try {
    await daemon.start();

    hostV1 = await attachHostToRemoteDaemon({
      rootDir: tmpRoot,
      hostVersion: '2.0.0',
      onInvoke: async (_src, channel) => ({ host: '2.0.0', channel }),
      onEdgeStateChanged: (state) => {
        if (state.connected) edgeEvents.emit('connected', state);
      },
      onDisconnected: () => {
        disconnectCount += 1;
      },
    });
    assert.ok(hostV1, 'host v1 must attach to running daemon');
    assert.equal(hostV1.daemonVersion, '0.1.0');
    assert.equal(daemon.getStatus().upstream.kind, 'host');

    const edgeReady = once(edgeEvents, 'connected', { signal: AbortSignal.timeout(4_000) });
    hostV1.syncSettings({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] });
    hostV1.syncEdgeConfig({
      mode: 'delegated-relay',
      deviceName: 'Cloud-Host',
      wsUrl: `ws://127.0.0.1:${addr.port}`,
      accessToken: 'host-short-jwt',
      expiresAt: Date.now() + 60_000,
    });
    const [edge] = await edgeReady;
    assert.equal(daemon.getStatus().deviceLinkConnected, true);
    assert.equal(edge.mode, 'delegated-relay');

    const started = await daemon.routeInboundInvoke('viewer-1', REMOTE_DESKTOP_CHANNEL, [
      { op: 'start', displayId: 'cloud-1', control: true },
    ]);
    assert.ok(started.lease);

    const biz1 = await daemon.routeInboundInvoke('viewer-1', 'maker:list-active', []);
    assert.deepEqual(biz1, { host: '2.0.0', channel: 'maker:list-active' });

    hostV1.prepareForHostUpgrade('2.1.0');
    await new Promise((r) => setImmediate(r));
    hostV1.dispose();
    await new Promise((r) => setImmediate(r));

    const hb = await daemon.routeInboundInvoke('viewer-1', REMOTE_DESKTOP_CHANNEL, [
      { op: 'heartbeat', lease: started.lease },
    ]);
    assert.equal(hb.controlling, true);
    assert.equal(daemon.getStatus().deviceLinkConnected, true);

    hostV2 = await attachHostToRemoteDaemon({
      rootDir: tmpRoot,
      hostVersion: '2.1.0',
      onInvoke: async (_src, channel) => ({ host: '2.1.0', channel }),
      onDisconnected: (reason) => edgeEvents.emit('detached', reason),
    });
    assert.ok(hostV2, 'host v2 must reattach to same running daemon');
    const biz2 = await daemon.routeInboundInvoke('viewer-1', 'maker:list-active', []);
    assert.deepEqual(biz2, { host: '2.1.0', channel: 'maker:list-active' });

    assert.deepEqual(await hostV2.client.revokeEdgeAndWait('logout', { receipt: true }), { status: 'confirmed' });
    assert.equal(daemon.getStatus().deviceLinkConnected, false);
    assert.equal(daemon.remoteDesktop.hasActiveSession(), false);
    assert.equal(disconnectCount, 0);

    const detached = once(edgeEvents, 'detached', { signal: AbortSignal.timeout(4_000) });
    await daemon.close();
    assert.deepEqual(await detached, ['daemon-shutdown']);

    const attaching = attachHostToRemoteDaemon({
      rootDir: tmpRoot,
      hostVersion: '2.1.0',
      restart: { previousInstanceId: hostV2.instanceId, isCurrent: () => true },
      onInvoke: async (_src, channel) => ({ host: '2.1.0', channel }),
      onEdgeStateChanged: (state) => {
        if (state.connected) edgeEvents.emit('connected', state);
      },
    });
    replacement = new RemoteDaemonServer({
      rootDir: tmpRoot,
      version: '0.2.0',
      adapter: { platform: 'linux', listDisplays: async () => [], canControl: async () => false },
    });
    replacement.attachEdgeManager(new RemoteDaemonEdgeManager({ daemon: replacement }));
    await replacement.start();
    reattached = await attaching;
    assert.ok(reattached);
    assert.notEqual(reattached.instanceId, hostV2.instanceId);
    assert.equal(reattached.daemonVersion, '0.2.0');
    assert.equal(replacement.hasAuthorizationSettings(), false);
    const reconnected = once(edgeEvents, 'connected', { signal: AbortSignal.timeout(4_000) });
    reattached.syncSettings({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: ['revoked-while-away'] });
    reattached.syncEdgeConfig({
      mode: 'delegated-relay',
      deviceName: 'Cloud-Host',
      wsUrl: 'ws://127.0.0.1:' + addr.port,
      accessToken: 'host-restarted-short-jwt',
    });
    await reconnected;
    assert.deepEqual(replacement.getSettings().revokedControllers, ['revoked-while-away']);
    assert.equal(replacement.getStatus().deviceLinkConnected, true);
  } finally {
    reattached?.dispose();
    await replacement?.close();
    hostV1?.dispose();
    hostV2?.dispose();
    edgeManager.dispose();
    await daemon.close();
    for (const sock of wss.clients) sock.terminate();
    await new Promise((resolve) => wss.close(resolve));
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

async function revocationFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-rd-revoke-'));
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  const { port } = wss.address();
  const file = path.join(root, 'edge-store.json');
  const store = {
    clears: 0, failClear: 0,
    async read() { return JSON.parse(await fs.readFile(file, 'utf8').catch(() => 'null')); },
    async write(value) { await fs.writeFile(file, JSON.stringify(value)); },
    async clear() {
      store.clears += 1;
      if (store.failClear > 0) { store.failClear -= 1; throw new Error('disk unavailable'); }
      await fs.writeFile(file, 'null');
    },
  };
  const daemons = [];
  const hosts = [];
  t.after(async () => {
    for (const host of hosts) host?.dispose();
    for (const { daemon, manager } of daemons) { manager.dispose(); await daemon.close(); }
    for (const sock of wss.clients) sock.terminate();
    await new Promise((resolve) => wss.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  });
  return {
    root,
    store,
    async boot() {
      const daemon = new RemoteDaemonServer({
        rootDir: root, version: '1.0.0',
        adapter: { platform: 'linux', listDisplays: async () => [], canControl: async () => false },
        initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
      });
      const manager = new RemoteDaemonEdgeManager({ daemon, credentialStore: store });
      daemon.attachEdgeManager(manager);
      await daemon.start();
      daemons.push({ daemon, manager });
      return { daemon, manager, journal: path.join(daemon.store.paths.stateDir, 'edge-revocation.json') };
    },
    async attach(restart) {
      const host = await attachHostToRemoteDaemon({ rootDir: root, hostVersion: '2.1.0', restart, onInvoke: async () => null });
      assert.ok(host);
      hosts.push(host);
      return host;
    },
    relay: (credential) => ({
      mode: 'self-hosted-relay', deviceName: 'Cloud-Host', relayId: 'fixture', baseUrl: `http://127.0.0.1:${port}`,
      wsUrl: `ws://127.0.0.1:${port}`, credential, deviceId: 'cloud-host', ownerPublicKey: '',
    }),
  };
}

const absent = (file) => fs.stat(file).then(() => assert.fail(`${file} should not exist`), (error) => assert.equal(error.code, 'ENOENT'));

test('a durable welcome missing its scope never sends an unscoped revoke for logout or reconciliation', async t => {
  const f = await revocationFixture(t);
  const { daemon } = await f.boot();
  const send = daemon.sendToUpstream.bind(daemon);
  daemon.sendToUpstream = message => {
    if (message.type === 'welcome') delete message.revokeScope;
    send(message);
  };
  const { client } = await f.attach();
  const revoke = t.mock.method(client, 'revokeEdge');
  const unconfirmed = { status: 'failed', reason: 'unconfirmed' };
  assert.deepEqual(await client.reconcileEdgeRevocation('a'.repeat(64)), unconfirmed);
  assert.deepEqual(await client.revokeEdgeAndWait('logout', { receipt: true }), unconfirmed);
  assert.equal(revoke.mock.callCount(), 0);
});

test('Host logout revocation is confirmed only on the current connection, survives a lost reply, and is never confused with an upgrade', async (t) => {
  const f = await revocationFixture(t);
  const { manager, journal } = await f.boot();
  const before = await f.attach();
  await before.configureEdge(f.relay('account-a'));
  assert.ok(manager.edge);

  before.prepareForHostUpgrade('2.2.0');
  before.dispose();
  const upgraded = await f.attach();
  assert.ok(manager.edge, 'a same-account upgrade keeps the edge');
  assert.equal((await f.store.read()).credential, 'account-a');
  assert.equal(f.store.clears, 0);
  await absent(journal);

  const superseding = await f.attach();
  assert.deepEqual(await upgraded.client.revokeEdgeAndWait('logout', { receipt: true }),
    { status: 'failed', reason: 'disconnected' });
  assert.ok(manager.edge, 'a superseded Host connection cannot revoke the current edge');
  assert.equal(f.store.clears, 0);
  await absent(journal);

  const observer = await openDaemonApi(f.root);
  t.after(() => observer.close());
  let replay;
  const lost = t.mock.method(DaemonApiChannel.prototype, 'request');
  lost.mock.mockImplementationOnce(async (route, options) => {
    replay = () => observer.request(route, options);
    await replay();
    throw new Error('reply lost');
  });
  assert.deepEqual(await superseding.client.revokeEdgeAndWait('logout', { receipt: true }),
    { status: 'failed', reason: 'unconfirmed' });
  assert.equal(manager.edge, null);
  assert.equal(await f.store.read(), null);
  assert.deepEqual(await superseding.client.revokeEdgeAndWait('logout', { receipt: true }), { status: 'confirmed' });
  assert.equal(f.store.clears, 1, 'the retried logout reuses the committed cleanup');
  await absent(journal);

  superseding.dispose();
  const next = await f.attach();
  assert.equal(manager.edge, null, 'a reattaching Host does not resume the logged-out edge');
  await next.configureEdge(f.relay('account-b'));
  const successor = manager.edge;
  assert.ok(successor);
  assert.equal((await replay()).status, 409);
  assert.equal(manager.edge, successor, 'a late copy of the old logout cannot revoke the next account');
  assert.equal((await f.store.read()).credential, 'account-b');
  assert.equal(f.store.clears, 1);
});

test('a revocation whose cleanup failed is reconciled before a restarted daemon reuses the stored edge', async (t) => {
  const f = await revocationFixture(t);
  const first = await f.boot();
  const host = await f.attach();
  await host.configureEdge(f.relay('account-a'));
  f.store.failClear = 1;
  assert.deepEqual(await host.client.revokeEdgeAndWait('account-switch', { receipt: true }),
    { status: 'pending_reconcile', reason: 'cleanup_failed' });
  assert.equal(first.manager.edge, null);
  assert.equal((await f.store.read()).credential, 'account-a');
  const raw = await fs.readFile(first.journal, 'utf8');
  assert.equal(raw.includes('account-a'), false);
  assert.equal(JSON.parse(raw).pending, true);

  await first.daemon.close();
  const reattaching = f.attach({ previousInstanceId: host.instanceId, isCurrent: () => true });
  const reboot = await f.boot();
  const restarted = await reattaching;
  assert.equal(await reboot.manager.startFromEnvOrStore(), false);
  assert.equal(reboot.manager.edge, null);
  assert.equal(await f.store.read(), null);
  assert.equal(f.store.clears, 2);
  await absent(reboot.journal);

  await restarted.configureEdge(f.relay('account-b'));
  assert.ok(reboot.manager.edge, 'only a fresh authorization reconnects the edge');
  assert.equal((await f.store.read()).credential, 'account-b');
});
