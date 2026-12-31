import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  DeviceLinkError,
  providerShareHostPeer,
  type Envelope,
  type InvokeResultPayload,
  type ProviderShareReceived,
} from '@cindy/device-link';
import {
  crossRegionAccountKey,
  type CrossRegionMarkerFs,
} from '../../../desktop/src/main/device-link/providerShareCrossRegionCore.ts';
import { crossRegionParityShare } from '../../../desktop/src/main/device-link/__tests__/providerShareCrossRegionParity.ts';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.ts';
import type { HostCrossRegionClientConfig, HostCrossRegionLinkClient } from '../agent/wave4/providerShareCrossRegionLiveCore.ts';
import type { createHostServerApi } from '../server-api.js';
import {
  createHostProviderShareGuestCrossRegionLive,
  type HostCrossRegionEndpoints,
  type HostCrossRegionGuestLiveDeps,
} from './provider-share-guest-cross-region-live.ts';

const SECRET_CREDENTIAL = 'S'.repeat(43);
const INVITATION = 'I'.repeat(43);
const REQUEST_TOKEN = 'R'.repeat(43);
const ENDPOINTS: Record<'cn' | 'global', HostCrossRegionEndpoints> = {
  global: { authApiBaseUrl: 'https://auth.global.fixture.invalid/', deviceLinkApiBaseUrl: 'https://link.global.fixture.invalid/' },
  cn: { authApiBaseUrl: 'https://auth.cn.fixture.invalid/', deviceLinkApiBaseUrl: 'https://link.cn.fixture.invalid/' },
};

class SyntheticClient implements HostCrossRegionLinkClient {
  status = 'idle';
  stopped = 0;
  private readonly frames = new Set<(frame: Envelope) => void>();
  private readonly streams = new Set<(peer: string, streamId: string) => void>();
  constructor(readonly config: HostCrossRegionClientConfig) {}
  start(): void { this.status = 'online'; }
  stop(): void { this.stopped += 1; this.status = 'stopped'; }
  getStatus(): string { return this.status; }
  onFrame(cb: (frame: Envelope) => void): () => void {
    this.frames.add(cb);
    return () => this.frames.delete(cb);
  }
  onPeerStreamAccepted(cb: (peer: string, streamId: string) => void): () => void {
    this.streams.add(cb);
    return () => this.streams.delete(cb);
  }
  emitFrame(frame: Envelope): void { for (const cb of [...this.frames]) cb(frame); }
  emitStreamAccepted(peer: string): void { for (const cb of [...this.streams]) cb(peer, 's1'); }
  isLinkReady(): boolean { return this.status === 'online'; }
  needsLinkRecovery(): boolean { return false; }
  hasOfflineDirectPath(): boolean { return false; }
  async waitUntilOnline(): Promise<void> {}
  async openLink(): Promise<unknown> { return { accepted: true }; }
  invokeCalls = 0;
  openCalls = 0;
  nextInvoke?: (options?: { onRequestWritten?: () => void }) => Promise<InvokeResultPayload>;
  async invoke(
    _dst: string,
    _payload: { channel: string; args: unknown[] },
    _timeoutMs?: number,
    options?: { preSend?: () => void; onRequestWritten?: () => void; cancelBeforeWrite?: AbortSignal },
  ): Promise<InvokeResultPayload> {
    options?.preSend?.();
    options?.cancelBeforeWrite?.throwIfAborted();
    this.invokeCalls += 1;
    if (this.nextInvoke) {
      const fn = this.nextInvoke;
      this.nextInvoke = undefined;
      return fn(options);
    }
    options?.onRequestWritten?.();
    return { ok: true, result: { echoed: true } };
  }
}

function createAssemblyFixture(t: TestContext, overrides: Partial<HostCrossRegionGuestLiveDeps> = {}) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-cross-live-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const state = {
    userId: 'user-1' as string | null,
    epoch: 'epoch-1' as string | null,
    hold: 1,
    writable: true,
    ownerGeneration: 1,
    shares: [crossRegionParityShare('share-cn-1', 'cn')] as ProviderShareReceived[],
    localShares: [] as ProviderShareReceived[],
  };
  const listeners = new Set<() => void>();
  const clients: SyntheticClient[] = [];
  const calls: Array<{ path: string; baseUrl?: unknown; headers?: Record<string, string> }> = [];
  const remotePushes: Array<{ deviceId: string; channel: string }> = [];
  const serverApi = (async (reqPath: string, init: { baseUrl?: unknown; headers?: Record<string, string>; beforeDispatch?: () => void }) => {
    init.beforeDispatch?.();
    calls.push({ path: reqPath, baseUrl: init.baseUrl, headers: init.headers });
    if (reqPath === '/api/me/identity-card') return { card: 'card-1' };
    if (reqPath === '/api/device-link/provider-shares/received') return { shares: state.localShares };
    if (reqPath === '/api/device-link/provider-shares/x/session') {
      return {
        shares: state.shares,
        credential: state.shares.length > 0 ? SECRET_CREDENTIAL : null,
        expiresAt: '2999-01-01T00:00:00.000Z',
        directoryReadSupported: true,
      };
    }
    if (reqPath === '/api/device-link/provider-shares/x/directory') return { shares: state.shares };
    if (reqPath === '/api/device-link/provider-shares/x/requests') {
      return {
        requestId: 'req-1',
        status: 'pending',
        pairingCode: '1234',
        expiresAt: '2999-01-01T00:00:00.000Z',
        requestToken: REQUEST_TOKEN,
      };
    }
    if (reqPath === '/api/device-link/provider-shares/x/availability/share-cn-1/allocate') {
      return { assignment: { executorDeviceId: 'standby-1' } };
    }
    if (reqPath === '/api/device-link/provider-shares/x/availability/share-cn-1/conflict') {
      throw Object.assign(new Error('conflict'), { statusCode: 409, code: 'CONFLICT' });
    }
    if (reqPath.endsWith('/leave')) return {};
    return {};
  }) as unknown as ReturnType<typeof createHostServerApi>;

  const liveAssembly = createHostProviderShareGuestCrossRegionLive({
    serverApi,
    authRealm: () => 'global',
    userId: () => state.userId,
    epoch: () => state.epoch,
    onScopeChange: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    userDataDir,
    device: () => ({ id: 'device-1', name: 'Host Desk', platform: 'darwin' }),
    writable: () => { if (!state.writable) throw createIpcError('PRECONDITION_FAILED', 'held'); },
    isWritable: () => state.writable,
    holdGeneration: () => state.hold,
    changed: () => {},
    endpoints: region => ENDPOINTS[region],
    appVersion: () => '1.0.0',
    createClient: cfg => {
      const client = new SyntheticClient(cfg);
      clients.push(client);
      return client;
    },
    ...overrides,
  });

  t.after(() => liveAssembly.guestCrossRegion.stop());

  return {
    userDataDir,
    state,
    clients,
    calls,
    remotePushes,
    serverApi,
    liveAssembly,
    invalidate() { for (const fn of [...listeners]) fn(); },
  };
}

test('live cross-region assembly feeds injected guestCatalogChangedFor route, writes marker without credential, and isolates generations on hold', async t => {
  const f = createAssemblyFixture(t);
  const catalogCallbacks: string[] = [];
  const guestCatalogChangedFor = (isCurrent: () => boolean) => (agentDeviceId: string) => {
    if (!isCurrent()) return;
    f.remotePushes.push({ deviceId: agentDeviceId, channel: 'maker:provider:changed' });
    catalogCallbacks.push(agentDeviceId);
  };
  const activeGeneration = f.state.ownerGeneration;
  const catalogChanged = guestCatalogChangedFor(() => f.state.writable && f.state.ownerGeneration === activeGeneration);
  let changedEvents = 0;

  f.liveAssembly.guestCrossRegion.start(
    {
      changed: () => { changedEvents += 1; },
      catalogChanged,
      peerRestart: () => {},
    },
    { userDataDir: f.userDataDir },
  );
  assert.equal(await f.liveAssembly.guestCrossRegion.waitForReceived(), true);

  assert.equal(f.clients.length, 1);
  assert.ok(changedEvents >= 1);
  const received = f.liveAssembly.guestCrossRegion.received();
  assert.equal(received.length, 1);
  assert.equal(received[0].shareId, 'share-cn-1');

  const markerPath = path.join(f.userDataDir, 'remote-agent', 'provider-share-regions.json');
  const markerText = fs.readFileSync(markerPath, 'utf8');
  assert.equal(markerText.includes(SECRET_CREDENTIAL), false);
  assert.match(markerText, /"cn"/);

  const hostPeer = providerShareHostPeer('share-cn-1', 'owner-pc');
  f.clients[0].emitFrame({ v: 1, kind: 'push', src: hostPeer, payload: { channel: 'maker:provider:changed' } });
  assert.deepEqual(f.remotePushes, [{ deviceId: 'share:share-cn-1', channel: 'maker:provider:changed' }]);
  assert.deepEqual(catalogCallbacks, ['share:share-cn-1']);

  f.state.writable = false;
  f.state.hold += 1;
  f.state.ownerGeneration += 1;
  f.invalidate();
  assert.equal(f.clients[0].stopped, 1);
  f.clients[0].emitFrame({ v: 1, kind: 'push', src: hostPeer, payload: { channel: 'maker:provider:changed' } });
  assert.equal(f.remotePushes.length, 1);
  assert.equal(catalogCallbacks.length, 1);
});

test('wrapped B8 local requests delegate sendRequest and route leave through live teardown', async t => {
  const f = createAssemblyFixture(t);
  f.liveAssembly.guestCrossRegion.start({ changed: () => {}, catalogChanged: () => {}, peerRestart: () => {} }, { userDataDir: f.userDataDir });
  await f.liveAssembly.guestCrossRegion.waitForReceived();
  assert.equal(f.clients.length, 1);

  const reqs = f.liveAssembly.local.requests(() => {}, () => {});
  const created = await reqs.sendRequest('cn', INVITATION);
  assert.equal(created.state.requestId, 'req-1');

  f.state.shares = [];
  let left = false;
  const ok = await reqs.leave('member-share-cn-1', () => { left = true; });
  assert.equal(ok, true);
  assert.equal(left, true);
  assert.equal(f.clients[0].stopped, 1);
  assert.equal(f.liveAssembly.live.activeClientCount(), 0);
});

test('live assembly invoke ports enforce delivery safety, preserve 409 on availability, and survive slowfs marker persistence + hold handover', async t => {
  const f = createAssemblyFixture(t);
  f.liveAssembly.guestCrossRegion.start({ changed: () => {}, catalogChanged: () => {}, peerRestart: () => {} }, { userDataDir: f.userDataDir });
  await f.liveAssembly.guestCrossRegion.waitForReceived();

  const hostPeer = providerShareHostPeer('share-cn-1', 'owner-pc');
  assert.equal(f.liveAssembly.ports.isCrossRegionShare('share-cn-1'), true);
  assert.equal(f.liveAssembly.ports.isCrossRegionProviderShareTarget(hostPeer), true);
  assert.equal(f.liveAssembly.ports.canCancelCrossRegionInvokeBeforeWrite(hostPeer), true);

  const okReply = await f.liveAssembly.ports.crossRegionInvoke(hostPeer, 'remote-agent', [{ op: 'caps' }], 5_000);
  assert.deepEqual(okReply, { ok: true, result: { echoed: true } });

  f.clients[0].nextInvoke = async opts => {
    opts?.onRequestWritten?.();
    throw new DeviceLinkError('LINK_NOT_OPEN', 'dropped after write');
  };
  const beforeCalls = f.clients[0].invokeCalls;
  await assert.rejects(
    f.liveAssembly.ports.crossRegionInvoke(hostPeer, 'remote-agent', [{ op: 'start' }], 5_000),
    (err: unknown) => err instanceof DeviceLinkError && err.code === 'LINK_NOT_OPEN',
  );
  assert.equal(f.clients[0].invokeCalls, beforeCalls + 1);

  const allocated = await f.liveAssembly.ports.crossRegionAvailabilityRequest('share-cn-1', 'allocate', { sessionId: 's-1' }, {
    expectedErrors: [{ status: 409 }],
  });
  assert.deepEqual(allocated, { assignment: { executorDeviceId: 'standby-1' } });
  const availabilityHeader = f.calls.find(c => c.path.includes('/availability/share-cn-1/allocate'))?.headers?.Authorization;
  assert.equal(availabilityHeader, `ProviderShareGuest ${SECRET_CREDENTIAL}`);

  await assert.rejects(
    f.liveAssembly.ports.crossRegionAvailabilityRequest('share-cn-1', 'conflict', {}, { expectedErrors: [{ status: 409 }] }),
    (err: { statusCode?: number; code?: string }) => err.statusCode === 409 && err.code === 'PRECONDITION_FAILED',
  );

  f.state.writable = false;
  f.state.hold += 1;
  f.invalidate();
  assert.equal(f.clients[0].stopped, 1);
  assert.equal(f.liveAssembly.ports.canCancelCrossRegionInvokeBeforeWrite(hostPeer), false);

  f.state.writable = true;
  f.state.epoch = 'epoch-2';
  f.liveAssembly.guestCrossRegion.start({ changed: () => {}, catalogChanged: () => {}, peerRestart: () => {} }, { userDataDir: f.userDataDir });
  await f.liveAssembly.guestCrossRegion.waitForReceived();
  assert.equal(f.clients.length, 2);

  const markerPath = path.join(f.userDataDir, 'remote-agent', 'provider-share-regions.json');
  const markerText = fs.readFileSync(markerPath, 'utf8');
  assert.equal(markerText.includes(SECRET_CREDENTIAL), false);
  assert.equal(JSON.parse(markerText).version, 1);

  const trace = (globalThis as Record<symbol, { seed?: unknown; first?: number[] } | undefined>)[Symbol.for('cindy.testSlowFs')];
  const first = trace?.first ?? [];
  const positive = first.filter(ms => ms > 0);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(positive.length > 0, 'missing positive slowfs delay in cross-region live assembly test');
  }
  console.log(`# slowfs-exit-trace role=cross-region-live pid=${process.pid} seed=${trace?.seed ?? 'none'} recorded=${first.length} positive=${positive.length} maxMs=${positive.length ? Math.max(...positive) : 0}`);
});

test('real assembly serializes concurrent B8 and live full marker read-modify-writes without losing updates or colliding within the same millisecond', async t => {
  const disk = new Map<string, string>();
  const ops: string[] = [];
  const otherAccount = 'b'.repeat(64);
  let activeTemp: string | null = null;
  let pauseFirstWrite = true;
  let releaseFirstWrite: (() => void) | null = null;
  const firstWriteEntered = Promise.withResolvers<void>();
  const markerFs: CrossRegionMarkerFs = {
    readText(file) {
      ops.push('read');
      return disk.get(file) ?? null;
    },
    async mkdirp() {},
    async writeFile(file, text) {
      assert.equal(activeTemp, null, `concurrent temp file collision: ${file} vs ${activeTemp}`);
      activeTemp = file;
      ops.push('write');
      if (pauseFirstWrite) {
        pauseFirstWrite = false;
        firstWriteEntered.resolve();
        await new Promise<void>(resolve => { releaseFirstWrite = resolve; });
      }
      disk.set(file, text);
    },
    async rename(from, to) {
      assert.ok(disk.has(from), `missing temp file before rename: ${from}`);
      ops.push('rename');
      disk.set(to, disk.get(from)!);
      disk.delete(from);
    },
    async remove(file) {
      ops.push('remove');
      disk.delete(file);
      if (activeTemp === file) activeTemp = null;
    },
  };

  const f = createAssemblyFixture(t, { markerFs });
  const markerPath = path.join(f.userDataDir, 'remote-agent', 'provider-share-regions.json');
  disk.set(markerPath, JSON.stringify({
    version: 1,
    accounts: { [otherAccount]: ['global'] },
    emptyAccounts: {},
    legacyField: 'keep-me',
  }));
  f.liveAssembly.guestCrossRegion.start({ changed: () => {}, catalogChanged: () => {}, peerRestart: () => {} }, { userDataDir: f.userDataDir });
  pauseFirstWrite = false;
  await f.liveAssembly.guestCrossRegion.waitForReceived();
  disk.set(markerPath, JSON.stringify({
    version: 1,
    accounts: { [otherAccount]: ['global'] },
    emptyAccounts: {},
    legacyField: 'keep-me',
  }));
  ops.length = 0;
  pauseFirstWrite = true;

  const accountKey = crossRegionAccountKey('global', 'user-1');
  const realNow = Date.now;
  Date.now = () => 1710000000000;
  try {
    const b8Write = f.liveAssembly.local.requests(() => {}, () => {}).sendRequest('cn', INVITATION);
    await firstWriteEntered.promise;
    const liveWrite = f.liveAssembly.live.markPresentAndRefresh('global');
    await Promise.resolve();
    await Promise.resolve();
    releaseFirstWrite!();
    await Promise.all([b8Write, liveWrite]);
  } finally {
    Date.now = realNow;
  }

  const saved = JSON.parse(disk.get(markerPath)!) as {
    version: number;
    accounts: Record<string, string[]>;
    legacyField?: string;
  };
  assert.equal(saved.version, 1);
  assert.equal(saved.legacyField, 'keep-me');
  assert.deepEqual(saved.accounts[otherAccount], ['global']);
  assert.deepEqual([...(saved.accounts[accountKey] ?? [])].sort(), ['cn', 'global']);
  assert.deepEqual(ops.slice(0, 8), ['read', 'write', 'rename', 'remove', 'read', 'write', 'rename', 'remove']);
});

test('shared marker queue re-checks scope and write authority before queued writes and recovers after a write failure', async t => {
  const disk = new Map<string, string>();
  let failNextWrite = false;
  let pauseWrite = false;
  let releaseWrite: (() => void) | null = null;
  let writeEntered = Promise.withResolvers<void>();
  let writesAttempted = 0;
  const markerFs: CrossRegionMarkerFs = {
    readText: file => disk.get(file) ?? null,
    async mkdirp() {},
    async writeFile(file, text) {
      writesAttempted += 1;
      if (pauseWrite) {
        pauseWrite = false;
        writeEntered.resolve();
        await new Promise<void>(resolve => { releaseWrite = resolve; });
      }
      if (failNextWrite) {
        failNextWrite = false;
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      }
      disk.set(file, text);
    },
    async rename(from, to) {
      assert.ok(disk.has(from));
      disk.set(to, disk.get(from)!);
      disk.delete(from);
    },
    async remove(file) {
      disk.delete(file);
    },
  };

  const f = createAssemblyFixture(t, { markerFs });
  const markerPath = path.join(f.userDataDir, 'remote-agent', 'provider-share-regions.json');
  const accountKey = crossRegionAccountKey('global', 'user-1');
  f.liveAssembly.guestCrossRegion.start({ changed: () => {}, catalogChanged: () => {}, peerRestart: () => {} }, { userDataDir: f.userDataDir });
  await f.liveAssembly.guestCrossRegion.waitForReceived();

  disk.set(markerPath, JSON.stringify({ version: 1, accounts: {}, emptyAccounts: {}, keep: 42 }));
  writesAttempted = 0;
  pauseWrite = true;
  failNextWrite = true;
  const failingB8 = f.liveAssembly.b8.received.markPresent('cn');
  await writeEntered.promise;
  const queuedLive = f.liveAssembly.live.markPresentAndRefresh('global');
  await Promise.resolve();
  releaseWrite!();
  await assert.rejects(failingB8, (err: { code?: string }) => err.code === 'ENOSPC');
  await queuedLive;

  const afterFailure = JSON.parse(disk.get(markerPath)!) as { accounts: Record<string, string[]>; keep?: number };
  assert.equal(afterFailure.keep, 42);
  assert.deepEqual(afterFailure.accounts[accountKey], ['global']);

  writeEntered = Promise.withResolvers<void>();
  pauseWrite = true;
  const b8InFlight = f.liveAssembly.b8.received.markPresent('cn');
  await writeEntered.promise;
  const liveQueuedHold = f.liveAssembly.live.markPresentAndRefresh('global');
  await Promise.resolve();
  const attemptsBeforeHold = writesAttempted;
  f.state.writable = false;
  f.state.hold += 1;
  f.invalidate();
  releaseWrite!();
  await Promise.allSettled([b8InFlight, liveQueuedHold]);
  assert.equal(writesAttempted, attemptsBeforeHold);

  f.state.writable = true;
  f.state.epoch = 'epoch-2';
  f.liveAssembly.guestCrossRegion.start({ changed: () => {}, catalogChanged: () => {}, peerRestart: () => {} }, { userDataDir: f.userDataDir });
  await f.liveAssembly.guestCrossRegion.waitForReceived();
  const recovered = JSON.parse(disk.get(markerPath)!) as { accounts: Record<string, string[]>; keep?: number };
  assert.equal(recovered.keep, 42);
  assert.deepEqual([...(recovered.accounts[accountKey] ?? [])].sort(), ['cn', 'global']);
});

test('the cross-region live module is loaded only by the Host share sources', () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../../..');
  const scanRoots = [
    path.join(repoRoot, 'apps/host/src'),
    path.join(repoRoot, 'apps/desktop/src'),
    path.join(repoRoot, 'packages'),
  ];
  const offenders: string[] = [];
  const pattern = /provider-share-guest-cross-region-live|providerShareCrossRegionLiveCore|providerShareCrossRegionInvokeCore/;
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(ts|tsx|mjs|js)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
        const rel = path.relative(repoRoot, full).replaceAll('\\', '/');
        if (rel === 'apps/host/src/assembly/provider-share-guest-cross-region-live.ts'
          || rel === 'apps/host/src/assembly/provider-share-guest-joint.ts'
          || rel === 'apps/host/src/assembly/provider-share-cross-region-outbound-link.ts'
          || rel === 'apps/host/src/assembly/provider-share-cross-region-executor-link.ts'
          || rel === 'apps/host/src/assembly/provider-share-cross-region-insights.ts'
          || rel === 'apps/host/src/agent/wave4/providerShareGuestJointCore.ts'
          || rel === 'apps/host/src/agent/wave4/providerShareCrossRegionLiveCore.ts'
          || rel === 'apps/host/src/agent/wave4/providerShareCrossRegionInvokeCore.ts'
          || rel === 'apps/host/src/agent/wave4/providerShareCrossRegionOutboundLinkCore.ts'
          || rel === 'apps/host/src/agent/wave4/providerShareCrossRegionExecutorLinkCore.ts'
          || rel === 'apps/host/src/agent/wave4/providerShareCrossRegionInsightsCore.ts') continue;
        let text = fs.readFileSync(full, 'utf8');
        if (/^apps\/host\/src\/assembly\/provider-share-(?:session-hooks|local-domain)\.ts$/.test(rel)) {
          text = text.replace("import type { createHostProviderShareGuestCrossRegionLive } from './provider-share-guest-cross-region-live.js';", '');
        }
        if (rel === 'apps/host/src/agent/wave4/providerShareCatalogRouteCore.ts') {
          text = text.replace("import type { HostCrossRegionInvokePorts } from './providerShareCrossRegionInvokeCore.js';", '');
        }
        if (pattern.test(text)) offenders.push(rel);
      }
    }
  };
  for (const root of scanRoots) walk(root);
  assert.deepEqual(offenders, ['apps/host/src/assembly/provider-share-host-sources.ts']);
});
