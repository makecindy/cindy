import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { WebSocket, WebSocketServer } from 'ws';
import { AgentNetSocket } from '@cindy/agent-net';
import { createDelegation, createPrivateNetwork, generateIdentity, identityFromSeed, startAgentNetRelay } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { DeviceLinkClient, RoutedDeviceLinkClient, PROTOCOL_VERSION, SHARED_TASK_CAPABILITY, sharedTaskGuestPeer,
  sharedTaskHostPeer, type DeviceLinkClientOptions, type InvokePayload } from '@cindy/device-link';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { assertSharedTaskInvoke, captureSharedTaskPeer, refreshSharedTaskPeer, sharedTaskAccessFailure } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import * as subscriptions from '../../../desktop/src/main/device-link/subscriptions.js';
import { startHostSharedTasks, type SharedTaskResources } from '../assembly/shared-tasks-stage5.js';
import { createHostSharedTaskApi } from '../shared-tasks.js';
import { createSharedTaskScoped } from './shared-task-scoped.js';
import { createSharedTaskTransport } from './shared-task-transport.js';

const capabilities = [SHARED_TASK_CAPABILITY];
const hello = (deviceName: string) => ({ deviceName, platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false, capabilities });
const peer = sharedTaskHostPeer('joined', 'phone');
const visitor = sharedTaskGuestPeer('share', 'm', 'phone');

function serve(host: DeviceLinkClient) {
  const state = { id: 'remote', calls: 0, beforeReply: () => assert.equal(host.getStatus(), 'online') };
  host.onFrame(env => {
    if (!env.src || !env.id) return;
    if (env.kind === 'link-open') host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'test', capabilities });
    if (env.kind !== 'invoke') return;
    const payload = env.payload as InvokePayload;
    assert.equal(payload.channel, 'local-db:sessions:get');
    assert.deepEqual(payload.args, ['remote']);
    state.calls++;
    state.beforeReply();
    host.sendInvokeResult(env.src, env.id, { ok: true, result: { id: state.id, title: 'Task' } });
  });
  return state;
}

async function fixture(t: TestContext) {
  const profile = await realpath(await mkdtemp(path.join(os.tmpdir(), 'shared-scope-')));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const sockets = new Map<string, WebSocket>();
  server.on('connection', (socket, req) => {
    const id = req.headers.authorization!.slice(7);
    sockets.set(id, socket);
    socket.on('message', bytes => {
      const frame = JSON.parse(bytes.toString());
      if (frame.kind === 'hello') socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack',
        payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: id, userId: id, capabilities } }));
      else if (frame.kind === 'ping') socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      else if (frame.sharedTask) {
        const source = frame.sharedTask.target.role === 'host'
          ? { role: 'guest', memberId: id === 'phone' ? 'm' : 'visitor' } : { role: 'host' };
        sockets.get(frame.dst)?.send(JSON.stringify({ ...frame, src: id, sharedTask: { ...frame.sharedTask, source } }));
      }
    });
  });
  const options = (id: string): DeviceLinkClientOptions => ({
    getHello: () => hello(id), getToken: async () => id,
    getWsUrl: () => 'ws://127.0.0.1:' + address.port,
    createWebSocket: (url, headers) => new WebSocket(url, { headers }),
    timing: { requestTimeoutMs: 4000 },
  });
  const links = new RoutedDeviceLinkClient(options('desktop'));
  const remote = new DeviceLinkClient(options('phone'));
  const state = serve(remote);
  t.after(async () => {
    links.stop();
    remote.stop();
    for (const socket of sockets.values()) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true });
  });
  links.start();
  remote.start();
  await Promise.all([links.waitUntilOnline(5000), remote.waitUntilOnline(5000)]);
  const ports = { realm: 'global' as const, owner: 'alice', deviceId: 'desktop', links, routed: links, allowLegacy: () => true,
    getHello: options('desktop').getHello, assertCurrent() { assert.equal(links.getStatus(), 'online'); } };
  return { profile, ports, remote, state };
}

function rows() {
  const own = { sharedTaskId: 'share', sessionId: 'session', ownerAccountId: 'alice', hostDeviceId: 'desktop',
    status: 'active' as const, title: 'Task', revision: 1, memberLabels: [],
    guests: [{ memberId: 'm', accountId: 'bob', version: 2, deviceIds: ['phone'], displayName: 'Bob', joinedAt: 1 }] };
  const other = { ...own, sessionId: 'remote', sharedTaskId: 'joined', ownerAccountId: 'bob', hostDeviceId: 'phone',
    guests: [{ memberId: 'visitor', accountId: 'alice', version: 1, deviceIds: ['desktop'], displayName: 'Alice', joinedAt: 1 }] };
  return { own, other };
}

test('legacy joins use the original routed peer and discard changed or mismatched replies', async t => {
  const { ports, state } = await fixture(t);
  const check = ports.assertCurrent;
  const { other } = rows();
  const source = () => ({ tasks: { get: async () => other }, routeFor: () => undefined });
  const { scoped } = createSharedTaskScoped({ ...ports, source, allowLegacy: () => ports.allowLegacy() });
  for (const wrong of ['phone', visitor, sharedTaskHostPeer('other', 'phone'), sharedTaskHostPeer('joined', 'unknown')])
    await assert.rejects(scoped.open(wrong, null, check), /ACCESS_DENIED/);
  ports.allowLegacy = () => false;
  await assert.rejects(scoped.open(peer, null, check), /ACCESS_DENIED/);
  ports.allowLegacy = () => true;
  await scoped.open(peer, null, check);
  await assert.rejects(scoped.session(peer, 'elsewhere', check), /ACCESS_DENIED/);
  other.guests[0].version++;
  await assert.rejects(scoped.session(peer, 'remote', check), /ACCESS_DENIED/);
  other.guests[0].version--;
  assert.equal(state.calls, 0);
  assert.deepEqual(await scoped.session(peer, 'remote', check), { id: 'remote', title: 'Task' });
  state.id = 'wrong';
  await assert.rejects(scoped.session(peer, 'remote', check), /ACCESS_DENIED/);
  state.id = 'remote';
  state.beforeReply = () => { other.guests[0].version++; };
  await assert.rejects(scoped.session(peer, 'remote', check), /ACCESS_DENIED/);
  other.guests[0].version--;
  let current = true;
  state.beforeReply = () => { current = false; };
  await assert.rejects(scoped.session(peer, 'remote', () => { if (!current) throw Error('retired'); }), /retired/);
  scoped.close(peer);
  assert.equal(ports.links.isLinkReady(peer), false);
  assert.equal(ports.links.getStatus(), 'online');
  await ports.links.openLink(peer, { controllerName: 'desktop', appVersion: '1', capabilities, protocolVersion: 1 });
  await assert.rejects(scoped.open(peer, null, check), /ACCESS_DENIED/);
  assert.ok(ports.links.isLinkReady(peer));
});

test('a signed delegated peer over AgentNet is isolated from the legacy route and replacement pins', async t => {
  const { profile, ports } = await fixture(t);
  const host = generateIdentity('phone');
  const { bootstrap } = createPrivateNetwork('test', host);
  const relay = await startAgentNetRelay({ dataDir: path.join(profile, 'relay'), bootstrap });
  const { networkId, ownerCertificate, rootPublicKey } = bootstrap;
  const seed = randomBytes(32).toString('base64url');
  const guest = identityFromSeed(JSON.stringify(['cindy-agent-net/sharing-transport/2', rootPublicKey, 'shared-task', 'joined']), seed, 'desktop');
  const api = new AgentNetClient(relay.url, host, ownerCertificate, rootPublicKey);
  const module = await WebAssembly.compile(await readFile(new URL('../../../../packages/agent-net-core/prebuilt/core.wasm', import.meta.url)));
  const target = new DeviceLinkClient({
    getHello: () => hello('phone'), getWsUrl: () => 'ws://local.invalid', getToken: async () => 'agent-net-local-node',
    createWebSocket: () => AgentNetSocket.open({ client: api, userId: ownerCertificate.subject, module, scoped: true, udp: false, lanDiscovery: false }),
  });
  const state = serve(target);
  const check = ports.assertCurrent;
  const { other } = rows();
  const route = { seed, v: 2 as const, kind: 'shared-task' as const, guest: true as const, server: relay.url,
    hostDeviceId: 'phone', resourceId: 'joined', region: 'global' as const, networkId, rootPublicKey, memberId: 'visitor' };
  const scoped = createSharedTaskScoped({ ...ports, module, source: () => ({ routeFor: () => route, tasks: { get: async () => other } }) });
  try {
    const delegation = createDelegation(host, ownerCertificate, { kind: 'shared-task', resourceId: 'joined', guest,
      scope: { memberId: 'visitor', guestSubject: 'alice', memberVersion: 1 } });
    await api.request('POST', '/grants', { delegation });
    const client = new AgentNetClient(relay.url, guest, ownerCertificate, rootPublicKey, delegation);
    target.start();
    await target.waitUntilOnline(5000);
    await assert.rejects(scoped.scoped.open(peer, null, check), /ACCESS_DENIED/);
    other.guests[0].version++;
    await assert.rejects(scoped.scoped.open(peer, client, check), /ACCESS_DENIED/);
    other.guests[0].version--;
    route.seed = randomBytes(32).toString('base64url');
    await assert.rejects(scoped.scoped.open(peer, client, check), /ACCESS_DENIED/);
    route.seed = seed;
    route.memberId = 'another';
    await assert.rejects(scoped.scoped.open(peer, client, check), /ACCESS_DENIED/);
    route.memberId = 'visitor';
    await scoped.scoped.open(peer, client, check);
    assert.notEqual(ports.links.connectionFor(peer), ports.links.crossAccountConnection());
    assert.equal((await scoped.scoped.session(peer, 'remote', check))?.id, 'remote');
    assert.equal(state.calls, 1);
    const another = sharedTaskHostPeer('another', 'phone');
    const release = ports.links.registerScopedConnection({ kind: 'shared-task', resourceId: 'another' }, 'blocked');
    const pinned = ports.links.connectionFor(another);
    assert.notEqual(pinned, ports.links);
    const unregister = ports.links.registerScopedConnection({ kind: 'shared-task', resourceId: 'joined' }, 'primary');
    scoped.scoped.close(peer);
    assert.equal(ports.links.connectionFor(peer), ports.links);
    assert.equal(ports.links.connectionFor(another), pinned);
    release();
    unregister();
  } finally {
    scoped.dispose();
    target.stop();
    await relay.close();
  }
});

test('real assembly authorizes the original member, invalidates queued work and cleans only that controller', async t => {
  const { ports, remote, profile } = await fixture(t);
  const { links, owner, deviceId, assertCurrent } = ports;
  const db = new Database(path.join(profile, 'member.sqlite'));
  db.exec(`CREATE TABLE shared_task_events (id INTEGER PRIMARY KEY, shared_task_id TEXT, session_id TEXT, revision INTEGER,
    kind TEXT, terminal INTEGER, snapshot TEXT, recorded_at INTEGER, UNIQUE(shared_task_id,kind,revision));
    CREATE TABLE orca_teams (id TEXT PRIMARY KEY,status TEXT);
    CREATE TABLE orca_workers (session_id TEXT,team_id TEXT,execution_device_id TEXT,remote_stop_confirmed_at INTEGER);
    CREATE TABLE sessions (id TEXT PRIMARY KEY,title TEXT,status TEXT,source TEXT,archived_at INTEGER,
      side_chat_close_pending INTEGER,snoozed_until INTEGER,snoozed_at INTEGER,updated_at INTEGER,
      working_dir TEXT,workspace_kind TEXT,remote_host_id TEXT);
    INSERT INTO sessions (id,title,status,source) VALUES ('session','Task','active',NULL);`);
  const { own, other } = rows();
  const credentials = { encrypt(): never { throw Error('legacy'); }, decrypt(): never { throw Error('legacy'); } };
  const network: SharedTaskResources['network'] = {
    realm: 'global', app: 'cindy', serverRoot: 'https://test.invalid', service: () => null, member: () => null,
    displayName: () => owner, allowLegacy: ports.allowLegacy, encryptedActive: () => false,
    async identityCard() { throw Error('legacy'); }, createWebSocket() { throw Error('legacy'); }, fetch,
    async legacyRequest(url, options) {
      assert.ok(options.isCurrent());
      if (url.endsWith('/shared-tasks')) return { sharedTasks: [own, other] };
      if (url.endsWith('/share')) return own;
      if (url.endsWith('/joined')) return other;
      throw Error(url);
    },
  };
  const neighbor = sharedTaskGuestPeer('share', 'another', 'tablet');
  const active = new Set<string>(), results = new Set<string>();
  let runtime: Awaited<ReturnType<typeof startHostSharedTasks>> | undefined;
  const bridge = createSharedTaskTransport({ ...ports, runtime: () => runtime, networkId: () => 'net',
    source: () => createHostSharedTaskApi(profile, owner, deviceId, credentials, network, assertCurrent),
    dispatch: {
      captureInboundController: id => () => active.has(id),
      purgeRevokedController(id) { active.delete(id); subscriptions.forgetKnownController(id); },
      forgetControllerInvokeState(id) { results.delete(id); },
    },
  });
  const doc = { owner, kind: 'document' as const, assertCurrent };
  try {
    runtime = await startHostSharedTasks({
      owner, deviceId, profile, credentials, network, assertOwner: assertCurrent, admission: { profile, assertCurrent },
      db: createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) }),
      settings: createDeviceLinkSettingsStore({ getUserDataDir: () => profile, preserveUnreadable: true,
        withAvailabilityPolicyMutation: async (_scope, run) => run() }),
      async connect(ensure) {
        ensure(owner, deviceId, network.realm);
        return { owner, realm: network.realm, generation: () => links.getConnectionEpoch(), deviceId: () => links.getSelfDeviceId(),
          hasCapability: name => links.hasServerCapability(name), scoped: bridge.scoped, close: async () => bridge.dispose() };
      },
      revoke: bridge.revoke, changed: assertCurrent, queue: () => undefined, interaction: () => undefined,
      refreshFailed(error) { throw error; },
    });
    const joined = await bridge.openJoined(doc, 'joined');
    assert.equal(joined.peer, peer);
    assert.equal(joined.session.id, 'remote');
    await assert.rejects(bridge.openJoined(doc, 'joined'));
    assert.ok(links.isLinkReady(peer));
    joined.close();
    const replacement = await bridge.openJoined(doc, 'joined');
    joined.close();
    assert.equal((await bridge.scoped.session(peer, 'remote', assertCurrent))?.id, 'remote');
    assert.ok(links.isLinkReady(peer));
    await assert.rejects(bridge.openJoined({ ...doc, owner: 'bob' }, 'joined'));
    const identity = generateIdentity('phone');
    const request = { id: 'request', networkId: 'net', kind: 'shared-task' as const, resourceId: 'share',
      hostDeviceId: deviceId, guestDeviceId: 'phone', guestSigningKey: identity.signingKey, guestTransportKey: identity.transportKey,
      requestedAt: Date.now(), expiresAt: Date.now() + 60_000, scope: { guestSubject: 'bob', memberId: 'm', memberVersion: 2 } };
    assert.ok(await bridge.authorizeTransport(request));
    for (const changes of [{ networkId: 'other' }, { guestDeviceId: 'tablet' }, { hostDeviceId: 'other' },
      { scope: { ...request.scope, memberVersion: 3 } }, { scope: { ...request.scope, guestSubject: owner } }])
      assert.equal(await bridge.authorizeTransport({ ...request, ...changes }), false);
    const pending = bridge.authorizeTransport(request);
    bridge.revoke('share', 'm');
    assert.equal(await pending, false);
    links.onFrame(async env => {
      if (env.kind === 'invoke' && env.src === visitor && env.id) {
        const capture = captureSharedTaskPeer(visitor);
        assert.ok(capture);
        const payload = env.payload as InvokePayload;
        try {
          assertSharedTaskInvoke(capture, payload);
          const row = db.prepare('SELECT id FROM sessions WHERE id = ?').get(payload.args[0]);
          assertSharedTaskInvoke(capture, payload, undefined, 'result');
          links.sendInvokeResult(visitor, env.id, { ok: true, result: row });
        } catch {
          links.sendInvokeResult(visitor, env.id, sharedTaskAccessFailure(visitor, capture));
        }
        return;
      }
      if (env.kind !== 'link-open' || env.src !== visitor || !env.id) return;
      await refreshSharedTaskPeer(visitor);
      assert.ok(captureSharedTaskPeer(visitor));
      links.sendLinkAccept(visitor, env.id, { allowlistHash: 'test', appVersion: '1', capabilities });
      active.add(visitor);
    });
    await remote.openLink(sharedTaskHostPeer('share', deviceId), { controllerName: 'phone', appVersion: '1', capabilities, protocolVersion: 1 });
    const read = (id: string) => remote.invoke(sharedTaskHostPeer('share', deviceId), { channel: 'local-db:sessions:get', args: [id] });
    assert.deepEqual(await read('session'), { ok: true, result: { id: 'session' } });
    assert.deepEqual(await read('remote'), sharedTaskAccessFailure(visitor, captureSharedTaskPeer(visitor)));
    for (const id of [visitor, neighbor]) {
      subscriptions.subscribe(id, ['session:session']);
      results.add(id);
    }
    const settings = (guestDelegation: boolean) => runtime!['shared-task:account'](doc, { action: 'settings', guestDelegation });
    await settings(true);
    const first = bridge.captureGuestDelegation(visitor);
    first();
    await settings(false);
    await settings(true);
    assert.throws(first);
    assert.throws(() => bridge.captureGuestDelegation(neighbor));
    const released: string[] = [];
    links.onInboundPeerReleased(id => released.push(id));
    const queued = bridge.captureGuestDelegation(visitor);
    active.delete(visitor);
    assert.throws(queued);
    active.add(visitor);
    bridge.revoke('share', 'm');
    assert.deepEqual(released, [visitor]);
    assert.deepEqual([...results], [neighbor]);
    assert.deepEqual([...active], []);
    assert.deepEqual(subscriptions.getKnownControllerIds(), [neighbor]);
    active.add(visitor);
    assert.throws(queued);
    assert.ok(links.isLinkReady(peer));
    replacement.close();
    assert.equal(links.isLinkReady(peer), false);
  } finally {
    subscriptions.forgetKnownController(visitor);
    subscriptions.forgetKnownController(neighbor);
    await runtime?.stop();
    db.close();
  }
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
    assert.ok(slow.first.some((ms: number) => ms > 0));
    t.diagnostic('slow fs seed=' + slow.seed + ' max observed ms=' + Math.max(...slow.first));
  }
});
