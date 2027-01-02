import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  providerShareGuestPeer,
  providerShareHostPeer,
  type ProviderShareOwned,
  type ProviderShareReceived,
} from '@cindy/device-link';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import {
  activeOwnerScopeKey,
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  getDataOwnerLifetime,
} from '../../../desktop/src/main/appSessionState.ts';
import { crossRegionParityShare } from '../../../desktop/src/main/device-link/__tests__/providerShareCrossRegionParity.ts';
import { PARITY_ENDPOINT, parityRow } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import type { ProviderShareGuestCrossRegion } from '../../../desktop/src/main/device-link/providerShareGuestCore.ts';
import { createProviderShareUsageStore } from '../../../desktop/src/main/device-link/providerShareUsageStore.ts';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { CONTROLLED_MODEL_CATALOG_CHANGED } from '../../../desktop/src/shared/controlledModelCatalog.ts';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.ts';
import { DEVICE_LINK_PUSH } from '../../../desktop/src/shared/deviceLinkIpc.ts';
import { PROVIDER_SHARE_IPC } from '../../../desktop/src/shared/providerShare.ts';
import { createHostProviderShareGuest } from '../agent/provider-share-received.ts';
import { createHostShareAccess } from '../agent/wave4/providerShareAccessCore.ts';
import { createShareWriteAuthority } from '../agent/wave4/providerShareWriteAuthorityCore.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { createHostShareOwnerCatalogPush } from './provider-share-catalog-push.ts';
import { createHostShareCatalogWiring } from './provider-share-catalog-wiring.ts';
import { createHostProviderShareEvents } from './provider-share-events.ts';
import { createHostShareLifecycle } from './provider-share-lifecycle.ts';
import { createHostShareWriter, shareDeliveryScope } from './provider-share-writer.ts';

const DEVICE = 'catalog-wiring-device';

function receivedRow(
  shareId: string,
  hostDeviceId: string,
  region: 'cn' | 'global',
  overrides: Partial<ProviderShareReceived> = {},
): ProviderShareReceived {
  return {
    ...parityRow(shareId),
    hostDeviceId,
    owner: { displayName: `Owner ${shareId}`, avatarUrl: null, region },
    status: 'active',
    hostOnline: true,
    ...overrides,
  };
}

function ownedRow(): ProviderShareOwned {
  return {
    shareId: 'owned-1',
    providerId: 'anthropic',
    providerLabel: 'Anthropic',
    hostDeviceId: DEVICE,
    createdAt: '2026-12-01T00:00:00.000Z',
    members: [
      {
        displayName: 'Alice',
        avatarUrl: null,
        region: 'global',
        memberId: 'member-a',
        status: 'active',
        joinedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
    requests: [],
  };
}

async function until(predicate: () => boolean, rounds = 200): Promise<boolean> {
  for (let i = 0; i < rounds; i += 1) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return predicate();
}

let counter = 0;

async function setupService(t: TestContext, options: { failBeforeAttachOnce?: boolean } = {}) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-share-catalog-wire-')));
  const owner = `catalog-wire-${++counter}`;
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', owner, true);

  const state = {
    held: false,
    hold: 0,
    sameRegionReceived: [receivedRow('sh-same', 'host-same', 'global')] as ProviderShareReceived[],
    crossShares: [receivedRow('sh-cross', 'host-cross', 'cn')] as ProviderShareReceived[],
    crossConfirmedRegions: ['cn'] as ('cn' | 'global')[],
    crossUnavailableShareIds: [] as string[],
    transportCurrent: true,
    revokedPeers: new Set<string>(),
    failBeforeAttachRemaining: options.failBeforeAttachOnce ? 1 : 0,
    writerClosed: false,
    started: false,
  };
  const crossCallbacks: Array<{ catalogChanged(deviceId: string): void; changed(): void }> = [];
  const boundaries = new Set<() => void>();
  const published: Array<{ type: 'plugin_push'; channel: string; payload: unknown; ownerStamp: DataOwnerPushStamp }> = [];
  const remotePushes: Array<{ deviceId: string; channel: string }> = [];
  const guestCatalogInvalidations: string[] = [];
  let eventsFactoryCalls = 0;
  let catalogFactoryCalls = 0;

  const occupancy = await acquireHostAdmission(profile, {
    async verifyRetirement(dir) { assert.equal(dir, profile); },
    async fenceDatabases(dir) { assert.equal(dir, profile); },
  }, true);
  const lease = occupancy.admission;
  assert.ok(lease);
  const deliveryLease = {
    profile: lease.profile,
    assertCurrent: () => lease.assertCurrent(),
    assertDeliveryCurrent: () => lease.assertCurrent(),
  };

  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, _request: RequestInit, dispatch?: () => void) => {
    dispatch?.();
    if (url.endsWith('/received')) {
      return Response.json({ shares: state.sameRegionReceived });
    }
    return Response.json({ shares: [ownedRow()] });
  });

  const serverApi = createHostServerApi({
    token: () => 'synthetic-catalog-token',
    refresh: async () => false,
    invalidate: async () => {},
    locale: () => 'en',
  });

  const crossRegion: ProviderShareGuestCrossRegion = {
    received: () => state.crossShares,
    isShareListUnavailable: shareId => state.crossUnavailableShareIds.includes(shareId),
    hasUnconfirmedReceivedList: () => state.crossConfirmedRegions.length === 0,
    membershipConfirmedRegions: () => [...state.crossConfirmedRegions],
    unavailableShareIds: () => [...state.crossUnavailableShareIds],
    confirmedRegionBudgets: () => ({}),
    confirmedRegions: () => [...state.crossConfirmedRegions],
    isReceivedComplete: () => state.crossConfirmedRegions.length > 0,
    isReceivedReady: () => state.crossConfirmedRegions.length > 0,
    ensureReceivedForFavorites: () => {},
    retryReceivedForShare: () => undefined,
    restoreReceivedForRemoteGroup: async () => {},
    waitForReceived: async () => state.crossConfirmedRegions.length > 0,
    start(events, startOptions) {
      assert.equal(startOptions?.userDataDir, profile);
      crossCallbacks.push({ catalogChanged: events.catalogChanged, changed: events.changed });
    },
    stop: () => {},
  };

  const lists = {
    serverApi,
    endpoint: () => PARITY_ENDPOINT,
    authorityOwnerKey: () => owner,
    ownerLifetime: getDataOwnerLifetime,
    ownerScopeKey: activeOwnerScopeKey,
    ownerPushStamp: getActiveDataOwnerPushStamp,
    shareOwnerKey: () => `cloud:${owner}`,
    authRealm: () => 'global' as const,
    isAuthenticated: () => true,
    isBoundaryPending: () => false,
    isProfileHeld: () => state.held,
    encryptedSharing: () => false,
    sharingPolicyGeneration: () => 0,
    crossRegion,
  };
  const owned = {
    selfDeviceId: () => DEVICE,
    remoteControlEnabled: () => true,
    providerRemote: () => true,
    profileHoldGeneration: () => state.hold,
  };

  let currentGuestEvents: {
    settled(s: Parameters<NonNullable<Parameters<typeof createHostProviderShareGuest>[0]['guestEvents']>['settled']>[0],
      p: Parameters<NonNullable<Parameters<typeof createHostProviderShareGuest>[0]['guestEvents']>['settled']>[1]): void;
    catalogChanged(deviceId: string): void;
  } = {
    settled: () => {},
    catalogChanged: () => {},
  };

  interface ActiveSession {
    lifecycle: ReturnType<typeof createHostShareLifecycle>;
    access: ReturnType<typeof createHostShareAccess>;
    authority: ReturnType<typeof createShareWriteAuthority>;
    writer: ReturnType<typeof createHostShareWriter>;
    detachWiring: (() => void) | null;
    unsubscribeRuntime: () => void;
    generation: number;
  }

  let active: ActiveSession | null = null;
  let attachGeneration = 0;

  const wiring = createHostShareCatalogWiring({
    ownerStamp: getActiveDataOwnerPushStamp,
    authRealm: () => 'global',
    isHeld: () => state.held,
    isWritable: () => !state.held && !state.writerClosed && !!active?.lifecycle.runtimeKey() && !!active?.authority.current(),
    isPeerAllowed: peer => !state.revokedPeers.has(peer),
    createEvents: () => {
      eventsFactoryCalls += 1;
      return createHostProviderShareEvents({
        publish: event => published.push(event),
        ownerStamp: getActiveDataOwnerPushStamp,
        selfDeviceId: () => DEVICE,
        approvalWindows: () => null,
        memberNotes: { readStrict: async () => ({ 'member-a': 'owner-note' }) },
      });
    },
    createCatalogPush: () => {
      catalogFactoryCalls += 1;
      return createHostShareOwnerCatalogPush({
        publish: event => published.push(event),
        ownerStamp: getActiveDataOwnerPushStamp,
        notifyRemotePush: (deviceId, channel) => {
          remotePushes.push({ deviceId, channel });
        },
      });
    },
  });

  function syncAttachment(session: ActiveSession) {
    if (active !== session) return;
    const canAttach = state.started && !state.held && !state.writerClosed
      && !!session.lifecycle.runtimeKey() && session.authority.current()
      && getActiveDataOwnerPushStamp()?.dataOwnerId === owner;
    if (!canAttach) {
      if (session.detachWiring) {
        const prev = session.detachWiring;
        session.detachWiring = null;
        prev();
      }
      return;
    }
    if (!session.detachWiring) {
      const gen = ++attachGeneration;
      session.generation = gen;
      session.detachWiring = wiring.shareEvents.attach({
        access: session.access,
        lifecycle: session.lifecycle,
        owner: {
          capture: () => {
            const grant = session.authority.capture();
            return () => grant.check();
          },
        },
        authority: session.authority,
      });
      currentGuestEvents = wiring.shareEvents.guestEventsFor(
        () => active === session && session.generation === gen && !!session.detachWiring && !state.held && !state.writerClosed,
      );
    }
  }

  function buildSession(): ActiveSession {
    let lifecycle!: ReturnType<typeof createHostShareLifecycle>;
    const authority = createShareWriteAuthority({
      lease: () => state.writerClosed ? null : deliveryLease,
      leaseProfile: () => profile,
      ownerStamp: getActiveDataOwnerPushStamp,
      shareScope: () => lifecycle?.runtimeKey() ?? null,
      holdGeneration: () => state.hold,
      policyGeneration: () => 0,
      isAuthenticated: () => true,
      isBoundaryPending: () => false,
      isProfileHeld: () => state.held,
      deliveryScope: shareDeliveryScope(lists, owned),
    });
    const writer = createHostShareWriter({
      authority,
      admission: () => state.writerClosed ? null : lease,
      userDataDir: profile,
    });
    lifecycle = createHostShareLifecycle({
      userDataDir: profile,
      connected: () => true,
      startReceived: true,
      effects: {
        activeControllers: () => [],
        async forgetDirect(_target, check) { check(); return false; },
        async abortControllers() {},
        async purgeControllers(_match, _strict, check) { check(); },
        async pruneReshares(_match, check) { check(); },
        async reconcileLinked() {},
        withWriter: fn => writer.usageWriter()(fn),
      },
      onBoundary(listener) {
        boundaries.add(listener);
        return () => { boundaries.delete(listener); };
      },
      onMembershipChange: () => () => undefined,
      lists: {
        ...lists,
        guestEvents: {
          settled: (s, p) => currentGuestEvents.settled(s, p),
          catalogChanged: deviceId => currentGuestEvents.catalogChanged(deviceId),
        },
      },
      owned,
      directory: {
        revocation: () => null,
        read: async () => { throw new Error('unexpected directory read'); },
      },
    });
    const access = createHostShareAccess({
      live: () => lifecycle.live(),
      onRuntimeChanged: listener => lifecycle.onRuntimeChanged(listener),
    });
    const session: ActiveSession = {
      lifecycle,
      access,
      authority,
      writer,
      detachWiring: null,
      unsubscribeRuntime: () => {},
      generation: 0,
    };
    session.unsubscribeRuntime = lifecycle.onRuntimeChanged(() => syncAttachment(session));
    return session;
  }

  async function teardownActive() {
    const prev = active;
    if (!prev) return;
    active = null;
    prev.unsubscribeRuntime();
    if (prev.detachWiring) {
      const detach = prev.detachWiring;
      prev.detachWiring = null;
      detach();
    }
    prev.authority.close();
    await prev.lifecycle.stop();
  }

  const service = {
    get access() { return active?.access ?? null; },
    start() {
      if (state.failBeforeAttachRemaining > 0) {
        state.failBeforeAttachRemaining -= 1;
        state.started = true;
        const doomed = buildSession();
        active = doomed;
        doomed.lifecycle.start();
        try {
          throw new Error('standby-construct-boom');
        } catch (error) {
          state.started = false;
          void teardownActive();
          throw error;
        }
      }
      state.started = true;
      state.writerClosed = false;
      const next = buildSession();
      active = next;
      next.lifecycle.start();
      return until(() => wiring.isAttached());
    },
    async stop() {
      state.started = false;
      await teardownActive();
      return true;
    },
    async handover() {
      await teardownActive();
      state.hold += 1;
      const next = buildSession();
      active = next;
      next.lifecycle.start();
      return until(() => wiring.isAttached());
    },
    async flushUsageToDisk() {
      assert.ok(active);
      const store = createProviderShareUsageStore(active.writer.usageFile, {
        transactionCheck: () => {
          if (state.held || state.writerClosed) throw new Error('usage write fenced');
        },
      });
      await active.writer.usageWriter()(async check => {
        check();
        await store.preload();
        await store.flush();
      });
    },
    async closeWriter() {
      state.writerClosed = true;
      if (active) {
        active.authority.close();
        syncAttachment(active);
      }
    },
    async close() {
      state.started = false;
      await teardownActive();
    },
  };

  const inbound = wiring.createInboundPeerPushHandler(() => state.transportCurrent);
  const transport = {
    receiveDirectFrame(src: string, channel: string, id?: string) {
      return inbound(src, channel, id);
    },
    receiveDaemonPush(srcDeviceId: string, channel: string, deliveryId?: string) {
      return inbound(srcDeviceId, channel, deliveryId);
    },
  };

  const notifyBoundary = () => {
    for (const listener of [...boundaries]) listener();
    if (active) syncAttachment(active);
  };
  const attachGuestCatalogObserver = () => {
    const received = active?.access.receivedShares();
    return received?.onCatalogChanged?.(deviceId => { guestCatalogInvalidations.push(deviceId); }) ?? (() => {});
  };

  t.after(async () => {
    await service.close();
    try { await occupancy.release(); } catch { }
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });

  return {
    profile,
    owner,
    state,
    service,
    wiring,
    transport,
    publishedEvents: () => published,
    remotePushEvents: () => remotePushes,
    guestCatalogEvents: () => guestCatalogInvalidations,
    crossCallbacks,
    notifyBoundary,
    attachGuestCatalogObserver,
    clearEvents() {
      published.splice(0);
      remotePushes.splice(0);
      guestCatalogInvalidations.splice(0);
    },
    factoryCounts: () => ({ eventsFactoryCalls, catalogFactoryCalls }),
  };
}

test('wires real events and catalogPush onto one real share lifecycle and writer with synthetic transport, dedupe, and cross-region visibility/invalidation', async t => {
  const f = await setupService(t);
  assert.deepEqual(f.factoryCounts(), { eventsFactoryCalls: 1, catalogFactoryCalls: 1 });
  assert.equal(await f.service.start(), true);
  assert.equal(f.wiring.isAttached(), true);
  assert.equal(await until(() => {
    const list = f.service.access?.receivedShares()?.list() ?? [];
    return list.some(s => s.shareId === 'sh-same') && list.some(s => s.shareId === 'sh-cross') && f.crossCallbacks.length > 0;
  }), true);

  const offCatalog = f.attachGuestCatalogObserver();
  try {
    const roster = await f.wiring.events.roster.read('anthropic');
    assert.equal(roster.rows.length, 1);
    assert.equal(roster.rows[0]?.note, 'owner-note');

    f.clearEvents();

    const samePeer = providerShareHostPeer('sh-same', 'host-same');
    assert.equal(f.transport.receiveDirectFrame(samePeer, MAKER_PUSH.PROVIDER_CHANGED, 'env-1'), true);
    assert.equal(f.transport.receiveDaemonPush(samePeer, MAKER_PUSH.PROVIDER_CHANGED, 'env-1'), false);
    assert.deepEqual(f.guestCatalogEvents(), ['share:sh-same']);
    assert.deepEqual(f.remotePushEvents(), [{ deviceId: 'share:sh-same', channel: MAKER_PUSH.PROVIDER_CHANGED }]);
    assert.deepEqual(f.publishedEvents().map(p => ({ channel: p.channel, payload: p.payload, owner: p.ownerStamp.dataOwnerId })), [
      {
        channel: DEVICE_LINK_PUSH.REMOTE_PUSH,
        payload: { deviceId: 'share:sh-same', channel: MAKER_PUSH.PROVIDER_CHANGED, payload: {} },
        owner: f.owner,
      },
      {
        channel: CONTROLLED_MODEL_CATALOG_CHANGED,
        payload: {},
        owner: f.owner,
      },
    ]);

    f.clearEvents();

    assert.equal(f.transport.receiveDirectFrame('plain-peer', MAKER_PUSH.PROVIDER_CHANGED, 'env-bad-1'), false);
    assert.equal(f.transport.receiveDirectFrame(providerShareGuestPeer('sh-same', 'member-1', 'guest-dev'), MAKER_PUSH.PROVIDER_CHANGED, 'env-bad-2'), false);
    assert.equal(f.transport.receiveDirectFrame(providerShareHostPeer('sh-same', 'wrong-host'), MAKER_PUSH.PROVIDER_CHANGED, 'env-bad-3'), false);
    assert.equal(f.transport.receiveDirectFrame(providerShareHostPeer('sh-cross', 'host-cross'), MAKER_PUSH.PROVIDER_CHANGED, 'env-bad-4'), false);
    assert.equal(f.transport.receiveDirectFrame(samePeer, PROVIDER_SHARE_IPC.OWNED_CHANGED, 'env-bad-5'), false);
    f.state.revokedPeers.add(samePeer);
    assert.equal(f.transport.receiveDirectFrame(samePeer, MAKER_PUSH.PROVIDER_CHANGED, 'env-revoked'), false);
    f.state.revokedPeers.delete(samePeer);
    assert.deepEqual(f.publishedEvents(), []);
    assert.deepEqual(f.remotePushEvents(), []);
    assert.deepEqual(f.guestCatalogEvents(), []);

    const crossEvents = f.crossCallbacks.at(-1)!;
    crossEvents.catalogChanged('share:sh-cross');
    assert.deepEqual(f.guestCatalogEvents(), ['share:sh-cross']);
    assert.deepEqual(f.remotePushEvents(), [{ deviceId: 'share:sh-cross', channel: MAKER_PUSH.PROVIDER_CHANGED }]);
    assert.equal(f.publishedEvents().length, 2);
    assert.deepEqual(f.publishedEvents()[0]?.payload, {
      deviceId: 'share:sh-cross',
      channel: MAKER_PUSH.PROVIDER_CHANGED,
      payload: {},
    });

    f.clearEvents();
    f.state.crossUnavailableShareIds = ['sh-cross'];
    assert.equal(f.service.access?.receivedShares()?.list().some(s => s.shareId === 'sh-cross'), false);
    crossEvents.catalogChanged('share:sh-cross');
    assert.deepEqual(f.publishedEvents(), []);

    f.state.crossUnavailableShareIds = [];
    f.state.crossConfirmedRegions = [];
    assert.equal(f.service.access?.receivedShares()?.list().some(s => s.shareId === 'sh-cross'), false);
    crossEvents.catalogChanged('share:sh-cross');
    assert.deepEqual(f.publishedEvents(), []);

    f.state.crossConfirmedRegions = ['cn'];
    f.state.crossShares = [receivedRow('sh-cross', 'host-cross', 'cn', { status: 'paused' })];
    crossEvents.catalogChanged('share:sh-cross');
    assert.deepEqual(f.publishedEvents(), []);

    f.state.crossShares = [receivedRow('sh-cross', 'host-cross', 'cn', { status: 'active' })];
    crossEvents.catalogChanged('share:sh-cross');
    assert.equal(f.publishedEvents().length, 2);
    assert.deepEqual(f.factoryCounts(), { eventsFactoryCalls: 1, catalogFactoryCalls: 1 });
  } finally {
    offCatalog();
  }
});

test('handles construction failure, hold/recovery, handover, stop, lost write authority, and owner switch on real lifecycle and writer', async t => {
  const f = await setupService(t, { failBeforeAttachOnce: true });
  assert.throws(() => f.service.start(), /standby-construct-boom/);
  assert.equal(await until(() => !f.wiring.isAttached()), true);

  assert.equal(await f.service.start(), true);
  assert.equal(f.wiring.isAttached(), true);
  assert.equal(await until(() => {
    const list = f.service.access?.receivedShares()?.list() ?? [];
    return list.some(s => s.shareId === 'sh-same') && list.some(s => s.shareId === 'sh-cross') && f.crossCallbacks.length > 0;
  }), true);

  const samePeer = providerShareHostPeer('sh-same', 'host-same');
  const gen1Cross = f.crossCallbacks.at(-1)!;

  f.clearEvents();
  f.state.held = true;
  f.state.hold += 1;
  f.notifyBoundary();
  assert.equal(f.wiring.isAttached(), false);
  assert.equal(f.transport.receiveDirectFrame(samePeer, MAKER_PUSH.PROVIDER_CHANGED, 'during-hold'), false);
  gen1Cross.catalogChanged('share:sh-cross');
  assert.deepEqual(f.publishedEvents().filter(p => p.channel === DEVICE_LINK_PUSH.REMOTE_PUSH), []);

  f.state.held = false;
  f.state.hold += 1;
  f.notifyBoundary();
  assert.equal(await until(() => {
    const list = f.service.access?.receivedShares()?.list() ?? [];
    return f.wiring.isAttached() && list.some(s => s.shareId === 'sh-same') && f.crossCallbacks.length >= 2;
  }), true);

  f.clearEvents();
  gen1Cross.catalogChanged('share:sh-cross');
  assert.deepEqual(f.publishedEvents(), []);
  const postHoldCross = f.crossCallbacks.at(-1)!;
  postHoldCross.catalogChanged('share:sh-cross');
  assert.equal(f.publishedEvents().filter(p => p.channel === DEVICE_LINK_PUSH.REMOTE_PUSH).length, 1);
  assert.equal(f.transport.receiveDirectFrame(samePeer, MAKER_PUSH.PROVIDER_CHANGED, 'post-hold'), true);

  await f.service.flushUsageToDisk();

  assert.equal(await f.service.handover(), true);
  assert.equal(f.wiring.isAttached(), true);
  assert.equal(await until(() => {
    const list = f.service.access?.receivedShares()?.list() ?? [];
    return list.some(s => s.shareId === 'sh-same') && f.crossCallbacks.length >= 3;
  }), true);

  f.clearEvents();
  postHoldCross.catalogChanged('share:sh-cross');
  assert.deepEqual(f.publishedEvents(), []);
  assert.equal(f.transport.receiveDirectFrame(samePeer, MAKER_PUSH.PROVIDER_CHANGED, 'post-handover'), true);
  assert.equal(f.publishedEvents().filter(p => p.channel === DEVICE_LINK_PUSH.REMOTE_PUSH).length, 1);

  assert.equal(await f.service.stop(), true);
  assert.equal(f.wiring.isAttached(), false);
  assert.equal(f.transport.receiveDirectFrame(samePeer, MAKER_PUSH.PROVIDER_CHANGED, 'after-stop'), false);

  assert.equal(await f.service.start(), true);
  assert.equal(f.wiring.isAttached(), true);
  await f.service.closeWriter();
  assert.equal(f.wiring.isAttached(), false);
  assert.equal(f.transport.receiveDirectFrame(samePeer, MAKER_PUSH.PROVIDER_CHANGED, 'after-writer-close'), false);

  const f2 = await setupService(t);
  assert.equal(await f2.service.start(), true);
  assert.equal(f2.wiring.isAttached(), true);
  assert.equal(await until(() => (f2.service.access?.receivedShares()?.list() ?? []).some(s => s.shareId === 'sh-same')), true);
  commitVolatileAppSession('cloud', 'other-owner-account', true);
  f2.notifyBoundary();
  assert.equal(f2.wiring.isAttached(), false);
  assert.equal(f2.transport.receiveDirectFrame(samePeer, MAKER_PUSH.PROVIDER_CHANGED, 'after-owner-switch'), false);

  const trace = (globalThis as Record<symbol, { seed?: unknown; first?: number[] } | undefined>)[Symbol.for('cindy.testSlowFs')];
  const first = trace?.first ?? [];
  const positive = first.filter(ms => ms > 0);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(positive.length > 0, 'missing positive slowfs delay in catalog wiring integration test');
  }
  console.log(`# slowfs-exit-trace role=catalog-wiring pid=${process.pid} seed=${trace?.seed ?? 'none'} recorded=${first.length} positive=${positive.length} maxMs=${positive.length ? Math.max(...positive) : 0}`);
});

test('wires real catalog wiring, events, catalogPush and HostProviderShareGuest for cross-region catalog pushes and hold isolation', async t => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-share-catalog-cross-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const state = {
    userId: 'user-cross-1',
    ownerGeneration: 1,
    writable: true,
    shares: [crossRegionParityShare('share-cn-1', 'cn')] as ProviderShareReceived[],
  };
  const remotePushes: Array<{ deviceId: string; channel: string }> = [];
  const catalogCallbacks: string[] = [];
  const runtimeListeners = new Set<() => void>();
  const crossSlot: { catalogChanged?: (agentDeviceId: string) => void } = {};
  let receivedUserDataDir: string | undefined;

  const ownerStamp = () => ({ dataOwnerId: state.userId, ownerGeneration: state.ownerGeneration });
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
      notifyRemotePush: (deviceId, channel) => remotePushes.push({ deviceId, channel }),
    }),
    ownerStamp,
    authRealm: () => 'global',
    isHeld: () => !state.writable,
    isWritable: () => state.writable,
  });

  let guestRef: ReturnType<typeof createHostProviderShareGuest> | null = null;
  const detach = wiring.shareEvents.attach({
    owner: { capture: () => () => {} },
    authority: { current: () => state.writable },
    lifecycle: {
      runtimeKey: () => 'rt-cross-1',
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

  const crossRegion: ProviderShareGuestCrossRegion = {
    received: () => state.shares,
    isShareListUnavailable: () => false,
    hasUnconfirmedReceivedList: () => false,
    membershipConfirmedRegions: () => ['cn'],
    unavailableShareIds: () => [],
    confirmedRegionBudgets: () => ({}),
    confirmedRegions: () => ['cn'],
    isReceivedComplete: () => true,
    isReceivedReady: () => true,
    ensureReceivedForFavorites: () => {},
    retryReceivedForShare: () => undefined,
    restoreReceivedForRemoteGroup: async () => {},
    waitForReceived: async () => true,
    start(events, opts) {
      receivedUserDataDir = opts?.userDataDir;
      crossSlot.catalogChanged = events.catalogChanged;
    },
    stop: () => {},
  };

  const serverApi = (async (reqPath: string) => {
    if (reqPath === '/api/device-link/provider-shares/received') return { shares: [] };
    return {};
  }) as unknown as ReturnType<typeof createHostServerApi>;

  const guest = createHostProviderShareGuest({
    serverApi,
    endpoint: () => PARITY_ENDPOINT,
    authorityOwnerKey: () => `global:${state.userId}`,
    ownerScopeKey: () => `global:${state.userId}`,
    ownerLifetime: () => state.ownerGeneration,
    ownerPushStamp: ownerStamp,
    shareOwnerKey: () => `global:${state.userId}`,
    isAuthenticated: () => true,
    isBoundaryPending: () => false,
    isProfileHeld: () => !state.writable,
    authRealm: () => 'global',
    encryptedSharing: () => false,
    sharingPolicyGeneration: () => 1,
    crossRegion,
    guestEvents: {
      settled: () => {},
      catalogChanged: wiring.shareEvents.guestEventsFor(() => state.writable).catalogChanged,
    },
  });
  guestRef = guest;
  t.after(() => guest.stop());
  guest.onCatalogChanged(deviceId => catalogCallbacks.push(deviceId));

  guest.start({ userDataDir });
  await guest.refresh('startup');

  assert.equal(receivedUserDataDir, userDataDir);
  assert.equal(guest.list().length, 1);
  assert.equal(guest.list()[0]?.shareId, 'share-cn-1');

  assert.ok(crossSlot.catalogChanged);
  crossSlot.catalogChanged('share:share-cn-1');
  assert.deepEqual(remotePushes, [{ deviceId: 'share:share-cn-1', channel: MAKER_PUSH.PROVIDER_CHANGED }]);
  assert.deepEqual(catalogCallbacks, ['share:share-cn-1']);

  state.writable = false;
  for (const fn of [...runtimeListeners]) fn();
  crossSlot.catalogChanged('share:share-cn-1');
  assert.equal(remotePushes.length, 1);
  assert.equal(catalogCallbacks.length, 1);
});

test('catalog wiring module is loaded only through the share activation, without a channel or timer of its own', () => {
  const apps = path.join(import.meta.dirname, '..', '..', '..');
  const mine = [
    path.join('host', 'src', 'assembly', 'provider-share-catalog-wiring.ts'),
    path.join('host', 'src', 'agent', 'wave4', 'providerShareCatalogWiringCore.ts'),
    path.join('host', 'src', 'assembly', 'provider-share-guest-joint.ts'),
    path.join('host', 'src', 'agent', 'wave4', 'providerShareGuestJointCore.ts'),
  ];
  const users = ['host', 'desktop'].flatMap(app => fs.readdirSync(path.join(apps, app, 'src'), { recursive: true }).map(String)
    .map(file => path.join(app, 'src', file))
    .filter(file => /\.[cm]?[jt]sx?$/.test(file) && !/\.test\.|__tests__/.test(file) &&
      /provider-share-catalog-wiring|providerShareCatalogWiringCore|createHostShareCatalogWiring|createShareCatalogWiringCore/
        .test(fs.readFileSync(path.join(apps, file), 'utf8'))));
  assert.deepEqual(users.filter(file => !mine.includes(file)), [path.join('host', 'src', 'assembly', 'provider-share-activation.ts')]);
  assert.equal(users.length, mine.length + 1);
  for (const file of mine) {
    const text = fs.readFileSync(path.join(apps, file), 'utf8');
    assert.doesNotMatch(text, /set(?:Interval|Timeout)\(|hostIpcEntries|ipcMain|from 'electron'/, file);
  }
});
