import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { AgentNetSessionLinks, SessionPeer, agentNetSessionLane, type SessionLane, type SessionRequest } from '@cindy/agent-net';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, DeviceLinkClient, LINK_OPEN_LOST, PROTOCOL_VERSION,
  type DeviceView, type Envelope, type InvokePayload,
} from '@cindy/device-link';
import WebSocket from 'ws';

import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostScheduleAgentLocation } from './scheduler-agent-location.js';
import { createHostWorktreeLifecycle } from './worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';
import { hostOutbound } from '../outbound.mjs';
import {
  createHostServerApi, requestAccountDeviceDirectory, type AccountDeviceDirectory, type DeviceDirectoryReadGuard,
} from '../server-api.js';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';

const owner = 'synthetic-catalog-owner';
const target = 'desk';
const fixtureModel = { id: 'desk-model' };
const catalog = { providers: [{
  id: 'same-name-provider', name: 'Desk catalog', agents: ['codex'], connected: true,
  models: { codex: [fixtureModel] }, remoteInvocationEnabled: true,
}] };

function device(deviceId: string): DeviceView {
  return {
    deviceId, name: deviceId, platform: 'darwin', appVersion: 'fixture',
    lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, isSelf: false,
  };
}

function fingerprint(dir: string) {
  const hash = createHash('sha256');
  const visit = (root: string) => {
    for (const child of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(root, child.name);
      hash.update(path.relative(dir, absolute));
      if (child.isDirectory()) visit(absolute);
      else hash.update(fs.readFileSync(absolute));
    }
  };
  visit(dir);
  return hash.digest('hex');
}

function gate() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return { entered: entered.promise, release: release.resolve, async wait() { entered.resolve(); await release.promise; } };
}

function startRequest() {
  const abort = new AbortController();
  let authorized = true;
  return {
    abort,
    revoke: () => { authorized = false; },
    scope: { signal: abort.signal, isCurrent: () => authorized },
    guard: { signal: abort.signal, assertCurrent: () => { if (!authorized) throw new Error('Test authorization revoked'); } },
  };
}

async function fixture(t: TestContext) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-same-account-read-'));
  configureHostOwner({ userDataDir: profile, ownerId: owner });
  commitVolatileAppSession('cloud', owner, true);
  let hold = false;
  let holdGeneration = 0;
  let authWrites = 0;
  let reads = 0;
  let directory: AccountDeviceDirectory = { devices: [device('host'), device('mini'), device(target)] };
  let respond = async (res: ServerResponse) => res.end(JSON.stringify(directory));
  const http = createServer((req, res) => {
    reads++;
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/api/device-link/devices');
    res.setHeader('content-type', 'application/json');
    void respond(res);
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const request = createHostServerApi({
    token: () => 'synthetic-access', locale: () => 'en',
    refresh: async () => { authWrites++; return false; },
    invalidate: async () => { authWrites++; },
  });
  const frames: Envelope[] = [];
  const opens: Envelope[] = [];
  const invocations: Envelope[] = [];
  const readyHost = Promise.withResolvers<void>();
  const relay = await startClassicDeviceLinkRelay({
    devices: ['host', target, 'mini'],
    dropFrame(peer: string, frame: Envelope) {
      if (peer === 'host' && frame.dst) frames.push(frame);
      return false;
    },
  } as never);
  const peer = new DeviceLinkClient({
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-desk',
    getHello: () => ({ deviceName: target, platform: 'darwin', appVersion: 'fixture', remoteControlEnabled: true, busy: false }),
    createWebSocket: (url, headers) => new WebSocket(url, { headers }) as never,
  });
  let onOpen = (_frame: Envelope) => {};
  let onInvoke = (_frame: Envelope) => {};
  function accept(frame: Envelope) {
    peer.sendLinkAccept('host', frame.id!, {
      appVersion: 'fixture', allowlistHash: 'fixture', capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
    });
  }
  function finish(frame: Envelope) {
    peer.sendInvokeResult('host', frame.id!, { ok: true, result: catalog });
  }
  peer.onFrame(frame => {
    if (frame.kind === 'link-open') { opens.push(frame); onOpen(frame); }
    if (frame.kind === 'invoke') { invocations.push(frame); onInvoke(frame); }
  });
  onOpen = accept;
  onInvoke = finish;
  const noWrite = () => { assert.fail('An outbound read attempted a write'); };
  const host = createHostDeviceLink({
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'fixture',
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-host', canRegister: () => true,
    profileHold: () => hold ? 'Synthetic profile hold' : null, profileHoldGeneration: () => holdGeneration,
    listAccountDeviceViews: (guard?: DeviceDirectoryReadGuard) => guard
      ? requestAccountDeviceDirectory(request, 'http://127.0.0.1:' + (http.address() as AddressInfo).port, guard)
      : Promise.resolve({ devices: [] }),
    deviceDirectory: async () => ['host', target, 'mini'],
    invoke: async () => ({ status: 404, body: {} }), subscribe: () => () => {},
    disableShareAvailability: noWrite,
    send: noWrite, preparePiSkillRuntime: noWrite, createRuntimeSession: noWrite, publish: noWrite,
    closeRuntimeSession: noWrite, atContext: noWrite, abortRuntimeSession: noWrite, onProjectTaskStatus: noWrite, assertRemoteInputControlBoundary: noWrite, setExtraDirs: noWrite,
    piSubagent: { control: noWrite, stopDetachedTask: noWrite, getLiveSession: () => undefined },
    isBusyForProjectArchive: () => false, sessionInTurn: () => false, hasPendingInteraction: () => false,
    isSessionClaimed: async () => false,
  });
  t.after(async () => {
    peer.stop();
    await host.stop();
    await relay.close();
    http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve()));
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const hostSocket = Promise.withResolvers<DeviceLinkClient>();
  const start = DeviceLinkClient.prototype.start;
  t.mock.method(DeviceLinkClient.prototype, 'start', function (this: DeviceLinkClient) {
    if (this !== peer) {
      this.onStatusChange(status => { if (status === 'online') readyHost.resolve(); });
      hostSocket.resolve(this);
    }
    return start.call(this);
  });
  const readyPeer = Promise.withResolvers<void>();
  peer.onStatusChange(status => { if (status === 'online') readyPeer.resolve(); });
  peer.start();
  await host.setEnabled(true);
  await Promise.all([readyPeer.promise, readyHost.promise]);

  const location = createHostScheduleAgentLocation(() => host);
  const socket = await hostSocket.promise;
  function sendRelay(kind: Envelope['kind'], payload: unknown, id?: string, src?: string) {
    relay.sockets.get('host').send(JSON.stringify({ v: PROTOCOL_VERSION, kind, payload, id, src }));
  }
  async function drainWire() {
    const crossed = Promise.withResolvers<void>();
    const off = socket.onPresenceChanged(snapshot => {
      if (snapshot.deviceId === 'drain-barrier') crossed.resolve();
    });
    sendRelay('presence-changed', { deviceId: 'drain-barrier', online: false });
    try { await crossed.promise; } finally { off(); }
    const connection = relay.sockets.get('host');
    const drained = once(connection, 'pong');
    connection.ping();
    await drained;
  }
  async function drain() {
    await host.drainGuardedDeviceReads();
    await drainWire();
  }
  function assertReadsOnly(before: string) {
    assert.equal(authWrites, 0);
    assert.equal(fingerprint(profile), before);
    assert.ok(invocations.every(frame => (frame.payload as InvokePayload).channel === 'maker:provider:list'));
  }
  return {
    host, profile, location, socket, frames, opens, invocations, accept, finish, sendRelay, drainWire, drain, assertReadsOnly,
    requestDirectory: (guard: DeviceDirectoryReadGuard) =>
      requestAccountDeviceDirectory(request, 'http://127.0.0.1:' + (http.address() as AddressInfo).port, guard),
    countGets: () => reads,
    setHold(value: boolean) { hold = value; holdGeneration++; },
    ownerBoundary() { commitVolatileAppSession('cloud', 'synthetic-next-owner', true); },
    directory(value: AccountDeviceDirectory) { directory = value; },
    respond(handler: (res: ServerResponse) => Promise<ServerResponse>) { respond = handler; },
    onOpen(handler: (frame: Envelope) => void) { onOpen = handler; },
    onInvoke(handler: (frame: Envelope) => void) { onInvoke = handler; },
  };
}

test('the Device Link directory GET rechecks hold at the outbound fetch boundary', { timeout: 5_000 }, async t => {
  const f = await fixture(t);
  const before = fingerprint(f.profile);
  const fetchEntered = gate();
  const original = hostOutbound.outboundFetch;
  t.mock.method(hostOutbound, 'outboundFetch', async (...args: Parameters<typeof original>) => {
    await fetchEntered.wait();
    return original(...args);
  });
  const result = assert.rejects(f.location.readGuardedProviderCatalog(target, startRequest().scope));
  await fetchEntered.entered;
  f.setHold(true);
  fetchEntered.release();
  await result;
  await f.drain();
  assert.equal(f.countGets(), 0);
  assert.equal(f.frames.length, 0);
  f.assertReadsOnly(before);
});

for (const code of ['UNAUTHORIZED', 'ACCOUNT_UNAVAILABLE']) {
  test('a directory 401 during hold does not refresh or invalidate: ' + code, { timeout: 5_000 }, async t => {
    const f = await fixture(t);
    const before = fingerprint(f.profile);
    const reply = gate();
    f.respond(async res => {
      await reply.wait();
      res.statusCode = 401;
      return res.end(JSON.stringify({ error: { code } }));
    });
    const rejected = assert.rejects(f.location.readGuardedProviderCatalog(target, startRequest().scope));
    await reply.entered;
    f.setHold(true);
    reply.release();
    await rejected;
    await f.drain();
    assert.equal(f.countGets(), 1);
    assert.equal(f.frames.length, 0);
    f.assertReadsOnly(before);
  });
}

test('the directory read discards a successful response after the request is revoked', { timeout: 5_000 }, async t => {
  const f = await fixture(t);
  const before = fingerprint(f.profile);
  const reply = gate();
  f.respond(async res => {
    await reply.wait();
    return res.end(JSON.stringify({ devices: [device(target)] }));
  });
  const request = startRequest();
  const rejected = assert.rejects(f.requestDirectory(request.guard), /Test authorization revoked/);
  await reply.entered;
  request.revoke();
  reply.release();
  await rejected;
  await f.drain();
  assert.equal(f.countGets(), 1);
  assert.equal(f.frames.length, 0);
  f.assertReadsOnly(before);
});

test('an unguarded Host device directory only returns account authority for a complete current account response', { timeout: 5_000 }, async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-account-directory-'));
  configureHostOwner({ userDataDir: profile, ownerId: owner });
  commitVolatileAppSession('cloud', owner, true);
  let directory: AccountDeviceDirectory = { devices: [{ ...device(target), online: false }] };
  let canRegister = true;
  let reads = 0;
  let barrier: ReturnType<typeof gate> | undefined;
  const http = createServer(async (req, res) => {
    reads++;
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/api/device-link/devices');
    await barrier?.wait();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(directory));
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const request = createHostServerApi({
    token: () => 'synthetic-access', locale: () => 'en',
    refresh: async () => { assert.fail('Unexpected auth refresh'); },
    invalidate: async () => { assert.fail('Unexpected auth invalidation'); },
  });
  const noWrite = () => { assert.fail('An outbound read attempted a write'); };
  const host = createHostDeviceLink({
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'fixture',
    getWsUrl: () => assert.fail('Unexpected socket connection'), getToken: async () => 'synthetic-host', canRegister: () => canRegister,
    profileHold: () => null,
    listAccountDeviceViews: guard => requestAccountDeviceDirectory(request, 'http://127.0.0.1:' + (http.address() as AddressInfo).port, guard),
    deviceDirectory: async () => [],
    invoke: async () => ({ status: 404, body: {} }), subscribe: () => () => {},
    disableShareAvailability: noWrite,
    send: noWrite, preparePiSkillRuntime: noWrite, createRuntimeSession: noWrite, publish: noWrite,
    closeRuntimeSession: noWrite, atContext: () => assert.fail('Unexpected @ context request'), abortRuntimeSession: noWrite, onProjectTaskStatus: noWrite, assertRemoteInputControlBoundary: noWrite, setExtraDirs: noWrite,
    piSubagent: { control: noWrite, stopDetachedTask: noWrite, getLiveSession: () => undefined },
    isBusyForProjectArchive: () => false, sessionInTurn: () => false, hasPendingInteraction: () => false,
    isSessionClaimed: async () => false,
  });
  t.after(async () => {
    barrier?.release();
    await host.stop();
    http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve()));
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const offline = await host.listAccountDevices();
  assert.equal(offline.accountDirectory, true);
  assert.deepEqual(offline.devices.map(({ deviceId, online }) => ({ deviceId, online })), [{ deviceId: target, online: false }]);
  directory = { devices: [] };
  assert.deepEqual(await host.listAccountDevices(), { devices: [], accountDirectory: true });
  for (const incomplete of [{ devices: [], partial: true }, {}]) {
    directory = incomplete;
    await assert.rejects(host.listAccountDevices(), /Device directory is incomplete/);
  }
  for (const nonAccount of [{ devices: [], encryptedOnly: true }, { devices: [], accountDirectory: false }]) {
    directory = nonAccount;
    assert.deepEqual(await host.listAccountDevices(), { devices: [] });
  }
  directory = { devices: [] };
  barrier = gate();
  const registrationLost = host.listAccountDevices();
  await barrier.entered;
  canRegister = false;
  barrier.release();
  assert.deepEqual(await registrationLost, { devices: [] });
  canRegister = true;
  barrier = gate();
  const accountChanged = assert.rejects(host.listAccountDevices());
  await barrier.entered;
  commitVolatileAppSession('cloud', 'synthetic-next-owner', true);
  barrier.release();
  await accountChanged;
  assert.equal(reads, 8);
});

test('a guarded catalog uses the selected device and does not query Harness status', { timeout: 5_000 }, async t => {
  const f = await fixture(t);
  const before = fingerprint(f.profile);
  for (const directory of [
    { devices: [device('host'), device('mini')] },
    { devices: [device(target)], partial: true },
    { devices: [device(target)], encryptedOnly: true },
    { devices: [device(target)], accountDirectory: false },
  ]) {
    f.directory(directory);
    await assert.rejects(f.location.readGuardedProviderCatalog(target, startRequest().scope));
  }
  assert.equal(f.frames.length, 0);
  f.directory({ devices: [device('host'), device('mini'), device(target)] });
  const results = await f.location.readGuardedProviderCatalog(target, startRequest().scope);
  assert.deepEqual(results.map(view => [view.id, view.name, view.models.codex?.[0]?.id]),
    [['same-name-provider', 'Desk catalog', 'desk-model']]);
  await f.drain();
  assert.equal(f.opens.length, 1);
  assert.equal(f.invocations.length, 1);
  assert.ok(f.frames.every(frame => frame.dst === target));
  f.assertReadsOnly(before);
});

test('the last cold-link waiter revokes before the SDK sends the first frame', { timeout: 5_000 }, async t => {
  const f = await fixture(t);
  const before = fingerprint(f.profile);
  const open = gate();
  const original = DeviceLinkClient.prototype.openLink;
  t.mock.method(DeviceLinkClient.prototype, 'openLink', async function (this: DeviceLinkClient, ...args: Parameters<typeof original>) {
    await open.wait();
    return original.apply(this, args);
  });
  const request = startRequest();
  const rejected = assert.rejects(f.location.readGuardedProviderCatalog(target, request.scope));
  await open.entered;
  request.revoke();
  open.release();
  await rejected;
  await f.drain();
  assert.equal(f.frames.length, 0);
  f.assertReadsOnly(before);
});

test('SDK resends a lost cold link only while one of its waiters is current', { timeout: 5_000 }, async t => {
  const f = await fixture(t);
  const before = fingerprint(f.profile);
  const firstOpen = Promise.withResolvers<Envelope>();
  const retry = Promise.withResolvers<Envelope>();
  let count = 0;
  f.onOpen(frame => { (++count === 1 ? firstOpen : retry).resolve(frame); });
  const first = startRequest();
  const second = startRequest();
  const together = gate();
  const original = f.host.invokeGuardedProviderCatalog;
  let invokerCalls = 0;
  t.mock.method(f.host, 'invokeGuardedProviderCatalog', async (...args: Parameters<typeof original>) => {
    const result = original(...args);
    if (++invokerCalls === 2) void together.wait();
    return result;
  });
  const stale = assert.rejects(f.location.readGuardedProviderCatalog(target, first.scope));
  const active = assert.rejects(f.location.readGuardedProviderCatalog(target, second.scope));
  const initial = await firstOpen.promise;
  await together.entered;
  together.release();
  first.abort.abort();
  await stale;
  const lost = () => f.sendRelay('relay-error', { code: LINK_OPEN_LOST, message: 'Synthetic lost link', dst: target }, initial.id);
  lost();
  const repeated = await retry.promise;
  assert.equal(repeated.id, initial.id);
  second.revoke();
  const frames = f.frames.length;
  f.accept(repeated);
  await active;
  await f.drain();
  assert.equal(f.frames.length, frames, 'no confirmation or catalog frame for a revoked link');
  assert.equal(f.opens.length, 2);
  assert.deepEqual(f.invocations, []);
  f.assertReadsOnly(before);
});

test('a lost-link signal after revocation sends zero queued opens', { timeout: 5_000 }, async t => {
  const f = await fixture(t);
  const before = fingerprint(f.profile);
  const published = Promise.withResolvers<Envelope>();
  f.onOpen(published.resolve);
  const request = startRequest();
  const stale = assert.rejects(f.location.readGuardedProviderCatalog(target, request.scope));
  const frame = await published.promise;
  request.revoke();
  f.sendRelay('relay-error', { code: LINK_OPEN_LOST, message: 'Synthetic lost link', dst: target }, frame.id);
  await f.drainWire();
  f.sendRelay('link-accept', { capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1], appVersion: 'fixture',
    allowlistHash: 'fixture' }, frame.id, target);
  await stale;
  await f.drain();
  assert.equal(f.opens.length, 1);
  assert.deepEqual(f.invocations, []);
  f.assertReadsOnly(before);
});

test('catalog dispatch consumes the scheduler preSend option inside the SDK', { timeout: 5_000 }, async t => {
  const f = await fixture(t);
  const before = fingerprint(f.profile);
  const invoke = gate();
  const original = DeviceLinkClient.prototype.invoke;
  t.mock.method(DeviceLinkClient.prototype, 'invoke', async function (this: DeviceLinkClient, ...args: Parameters<typeof original>) {
    await invoke.wait();
    return original.apply(this, args);
  });
  const request = startRequest();
  const rejected = assert.rejects(f.location.readGuardedProviderCatalog(target, request.scope));
  await invoke.entered;
  await f.drainWire();
  const frames = f.frames.length;
  request.revoke();
  invoke.release();
  await rejected;
  await f.drain();
  assert.deepEqual(f.invocations, []);
  assert.equal(f.frames.length, frames);
  f.assertReadsOnly(before);
});

test('a Host reply is discarded when authorization expires before catalog consumption', { timeout: 5_000 }, async t => {
  const f = await fixture(t);
  const before = fingerprint(f.profile);
  const reply = Promise.withResolvers<Envelope>();
  f.onInvoke(reply.resolve);
  const request = startRequest();
  const result = assert.rejects(f.host.invokeGuardedProviderCatalog(target, [], request.guard), /Test authorization revoked/);
  const frame = await reply.promise;
  request.revoke();
  f.finish(frame);
  await result;
  await f.drain();
  assert.equal(f.invocations.length, 1);
  f.assertReadsOnly(before);
});

test('a new owner cannot consume an in-flight catalog and corrupt overrides are never repaired by the read', { timeout: 5_000 }, async t => {
  const f = await fixture(t);
  const root = ownerScopedPath();
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'model-disable-prefs.json'), '{"disabledModels":');
  const before = fingerprint(f.profile);
  await assert.rejects(f.location.readGuardedProviderCatalog(target, startRequest().scope), /Model access settings/);
  f.assertReadsOnly(before);
  const read = Promise.withResolvers<Envelope>();
  f.onInvoke(read.resolve);
  const result = assert.rejects(f.location.readGuardedProviderCatalog(target, startRequest().scope), /account changed/i);
  const frame = await read.promise;
  f.ownerBoundary();
  f.finish(frame);
  await result;
  await f.drain();
  assert.equal(f.invocations.length, 2);
  assert.equal(f.opens.length, 1);
  f.assertReadsOnly(before);
});

for (const [boundary, coalesced] of [
  ['revocation', false], ['hold round trip', false], ['owner switch', false], ['current request', false],
  ['revocation', true], ['current request', true],
] as const) {
  test('AgentNet resume-only catalog after ' + boundary + (coalesced ? ' (coalesced)' : ''), { timeout: 5_000 }, async t => {
    const f = await fixture(t);
    const before = fingerprint(f.profile);
    const firstRequest = Promise.withResolvers<void>();
    const reopening = gate();
    const requests: SessionRequest[] = [];
    let caller: SessionPeer | null = null;
    let callerWrites = 0;
    const links = new AgentNetSessionLinks({
      session: peer => peer === target ? caller : null,
      connectionEpoch: () => 1,
      selfDeviceId: () => 'host',
      log: { debug() {}, info() {}, warn() {}, error() {} },
    });
    t.after(() => links.stop());
    function connect(replacement: boolean) {
      type Receive = (lane: SessionLane, data: Uint8Array) => void;
      const receive: Partial<Record<'caller' | 'target', Receive>> = {};
      const wire = (side: 'caller' | 'target') => ({
        bufferedAmount: 0,
        onData(handler: Receive) { receive[side] = handler; },
        write(lane: SessionLane, bytes: Uint8Array) {
          if (side === 'caller') callerWrites++;
          const data = bytes.slice();
          queueMicrotask(() => receive[side === 'caller' ? 'target' : 'caller']?.(lane, data));
        },
      });
      const remote = new SessionPeer({
        wire: wire('target'), laneFor: agentNetSessionLane,
        async onOpen(id) {
          if (replacement) await reopening.wait();
          remote.accept(id, { appVersion: 'fixture', allowlistHash: 'fixture',
            capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
            agentNetResumeOnly: true, agentNetInvokeEpoch: 'stable-peer-epoch' });
        },
        onRequest(request) {
          requests.push(request);
          if (!replacement) firstRequest.resolve();
          else remote.respond(request.id, { ok: true, result: { ok: true, result: catalog } });
        },
      });
      const local = new SessionPeer({ wire: wire('caller'), laneFor: agentNetSessionLane, ...links.handlers(target) });
      caller = local;
      const dispose = () => {
        local.dispose('SESSION_REPLACED');
        remote.dispose('SESSION_REPLACED');
      };
      t.after(dispose);
      return dispose;
    }
    const disconnect = connect(false);
    t.mock.method(f.socket, 'openLink', links.openLink.bind(links));
    t.mock.method(f.socket, 'invoke', (...[peer, payload, timeout, options]: Parameters<DeviceLinkClient['invoke']>) =>
      links.invoke(peer, payload, timeout, coalesced ? {
        ...options, noResultCache: false,
        beforeDispatch: () => { assert.equal(requests.length, 0, 'first dispatch admits the listing once'); },
      } : options));
    const request = startRequest();
    const read = f.location.readGuardedProviderCatalog(target, request.scope);
    const settled = read.then(views => ({ views }), (error: unknown) => ({ error }));

    await firstRequest.promise;
    disconnect();
    connect(true);
    const reopened = links.openLink(target, { controllerName: 'fixture', protocolVersion: 1, appVersion: 'fixture' });
    await reopening.entered;
    const writesAtReopen = callerWrites;
    switch (boundary) {
      case 'revocation': request.revoke(); break;
      case 'hold round trip': f.setHold(true); f.setHold(false); break;
      case 'owner switch': f.ownerBoundary(); break;
    }
    reopening.release();
    await reopened;
    const result = await settled;
    await f.drain();

    assert.equal(f.countGets(), 1);
    f.assertReadsOnly(before);
    assert.equal(requests[0]?.channel, 'maker:provider:list');
    assert.equal(requests[0]?.extra?.agentNetResumeOnly, undefined);
    if (boundary === 'current request') {
      assert.equal(requests.length, 2);
      assert.equal(requests[1]?.id, requests[0]?.id);
      assert.equal(requests[1]?.extra?.agentNetResumeOnly, true);
      assert.ok('views' in result);
      assert.deepEqual(result.views.map(view => view.id), ['same-name-provider']);
    } else {
      assert.equal(callerWrites, writesAtReopen, 'no frame after the old request loses authority');
      assert.equal(requests.length, 1);
      assert.ok('error' in result);
    }
  });
}
