import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  providerShareHostPeer,
  type Envelope,
  type InvokeResultPayload,
  type ProviderShareReceived,
  type WsLike,
} from '@cindy/device-link';
import type { CrossRegion, CrossRegionMarkerFs } from '../../../../desktop/src/main/device-link/providerShareCrossRegionCore.ts';
import type { ProviderSharePeerRestartEvent } from '../../../../desktop/src/main/device-link/providerShareGuestCore.ts';
import { createIpcError } from '../../../../desktop/src/shared/ipc-errors.ts';
import {
  createHostCrossRegionLiveCore,
  type HostCrossRegionClientConfig,
  type HostCrossRegionLinkClient,
  type HostCrossRegionLivePorts,
  type HostCrossRegionLiveTimers,
} from './providerShareCrossRegionLiveCore.ts';

const SECRET_A = 'A'.repeat(43);
const SECRET_B = 'B'.repeat(43);
const PEER_BASE = 'https://link.cn.fixture.invalid/';

function makeShare(id: string, overrides: Partial<ProviderShareReceived> = {}): ProviderShareReceived {
  return {
    shareId: id,
    memberId: `member-${id}`,
    owner: { displayName: 'Owner', avatarUrl: null, region: 'cn' },
    providerId: 'anthropic',
    providerLabel: 'Anthropic',
    hostDeviceId: `host-${id}`,
    deviceName: `Host ${id}`,
    hostOnline: false,
    hostCapable: false,
    status: 'active',
    ...overrides,
  };
}

class FakeTimers implements HostCrossRegionLiveTimers {
  private nextId = 1;
  readonly pending = new Map<number, { fn: () => void; ms: number; at: number }>();
  constructor(private readonly now: () => number) {}
  setTimeout(fn: () => void, ms: number): number {
    const id = this.nextId++;
    this.pending.set(id, { fn, ms, at: this.now() + ms });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }
  async fireNext(): Promise<number | null> {
    const first = [...this.pending.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (!first) return null;
    this.pending.delete(first[0]);
    first[1].fn();
    await flushMicrotasks();
    return first[1].ms;
  }
}

class FakeClient implements HostCrossRegionLinkClient {
  status = 'idle';
  started = 0;
  stopped = 0;
  onStatusChange?: (cb: (status: string) => void) => () => void;
  private readonly frames = new Set<(frame: Envelope) => void>();
  private readonly streams = new Set<(peer: string, streamId: string) => void>();
  constructor(readonly config: HostCrossRegionClientConfig) {}
  start(): void {
    this.started += 1;
    this.status = 'online';
  }
  stop(): void {
    this.stopped += 1;
    this.status = 'stopped';
  }
  getStatus(): string {
    return this.status;
  }
  onFrame(cb: (frame: Envelope) => void): () => void {
    this.frames.add(cb);
    return () => this.frames.delete(cb);
  }
  onPeerStreamAccepted(cb: (peer: string, streamId: string) => void): () => void {
    this.streams.add(cb);
    return () => this.streams.delete(cb);
  }
  emitFrame(frame: Envelope): void {
    for (const cb of [...this.frames]) cb(frame);
  }
  emitStreamAccepted(peer: string, streamId = 's1'): void {
    for (const cb of [...this.streams]) cb(peer, streamId);
  }
  listenerCount(): number {
    return this.frames.size + this.streams.size;
  }
  isLinkReady(): boolean {
    return this.status === 'online';
  }
  needsLinkRecovery(): boolean {
    return false;
  }
  hasOfflineDirectPath(): boolean {
    return false;
  }
  async waitUntilOnline(): Promise<void> {}
  async openLink(): Promise<unknown> {
    return { accepted: true };
  }
  async invoke(): Promise<InvokeResultPayload> {
    return { ok: true, result: {} };
  }
}

function flushMicrotasks(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

function memoryMarkerFs() {
  const files = new Map<string, string>();
  const fs: CrossRegionMarkerFs = {
    readText: file => files.get(file) ?? null,
    mkdirp: async () => {},
    writeFile: async (file, text) => { files.set(file, text); },
    rename: async (from, to) => {
      const value = files.get(from);
      if (value !== undefined) files.set(to, value);
      files.delete(from);
    },
    remove: async file => { files.delete(file); },
  };
  return { files, fs };
}

function createHarness(overrides: Partial<HostCrossRegionLivePorts> = {}) {
  let wall = 1_700_000_000_000;
  let mono = 10_000;
  const clock = { wall: () => wall, mono: () => mono };
  const timers = new FakeTimers(() => mono);
  const marker = memoryMarkerFs();
  const state = {
    account: 'a'.repeat(64) as string | null,
    epoch: 'epoch-1' as string | null,
    peerRegion: 'cn' as CrossRegion,
    writable: true,
    device: { id: 'dev-1', name: 'Desk', platform: 'darwin' } as { id: string; name: string; platform: string } | null,
  };
  const invalidationListeners = new Set<() => void>();
  const requests: Array<{ path: string; credential?: string; body: unknown }> = [];
  const clients: FakeClient[] = [];
  const warnings: Array<{ message: string; detail?: Record<string, unknown> }> = [];
  const events = {
    changed: 0,
    catalogs: [] as string[],
    restarts: [] as ProviderSharePeerRestartEvent[],
  };
  const queue: Array<(req: { path: string; credential?: string; body: unknown; signal?: AbortSignal }) => Promise<Record<string, unknown>>> = [];
  let defaultSession = () => ({
    shares: [makeShare('s1')],
    credential: SECRET_A,
    expiresAt: new Date(wall + 12 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  });

  const core = createHostCrossRegionLiveCore({
    account: () => state.account,
    epoch: () => state.epoch,
    peerRegion: () => state.peerRegion,
    isWritable: () => state.writable,
    assertWritable: () => { if (!state.writable) throw createIpcError('PRECONDITION_FAILED', 'unwritable'); },
    onInvalidated: listener => {
      invalidationListeners.add(listener);
      return () => invalidationListeners.delete(listener);
    },
    peerBase: async () => PEER_BASE,
    identityCard: async (_purpose, _nonce, beforeDispatch) => {
      beforeDispatch();
      return 'id-card-1';
    },
    peerRequest: async (_base, reqPath, body, init) => {
      init.beforeDispatch();
      const record = { path: reqPath, credential: init.credential, body, signal: init.signal };
      requests.push({ path: reqPath, credential: init.credential, body });
      const scripted = queue.shift();
      if (scripted) return scripted(record);
      if (reqPath === '/directory') return { shares: defaultSession().shares };
      if (reqPath.endsWith('/leave')) return {};
      return defaultSession();
    },
    device: () => state.device,
    appVersion: () => '1.2.3',
    sha256Hex: value => `sha:${value}`,
    markerFile: dir => (dir ? `${dir}/remote-agent/provider-share-regions.json` : null),
    markerFs: marker.fs,
    createClient: config => {
      const client = new FakeClient(config);
      clients.push(client);
      return client;
    },
    clock,
    timers,
    random: () => 0,
    log: { warn: (message, detail) => warnings.push({ message, detail }) },
    ...overrides,
  });

  const start = () => core.guestCrossRegion.start({
    changed: () => { events.changed += 1; },
    catalogChanged: id => { events.catalogs.push(id); },
    peerRestart: event => { events.restarts.push(event); },
  }, { userDataDir: '/profile' });

  return {
    core,
    state,
    timers,
    marker,
    requests,
    clients,
    warnings,
    events,
    queue,
    start,
    setDefaultSession(fn: typeof defaultSession) { defaultSession = fn; },
    advance(ms: number) { wall += ms; mono += ms; },
    rollbackWall(ms: number) { wall -= ms; },
    invalidate() { for (const fn of [...invalidationListeners]) fn(); },
    nowWall: () => wall,
    nowMono: () => mono,
  };
}

test('startup fetch opens single long-lived client, uses lightweight /directory refresh, and renews expiring credential via getToken', async () => {
  const h = createHarness();
  h.start();
  await flushMicrotasks();

  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].path, '/session');
  assert.equal(h.clients.length, 1);
  assert.equal(h.clients[0].started, 1);
  assert.equal(h.core.activeClientCount(), 1);
  assert.equal(h.core.guestCrossRegion.received().length, 1);
  assert.equal(h.timers.pending.size, 1);

  const markerJson = [...h.marker.files.values()].join('\n');
  assert.equal(markerJson.includes(SECRET_A), false);

  h.advance(10 * 60_000);
  await h.timers.fireNext();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].path, '/directory');
  assert.equal(h.requests[1].credential, SECRET_A);
  assert.equal(h.clients.length, 1);

  const dirGate = Promise.withResolvers<Record<string, unknown>>();
  h.queue.push(async () => dirGate.promise);
  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_B,
    expiresAt: new Date(h.nowWall() + 12 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));

  const pendingDir = h.core.refresh('cn');
  h.advance(11 * 60 * 60_000 + 30 * 60_000);
  const tokenPromise = h.clients[0].config.getToken();
  dirGate.resolve({ shares: [makeShare('s1')] });
  await pendingDir;
  const renewed = await tokenPromise;

  assert.equal(renewed, SECRET_B);
  assert.equal(h.requests[2].path, '/directory');
  assert.equal(h.requests[3].path, '/session');
  assert.equal(h.clients.length, 1);
});

test('inbound maker:provider:changed push, live hostOnline presence, and peerRestart obey strict guards and never bleed across generations', async () => {
  const h = createHarness();
  h.start();
  await flushMicrotasks();

  const client1 = h.clients[0];
  const hostPeer = providerShareHostPeer('s1', 'host-s1');

  client1.emitFrame({ v: 1, kind: 'push', src: hostPeer, payload: { channel: 'maker:provider:changed' } });
  assert.deepEqual(h.events.catalogs, ['share:s1']);
  assert.equal(h.core.guestCrossRegion.received()[0].hostOnline, true);
  assert.equal(h.core.guestCrossRegion.received()[0].hostCapable, true);

  client1.emitFrame({ v: 1, kind: 'push', src: providerShareHostPeer('s1', 'wrong-host'), payload: { channel: 'maker:provider:changed' } });
  client1.emitFrame({ v: 1, kind: 'push', src: hostPeer, payload: { channel: 'other:channel' } });
  assert.deepEqual(h.events.catalogs, ['share:s1']);

  client1.emitFrame({ v: 1, kind: 'link-close', src: hostPeer, payload: { reason: 'shutdown' } });
  client1.emitStreamAccepted(hostPeer, 'stream-2');
  client1.emitFrame({ v: 1, kind: 'link-close', src: hostPeer, payload: { reason: 'revoked' } });
  assert.deepEqual(h.events.restarts, [
    { type: 'restarting', peer: hostPeer },
    { type: 'recovered', peer: hostPeer },
    { type: 'terminally-closed', peer: hostPeer },
  ]);

  const slowDir = Promise.withResolvers<Record<string, unknown>>();
  h.queue.push(async () => slowDir.promise);
  const inFlight = h.core.refresh('cn');
  const handle = h.core.capturePeerHandle(hostPeer);
  handle.noteOnline(false);
  assert.equal(h.core.guestCrossRegion.received()[0].hostOnline, false);
  slowDir.resolve({ shares: [makeShare('s1', { hostOnline: true, hostCapable: true })] });
  await inFlight;
  assert.equal(h.core.guestCrossRegion.received()[0].hostOnline, false);

  h.queue.push(async () => ({ shares: [makeShare('s1', { hostOnline: true, hostCapable: true })] }));
  await h.core.refresh('cn');
  assert.equal(h.core.guestCrossRegion.received()[0].hostOnline, true);

  h.state.epoch = 'epoch-2';
  h.invalidate();
  assert.equal(client1.stopped, 1);
  assert.equal(client1.listenerCount(), 0);
  assert.equal(h.timers.pending.size, 0);

  h.start();
  await flushMicrotasks();
  assert.equal(h.clients.length, 2);
  client1.emitFrame({ v: 1, kind: 'push', src: hostPeer, payload: { channel: 'maker:provider:changed' } });
  client1.emitFrame({ v: 1, kind: 'link-close', src: hostPeer, payload: { reason: 'shutdown' } });
  client1.emitStreamAccepted(hostPeer, 'stale');
  assert.deepEqual(h.events.catalogs, ['share:s1']);
  assert.equal(h.events.restarts.length, 3);
});

test('transient failure retains unconfirmed shares without dropping client; authoritative 403 immediately stops client and clears shares', async () => {
  const h = createHarness();
  h.start();
  await flushMicrotasks();
  const client1 = h.clients[0];

  h.queue.push(async () => { throw new Error(`[DEVICE_LINK_NOT_CONNECTED] network timeout ${SECRET_A}`); });
  await h.core.refresh('cn');
  assert.equal(h.core.guestCrossRegion.received().length, 1);
  assert.equal(h.core.guestCrossRegion.isShareListUnavailable('s1'), true);
  assert.equal(client1.stopped, 0);
  assert.equal(JSON.stringify(h.warnings).includes(SECRET_A), false);

  const hostPeer = providerShareHostPeer('s1', 'host-s1');
  client1.emitFrame({ v: 1, kind: 'push', src: hostPeer, payload: { channel: 'maker:provider:changed' } });
  assert.deepEqual(h.events.catalogs, []);

  h.queue.push(async () => {
    const err = Object.assign(new Error(`Forbidden ${SECRET_A}`), { statusCode: 403 });
    throw err;
  });
  await h.core.refresh('cn');
  assert.equal(client1.stopped, 1);
  assert.equal(h.core.guestCrossRegion.received().length, 0);
  assert.equal(h.core.activeClientCount(), 0);
  assert.equal(JSON.stringify(h.warnings).includes(SECRET_A), false);
});

test('429 cooldown persists across restarts, honors wall clock rollback, and keeps explicit refresh immediate', async () => {
  const h = createHarness();
  h.queue.push(async () => {
    throw Object.assign(new Error('rate limited'), { statusCode: 429, code: 'RATE_LIMITED', retryAt: h.nowWall() + 10 * 60_000 });
  });
  h.start();
  await flushMicrotasks();
  assert.equal(h.requests.length, 1);

  h.core.guestCrossRegion.stop();
  assert.equal(h.timers.pending.size, 0);

  h.rollbackWall(5 * 60_000);
  h.start();
  await flushMicrotasks();
  assert.equal(h.requests.length, 1);
  assert.equal(h.timers.pending.size, 1);

  await h.core.refresh('cn');
  assert.equal(h.requests.length, 2);
  assert.equal(h.core.guestCrossRegion.received().length, 1);
});

test('hold, lost write authority, owner switch, and leaving the last share immediately disconnect client and disarm timers', async () => {
  const h = createHarness();
  h.start();
  await flushMicrotasks();
  assert.equal(h.clients.length, 1);

  h.state.writable = false;
  h.invalidate();
  assert.equal(h.clients[0].stopped, 1);
  assert.equal(h.timers.pending.size, 0);
  assert.equal(h.core.guestCrossRegion.received().length, 0);

  h.state.writable = true;
  h.state.epoch = 'epoch-2';
  h.start();
  await flushMicrotasks();
  assert.equal(h.clients.length, 2);

  h.setDefaultSession(() => ({
    shares: [],
    credential: '',
    expiresAt: new Date(h.nowWall() + 60_000).toISOString(),
    directoryReadSupported: true,
  }));
  let left = 0;
  const removed = await h.core.leave('member-s1', () => { left += 1; }, () => {});
  assert.equal(removed, true);
  assert.equal(left, 1);
  assert.equal(h.clients[1].stopped, 1);
  assert.equal(h.core.activeClientCount(), 0);
  assert.equal(h.core.guestCrossRegion.received().length, 0);

  h.core.guestCrossRegion.stop();
  assert.equal(h.timers.pending.size, 0);
});

test('synchronous frame emitted during client.start() sees active client without dropping push', async () => {
  const hostPeer = providerShareHostPeer('s1', 'host-s1');
  const h = createHarness({
    createClient: config => {
      const client = new FakeClient(config);
      const origStart = client.start.bind(client);
      client.start = () => {
        origStart();
        client.emitFrame({ v: 1, kind: 'push', src: hostPeer, payload: { channel: 'maker:provider:changed' } });
      };
      return client;
    },
  });
  h.start();
  await h.core.guestCrossRegion.waitForReceived();
  assert.deepEqual(h.events.catalogs, ['share:s1']);
  assert.equal(h.core.guestCrossRegion.received()[0].hostOnline, true);
  h.core.guestCrossRegion.stop();
});

test('default node timers unref handles so refresh scheduling never blocks process exit', async () => {
  const unrefCalls: number[] = [];
  const originalSetTimeout = globalThis.setTimeout;
  const wrapped = ((fn: (...args: unknown[]) => void, ms?: number) => {
    const handle = originalSetTimeout(fn, ms);
    const realUnref = handle.unref.bind(handle);
    handle.unref = () => {
      unrefCalls.push(1);
      return realUnref();
    };
    return handle;
  }) as typeof setTimeout;
  globalThis.setTimeout = wrapped;
  try {
    const marker = memoryMarkerFs();
    const core = createHostCrossRegionLiveCore({
      account: () => 'a'.repeat(64),
      epoch: () => 'epoch-1',
      peerRegion: () => 'cn',
      isWritable: () => true,
      assertWritable: () => {},
      peerBase: async () => PEER_BASE,
      identityCard: async () => 'id-card-1',
      peerRequest: async () => ({
        shares: [makeShare('s1')],
        credential: SECRET_A,
        expiresAt: new Date(Date.now() + 12 * 60 * 60_000).toISOString(),
        directoryReadSupported: true,
      }),
      device: () => ({ id: 'dev-1', name: 'Desk', platform: 'darwin' }),
      appVersion: () => '1.0.0',
      sha256Hex: v => v,
      markerFile: () => '/profile/remote-agent/provider-share-regions.json',
      markerFs: marker.fs,
      createClient: cfg => new FakeClient(cfg),
    });
    core.guestCrossRegion.start({ changed: () => {}, catalogChanged: () => {}, peerRestart: () => {} }, { userDataDir: '/profile' });
    await flushMicrotasks();
    core.guestCrossRegion.stop();
    assert.ok(unrefCalls.length >= 1);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});

class SyntheticWs implements WsLike {
  readonly sent: string[] = [];
  readonly closed: Array<{ code?: number; reason?: string }> = [];
  private readonly openHandlers = new Set<() => void>();
  private readonly messageHandlers = new Set<(data: { toString(): string }) => void>();
  private readonly closeHandlers = new Set<(code: number, reason?: unknown) => void>();
  private readonly errorHandlers = new Set<(err: Error) => void>();
  private readonly unexpectedHandlers = new Set<(...args: unknown[]) => void>();
  private readonly closeDone = Promise.withResolvers<void>();
  readonly executorClosed = this.closeDone.promise;

  constructor(readonly url: string, readonly headers: Record<string, string>) {}

  send(data: string): void {
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    this.closed.push({ code, reason });
    this.closeDone.resolve();
  }
  on(event: 'open', cb: () => void): void;
  on(event: 'message', cb: (data: { toString(): string }) => void): void;
  on(event: 'close', cb: (code: number, reason?: unknown) => void): void;
  on(event: 'error', cb: (err: Error) => void): void;
  on(event: string, cb: (...args: never[]) => void): void {
    if (event === 'open') this.openHandlers.add(cb as () => void);
    else if (event === 'message') this.messageHandlers.add(cb as (data: { toString(): string }) => void);
    else if (event === 'close') this.closeHandlers.add(cb as (code: number, reason?: unknown) => void);
    else if (event === 'error') this.errorHandlers.add(cb as (err: Error) => void);
    else if (event === 'unexpected-response') this.unexpectedHandlers.add(cb as (...args: unknown[]) => void);
  }
  unexpectedResponseListenerCount(): number {
    return this.unexpectedHandlers.size;
  }
  emitOpen(): void {
    for (const cb of [...this.openHandlers]) cb();
    const hello = this.sent.map(raw => JSON.parse(raw) as Envelope).find(frame => frame.kind === 'hello');
    if (hello) {
      const ack: Envelope = { v: 1, kind: 'hello-ack', id: hello.id, payload: { deviceId: 'guest-dev', serverCapabilities: [] } };
      for (const cb of [...this.messageHandlers]) cb(JSON.stringify(ack));
    }
  }
  emitClose(code: number, reason = ''): void {
    this.closeDone.resolve();
    for (const cb of [...this.closeHandlers]) cb(code, reason);
  }
  emitError(err: Error): void {
    for (const cb of [...this.errorHandlers]) cb(err);
  }
}

async function waitFor(predicate: () => boolean, label: string, ticks = 40): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function createWsHarness(overrides: Partial<HostCrossRegionLivePorts> = {}) {
  const sockets: SyntheticWs[] = [];
  let wsHandler: ((url: string, headers: Record<string, string>) => WsLike | Promise<WsLike>) | null = null;
  const h = createHarness({
    createClient: undefined,
    createWebSocket: async (url, headers) => {
      if (wsHandler) return wsHandler(url, headers);
      const ws = new SyntheticWs(url, headers);
      sockets.push(ws);
      return ws;
    },
    timings: { failureBackoffBaseMs: 60_000, failureBackoffMaxMs: 30 * 60_000 },
    ...overrides,
  });
  return {
    ...h,
    sockets,
    setWsHandler(fn: typeof wsHandler) { wsHandler = fn; },
    sessionCount: () => h.requests.filter(r => r.path === '/session').length,
  };
}

test('4401 close and upgrade 401 immediately renew guest credential and reconnect without leaking secrets or adding unexpected-response listeners', async t => {
  const SECRET_C = 'C'.repeat(43);
  const h = createWsHarness();
  t.after(() => h.core.guestCrossRegion.stop());
  h.start();
  await waitFor(() => h.sockets.length === 1, 'initial websocket');
  const ws1 = h.sockets[0]!;
  assert.equal(ws1.headers.authorization, `ProviderShareGuest ${SECRET_A}`);
  assert.equal(ws1.unexpectedResponseListenerCount(), 0);
  ws1.emitOpen();

  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_B,
    expiresAt: new Date(h.nowWall() + 12 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));

  ws1.emitClose(4401, 'credential superseded');
  await waitFor(() => h.sockets.length === 2, 'reconnected websocket after 4401');
  const ws2 = h.sockets[1]!;
  assert.equal(h.sessionCount(), 2);
  assert.equal(ws2.headers.authorization, `ProviderShareGuest ${SECRET_B}`);
  ws2.emitOpen();

  h.advance(60_000);
  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_C,
    expiresAt: new Date(h.nowWall() + 12 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));

  ws2.emitClose(4401, 'kicked after stable period');
  await waitFor(() => h.sockets.length === 3, 'reconnected websocket after stable kick');
  const ws3 = h.sockets[2]!;
  assert.equal(h.sessionCount(), 3);
  assert.equal(ws3.headers.authorization, `ProviderShareGuest ${SECRET_C}`);

  const SECRET_D = 'D'.repeat(43);
  const h2 = createWsHarness();
  t.after(() => h2.core.guestCrossRegion.stop());
  h2.start();
  await waitFor(() => h2.sockets.length === 1, 'h2 initial ws');
  h2.sockets[0]!.emitError(Object.assign(new Error('Forbidden unauthorized'), { statusCode: 403 }));
  await flushMicrotasks();
  assert.equal(h2.sessionCount(), 1);
  h2.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_B,
    expiresAt: new Date(h2.nowWall() + 12 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));
  h2.sockets[0]!.emitError(new Error(`Unexpected server response: 401 ${SECRET_A}`));
  h2.sockets[0]!.emitClose(4401, 'closed right after upgrade 401');
  await waitFor(() => h2.sockets.length === 2, 'h2 reconnected after upgrade 401');
  assert.equal(h2.sessionCount(), 2);
  assert.equal(h2.sockets[1]!.headers.authorization, `ProviderShareGuest ${SECRET_B}`);

  const h3 = createWsHarness();
  t.after(() => h3.core.guestCrossRegion.stop());
  let rejectFirst = true;
  h3.setWsHandler(async (url, headers) => {
    if (rejectFirst) {
      rejectFirst = false;
      throw Object.assign(new Error(`Unexpected server response: 401 ${SECRET_A}`), { statusCode: 401 });
    }
    const ws = new SyntheticWs(url, headers);
    h3.sockets.push(ws);
    return ws;
  });
  h3.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_A,
    expiresAt: new Date(h3.nowWall() + 12 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));
  h3.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_D,
    expiresAt: new Date(h3.nowWall() + 12 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));
  h3.start();
  await waitFor(() => h3.sockets.length === 1, 'h3 reconnected after createWebSocket 401 throw');
  assert.equal(h3.sessionCount(), 2);
  assert.equal(h3.sockets[0]!.headers.authorization, `ProviderShareGuest ${SECRET_D}`);

  const serializedWarnings = JSON.stringify([...h.warnings, ...h2.warnings, ...h3.warnings]);
  for (const secret of [SECRET_A, SECRET_B, SECRET_C, SECRET_D]) {
    assert.equal(serializedWarnings.includes(secret), false);
  }
});

test('late 4401 from an old socket after normal credential renewal neither invalidates the new credential nor requests another session', async t => {
  const h = createWsHarness();
  t.after(() => h.core.guestCrossRegion.stop());
  h.start();
  await waitFor(() => h.sockets.length === 1, 'initial ws');
  const ws1 = h.sockets[0]!;
  ws1.emitOpen();

  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_B,
    expiresAt: new Date(h.nowWall() + 12 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));
  h.advance(12 * 60 * 60_000);
  await h.timers.fireNext();
  assert.equal(h.sessionCount(), 2);

  ws1.emitClose(4401, 'old credential superseded by self');
  await flushMicrotasks();
  assert.equal(h.sessionCount(), 2);
  const avail = h.core.captureAvailabilityContext('s1');
  assert.ok(avail);
  await avail.send('/ping', {}, { beforeDispatch: () => {} });
  assert.equal(h.requests.at(-1)?.credential, SECRET_B);
});

test('4401 joins an in-flight /session without duplicate requests, but queues /session after an in-flight /directory without resurrecting the old credential', async t => {
  const h = createWsHarness();
  t.after(() => h.core.guestCrossRegion.stop());
  h.start();
  await waitFor(() => h.sockets.length === 1, 'initial ws');
  const ws1 = h.sockets[0]!;
  ws1.emitOpen();

  const sessionGate = Promise.withResolvers<Record<string, unknown>>();
  h.queue.push(async () => sessionGate.promise);
  h.advance(12 * 60 * 60_000);
  const timerPromise = h.timers.fireNext();
  await waitFor(() => h.sessionCount() === 2, 'in-flight /session started');

  ws1.emitClose(4401, 'superseded while /session in flight');
  await flushMicrotasks();
  assert.equal(h.sessionCount(), 2);

  sessionGate.resolve({
    shares: [makeShare('s1')],
    credential: SECRET_B,
    expiresAt: new Date(h.nowWall() + 12 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  });
  await timerPromise;
  await waitFor(() => h.sockets.length === 2, 'ws2 reconnected with in-flight session credential');
  assert.equal(h.sessionCount(), 2);
  assert.equal(h.sockets[1]!.headers.authorization, `ProviderShareGuest ${SECRET_B}`);
  h.sockets[1]!.emitOpen();

  const SECRET_C = 'C'.repeat(43);
  const dirGate = Promise.withResolvers<Record<string, unknown>>();
  h.queue.push(async () => dirGate.promise);
  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_C,
    expiresAt: new Date(h.nowWall() + 12 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));

  const dirPending = h.core.refresh('cn');
  await waitFor(() => h.requests.some(r => r.path === '/directory'), 'in-flight /directory started');
  h.sockets[1]!.emitClose(4401, 'kicked during /directory');
  assert.equal(h.core.captureAvailabilityContext('s1'), null);

  dirGate.resolve({ shares: [makeShare('s1')] });
  await dirPending;
  await waitFor(() => h.sockets.length === 3, 'ws3 reconnected with renewed credential after /directory');
  assert.equal(h.sessionCount(), 3);
  assert.equal(h.sockets[2]!.headers.authorization, `ProviderShareGuest ${SECRET_C}`);
});

test('consecutive 4401 kicks engage exponential backoff, prevent ping-pong /session storms, and recover after backoff elapses', async t => {
  const SECRET_C = 'C'.repeat(43);
  const SECRET_D = 'D'.repeat(43);
  const h = createWsHarness();
  t.after(() => h.core.guestCrossRegion.stop());
  h.start();
  await waitFor(() => h.sockets.length === 1, 'ws1');
  h.sockets[0]!.emitOpen();

  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_B,
    expiresAt: new Date(h.nowWall() + 12 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));
  h.sockets[0]!.emitClose(4401, 'kick-1');
  await waitFor(() => h.sockets.length === 2, 'ws2 immediate renew on first kick');
  assert.equal(h.sessionCount(), 2);
  h.sockets[1]!.emitOpen();

  h.advance(1_000);
  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_C,
    expiresAt: new Date(h.nowWall() + 12 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));
  h.sockets[1]!.emitClose(4401, 'kick-2 rapid');
  await flushMicrotasks();
  assert.equal(h.sessionCount(), 2);
  assert.equal(h.sockets.length, 2);
  assert.equal(h.timers.pending.size, 1);

  const firstBackoffMs = [...h.timers.pending.values()][0]!.ms;
  assert.equal(firstBackoffMs, 60_000);

  h.advance(60_000);
  await h.timers.fireNext();
  await waitFor(() => h.sockets.length === 3, 'ws3 after first backoff');
  assert.equal(h.sessionCount(), 3);
  assert.equal(h.sockets[2]!.headers.authorization, `ProviderShareGuest ${SECRET_C}`);
  h.sockets[2]!.emitOpen();

  h.advance(1_000);
  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_D,
    expiresAt: new Date(h.nowWall() + 12 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));
  h.sockets[2]!.emitClose(4401, 'kick-3 rapid');
  await flushMicrotasks();
  assert.equal(h.sessionCount(), 3);
  const secondBackoffMs = [...h.timers.pending.values()][0]!.ms;
  assert.equal(secondBackoffMs, 120_000);

  h.advance(120_000);
  await h.timers.fireNext();
  await waitFor(() => h.sockets.length === 4, 'ws4 after second backoff');
  assert.equal(h.sessionCount(), 4);
  assert.equal(h.sockets[3]!.headers.authorization, `ProviderShareGuest ${SECRET_D}`);
});

test('late 4401 or upgrade 401 after stop, account switch, hold, or 403 revocation never requests a new session', async t => {
  for (const mode of ['stop', 'account', 'hold', 'revoke'] as const) {
    const h = createWsHarness();
    t.after(() => h.core.guestCrossRegion.stop());
    h.start();
    await waitFor(() => h.sockets.length === 1, `${mode} ws1`);
    const ws1 = h.sockets[0]!;
    if (mode === 'stop') {
      h.core.guestCrossRegion.stop();
    } else if (mode === 'account') {
      h.state.account = 'b'.repeat(64);
      h.invalidate();
    } else if (mode === 'hold') {
      h.state.writable = false;
      h.invalidate();
    } else {
      h.queue.push(async () => {
        throw Object.assign(new Error('forbidden'), { statusCode: 403 });
      });
      await h.core.refresh('cn');
    }
    const before = h.sessionCount();
    ws1.emitError(new Error('Unexpected server response: 401'));
    ws1.emitClose(4401, 'late kick');
    await flushMicrotasks();
    assert.equal(h.sessionCount(), before, `${mode}: late 4401 must not trigger /session`);
  }
});

test('getToken returns null during kick backoff and transient /session failure backoff without issuing extra /session calls, and replaced region ignores old close', async t => {
  const configs: HostCrossRegionClientConfig[] = [];
  const sockets: SyntheticWs[] = [];
  const h = createHarness({
    createClient: config => {
      configs.push(config);
      const client = new FakeClient(config);
      const origStart = client.start.bind(client);
      client.start = () => {
        origStart();
        void config.getToken().then(async token => {
          if (!token || !config.createWebSocket) return;
          const ws = await config.createWebSocket(config.wsUrl, { authorization: `${config.authorizationScheme} ${token}` });
          sockets.push(ws as SyntheticWs);
        });
      };
      return client;
    },
    createWebSocket: async (url, headers) => new SyntheticWs(url, headers),
    timings: { failureBackoffBaseMs: 60_000, failureBackoffMaxMs: 30 * 60_000 },
  });
  t.after(() => h.core.guestCrossRegion.stop());
  h.start();
  await waitFor(() => sockets.length === 1, 'wrapped socket 1');
  const ws1 = sockets[0]!;
  ws1.emitOpen();

  h.queue.push(async () => { throw new Error('[DEVICE_LINK_NOT_CONNECTED] network offline'); });
  ws1.emitClose(4401, 'kick-then-network-fail');
  await flushMicrotasks();
  assert.equal(h.requests.filter(r => r.path === '/session').length, 2);

  assert.equal(await configs[0]!.getToken(), null);
  assert.equal(h.requests.filter(r => r.path === '/session').length, 2);

  h.advance(60_000);
  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_B,
    expiresAt: new Date(h.nowWall() + 12 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));
  await h.timers.fireNext();
  assert.equal(h.requests.filter(r => r.path === '/session').length, 3);
  const ws2 = (await configs[0]!.createWebSocket!(configs[0]!.wsUrl, { authorization: `ProviderShareGuest ${SECRET_B}` })) as SyntheticWs;
  ws2.emitOpen();

  h.advance(1_000);
  ws2.emitClose(4401, 'rapid second kick enters backoff');
  await flushMicrotasks();
  assert.equal(h.requests.filter(r => r.path === '/session').length, 3);
  assert.equal(await configs[0]!.getToken(), null);
  assert.equal(h.requests.filter(r => r.path === '/session').length, 3);

  h.state.peerRegion = 'global';
  h.invalidate();
  h.start();
  await flushMicrotasks();
  const afterReplace = h.requests.filter(r => r.path === '/session').length;
  ws1.emitClose(4401, 'late from replaced region');
  ws2.emitClose(4401, 'late from replaced region');
  await flushMicrotasks();
  assert.equal(h.requests.filter(r => r.path === '/session').length, afterReplace);
});

test('live core rejects mixed or all foreign-region rows on /session and /directory without saving credential or clearing existing shares, and recovers on next valid read', async () => {
  const BAD_CRED = 'Z'.repeat(43);
  const foreignShare = makeShare('foreign-1', { owner: { displayName: 'Foreign', avatarUrl: null, region: 'global' } });

  const h = createHarness();
  h.queue.push(async () => ({
    shares: [makeShare('s1'), foreignShare],
    credential: BAD_CRED,
    expiresAt: new Date(h.nowWall() + 12 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));
  h.start();
  await flushMicrotasks();
  assert.deepEqual(h.core.guestCrossRegion.received(), []);
  assert.equal(h.clients.length, 0);
  assert.equal(h.core.captureAvailabilityContext('s1'), null);

  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_A,
    expiresAt: new Date(h.nowWall() + 12 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));
  await h.core.refresh('cn');
  assert.deepEqual(h.core.guestCrossRegion.received().map(s => s.shareId), ['s1']);
  assert.equal(h.core.guestCrossRegion.isShareListUnavailable('s1'), false);
  assert.equal(h.clients.length, 1);

  h.queue.push(async () => ({
    shares: [makeShare('s1'), foreignShare],
  }));
  await h.core.refresh('cn');
  assert.deepEqual(h.core.guestCrossRegion.received().map(s => s.shareId), ['s1']);
  assert.equal(h.core.guestCrossRegion.isShareListUnavailable('s1'), true);
  assert.equal(h.clients[0]!.stopped, 0);

  h.advance(12 * 60 * 60_000);
  h.queue.push(async () => ({
    shares: [foreignShare],
    credential: BAD_CRED,
    expiresAt: new Date(h.nowWall() + 12 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));
  await h.core.refresh('cn');
  assert.deepEqual(h.core.guestCrossRegion.received().map(s => s.shareId), ['s1']);
  assert.equal(h.core.guestCrossRegion.isShareListUnavailable('s1'), true);
  assert.equal(h.clients[0]!.stopped, 0);
  assert.equal(h.core.captureAvailabilityContext('s1'), null);

  h.queue.push(async () => ({
    shares: [makeShare('s1'), makeShare('s2')],
    credential: SECRET_B,
    expiresAt: new Date(h.nowWall() + 12 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));
  await h.core.refresh('cn');
  assert.deepEqual(h.core.guestCrossRegion.received().map(s => s.shareId), ['s1', 's2']);
  assert.equal(h.core.guestCrossRegion.isShareListUnavailable('s1'), false);
  const avail = h.core.captureAvailabilityContext('s1');
  assert.ok(avail);
  await avail.send('/ping', {}, { beforeDispatch: () => {} });
  assert.equal(h.requests.at(-1)?.credential, SECRET_B);
  assert.equal(h.requests.some(r => r.credential === BAD_CRED), false);
  h.core.guestCrossRegion.stop();
});

test('in-flight /directory failure after >=3 rapid kicks never fires /session before kick backoff expires', async t => {
  const SECRET_C = 'C'.repeat(43);
  const SECRET_D = 'D'.repeat(43);
  const sockets: SyntheticWs[] = [];
  const configs: HostCrossRegionClientConfig[] = [];
  let status: 'online' | 'offline' = 'offline';
  const openSocket = (config: HostCrossRegionClientConfig) => {
    void config.getToken().then(token => {
      if (!token || !config.createWebSocket) return;
      void Promise.resolve(config.createWebSocket(config.wsUrl, { authorization: `ProviderShareGuest ${token}` })).then(ws => {
        const syn = ws as SyntheticWs;
        syn.on('open', () => { status = 'online'; });
        syn.on('close', () => { status = 'offline'; });
        sockets.push(syn);
      });
    });
  };
  const h = createHarness({
    createClient: config => {
      configs.push(config);
      return {
        start: () => openSocket(config),
        stop() { status = 'offline'; },
        getStatus: () => status,
        isLinkReady: () => status === 'online',
        needsLinkRecovery: () => false,
        hasOfflineDirectPath: () => false,
        waitUntilOnline: async () => {},
        openLink: async () => ({ accepted: true }),
        invoke: async () => ({ ok: true, result: null }),
        onFrame: () => () => {},
        onPeerStreamAccepted: () => () => {},
        connectNow: () => openSocket(config),
      };
    },
    createWebSocket: async (url, headers) => new SyntheticWs(url, headers),
    timings: { failureBackoffBaseMs: 60_000, failureBackoffMaxMs: 30 * 60_000 },
  });
  t.after(() => h.core.guestCrossRegion.stop());

  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_A,
    expiresAt: new Date(h.nowWall() + 24 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));
  h.start();
  await waitFor(() => sockets.length === 1, 'ws1');
  sockets[0]!.emitOpen();

  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_B,
    expiresAt: new Date(h.nowWall() + 24 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));
  h.advance(1_000);
  sockets[0]!.emitClose(4401, 'kick-1');
  await waitFor(() => sockets.length === 2, 'ws2');
  sockets[1]!.emitOpen();

  h.advance(1_000);
  sockets[1]!.emitClose(4401, 'kick-2');
  await flushMicrotasks();
  const nextTimerAt = () => [...h.timers.pending.values()].sort((a, b) => a.at - b.at)[0]!.at;
  const kick2At = nextTimerAt();
  assert.ok(kick2At - h.nowMono() >= 60_000);
  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_C,
    expiresAt: new Date(h.nowWall() + 24 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));
  h.advance(kick2At - h.nowMono());
  await h.timers.fireNext();
  await waitFor(() => sockets.length === 3, 'ws3');
  sockets[2]!.emitOpen();

  const dirGate = Promise.withResolvers<Record<string, unknown>>();
  h.queue.push(() => dirGate.promise);
  const dirPending = h.core.refresh('cn');
  await waitFor(() => h.requests.some(r => r.path === '/directory'), 'directory in flight');

  h.advance(1_000);
  const sessionsBeforeKick3 = h.requests.filter(r => r.path === '/session').length;
  sockets[2]!.emitClose(4401, 'kick-3 during /directory');
  await flushMicrotasks();
  const kick3TargetAt = nextTimerAt();
  assert.ok(kick3TargetAt - h.nowMono() >= 120_000, '3rd kick backoff must be >= 120s');

  dirGate.reject(new Error('[DEVICE_LINK_NOT_CONNECTED] directory failed'));
  await dirPending;
  const scheduledAfterDirFail = nextTimerAt();
  assert.ok(scheduledAfterDirFail >= kick3TargetAt, 'directory failure must not shorten kick backoff timer');

  h.advance(75_000);
  await flushMicrotasks();
  assert.equal(h.requests.filter(r => r.path === '/session').length, sessionsBeforeKick3);
  assert.equal(await configs[0]!.getToken(), null);
  assert.equal(h.requests.filter(r => r.path === '/session').length, sessionsBeforeKick3);

  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_D,
    expiresAt: new Date(h.nowWall() + 24 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));
  const remaining = scheduledAfterDirFail - h.nowMono();
  if (remaining > 0) h.advance(remaining);
  await h.timers.fireNext();
  assert.equal(h.requests.filter(r => r.path === '/session').length, sessionsBeforeKick3 + 1);
  assert.equal(await configs[0]!.getToken(), SECRET_D);
});

test('after a local client start error the retry uses the accepted session for the directory without issuing another session', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cross-region-retry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let attempts = 0;
  const h = createHarness({
    markerFile: () => join(dir, 'regions.json'),
    markerFs: undefined,
    createClient: config => {
      const client = new FakeClient(config);
      if (++attempts === 1) client.start = () => { throw new Error('local link startup failed'); };
      return client;
    },
  });
  t.after(() => h.core.guestCrossRegion.stop());
  h.start();
  assert.equal(await h.core.guestCrossRegion.waitForReceived(), false);
  assert.deepEqual(h.requests.map(r => r.path), ['/session']);
  assert.equal(attempts, 1);
  assert.equal(h.core.activeClientCount(), 0);
  assert.equal(h.core.guestCrossRegion.isShareListUnavailable('s1'), true);
  assert.equal(h.timers.pending.size, 1);
  const context = h.core.captureAvailabilityContext('s1');
  assert.ok(context);
  h.advance(60_000);
  await h.timers.fireNext();
  assert.equal(await h.core.guestCrossRegion.waitForReceived(), true);
  assert.deepEqual(h.requests.map(r => r.path), ['/session', '/directory']);
  assert.equal(h.requests[1]!.credential === SECRET_A, true);
  context.assertSession();
  assert.equal(h.core.activeClientCount(), 1);
  assert.equal(h.core.guestCrossRegion.isShareListUnavailable('s1'), false);
});

test('live core drops superseded old credential after rejected /session response without stopping client or clearing shares', async t => {
  const BAD_CRED = 'Z'.repeat(43);
  const foreignShare = makeShare('foreign-1', { owner: { displayName: 'Foreign', avatarUrl: null, region: 'global' } });
  const h = createHarness();
  t.after(() => h.core.guestCrossRegion.stop());

  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_A,
    expiresAt: new Date(h.nowWall() + 24 * 60 * 60_000).toISOString(),
    directoryReadSupported: false,
  }));
  h.start();
  await flushMicrotasks();
  assert.ok(h.core.captureAvailabilityContext('s1'));
  assert.equal(h.clients.length, 1);

  h.queue.push(async () => { throw new Error('[DEVICE_LINK_NOT_CONNECTED] transient network drop'); });
  await h.core.refresh('cn');
  assert.ok(h.core.captureAvailabilityContext('s1'), 'transient error without response keeps existing credential');

  const hostPeer = providerShareHostPeer('s1', 'host-s1');
  const closedPeers: Array<string | null> = [];
  const offClosed = h.core.onPeerClosed(peer => closedPeers.push(peer));
  t.after(offClosed);
  assert.equal(h.core.inspectExecutorPeer(hostPeer)?.credentialUsable, true);

  h.queue.push(async () => ({
    shares: [makeShare('s1'), foreignShare],
    credential: BAD_CRED,
    expiresAt: new Date(h.nowWall() + 24 * 60 * 60_000).toISOString(),
    directoryReadSupported: false,
  }));
  await h.core.refresh('cn');
  assert.equal(h.core.captureAvailabilityContext('s1'), null, 'superseded old credential must not remain usable');
  assert.equal(h.core.inspectExecutorPeer(hostPeer)?.credentialUsable, false, 'executor peer inspection must drop superseded credential immediately');
  assert.equal(closedPeers.includes(null), true, 'rejected /session must notify peer-closed listeners to fence in-flight executor calls');
  assert.deepEqual(h.core.guestCrossRegion.received().map(s => s.shareId), ['s1']);
  assert.equal(h.core.guestCrossRegion.isShareListUnavailable('s1'), true);
  assert.equal(h.clients[0]!.stopped, 0);
  const sessionsAfterReject = h.requests.filter(r => r.path === '/session').length;
  assert.equal(await h.clients[0]!.config.getToken(), null, 'backoff blocks immediate extra /session from getToken');
  assert.equal(h.requests.filter(r => r.path === '/session').length, sessionsAfterReject);

  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_B,
    expiresAt: new Date(h.nowWall() + 24 * 60 * 60_000).toISOString(),
    directoryReadSupported: false,
  }));
  h.queue.push(async () => ({ ok: true }));
  h.queue.push(async () => ({
    shares: [],
    credential: null,
    expiresAt: null,
    directoryReadSupported: false,
  }));
  const left = await h.core.leave('member-s1', () => {}, () => {});
  assert.equal(left, true);
  const leaveReq = h.requests.find(r => r.path.endsWith('/leave'));
  assert.equal(leaveReq?.credential, SECRET_B);
});

test('onStateChanged isolates throwing listeners, tracks status/link-close/teardown, and permissionEpoch advances on ABA permission flip', async t => {
  const statusListeners = new Set<(status: string) => void>();
  const myClients: FakeClient[] = [];
  const h = createHarness({
    createClient: config => {
      const client = new FakeClient(config);
      client.onStatusChange = cb => {
        statusListeners.add(cb);
        return () => statusListeners.delete(cb);
      };
      myClients.push(client);
      return client;
    },
  });
  t.after(() => h.core.guestCrossRegion.stop());
  let goodCalls = 0;
  const offBad = h.core.onStateChanged(() => { throw new Error('listener boom'); });
  const offGood = h.core.onStateChanged(() => { goodCalls += 1; });
  h.start();
  await flushMicrotasks();
  assert.ok(goodCalls >= 1);

  const hostPeer = providerShareHostPeer('s1', 'host-s1');
  const ep1 = h.core.capturePeerHandle(hostPeer).permissionEpoch;

  h.queue.push(async () => ({ shares: [makeShare('s1', { providerId: 'openai' })] }));
  await h.core.refresh('cn');
  const ep2 = h.core.capturePeerHandle(hostPeer).permissionEpoch;
  assert.notEqual(ep2, ep1);

  h.queue.push(async () => ({ shares: [makeShare('s1', { providerId: 'anthropic' })] }));
  await h.core.refresh('cn');
  const ep3 = h.core.capturePeerHandle(hostPeer).permissionEpoch;
  assert.notEqual(ep3, ep2);
  assert.notEqual(ep3, ep1);

  const beforeStatus = goodCalls;
  for (const cb of [...statusListeners]) cb('connecting');
  assert.equal(goodCalls, beforeStatus + 1);

  const beforeClose = goodCalls;
  myClients[0]!.emitFrame({ v: 1, kind: 'link-close', src: hostPeer, payload: { reason: 'revoked' } });
  assert.equal(goodCalls, beforeClose + 1);

  const beforeTeardown = goodCalls;
  h.core.guestCrossRegion.stop();
  assert.ok(goodCalls > beforeTeardown);
  assert.equal(statusListeners.size, 0);

  offBad();
  offGood();
  const afterUnsub = goodCalls;
  h.start();
  await flushMicrotasks();
  assert.equal(goodCalls, afterUnsub);
});

test('recovery /session after a rejected /session rebuilds an online WS client and restores credentialUsable', async t => {
  const BAD_CRED = 'Z'.repeat(43);
  const foreignShare = makeShare('foreign-1', { owner: { displayName: 'Foreign', avatarUrl: null, region: 'global' } });
  const hostPeer = providerShareHostPeer('s1', 'host-s1');
  const sockets: SyntheticWs[] = [];
  let status: 'online' | 'offline' = 'offline';
  let stopped = 0;
  const openSocket = (config: HostCrossRegionClientConfig) => {
    void config.getToken().then(token => {
      if (!token || !config.createWebSocket) return;
      void Promise.resolve(config.createWebSocket(config.wsUrl, { authorization: `ProviderShareGuest ${token}` })).then(ws => {
        const syn = ws as SyntheticWs;
        syn.on('open', () => { status = 'online'; });
        syn.on('close', () => { status = 'offline'; });
        sockets.push(syn);
      });
    });
  };
  const h = createHarness({
    createClient: config => ({
      start: () => openSocket(config),
      stop() { stopped += 1; status = 'offline'; },
      getStatus: () => status,
      isLinkReady: () => status === 'online',
      needsLinkRecovery: () => false,
      hasOfflineDirectPath: () => false,
      waitUntilOnline: async () => {},
      openLink: async () => ({ accepted: true }),
      invoke: async () => ({ ok: true, result: null }),
      onFrame: () => () => {},
      onPeerStreamAccepted: () => () => {},
      connectNow: () => openSocket(config),
    }),
    createWebSocket: async (url, headers) => new SyntheticWs(url, headers),
  });
  t.after(() => h.core.guestCrossRegion.stop());

  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_A,
    expiresAt: new Date(h.nowWall() + 24 * 60 * 60_000).toISOString(),
    directoryReadSupported: false,
  }));
  h.start();
  await waitFor(() => sockets.length === 1, 'ws1');
  sockets[0]!.emitOpen();
  assert.equal(h.core.inspectExecutorPeer(hostPeer)?.credentialUsable, true);

  h.queue.push(async () => ({
    shares: [makeShare('s1'), foreignShare],
    credential: BAD_CRED,
    expiresAt: new Date(h.nowWall() + 24 * 60 * 60_000).toISOString(),
    directoryReadSupported: false,
  }));
  await h.core.refresh('cn');
  assert.equal(stopped, 0);
  assert.equal(h.core.inspectExecutorPeer(hostPeer)?.credentialUsable, false);

  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_B,
    expiresAt: new Date(h.nowWall() + 24 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));
  await h.core.refresh('cn');
  await waitFor(() => sockets.length === 2, 'ws2 after recovery /session');
  assert.equal(stopped, 1);
  assert.equal(sockets[1]!.headers?.authorization, `ProviderShareGuest ${SECRET_B}`);
  sockets[1]!.emitOpen();
  assert.equal(h.core.inspectExecutorPeer(hostPeer)?.credentialUsable, true);
});

test('in-flight old-credential WS open after rotation switches immediately to the rotated credential without locking credentialUsable', async t => {
  const hostPeer = providerShareHostPeer('s1', 'host-s1');
  const sockets: SyntheticWs[] = [];
  let status: 'connecting' | 'online' | 'offline' = 'offline';
  let stopped = 0;
  const openSocket = (config: HostCrossRegionClientConfig) => {
    status = 'connecting';
    void config.getToken().then(token => {
      if (!token || !config.createWebSocket) return;
      void Promise.resolve(config.createWebSocket(config.wsUrl, { authorization: `ProviderShareGuest ${token}` })).then(ws => {
        const syn = ws as SyntheticWs;
        syn.on('open', () => { status = 'online'; });
        syn.on('close', () => { status = 'offline'; });
        sockets.push(syn);
      });
    });
  };
  const h = createHarness({
    createClient: config => ({
      start: () => openSocket(config),
      stop() { stopped += 1; status = 'offline'; },
      getStatus: () => status,
      isLinkReady: () => status === 'online',
      needsLinkRecovery: () => false,
      hasOfflineDirectPath: () => false,
      waitUntilOnline: async () => {},
      openLink: async () => ({ accepted: true }),
      invoke: async () => ({ ok: true, result: null }),
      onFrame: () => () => {},
      onPeerStreamAccepted: () => () => {},
      connectNow(_reason, opts) {
        if (opts?.keepInFlightAttempt && status === 'connecting') return;
        openSocket(config);
      },
    }),
    createWebSocket: async (url, headers) => new SyntheticWs(url, headers),
  });
  t.after(() => h.core.guestCrossRegion.stop());

  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_A,
    expiresAt: new Date(h.nowWall() + 24 * 60 * 60_000).toISOString(),
    directoryReadSupported: false,
  }));
  h.start();
  await waitFor(() => sockets.length === 1, 'ws1 connecting');
  assert.equal(sockets[0]!.headers?.authorization, `ProviderShareGuest ${SECRET_A}`);

  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_B,
    expiresAt: new Date(h.nowWall() + 24 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));
  await h.core.refresh('cn');
  assert.equal(sockets.length, 1);

  sockets[0]!.emitOpen();
  await waitFor(() => sockets.length === 2, 'ws2 switched from stale connecting socket');
  assert.equal(stopped, 1);
  assert.equal(sockets[1]!.headers?.authorization, `ProviderShareGuest ${SECRET_B}`);
  sockets[1]!.emitOpen();
  assert.equal(h.core.inspectExecutorPeer(hostPeer)?.credentialUsable, true);
});

test('local client start failure during proactive online credential rotation keeps rotated credential and recovers via /directory', async t => {
  const hostPeer = providerShareHostPeer('s1', 'host-s1');
  const sockets: SyntheticWs[] = [];
  let status: 'online' | 'offline' = 'offline';
  let startAttempts = 0;
  const openSocket = (config: HostCrossRegionClientConfig) => {
    void config.getToken().then(token => {
      if (!token || !config.createWebSocket) return;
      void Promise.resolve(config.createWebSocket(config.wsUrl, { authorization: `ProviderShareGuest ${token}` })).then(ws => {
        const syn = ws as SyntheticWs;
        syn.on('open', () => { status = 'online'; });
        syn.on('close', () => { status = 'offline'; });
        sockets.push(syn);
      });
    });
  };
  const h = createHarness({
    createClient: config => ({
      start() {
        startAttempts += 1;
        if (startAttempts === 2) throw new Error('local rotated client startup failed');
        openSocket(config);
      },
      stop() { status = 'offline'; },
      getStatus: () => status,
      isLinkReady: () => status === 'online',
      needsLinkRecovery: () => false,
      hasOfflineDirectPath: () => false,
      waitUntilOnline: async () => {},
      openLink: async () => ({ accepted: true }),
      invoke: async () => ({ ok: true, result: null }),
      onFrame: () => () => {},
      onPeerStreamAccepted: () => () => {},
      connectNow: () => openSocket(config),
    }),
    createWebSocket: async (url, headers) => new SyntheticWs(url, headers),
  });
  t.after(() => h.core.guestCrossRegion.stop());

  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_A,
    expiresAt: new Date(h.nowWall() + 24 * 60 * 60_000).toISOString(),
    directoryReadSupported: false,
  }));
  h.start();
  await waitFor(() => sockets.length === 1, 'ws1');
  sockets[0]!.emitOpen();

  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_B,
    expiresAt: new Date(h.nowWall() + 24 * 60 * 60_000).toISOString(),
    directoryReadSupported: true,
  }));
  await h.core.refresh('cn');
  assert.equal(startAttempts, 2);
  assert.equal(h.core.activeClientCount(), 0);
  assert.equal(h.core.guestCrossRegion.isShareListUnavailable('s1'), true);
  assert.deepEqual(h.requests.map(r => r.path), ['/session', '/session']);

  h.queue.push(async () => ({ shares: [makeShare('s1')] }));
  h.advance(60_000);
  await h.timers.fireNext();
  await waitFor(() => sockets.length === 2, 'ws2 after /directory recovery');
  assert.deepEqual(h.requests.map(r => r.path), ['/session', '/session', '/directory']);
  assert.equal(h.requests[2]!.credential, SECRET_B);
  assert.equal(sockets[1]!.headers?.authorization, `ProviderShareGuest ${SECRET_B}`);
  sockets[1]!.emitOpen();
  assert.equal(h.core.inspectExecutorPeer(hostPeer)?.credentialUsable, true);
});

test('capturePeerHandle allowPendingSocket separates wait eligibility from credential dispatch gate and pins endpoint, expiry, hold, and credential generation', async t => {
  const hostPeer = providerShareHostPeer('s1', 'host-s1');
  const sockets: SyntheticWs[] = [];
  let currentBase = 'https://link.cn.fixture.invalid/';
  const h = createHarness({
    peerBase: async () => currentBase,
    createClient: config => {
      let clientStatus: 'connecting' | 'online' | 'stopped' = 'connecting';
      const openSocket = () => {
        void config.getToken().then(token => {
          if (!token || !config.createWebSocket) return;
          void Promise.resolve(config.createWebSocket(config.wsUrl, { authorization: `ProviderShareGuest ${token}` })).then(ws => {
            const syn = ws as SyntheticWs;
            syn.on('open', () => { clientStatus = 'online'; });
            syn.on('close', () => { if (clientStatus !== 'stopped') clientStatus = 'connecting'; });
            sockets.push(syn);
          });
        });
      };
      return {
        start: () => openSocket(),
        stop() { clientStatus = 'stopped'; },
        getStatus: () => clientStatus,
        isLinkReady: () => clientStatus === 'online',
        needsLinkRecovery: () => false,
        hasOfflineDirectPath: () => false,
        waitUntilOnline: async () => {},
        openLink: async () => ({ accepted: true }),
        invoke: async () => ({ ok: true, result: null }),
        onFrame: () => () => {},
        onPeerStreamAccepted: () => () => {},
        connectNow: () => openSocket(),
      };
    },
    createWebSocket: async (url, headers) => new SyntheticWs(url, headers),
  });
  t.after(() => h.core.guestCrossRegion.stop());

  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_A,
    expiresAt: new Date(h.nowWall() + 60_000).toISOString(),
    directoryReadSupported: false,
  }));
  h.start();
  await waitFor(() => sockets.length === 1, 'ws1 created');

  assert.throws(
    () => h.core.capturePeerHandle(hostPeer, { expectedHostDeviceId: 'host-s1', requireCredential: true }),
    /ACCESS_REVOKED|cross-region guest credential changed/,
    'strict capture without allowPendingSocket rejects while socket is pending',
  );
  const waitHandle = h.core.capturePeerHandle(hostPeer, {
    expectedHostDeviceId: 'host-s1',
    requireCredential: true,
    allowPendingSocket: true,
  });
  waitHandle.assertWaitable?.();
  assert.throws(
    () => waitHandle.assertActive(),
    /ACCESS_REVOKED|cross-region guest credential changed/,
    'assertActive still enforces activeSocketCredential match before open',
  );

  h.advance(60_001);
  assert.throws(
    () => waitHandle.assertWaitable?.(),
    /ACCESS_REVOKED|cross-region guest credential changed/,
    'expired credential fails wait gate immediately',
  );
  h.advance(-60_001);
  waitHandle.assertWaitable?.();

  sockets[0]!.emitOpen();
  waitHandle.assertActive();
  assert.equal(h.core.inspectExecutorPeer(hostPeer)?.credentialUsable, true);

  currentBase = 'https://link-alt.cn.fixture.invalid/';
  h.queue.push(async () => ({
    shares: [makeShare('s1')],
    credential: SECRET_A,
    expiresAt: new Date(h.nowWall() + 60_000).toISOString(),
    directoryReadSupported: false,
  }));
  await h.core.refresh('cn');
  assert.throws(
    () => waitHandle.assertWaitable?.(),
    /ACCESS_REVOKED|not available/,
    'endpoint apiBase change invalidates wait gate',
  );

  const handleAfterBaseSwap = h.core.capturePeerHandle(hostPeer, {
    expectedHostDeviceId: 'host-s1',
    requireCredential: true,
    allowPendingSocket: true,
  });
  handleAfterBaseSwap.assertWaitable?.();
  h.state.writable = false;
  assert.throws(() => handleAfterBaseSwap.assertWaitable?.(), /ACCESS_REVOKED|not available/, 'hold/unwritable permanently fails wait gate');
  h.state.writable = true;
  assert.throws(() => handleAfterBaseSwap.assertWaitable?.(), /ACCESS_REVOKED|not available/, 'wait gate stays invalidated after hold teardown');
});
