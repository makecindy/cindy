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
import { PARITY_ENDPOINT, parityRow } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import type { ProviderShareGuestCrossRegion } from '../../../desktop/src/main/device-link/providerShareGuestCore.ts';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { CONTROLLED_MODEL_CATALOG_CHANGED } from '../../../desktop/src/shared/controlledModelCatalog.ts';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.ts';
import { DEVICE_LINK_PUSH } from '../../../desktop/src/shared/deviceLinkIpc.ts';
import { PROVIDER_SHARE_IPC } from '../../../desktop/src/shared/providerShare.ts';
import { createProviderShareLinkedHost } from '../agent/wave4/providerShareLinkedHostCore.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { createHostPartyUsageGrant, createHostShareAttribution } from './provider-share-attribution.ts';
import { createHostShareOwnerCatalogPush } from './provider-share-catalog-push.ts';
import { createHostShareCatalogWiring } from './provider-share-catalog-wiring.ts';
import { wireHostShares, type HostProviderShareCommand, type HostProviderShareCommandDeps } from './provider-share-command.ts';
import { createHostProviderShareEvents } from './provider-share-events.ts';
import { linkedSharesFile } from './provider-share-linked-host.ts';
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

async function setupService(t: TestContext, options: { failStandbyOnce?: boolean } = {}) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-share-catalog-wire-')));
  const owner = `catalog-wire-${++counter}`;
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', owner, true);

  const state = {
    online: true,
    held: false,
    hold: 0,
    sameRegionReceived: [receivedRow('sh-same', 'host-same', 'global')] as ProviderShareReceived[],
    crossShares: [receivedRow('sh-cross', 'host-cross', 'cn')] as ProviderShareReceived[],
    crossConfirmedRegions: ['cn'] as ('cn' | 'global')[],
    crossUnavailableShareIds: [] as string[],
    transportCurrent: true,
    revokedPeers: new Set<string>(),
    failStandbyRemaining: options.failStandbyOnce ? 1 : 0,
  };
  const crossCallbacks: Array<{ catalogChanged(deviceId: string): void; changed(): void }> = [];
  const boundaries = new Set<() => void>();
  const relayListeners = new Set<() => void>();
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

  const codec = {
    encrypt: (value: string) => Buffer.from(value).toString('base64'),
    decrypt: (value: string) => Buffer.from(value, 'base64').toString(),
  };
  const account = () => ({ key: owner, file: path.join(profile, 'provider-usage-by-party.json') });

  const deps: Omit<HostProviderShareCommandDeps, 'services' | 'lifecycle'> & {
    lifecycle: Omit<HostProviderShareCommandDeps['lifecycle'], 'startReceived'>;
  } = {
    lifecycle: {
      userDataDir: profile,
      connected: () => true,
      effects: {
        activeControllers: () => [],
        async forgetDirect(_target, check) { check(); return false; },
        async abortControllers() {},
        async purgeControllers(_match, _strict, check) { check(); },
        async pruneReshares(_match, check) { check(); },
        async reconcileLinked() {},
        async withWriter() {},
      },
      onBoundary(listener) {
        boundaries.add(listener);
        return () => { boundaries.delete(listener); };
      },
      onMembershipChange: () => () => undefined,
      lists: {
        serverApi: createHostServerApi({
          token: () => 'synthetic-catalog-token',
          refresh: async () => false,
          invalidate: async () => {},
          locale: () => 'en',
        }),
        endpoint: () => PARITY_ENDPOINT,
        authorityOwnerKey: () => owner,
        ownerLifetime: getDataOwnerLifetime,
        ownerScopeKey: activeOwnerScopeKey,
        ownerPushStamp: getActiveDataOwnerPushStamp,
        shareOwnerKey: () => `cloud:${owner}`,
        authRealm: () => 'global',
        isAuthenticated: () => true,
        isBoundaryPending: () => false,
        isProfileHeld: () => state.held,
        encryptedSharing: () => false,
        sharingPolicyGeneration: () => 0,
      },
      owned: {
        selfDeviceId: () => DEVICE,
        remoteControlEnabled: () => true,
        providerRemote: () => true,
        profileHoldGeneration: () => state.hold,
      },
      directory: {
        revocation: () => null,
        read: async () => { throw new Error('unexpected directory read'); },
      },
    },
    authority: { lease: () => deliveryLease, leaseProfile: () => profile },
    relay: {
      online: () => state.online,
      onChanged(listener) {
        relayListeners.add(listener);
        return () => { relayListeners.delete(listener); };
      },
    },
  };

  let service!: ReturnType<typeof wireHostShares>;
  const wiring = createHostShareCatalogWiring<
    HostProviderShareCommand,
    ReturnType<typeof createHostProviderShareEvents>,
    ReturnType<typeof createHostShareOwnerCatalogPush>
  >({
    createEvents() {
      eventsFactoryCalls += 1;
      return createHostProviderShareEvents({
        publish: event => { published.push(event); },
        ownerStamp: () => {
          const stamp = getActiveDataOwnerPushStamp();
          return stamp.dataOwnerId ? stamp : null;
        },
        selfDeviceId: () => DEVICE,
        memberNotes: { readStrict: async () => ({ 'member-a': 'owner-note' }) },
      });
    },
    createCatalogPush() {
      catalogFactoryCalls += 1;
      return createHostShareOwnerCatalogPush({
        publish: event => { published.push(event); },
        ownerStamp: () => {
          const stamp = getActiveDataOwnerPushStamp();
          return stamp.dataOwnerId ? stamp : null;
        },
        notifyRemotePush: (deviceId, channel) => { remotePushes.push({ deviceId, channel }); },
      });
    },
    ownerStamp: () => {
      const stamp = getActiveDataOwnerPushStamp();
      return stamp.dataOwnerId ? stamp : null;
    },
    authRealm: () => 'global',
    isHeld: () => state.held,
    isWritable: () => service.writer.state().phase === 'open',
    isPeerAllowed: peer => !state.revokedPeers.has(peer),
    onInvalidated(listener) {
      boundaries.add(listener);
      return () => { boundaries.delete(listener); };
    },
  });

  const makeCrossRegion = (): ProviderShareGuestCrossRegion => ({
    received: () => state.crossShares,
    isShareListUnavailable: shareId => state.crossUnavailableShareIds.includes(shareId),
    hasUnconfirmedReceivedList: () => state.crossConfirmedRegions.length === 0,
    membershipConfirmedRegions: () => state.crossConfirmedRegions,
    unavailableShareIds: () => state.crossUnavailableShareIds,
    confirmedRegionBudgets: () => ({}),
    confirmedRegions: () => state.crossConfirmedRegions,
    isReceivedComplete: () => state.crossConfirmedRegions.length > 0 && state.crossUnavailableShareIds.length === 0,
    isReceivedReady: () => state.crossConfirmedRegions.length > 0,
    ensureReceivedForFavorites: () => {},
    retryReceivedForShare: () => undefined,
    restoreReceivedForRemoteGroup: async () => {},
    waitForReceived: async () => true,
    start(events) { crossCallbacks.push(events); },
    stop() {},
  });

  service = wireHostShares(deps, {
    admission: () => lease,
    deliveryScope: shareDeliveryScope,
    events: wiring.shareEvents,
    cross: () => ({
      guestCrossRegion: makeCrossRegion(),
      local: {
        resolve: async () => 'cn',
        requests: () => ({
          preview: async () => { throw new Error('unused'); },
          sendRequest: async () => { throw new Error('unused'); },
          getRequest: async () => { throw new Error('unused'); },
          withdraw: async () => { throw new Error('unused'); },
          leave: async () => { throw new Error('unused'); },
          refresh: async () => {},
          waitForReceived: async () => true,
        }),
      },
    }),
    standby: options.failStandbyOnce ? () => {
      if (state.failStandbyRemaining > 0) {
        state.failStandbyRemaining -= 1;
        throw new Error('standby-construct-boom');
      }
      return {
        ready: () => true,
        connected: async () => true,
        disconnected: () => {},
        refresh: async () => true,
        halt: () => {},
        close: () => {},
      };
    } : undefined,
    partyGrant: inputs => createHostPartyUsageGrant({ ...inputs, account }),
    writer: inputs => createHostShareWriter(inputs),
    attribution: inputs => createHostShareAttribution({
      ...inputs,
      account,
      selfDeviceId: () => DEVICE,
      session: { providerOf: () => 'openai', bindingOf: () => null },
    }),
    vault: {
      codec: () => codec,
      linkedSharesFile,
      routes: {
        network: {
          service: () => null,
          encryptedActive: () => false,
          allowLegacy: () => true,
          member: () => null,
          realm: 'global',
          serverRoot: PARITY_ENDPOINT,
          app: 'cindy',
          displayName: () => null,
          fetch: async () => { throw new Error('unexpected transport'); },
          createWebSocket: () => { throw new Error('unexpected socket'); },
          identityCard: async () => { throw new Error('unexpected identity'); },
        },
        legacy() { throw new Error('unexpected legacy'); },
        extras: { failed(error) { throw error; }, identityCard: async () => 'synthetic' },
      },
      linked: {
        createLinked: createProviderShareLinkedHost,
        member: () => null,
        official: () => null,
        realm: () => 'global' as const,
        supportsLinked: () => false,
        now: Date.now,
        schedule() { throw new Error('unexpected timer'); },
        retryFailed: () => assert.fail(),
        executors: { invalidate() {} },
        business() { throw new Error('unexpected business'); },
      },
    },
  });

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
  };
  const attachGuestCatalogObserver = () => {
    const received = service.current()?.command.access.receivedShares();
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

test('wires real events and catalogPush onto one wireHostShares service with synthetic transport, dedupe, and cross-region visibility/invalidation', async t => {
  const f = await setupService(t);
  assert.deepEqual(f.factoryCounts(), { eventsFactoryCalls: 1, catalogFactoryCalls: 1 });
  assert.equal(await f.service.start(), true);
  assert.equal(f.wiring.isAttached(), true);
  assert.equal(await until(() => {
    const list = f.service.current()?.command.access.receivedShares()?.list() ?? [];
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
    assert.equal(f.service.current()?.command.access.receivedShares()?.list().some(s => s.shareId === 'sh-cross'), false);
    crossEvents.catalogChanged('share:sh-cross');
    assert.deepEqual(f.publishedEvents(), []);

    f.state.crossUnavailableShareIds = [];
    f.state.crossConfirmedRegions = [];
    assert.equal(f.service.current()?.command.access.receivedShares()?.list().some(s => s.shareId === 'sh-cross'), false);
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

test('handles standby construction failure, hold/recovery, handover, stop, lost write authority, and owner switch on real wireHostShares', async t => {
  const f = await setupService(t, { failStandbyOnce: true });
  assert.throws(() => f.service.start(), /standby-construct-boom/);
  assert.equal(await until(() => !f.wiring.isAttached()), true);

  assert.equal(await f.service.start(), true);
  assert.equal(f.wiring.isAttached(), true);
  assert.equal(await until(() => {
    const list = f.service.current()?.command.access.receivedShares()?.list() ?? [];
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
    const list = f.service.current()?.command.access.receivedShares()?.list() ?? [];
    return f.wiring.isAttached() && list.some(s => s.shareId === 'sh-same') && f.crossCallbacks.length >= 2;
  }), true);

  f.clearEvents();
  gen1Cross.catalogChanged('share:sh-cross');
  assert.deepEqual(f.publishedEvents(), []);
  const postHoldCross = f.crossCallbacks.at(-1)!;
  postHoldCross.catalogChanged('share:sh-cross');
  assert.equal(f.publishedEvents().filter(p => p.channel === DEVICE_LINK_PUSH.REMOTE_PUSH).length, 1);
  assert.equal(f.transport.receiveDirectFrame(samePeer, MAKER_PUSH.PROVIDER_CHANGED, 'post-hold'), true);

  await f.service.usage.transact(async (store, tx) => {
    tx.check();
    await store.flush();
  });

  const handed = await f.service.handover({
    confirmRetired: async () => true,
  });
  assert.equal(handed, true);
  assert.equal(f.wiring.isAttached(), true);
  assert.equal(await until(() => {
    const list = f.service.current()?.command.access.receivedShares()?.list() ?? [];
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
  await f.service.writer.close();
  f.notifyBoundary();
  assert.equal(f.wiring.isAttached(), false);
  assert.equal(f.transport.receiveDirectFrame(samePeer, MAKER_PUSH.PROVIDER_CHANGED, 'after-writer-close'), false);

  const f2 = await setupService(t);
  assert.equal(await f2.service.start(), true);
  assert.equal(f2.wiring.isAttached(), true);
  assert.equal(await until(() => (f2.service.current()?.command.access.receivedShares()?.list() ?? []).some(s => s.shareId === 'sh-same')), true);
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

test('catalog wiring module stays dormant: no production importer, channel or timer', () => {
  const apps = path.join(import.meta.dirname, '..', '..', '..');
  const mine = [
    path.join('host', 'src', 'assembly', 'provider-share-catalog-wiring.ts'),
    path.join('host', 'src', 'agent', 'wave4', 'providerShareCatalogWiringCore.ts'),
  ];
  const users = ['host', 'desktop'].flatMap(app => fs.readdirSync(path.join(apps, app, 'src'), { recursive: true }).map(String)
    .map(file => path.join(app, 'src', file))
    .filter(file => /\.[cm]?[jt]sx?$/.test(file) && !/\.test\.|__tests__/.test(file) &&
      /provider-share-catalog-wiring|providerShareCatalogWiringCore|createHostShareCatalogWiring|createShareCatalogWiringCore/
        .test(fs.readFileSync(path.join(apps, file), 'utf8'))));
  assert.deepEqual(users.filter(file => !mine.includes(file)), []);
  assert.equal(users.length, mine.length);
  for (const file of mine) {
    const text = fs.readFileSync(path.join(apps, file), 'utf8');
    assert.doesNotMatch(text, /set(?:Interval|Timeout)\(|hostIpcEntries|ipcMain|from 'electron'/, file);
  }
});
