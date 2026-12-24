import assert from 'node:assert/strict';
import test from 'node:test';
import {
  providerShareHostPeer,
  type Envelope,
  type InvokeResultPayload,
  type ProviderShareReceived,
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
