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
import { crossRegionParityShare } from '../../../desktop/src/main/device-link/__tests__/providerShareCrossRegionParity.ts';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.ts';
import { createHostProviderShareGuest } from '../agent/provider-share-received.ts';
import type { HostCrossRegionClientConfig, HostCrossRegionLinkClient } from '../agent/wave4/providerShareCrossRegionLiveCore.ts';
import type { createHostServerApi } from '../server-api.js';
import { createHostShareCatalogWiring } from './provider-share-catalog-wiring.ts';
import { createHostShareOwnerCatalogPush } from './provider-share-catalog-push.ts';
import { createHostProviderShareEvents } from './provider-share-events.ts';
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

test('live cross-region assembly feeds real guestCatalogChangedFor route, writes marker without credential, and isolates generations on hold', async t => {
  const f = createAssemblyFixture(t);
  const catalogCallbacks: string[] = [];
  const ownerStamp = () => ({ dataOwnerId: f.state.userId, ownerGeneration: f.state.ownerGeneration });
  const wiring = createHostShareCatalogWiring({
    createEvents: () => createHostProviderShareEvents({
      publish: () => {},
      ownerStamp,
      selfDeviceId: () => 'device-1',
      memberNotes: { readStrict: async () => ({}) },
    }),
    createCatalogPush: () => createHostShareOwnerCatalogPush({
      publish: () => {},
      ownerStamp,
      notifyRemotePush: (deviceId, channel) => f.remotePushes.push({ deviceId, channel }),
    }),
    ownerStamp,
    authRealm: () => 'global',
    isHeld: () => !f.state.writable,
    isWritable: () => f.state.writable,
  });

  const runtimeListeners = new Set<() => void>();
  let guestRef: ReturnType<typeof createHostProviderShareGuest> | null = null;
  const detach = wiring.shareEvents.attach({
    owner: { capture: () => () => {} },
    authority: {
      current: () => f.state.writable,
    },
    lifecycle: {
      runtimeKey: () => 'rt-1',
      owner: () => null,
      onRuntimeChanged: fn => { runtimeListeners.add(fn); return () => runtimeListeners.delete(fn); },
    },
    access: {
      ownedShares: () => [],
      onOwnedChanged: () => () => {},
      onReceivedChanged: fn => guestRef ? guestRef.onChanged(fn) : () => {},
      receivedShares: () => guestRef ? {
        list: () => guestRef!.list(),
        accessEpoch: shareId => guestRef!.accessEpoch(shareId),
        state: () => guestRef!.state(),
        removed: shareId => guestRef!.removed(shareId),
        snapshot: recovery => guestRef!.snapshot(recovery),
        requests: () => guestRef!.requests,
        reads: () => guestRef!.reads,
        notifyCatalogChanged: id => guestRef!.notifyCatalogChanged(id),
        onCatalogChanged: fn => guestRef!.onCatalogChanged(fn),
      } : null,
    },
  });
  t.after(() => detach());

  const guest = createHostProviderShareGuest({
    serverApi: f.serverApi,
    endpoint: () => ENDPOINTS.global.deviceLinkApiBaseUrl!,
    authorityOwnerKey: () => `global:${f.state.userId}`,
    ownerScopeKey: () => `global:${f.state.userId}`,
    ownerLifetime: () => f.state.ownerGeneration,
    ownerPushStamp: ownerStamp,
    shareOwnerKey: () => `global:${f.state.userId}`,
    isAuthenticated: () => !!f.state.userId,
    isBoundaryPending: () => false,
    isProfileHeld: () => !f.state.writable,
    authRealm: () => 'global',
    encryptedSharing: () => false,
    sharingPolicyGeneration: () => 1,
    crossRegion: f.liveAssembly.guestCrossRegion,
    guestEvents: {
      settled: () => {},
      catalogChanged: wiring.shareEvents.guestEventsFor(() => true).catalogChanged,
    },
  });
  guestRef = guest;
  t.after(() => guest.stop());
  guest.onCatalogChanged(deviceId => catalogCallbacks.push(deviceId));

  guest.start({ userDataDir: f.userDataDir });
  await f.liveAssembly.guestCrossRegion.waitForReceived();
  await guest.refresh('startup');

  assert.equal(f.clients.length, 1);
  assert.equal(guest.list().length, 1);
  assert.equal(guest.list()[0].shareId, 'share-cn-1');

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
  f.invalidate();
  assert.equal(f.clients[0].stopped, 1);
  f.clients[0].emitFrame({ v: 1, kind: 'push', src: hostPeer, payload: { channel: 'maker:provider:changed' } });
  assert.equal(f.remotePushes.length, 1);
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

test('dormancy source contract: cross-region live module has zero production importers and does not modify B8 core', () => {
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
        const rel = path.relative(repoRoot, full);
        if (rel === 'apps/host/src/assembly/provider-share-guest-cross-region-live.ts'
          || rel === 'apps/host/src/agent/wave4/providerShareCrossRegionLiveCore.ts'
          || rel === 'apps/host/src/agent/wave4/providerShareCrossRegionInvokeCore.ts') continue;
        if (pattern.test(fs.readFileSync(full, 'utf8'))) offenders.push(rel);
      }
    }
  };
  for (const root of scanRoots) walk(root);
  assert.deepEqual(offenders, []);
});
