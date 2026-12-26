import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  DeviceLinkError,
  providerShareGuestPeer,
  providerShareHostPeer,
  type Envelope,
  type InvokeResultPayload,
  type ProviderShareOwned,
  type ProviderShareReceived,
} from '@cindy/device-link';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import {
  crossRegionAccountKey,
  type CrossRegionMarkerFs,
} from '../../../desktop/src/main/device-link/providerShareCrossRegionCore.ts';
import { crossRegionParityShare } from '../../../desktop/src/main/device-link/__tests__/providerShareCrossRegionParity.ts';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.js';
import { CONTROLLED_MODEL_CATALOG_CHANGED } from '../../../desktop/src/shared/controlledModelCatalog.js';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import { DEVICE_LINK_PUSH } from '../../../desktop/src/shared/deviceLinkIpc.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.ts';
import type { HostCrossRegionClientConfig, HostCrossRegionLinkClient } from '../agent/wave4/providerShareCrossRegionLiveCore.ts';
import type { createHostServerApi } from '../server-api.js';
import { createCrossRegionShareExecutorLink } from '../agent/wave4/providerShareCrossRegionExecutorLinkCore.ts';
import type { HostCrossRegionEndpoints } from './provider-share-guest-cross-region.ts';
import { createHostShareGuestJoint } from './provider-share-guest-joint.ts';
import { createSharePeerPushRouter } from '../device-link/sharePeerPushCore.ts';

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
  invokeCalls = 0;
  connectionEpoch = 1;
  peerLinkGeneration = 1;
  outboundClosed = false;
  connectNowCalls: Array<{ reason?: string; keepInFlightAttempt?: boolean }> = [];
  peerLinkGenerationDsts: string[] = [];
  outboundClosedDsts: string[] = [];
  waitCalls: Array<{ timeoutMs?: number; signal?: AbortSignal }> = [];
  nextInvoke?: (options?: { onRequestWritten?: () => void }) => Promise<InvokeResultPayload>;
  private readonly frames = new Set<(frame: Envelope) => void>();
  private readonly streams = new Set<(peer: string, streamId: string) => void>();
  private readonly statuses = new Set<(status: string) => void>();
  constructor(readonly config: HostCrossRegionClientConfig) {}
  start(): void { this.status = 'online'; }
  stop(): void { this.stopped += 1; this.status = 'stopped'; }
  getStatus(): string { return this.status; }
  connectNow(reason?: string, opts?: { overrideCongestionCooldown?: boolean; keepInFlightAttempt?: boolean }): void {
    this.connectNowCalls.push({ reason, keepInFlightAttempt: opts?.keepInFlightAttempt });
    if (this.status !== 'online') this.start();
  }
  getConnectionEpoch(): number { return this.connectionEpoch; }
  getPeerLinkGeneration(dst: string): number {
    this.peerLinkGenerationDsts.push(dst);
    return this.peerLinkGeneration;
  }
  isOutboundExplicitlyClosed(dst: string): boolean {
    this.outboundClosedDsts.push(dst);
    return this.outboundClosed;
  }
  onStatusChange(cb: (status: string) => void): () => void {
    this.statuses.add(cb);
    return () => this.statuses.delete(cb);
  }
  emitStatus(status: string): void {
    this.status = status;
    for (const cb of [...this.statuses]) cb(status);
  }
  onFrame(cb: (frame: Envelope) => void): () => void {
    this.frames.add(cb);
    return () => this.frames.delete(cb);
  }
  onPeerStreamAccepted(cb: (peer: string, streamId: string) => void): () => void {
    this.streams.add(cb);
    return () => this.streams.delete(cb);
  }
  emitFrame(frame: Envelope): void { for (const cb of [...this.frames]) cb(frame); }
  isLinkReady(): boolean { return this.status === 'online'; }
  needsLinkRecovery(): boolean { return false; }
  hasOfflineDirectPath(): boolean { return false; }
  waitUntilOnline(timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    this.waitCalls.push({ timeoutMs, signal });
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.status === 'online') return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => { cleanup(); reject(signal?.reason); };
      const off = this.onStatusChange(status => {
        if (status === 'online') { cleanup(); resolve(); }
        else if (status === 'stopped') { cleanup(); reject(new DeviceLinkError('NOT_CONNECTED', 'client stopped')); }
      });
      const cleanup = () => {
        off();
        signal?.removeEventListener('abort', onAbort);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
  async openLink(): Promise<unknown> { return { accepted: true }; }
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

function sameRegionShare(shareId: string, hostDeviceId: string, region: 'cn' | 'global'): ProviderShareReceived {
  return {
    ...crossRegionParityShare(shareId, region),
    hostDeviceId,
    providerId: 'anthropic',
    providerLabel: 'Anthropic',
    deviceName: 'SameRegionPC',
    status: 'active',
    hostOnline: true,
    owner: { displayName: 'SameOwner', avatarUrl: null, region },
  };
}

function createJointFixture(t: TestContext, options: { markerFs?: CrossRegionMarkerFs } = {}) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-share-joint-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const state = {
    owner: { dataOwnerId: 'owner-1', ownerGeneration: 1 } as DataOwnerPushStamp | null,
    userId: 'user-1' as string | null,
    realm: 'global' as 'cn' | 'global',
    connected: true,
    authenticated: true,
    boundaryPending: false,
    held: false,
    writable: true,
    holdGeneration: 1,
    ownerLifetime: 1,
    policyGeneration: 1,
    epoch: 'epoch-1' as string | null,
    sameShares: [sameRegionShare('share-local-1', 'owner-local-pc', 'global')] as ProviderShareReceived[],
    crossShares: [crossRegionParityShare('share-cn-1', 'cn')] as ProviderShareReceived[],
    crossCredential: SECRET_CREDENTIAL,
    crossDirectoryReadSupported: true,
    ownedShares: [] as ProviderShareOwned[],
    allowedPeers: new Set<string>([providerShareHostPeer('share-local-1', 'owner-local-pc')]),
  };
  const boundaryListeners = new Set<() => void>();
  const clients: SyntheticClient[] = [];
  let failNextPublish = false;
  const published: Array<{ channel: string; payload: unknown; ownerStamp: DataOwnerPushStamp }> = [];
  const remotePushes: Array<{ deviceId: string; channel: string }> = [];
  const calls: Array<{ path: string; method?: string; headers?: Record<string, string> }> = [];
  const peerRestarts: unknown[] = [];

  const serverApi = (async (reqPath: string, init: { method?: string; headers?: Record<string, string>; beforeDispatch?: () => void }) => {
    init.beforeDispatch?.();
    calls.push({ path: reqPath, method: init.method, headers: init.headers });
    if (reqPath === '/api/me/identity-card') return { card: 'card-1' };
    if (reqPath === '/api/device-link/provider-shares/received') return { shares: state.sameShares };
    if (reqPath === '/api/device-link/provider-shares/owned') return { shares: state.ownedShares };
    if (reqPath === '/api/device-link/provider-shares/x/session') {
      return {
        shares: state.crossShares,
        credential: state.crossCredential,
        expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
        directoryReadSupported: state.crossDirectoryReadSupported,
      };
    }
    if (reqPath === '/api/device-link/provider-shares/x/directory') {
      return { shares: state.crossShares };
    }
    if (reqPath === '/api/device-link/provider-shares/x/requests') {
      return {
        requestId: 'req-joint-1',
        status: 'pending',
        pairingCode: '2468',
        expiresAt: '2030-01-01T00:00:00.000Z',
        requestToken: REQUEST_TOKEN,
      };
    }
    if (reqPath.includes('/availability/share-cn-1/allocate')) {
      return { assignment: { executorDeviceId: 'standby-1' } };
    }
    if (reqPath.includes('/availability/share-cn-1/conflict')) {
      throw Object.assign(createIpcError('PRECONDITION_FAILED', 'busy'), { statusCode: 409 });
    }
    if (reqPath.endsWith('/leave')) return {};
    throw new Error(`unexpected serverApi path: ${reqPath}`);
  }) as unknown as ReturnType<typeof createHostServerApi>;

  const joint = createHostShareGuestJoint({
    lifecycle: {
      userDataDir,
      connected: () => state.connected,
      effects: {
        activeControllers: () => [],
        async forgetDirect(_target, check) { check(); return false; },
        async abortControllers() {},
        async purgeControllers(_match, _strict, check) { check(); },
        async pruneReshares(_match, check) { check(); },
        async reconcileLinked() {},
        withWriter: async fn => fn(undefined as never),
      },
      onBoundary(listener) {
        boundaryListeners.add(listener);
        return () => { boundaryListeners.delete(listener); };
      },
      onMembershipChange: () => () => undefined,
      lists: {
        serverApi,
        endpoint: () => ENDPOINTS[state.realm].deviceLinkApiBaseUrl!.replace(/\/$/, ''),
        authorityOwnerKey: () => state.owner?.dataOwnerId ?? '',
        ownerScopeKey: () => `${state.owner?.dataOwnerId ?? ''}:${state.owner?.ownerGeneration ?? 0}`,
        ownerLifetime: () => state.ownerLifetime,
        ownerPushStamp: () => state.owner ?? { dataOwnerId: '', ownerGeneration: 0 },
        shareOwnerKey: () => state.owner?.dataOwnerId ?? '',
        isAuthenticated: () => state.authenticated,
        isBoundaryPending: () => state.boundaryPending,
        isProfileHeld: () => state.held,
        authRealm: () => state.realm,
        encryptedSharing: () => false,
        sharingPolicyGeneration: () => state.policyGeneration,
      },
      owned: {
        profileHoldGeneration: () => state.holdGeneration,
        selfDeviceId: () => 'host-device-1',
        remoteControlEnabled: () => true,
        providerRemote: () => true,
      },
      directory: {
        revocation: () => null,
        read: async () => { throw new Error('unexpected directory read'); },
      },
    },
    crossRegion: {
      userId: () => state.userId,
      epoch: () => state.epoch,
      device: () => ({ id: 'host-device-1', name: 'HostMac', platform: 'darwin' }),
      appVersion: () => '1.0.0',
      writable: () => {
        if (!state.writable || state.held) throw createIpcError('PRECONDITION_FAILED', 'held');
      },
      isWritable: () => state.writable && !state.held,
      endpoints: region => ENDPOINTS[region],
      createClient: config => {
        const client = new SyntheticClient(config);
        clients.push(client);
        return client;
      },
      ...(options.markerFs ? { markerFs: options.markerFs } : {}),
    },
    events: {
      publish: event => {
        if (failNextPublish) {
          failNextPublish = false;
          throw new Error('publish-boom');
        }
        published.push({ channel: event.channel, payload: event.payload, ownerStamp: event.ownerStamp });
      },
      notifyRemotePush: (deviceId, channel) => remotePushes.push({ deviceId, channel }),
      approvalWindows: () => null,
      memberNotes: { readStrict: async () => ({}) },
    },
    ownerStamp: () => state.owner,
    owner: {
      capture: () => () => {
        if (!state.writable || state.held || !state.connected) throw createIpcError('PRECONDITION_FAILED', 'fenced');
      },
    },
    authority: { current: () => state.writable && !state.held && state.connected },
    isPeerAllowed: srcPeer => state.allowedPeers.has(srcPeer),
    onBoundaryChanged(listener) {
      boundaryListeners.add(listener);
      return () => boundaryListeners.delete(listener);
    },
    onPeerRestart: event => peerRestarts.push(event),
  });

  t.after(async () => { await joint.stop(); });

  return {
    userDataDir,
    state,
    joint,
    clients,
    published,
    remotePushes,
    calls,
    peerRestarts,
    emitBoundary() { for (const fn of [...boundaryListeners]) fn(); },
    armPublishFailure() { failNextPublish = true; },
  };
}

async function waitForReceivedReady(joint: ReturnType<typeof createJointFixture>['joint']) {
  const ready = async () => {
    const received = joint.lifecycle.live()?.receivedShares;
    if (!received) return false;
    await received.requests.refresh('test-ready');
    await joint.crossRegionLive.guestCrossRegion.waitForReceived();
    return true;
  };
  if (await ready()) return;
  await new Promise<void>(resolve => {
    const off = joint.lifecycle.onRuntimeChanged(() => {
      if (joint.lifecycle.live()?.receivedShares) {
        off();
        resolve();
      }
    });
    if (joint.lifecycle.live()?.receivedShares) {
      off();
      resolve();
    }
  });
  assert.equal(await ready(), true, 'receivedShares did not become ready');
}

test('full-chain joint assembly wires single subscription, same/cross-region deduped catalog notifications, reconnect refresh, and outbound invoke', async t => {
  const f = createJointFixture(t);
  assert.equal(await f.joint.start(), true);
  assert.equal(await f.joint.start(), true);
  await waitForReceivedReady(f.joint);

  assert.equal(f.joint.isAttached(), true);
  assert.equal(f.clients.length, 1);

  const localPeer = providerShareHostPeer('share-local-1', 'owner-local-pc');
  const inbound = f.joint.createInboundPeerPushHandler(() => true);
  assert.equal(inbound(localPeer, MAKER_PUSH.PROVIDER_CHANGED, 'env-same-1'), true);
  assert.equal(inbound(localPeer, MAKER_PUSH.PROVIDER_CHANGED, 'env-same-1'), false);
  assert.deepEqual(f.remotePushes, [{ deviceId: 'share:share-local-1', channel: MAKER_PUSH.PROVIDER_CHANGED }]);
  assert.equal(
    f.published.filter(e => e.channel === DEVICE_LINK_PUSH.REMOTE_PUSH && (e.payload as { deviceId?: string })?.deviceId === 'share:share-local-1').length,
    1,
  );
  assert.equal(f.published.filter(e => e.channel === CONTROLLED_MODEL_CATALOG_CHANGED).length, 1);

  const crossPeer = providerShareHostPeer('share-cn-1', 'owner-pc');
  f.clients[0].emitFrame({ v: 1, id: 'env-cross-1', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
  f.clients[0].emitFrame({ v: 1, id: 'env-cross-1', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
  assert.deepEqual(f.remotePushes, [
    { deviceId: 'share:share-local-1', channel: MAKER_PUSH.PROVIDER_CHANGED },
    { deviceId: 'share:share-cn-1', channel: MAKER_PUSH.PROVIDER_CHANGED },
  ]);
  assert.equal(
    f.published.filter(e => e.channel === DEVICE_LINK_PUSH.REMOTE_PUSH && (e.payload as { deviceId?: string })?.deviceId === 'share:share-cn-1').length,
    1,
  );

  const invokeReply = await f.joint.ports.crossRegionInvoke(crossPeer, 'remote-agent', [{ op: 'caps' }], 5_000);
  assert.deepEqual(invokeReply, { ok: true, result: { echoed: true } });
  const allocated = await f.joint.ports.crossRegionAvailabilityRequest('share-cn-1', 'allocate', { sessionId: 's1' }, {
    expectedErrors: [{ status: 409 }],
  });
  assert.deepEqual(allocated, { assignment: { executorDeviceId: 'standby-1' } });
  await assert.rejects(
    f.joint.ports.crossRegionAvailabilityRequest('share-cn-1', 'conflict', {}, { expectedErrors: [{ status: 409 }] }),
    (err: { statusCode?: number; code?: string }) => err.statusCode === 409 && err.code === 'PRECONDITION_FAILED',
  );

  const callsBeforeReconnect = f.calls.length;
  assert.equal(await f.joint.onRelayConnectionChanged(false), false);
  assert.equal(f.joint.isAttached(), false);
  assert.equal(f.clients[0].stopped, 1);
  assert.equal(inbound(localPeer, MAKER_PUSH.PROVIDER_CHANGED, 'env-while-offline'), false);
  f.clients[0].emitFrame({ v: 1, id: 'env-cross-offline', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
  assert.equal(f.remotePushes.length, 2);

  assert.equal(await f.joint.onRelayConnectionChanged(true), true);
  await waitForReceivedReady(f.joint);
  assert.equal(f.joint.isAttached(), true);
  assert.equal(f.clients.length, 2);
  const reconnectPaths = f.calls.slice(callsBeforeReconnect).map(c => c.path);
  assert.ok(reconnectPaths.includes('/api/device-link/provider-shares/received'));
  assert.ok(reconnectPaths.some(p => p.includes('/api/device-link/provider-shares/x/session') || p.includes('/api/device-link/provider-shares/x/directory')));

  f.clients[0].emitFrame({ v: 1, id: 'env-cross-stale-client', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
  assert.equal(f.remotePushes.length, 2);

  f.clients[1].emitFrame({ v: 1, id: 'env-cross-new-gen', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
  assert.equal(f.remotePushes.length, 3);
  assert.equal(inbound(localPeer, MAKER_PUSH.PROVIDER_CHANGED, 'env-same-after-reconnect'), true);
  assert.equal(f.remotePushes.length, 4);
});

test('joint assembly keeps cross-region link status notifications and executor link capabilities across its client wrapper', async t => {
  const f = createJointFixture(t);
  assert.equal(await f.joint.start(), true);
  await waitForReceivedReady(f.joint);
  const crossPeer = providerShareHostPeer('share-cn-1', 'owner-pc');

  const link = createCrossRegionShareExecutorLink({
    session: f.joint.crossRegionLive.live,
    invokePorts: {
      isCrossRegionProviderShareTarget: () => true,
      canCancelCrossRegionInvokeBeforeWrite: () => true,
    } as never,
    current: () => true,
    assertWritable: () => {},
    ownerScopeKey: () => 'owner-scope',
    holdGeneration: () => f.state.holdGeneration,
  });
  assert.notEqual(link.connectionStamp(crossPeer), null);
  assert.deepEqual(f.clients[0].peerLinkGenerationDsts, [crossPeer]);
  assert.deepEqual(f.clients[0].outboundClosedDsts, [crossPeer]);

  const closed: Array<string | null> = [];
  const off = f.joint.crossRegionLive.live.onPeerClosed(peer => closed.push(peer));
  t.after(off);
  f.clients[0].emitStatus('offline');
  assert.deepEqual(closed, [null]);
});

test('joint assembly forwards credential-renewal connectNow through its client wrapper', async t => {
  const f = createJointFixture(t);
  f.state.crossDirectoryReadSupported = false;
  assert.equal(await f.joint.start(), true);
  await waitForReceivedReady(f.joint);
  assert.equal(f.clients.length, 1);

  f.clients[0].emitStatus('offline');
  f.state.crossCredential = 'T'.repeat(43);
  await f.joint.crossRegionLive.live.refresh('cn');
  assert.deepEqual(f.clients[0].connectNowCalls, [{ reason: 'credential-renewed', keepInFlightAttempt: true }]);
  assert.equal(f.clients[0].getStatus(), 'online');
});

test('joint assembly forwards waitUntilOnline timeout and abort signal through its client wrapper', async t => {
  const f = createJointFixture(t);
  assert.equal(await f.joint.start(), true);
  await waitForReceivedReady(f.joint);
  const crossPeer = providerShareHostPeer('share-cn-1', 'owner-pc');
  f.clients[0].emitStatus('offline');

  const controller = new AbortController();
  const reason = new Error('renew-cancelled');
  const renewing = f.joint.ports.renewCrossRegionProviderShareLink(crossPeer, { signal: controller.signal });
  void renewing.catch(() => undefined);
  const call = f.clients[0].waitCalls[0];
  try {
    assert.equal(f.clients[0].waitCalls.length, 1);
    assert.equal(call?.timeoutMs, 8000);
    assert.ok(call?.signal instanceof AbortSignal, 'waitUntilOnline must receive an AbortSignal');
  } finally {
    controller.abort(reason);
  }
  await assert.rejects(renewing, err => err === reason);
  assert.equal(call?.signal?.aborted, true);
});

test('owner switch, hold, and write-loss fence old callbacks and disk writes while new owner recovers cleanly under slowfs', async t => {
  const f = createJointFixture(t);
  assert.equal(await f.joint.start(), true);
  await waitForReceivedReady(f.joint);

  const crossPeer = providerShareHostPeer('share-cn-1', 'owner-pc');
  const localPeer = providerShareHostPeer('share-local-1', 'owner-local-pc');
  const oldClient = f.clients[0];
  const oldInbound = f.joint.createInboundPeerPushHandler(() => true);

  f.state.held = true;
  f.state.holdGeneration += 1;
  f.emitBoundary();
  assert.equal(f.joint.isAttached(), false);
  assert.equal(oldClient.stopped, 1);
  assert.equal(oldInbound(localPeer, MAKER_PUSH.PROVIDER_CHANGED, 'env-during-hold'), false);
  oldClient.emitFrame({ v: 1, id: 'env-cross-hold', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
  assert.equal(f.remotePushes.length, 0);
  await assert.rejects(
    f.joint.ports.crossRegionInvoke(crossPeer, 'remote-agent', [{ op: 'caps' }], 5_000),
    (err: unknown) => err instanceof DeviceLinkError,
  );

  f.state.held = false;
  f.state.owner = { dataOwnerId: 'owner-2', ownerGeneration: 2 };
  f.state.userId = 'user-2';
  f.state.ownerLifetime = 2;
  f.state.epoch = 'epoch-2';
  f.emitBoundary();
  await f.joint.lifecycle.refresh('owner-switch');
  await waitForReceivedReady(f.joint);

  assert.equal(f.joint.isAttached(), true);
  assert.equal(f.clients.length, 2);

  oldClient.emitFrame({ v: 1, id: 'env-cross-old-owner', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
  assert.equal(f.remotePushes.length, 0);

  f.clients[1].emitFrame({ v: 1, id: 'env-cross-owner-2', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
  assert.equal(f.remotePushes.length, 1);
  const crossPushEvent = f.published.find(e => e.channel === DEVICE_LINK_PUSH.REMOTE_PUSH);
  assert.equal(crossPushEvent?.ownerStamp.dataOwnerId, 'owner-2');
  assert.equal(crossPushEvent?.ownerStamp.ownerGeneration, 2);

  const markerPath = path.join(f.userDataDir, 'remote-agent', 'provider-share-regions.json');
  const markerText = fs.readFileSync(markerPath, 'utf8');
  assert.equal(markerText.includes(SECRET_CREDENTIAL), false);
  assert.equal(JSON.parse(markerText).version, 1);

  const trace = (globalThis as Record<symbol, { seed?: unknown; first?: number[] } | undefined>)[Symbol.for('cindy.testSlowFs')];
  const first = trace?.first ?? [];
  const positive = first.filter(ms => ms > 0);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(positive.length > 0, 'missing positive slowfs delay in share guest joint test');
  }
  console.log(`# slowfs-exit-trace role=share-guest-joint pid=${process.pid} seed=${trace?.seed ?? 'none'} recorded=${first.length} positive=${positive.length} maxMs=${positive.length ? Math.max(...positive) : 0}`);
});

test('joint assembly preserves 4819269ed09 full read-modify-write marker transaction serialization across B8 and live in the same millisecond', async t => {
  const disk = new Map<string, string>();
  const ops: string[] = [];
  const otherAccount = 'c'.repeat(64);
  let activeTemp: string | null = null;
  let pauseFirst = false;
  let releaseFirst: (() => void) | null = null;
  const firstEntered = Promise.withResolvers<void>();
  const markerFs: CrossRegionMarkerFs = {
    readText(file) {
      ops.push('read');
      return disk.get(file) ?? null;
    },
    async mkdirp() {},
    async writeFile(file, text) {
      assert.equal(activeTemp, null, `same-ms temp collision: ${file} vs ${activeTemp}`);
      activeTemp = file;
      ops.push('write');
      if (pauseFirst) {
        pauseFirst = false;
        firstEntered.resolve();
        await new Promise<void>(resolve => { releaseFirst = resolve; });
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

  const f = createJointFixture(t, { markerFs });
  const markerPath = path.join(f.userDataDir, 'remote-agent', 'provider-share-regions.json');
  assert.equal(await f.joint.start(), true);
  await waitForReceivedReady(f.joint);

  disk.set(markerPath, JSON.stringify({
    version: 1,
    accounts: { [otherAccount]: ['global'] },
    emptyAccounts: {},
    legacyJointTag: 'kept',
  }));
  ops.length = 0;
  pauseFirst = true;

  const accountKey = crossRegionAccountKey('global', 'user-1');
  const realNow = Date.now;
  Date.now = () => 1710000000000;
  try {
    const b8Write = f.joint.local.requests(() => {}, () => {}).sendRequest('cn', INVITATION);
    await firstEntered.promise;
    const liveWrite = f.joint.crossRegionLive.live.markPresentAndRefresh('global');
    await Promise.resolve();
    await Promise.resolve();
    releaseFirst!();
    await Promise.all([b8Write, liveWrite]);
  } finally {
    Date.now = realNow;
  }

  const saved = JSON.parse(disk.get(markerPath)!) as {
    version: number;
    accounts: Record<string, string[]>;
    legacyJointTag?: string;
  };
  assert.equal(saved.version, 1);
  assert.equal(saved.legacyJointTag, 'kept');
  assert.deepEqual(saved.accounts[otherAccount], ['global']);
  assert.deepEqual([...(saved.accounts[accountKey] ?? [])].sort(), ['cn', 'global']);
  assert.deepEqual(ops.slice(0, 8), ['read', 'write', 'rename', 'remove', 'read', 'write', 'rename', 'remove']);
});

test('dormancy source contract: share guest joint module has zero production importers, no channel registration, and no timers', () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../../..');
  const scanRoots = [
    path.join(repoRoot, 'apps/host/src'),
    path.join(repoRoot, 'apps/desktop/src'),
    path.join(repoRoot, 'packages'),
  ];
  const mine = new Set([
    'apps/host/src/assembly/provider-share-guest-joint.ts',
    'apps/host/src/agent/wave4/providerShareGuestJointCore.ts',
  ]);
  const pattern = /provider-share-guest-joint|providerShareGuestJointCore|createHostShareGuestJoint/;
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx|mjs|js)$/.test(entry.name) && !/\.test\.|__tests__/.test(entry.name)) {
        const rel = path.relative(repoRoot, full).replaceAll('\\', '/');
        if (mine.has(rel)) continue;
        if (pattern.test(fs.readFileSync(full, 'utf8'))) offenders.push(rel);
      }
    }
  };
  for (const root of scanRoots) walk(root);
  assert.deepEqual(offenders, []);
  for (const rel of mine) {
    const text = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    assert.equal(/\b(?:setInterval|setTimeout)\s*\(/.test(text), false, rel);
  }
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), false);
});

test('H2 device-link router on the real joint: one raw frame id delivers once across direct and daemon, stays per source, and fails closed on role, permission, revoke and owner change', async t => {
  const f = createJointFixture(t);
  const peerA = providerShareHostPeer('share-local-1', 'owner-local-pc');
  const peerB = providerShareHostPeer('share-local-2', 'owner-local-pc-2');
  const dstA = providerShareGuestPeer('share-local-1', 'member-1', 'host-device-1');
  const dstB = providerShareGuestPeer('share-local-2', 'member-1', 'host-device-1');
  f.state.sameShares.push(sameRegionShare('share-local-2', 'owner-local-pc-2', 'global'));
  f.state.allowedPeers.add(peerB);
  assert.equal(await f.joint.start(), true);
  await waitForReceivedReady(f.joint);

  const link = { current: true };
  const router = createSharePeerPushRouter({ source: () => f.joint, current: () => link.current, selfDeviceId: () => 'host-device-1' });
  const direct = (src: string, dst: string, id?: string, channel: string = MAKER_PUSH.PROVIDER_CHANGED) =>
    router.route({ src, dst, channel, ...(id === undefined ? {} : { id }) });
  const daemon = (src: string, id?: string, channel: string = MAKER_PUSH.PROVIDER_CHANGED) =>
    router.route({ src, channel, ...(id === undefined ? {} : { id }) });
  const pushesFor = (shareId: string) => f.remotePushes.filter(row => row.deviceId === `share:${shareId}`).length;

  assert.equal(direct(peerA, dstA, 'frame-1'), true);
  assert.equal(daemon(peerA, 'frame-1'), false, 'the daemon replay of the same frame is deduped');
  assert.equal(direct(peerA, dstA, 'frame-1'), false);
  assert.equal(direct(peerB, dstB, 'frame-1'), true, 'the same id from another share host is a different delivery');
  assert.equal(daemon(peerB, 'frame-1'), false);
  assert.equal(pushesFor('share-local-1'), 1);
  assert.equal(pushesFor('share-local-2'), 1);
  assert.equal(
    f.published.filter(e => e.channel === DEVICE_LINK_PUSH.REMOTE_PUSH && (e.payload as { deviceId?: string })?.deviceId === 'share:share-local-1').length,
    1,
  );

  assert.equal(daemon(peerA), true, 'an old daemon without frame ids still delivers');
  assert.equal(direct(peerA, dstA), true);
  assert.equal(pushesFor('share-local-1'), 3);

  const before = f.remotePushes.length;
  assert.equal(direct(providerShareGuestPeer('share-local-1', 'member-2', 'other-pc'), providerShareHostPeer('share-local-1', 'host-device-1'), 'frame-role'), false);
  assert.equal(daemon('owner-local-pc', 'frame-ordinary'), false);
  assert.equal(direct(peerA, dstA, 'frame-channel', 'sessions:changed'), false);
  assert.equal(direct(peerA, providerShareGuestPeer('share-local-1', 'member-1', 'someone-else'), 'frame-dst'), false);
  assert.equal(direct(providerShareHostPeer('share-unknown', 'owner-local-pc'), providerShareGuestPeer('share-unknown', 'member-1', 'host-device-1'), 'frame-unknown'), false);
  assert.equal(f.remotePushes.length, before);

  f.state.allowedPeers.delete(peerA);
  assert.equal(direct(peerA, dstA, 'frame-no-permission'), false);
  f.state.allowedPeers.add(peerA);
  assert.equal(direct(peerA, dstA, 'frame-no-permission'), true, 'a refused frame does not poison the dedupe table');

  link.current = false;
  assert.equal(daemon(peerA, 'frame-link-stale'), false);
  link.current = true;

  f.state.writable = false;
  assert.equal(direct(peerA, dstA, 'frame-write-loss'), false);
  f.state.writable = true;

  f.state.sameShares = f.state.sameShares.filter(share => share.shareId !== 'share-local-2');
  await f.joint.lifecycle.live()!.receivedShares!.requests.refresh('revoked');
  assert.equal(direct(peerB, dstB, 'frame-after-revoke'), false);
  assert.equal(direct(peerA, dstA, 'frame-after-revoke'), true);

  const delivered = f.remotePushes.length;
  f.state.owner = { dataOwnerId: 'owner-2', ownerGeneration: 2 };
  f.state.userId = 'user-2';
  f.state.ownerLifetime = 2;
  f.state.epoch = 'epoch-2';
  f.emitBoundary();
  assert.equal(daemon(peerA, 'frame-owner-switch'), false, 'nothing is delivered while the new owner is not ready');
  await f.joint.lifecycle.refresh('owner-switch');
  await waitForReceivedReady(f.joint);
  assert.equal(f.remotePushes.length, delivered);
  assert.equal(direct(peerA, dstA, 'frame-1'), true, 'the new owner has its own dedupe scope');
  assert.equal(daemon(peerA, 'frame-1'), false);
  const last = f.published.filter(e => e.channel === DEVICE_LINK_PUSH.REMOTE_PUSH).at(-1);
  assert.equal(last?.ownerStamp.dataOwnerId, 'owner-2');
});

test('real joint assembly does not mark cross-region catalogChanged frame deduped when share is not yet active or publish throws', async t => {
  const f = createJointFixture(t);
  assert.equal(await f.joint.start(), true);
  await waitForReceivedReady(f.joint);

  const crossPeer = providerShareHostPeer('share-cn-1', 'owner-pc');
  const publishedRemoteCount = () => f.published.filter(
    e => e.channel === DEVICE_LINK_PUSH.REMOTE_PUSH && (e.payload as { deviceId?: string })?.deviceId === 'share:share-cn-1',
  ).length;

  f.armPublishFailure();
  f.clients[0].emitFrame({ v: 1, id: 'env-cross-publish-throw', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
  assert.equal(publishedRemoteCount(), 0);

  f.clients[0].emitFrame({ v: 1, id: 'env-cross-publish-throw', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
  assert.equal(publishedRemoteCount(), 1);

  f.clients[0].emitFrame({ v: 1, id: 'env-cross-publish-throw', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
  assert.equal(publishedRemoteCount(), 1);

  const pinned = f.joint.catalogWiring.shareEvents.guestEventsFor(() => true);
  assert.equal(pinned.catalogChanged('share:missing-share'), false);
  f.armPublishFailure();
  assert.equal(pinned.catalogChanged('share:share-cn-1'), false);
  assert.equal(publishedRemoteCount(), 1);
  assert.equal(pinned.catalogChanged('share:share-cn-1'), true);
  assert.equal(publishedRemoteCount(), 2);
});
