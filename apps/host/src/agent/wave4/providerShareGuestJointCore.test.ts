import assert from 'node:assert/strict';
import test from 'node:test';
import {
  providerShareHostPeer,
  type Envelope,
  type InvokeResultPayload,
  type ProviderShareReceived,
} from '@cindy/device-link';
import type { DataOwnerPushStamp } from '../../../../desktop/src/shared/dataOwnerPush.js';
import { MAKER_PUSH } from '../../../../desktop/src/main/maker-ipc/channels.js';
import type { HostCrossRegionLinkClient } from './providerShareCrossRegionLiveCore.js';
import { createShareOwnerCatalogPush } from './providerShareCatalogPushCore.js';
import {
  createShareCatalogWiringCore,
  type ShareCatalogWiringTarget,
  type ShareEventsPort,
} from './providerShareCatalogWiringCore.js';
import { createHostShareGuestJointCore } from './providerShareGuestJointCore.js';

function makeShare(shareId: string, hostDeviceId: string, region: 'cn' | 'global'): ProviderShareReceived {
  return {
    shareId,
    memberId: `member-${shareId}`,
    hostDeviceId,
    providerId: 'openai',
    providerLabel: 'OpenAI',
    deviceName: 'Host',
    status: 'active',
    owner: { displayName: 'Owner', avatarUrl: null, region },
  } as unknown as ProviderShareReceived;
}

function createFakeClient(): HostCrossRegionLinkClient & { emitFrame(frame: Envelope): void } {
  const frames = new Set<(frame: Envelope) => void>();
  return {
    start() {},
    stop() {},
    getStatus: () => 'online',
    onFrame(cb) {
      frames.add(cb);
      return () => frames.delete(cb);
    },
    onPeerStreamAccepted: () => () => {},
    isLinkReady: () => true,
    needsLinkRecovery: () => false,
    hasOfflineDirectPath: () => false,
    async waitUntilOnline() {},
    async openLink() { return { accepted: true }; },
    async invoke(): Promise<InvokeResultPayload> { return { ok: true, result: null }; },
    emitFrame(frame: Envelope) { for (const cb of [...frames]) cb(frame); },
  };
}

function createHarness() {
  const state = {
    owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 } as DataOwnerPushStamp | null,
    realm: 'global' as 'cn' | 'global',
    connected: true,
    held: false,
    writable: true,
    runtimeKey: 'share-runtime:1' as string | null,
    authorityCurrent: true,
    shares: [makeShare('sh-local', 'dev-local', 'global'), makeShare('sh-cross', 'dev-cross', 'cn')],
  };
  const runtimeListeners = new Set<() => void>();
  const boundaryListeners = new Set<() => void>();
  const published: Array<{ channel: string; payload: unknown; owner: DataOwnerPushStamp }> = [];
  const remotePushes: Array<{ deviceId: string; channel: string }> = [];
  const log: string[] = [];
  let attachCount = 0;
  let detachCount = 0;
  let crossStops = 0;
  const peerRestarts: unknown[] = [];

  const eventsPort: ShareEventsPort<ShareCatalogWiringTarget> = {
    attach() {
      attachCount += 1;
      let done = false;
      return () => {
        if (done) return;
        done = true;
        detachCount += 1;
      };
    },
    guestEventsFor(current) {
      return {
        settled(req) {
          if (current()) log.push(`settled:${req.requestId}`);
        },
      };
    },
  };

  let pushTarget: ShareCatalogWiringTarget | null = null;
  let failPublishOnce = false;
  const catalogPushCore = createShareOwnerCatalogPush({
    generation: () => pushTarget?.lifecycle.runtimeKey() ?? null,
    ownerStamp: () => state.owner,
    received: () => pushTarget?.access.receivedShares()?.list() ?? null,
    notifyRemotePush: (deviceId, channel) => remotePushes.push({ deviceId, channel }),
    publish: (channel, payload, owner) => {
      if (failPublishOnce) {
        failPublishOnce = false;
        throw new Error('publish-boom');
      }
      published.push({ channel, payload, owner });
    },
  });

  const catalogPushPort = {
    attach(next: ShareCatalogWiringTarget) {
      pushTarget = next;
      catalogPushCore.start();
      return () => {
        if (pushTarget !== next) return;
        catalogPushCore.stop();
        pushTarget = null;
      };
    },
    guestCatalogChangedFor(current: () => boolean) {
      return (agentDeviceId: string) => {
        if (!current()) return false;
        return catalogPushCore.notifyCatalogChanged(agentDeviceId);
      };
    },
    receivePeerPush: (srcPeer: string, channel: string) => catalogPushCore.receivePeerPush(srcPeer, channel),
  };

  const catalogWiring = createShareCatalogWiringCore({
    createEvents: () => eventsPort,
    createCatalogPush: () => catalogPushPort,
    ownerStamp: () => state.owner,
    authRealm: () => state.realm,
    isHeld: () => state.held,
    isWritable: () => state.writable,
  });

  const target: ShareCatalogWiringTarget = {
    access: {
      ownedShares: () => null,
      onOwnedChanged: () => () => {},
      receivedShares: () => ({ list: () => state.shares } as never),
      onReceivedChanged: () => () => {},
    },
    lifecycle: {
      runtimeKey: () => state.runtimeKey,
      owner: () => null,
      onRuntimeChanged(fn) {
        runtimeListeners.add(fn);
        return () => runtimeListeners.delete(fn);
      },
    },
    owner: { capture: () => () => {} },
    authority: { current: () => state.authorityCurrent },
  };

  let failStartOnce = false;
  const core = createHostShareGuestJointCore({
    lifecycle: {
      async start() {
        log.push('lifecycle:start');
        if (failStartOnce) {
          failStartOnce = false;
          throw new Error('boom-start');
        }
      },
      async stop() { log.push('lifecycle:stop'); },
      async refresh(reason) { log.push(`lifecycle:refresh:${reason}`); },
      runtimeKey: () => state.runtimeKey,
      onRuntimeChanged(fn) {
        runtimeListeners.add(fn);
        return () => runtimeListeners.delete(fn);
      },
    },
    catalogWiring,
    target,
    ownerStamp: () => state.owner,
    peerRegion: () => (state.realm === 'cn' ? 'global' : 'cn'),
    connected: () => state.connected,
    isHeld: () => state.held,
    isWritable: () => state.writable,
    onBoundaryChanged(fn) {
      boundaryListeners.add(fn);
      return () => boundaryListeners.delete(fn);
    },
    onFenced: () => log.push('fenced'),
    refreshReceived: async reason => { log.push(`received:refresh:${reason}`); },
    refreshOwned: async reason => { log.push(`owned:refresh:${reason}`); },
    refreshCrossRegion: async region => { log.push(`cross:refresh:${region}`); },
    stopCrossRegion: () => { crossStops += 1; log.push('cross:stop'); },
    onPeerRestart: event => peerRestarts.push(event),
  });

  return {
    state, core, published, remotePushes, log, peerRestarts,
    get attachCount() { return attachCount; },
    get detachCount() { return detachCount; },
    get crossStops() { return crossStops; },
    get listenerCount() { return runtimeListeners.size + boundaryListeners.size; },
    armStartFailure() { failStartOnce = true; },
    armPublishFailure() { failPublishOnce = true; },
    emitBoundary() { for (const fn of [...boundaryListeners]) fn(); },
  };
}

test('single subscription on repeated start/sync, deduplicated same-region and cross-region pushes, and reconnect refresh', async () => {
  const h = createHarness();
  assert.equal(await h.core.start(), true);
  assert.equal(await h.core.start(), true);
  assert.equal(h.core.sync(), true);
  assert.equal(h.attachCount, 1);

  const localPeer = providerShareHostPeer('sh-local', 'dev-local');
  const inbound = h.core.createInboundPeerPushHandler(() => true);
  assert.equal(inbound(localPeer, MAKER_PUSH.PROVIDER_CHANGED, 'same-frame-1'), true);
  assert.equal(inbound(localPeer, MAKER_PUSH.PROVIDER_CHANGED, 'same-frame-1'), false);
  assert.equal(h.remotePushes.length, 1);

  const rawClient = createFakeClient();
  const wrapped = h.core.wrapCrossRegionClient(rawClient);
  wrapped.onFrame(frame => {
    if (frame.kind === 'push' && (frame.payload as { channel?: string })?.channel === MAKER_PUSH.PROVIDER_CHANGED) {
      h.core.guestEvents.catalogChanged('share:sh-cross');
    }
  });
  const crossPeer = providerShareHostPeer('sh-cross', 'dev-cross');
  rawClient.emitFrame({ v: 1, id: 'cross-frame-1', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
  rawClient.emitFrame({ v: 1, id: 'cross-frame-1', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
  assert.equal(h.remotePushes.length, 2);

  rawClient.emitFrame({ v: 1, id: 'cross-frame-2', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
  assert.equal(h.remotePushes.length, 3);

  assert.equal(await h.core.onRelayConnectionChanged(false), false);
  assert.equal(h.core.isAttached(), false);
  assert.equal(h.crossStops, 1);
  assert.equal(inbound(localPeer, MAKER_PUSH.PROVIDER_CHANGED, 'same-frame-while-offline'), false);

  h.state.runtimeKey = 'share-runtime:2';
  assert.equal(await h.core.onRelayConnectionChanged(true), true);
  assert.equal(h.attachCount, 2);
  assert.ok(h.log.includes('received:refresh:reconnect'));
  assert.ok(h.log.includes('owned:refresh:reconnect'));
  assert.ok(h.log.includes('cross:refresh:cn'));

  await h.core.stop();
  await h.core.stop();
  assert.equal(h.core.isAttached(), false);
  assert.equal(h.detachCount, 2);
});

test('wrapped cross-region client omits optional link methods the underlying client does not provide', () => {
  const h = createHarness();
  const rawClient = createFakeClient();
  const wrapped = h.core.wrapCrossRegionClient(rawClient);
  for (const name of ['connectNow', 'getConnectionEpoch', 'getPeerLinkGeneration', 'isOutboundExplicitlyClosed', 'onStatusChange']) {
    assert.equal(Object.hasOwn(wrapped, name), false, `${name} must stay absent when the underlying client omits it`);
  }
  assert.equal(wrapped.getStatus(), 'online');
  assert.equal(wrapped.isLinkReady('peer'), true);
  assert.equal(wrapped.needsLinkRecovery('peer'), false);
  assert.equal(wrapped.hasOfflineDirectPath('peer'), false);
});

test('stale pinned guestEvents, hold, write-loss, and owner switch block old callbacks while new owner works normally', async () => {
  const h = createHarness();
  assert.equal(await h.core.start(), true);
  const oldPinned = h.core.guestEventsFor(() => true);
  const oldInbound = h.core.createInboundPeerPushHandler(() => true);

  h.state.held = true;
  h.emitBoundary();
  assert.equal(h.core.isAttached(), false);
  assert.equal(h.crossStops, 1);
  oldPinned.catalogChanged('share:sh-cross');
  assert.equal(oldInbound(providerShareHostPeer('sh-local', 'dev-local'), MAKER_PUSH.PROVIDER_CHANGED, 'held-frame'), false);
  assert.equal(h.remotePushes.length, 0);

  h.state.held = false;
  h.state.owner = { dataOwnerId: 'owner-b', ownerGeneration: 2 };
  h.state.runtimeKey = 'share-runtime:2';
  h.emitBoundary();
  assert.equal(h.core.isAttached(), true);

  oldPinned.catalogChanged('share:sh-cross');
  assert.equal(h.remotePushes.length, 0);

  assert.equal(h.core.receiveSameRegionPeerPush(providerShareHostPeer('sh-local', 'dev-local'), MAKER_PUSH.PROVIDER_CHANGED, { deliveryId: 'owner-b-1' }), true);
  assert.equal(h.remotePushes.length, 1);
  assert.equal(h.published[0]?.owner.dataOwnerId, 'owner-b');

  h.state.writable = false;
  h.emitBoundary();
  assert.equal(h.core.isAttached(), false);
  h.core.handlePeerRestart({ peer: 'p', deviceId: 'd', reason: 'restart', observedAt: 1 } as never);
  assert.equal(h.peerRestarts.length, 0);

  await h.core.stop();
});

test('undelivered cross-region frame id does not poison dedupe table before list confirmation', async () => {
  const h = createHarness();
  assert.equal(await h.core.start(), true);
  let confirmed = false;
  const rawClient = createFakeClient();
  const wrapped = h.core.wrapCrossRegionClient(rawClient);
  wrapped.onFrame(frame => {
    if (!confirmed) return;
    if (frame.kind === 'push' && (frame.payload as { channel?: string })?.channel === MAKER_PUSH.PROVIDER_CHANGED) {
      h.core.guestEvents.catalogChanged('share:sh-cross');
    }
  });
  const crossPeer = providerShareHostPeer('sh-cross', 'dev-cross');
  rawClient.emitFrame({ v: 1, id: 'retry-frame-1', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
  assert.equal(h.remotePushes.length, 0);

  confirmed = true;
  rawClient.emitFrame({ v: 1, id: 'retry-frame-1', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
  assert.equal(h.remotePushes.length, 1);

  rawClient.emitFrame({ v: 1, id: 'retry-frame-1', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
  assert.equal(h.remotePushes.length, 1);

  await h.core.stop();
});

test('failed start rolls back subscriptions cleanly and direct owner switch fences prior generation', async () => {
  const h = createHarness();
  h.armStartFailure();
  await assert.rejects(() => h.core.start(), /boom-start/);
  assert.equal(h.listenerCount, 0);
  assert.equal(h.core.isAttached(), false);

  assert.equal(await h.core.start(), true);
  assert.equal(h.listenerCount, 3);
  const gen1 = h.core.generation();
  const pinnedA = h.core.guestEventsFor(() => true);

  h.state.owner = { dataOwnerId: 'owner-direct-b', ownerGeneration: 2 };
  h.state.runtimeKey = 'share-runtime:direct-b';
  assert.equal(h.core.sync(), true);
  assert.ok(h.core.generation() > gen1);
  assert.ok(h.log.includes('fenced'));

  pinnedA.catalogChanged('share:sh-cross');
  assert.equal(h.remotePushes.length, 0);

  await h.core.stop();
  assert.equal(h.listenerCount, 0);
});

for (const mode of ['guestEvents', 'guestEventsFor'] as const) {
  test(`cross-region catalogChanged (${mode}) records frame dedupe only after actual delivery`, async () => {
    const h = createHarness();
    h.state.shares = [makeShare('sh-local', 'dev-local', 'global')];
    assert.equal(await h.core.start(), true);

    const pinned = mode === 'guestEventsFor' ? h.core.guestEventsFor(() => true) : null;
    const rawClient = createFakeClient();
    const wrapped = h.core.wrapCrossRegionClient(rawClient);
    wrapped.onFrame(frame => {
      if (frame.kind === 'push' && (frame.payload as { channel?: string })?.channel === MAKER_PUSH.PROVIDER_CHANGED) {
        if (pinned) pinned.catalogChanged('share:sh-cross');
        else h.core.guestEvents.catalogChanged('share:sh-cross');
      }
    });
    const crossPeer = providerShareHostPeer('sh-cross', 'dev-cross');

    rawClient.emitFrame({ v: 1, id: 'missing-share-frame', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
    assert.equal(h.published.length, 0);

    h.state.shares = [makeShare('sh-local', 'dev-local', 'global'), makeShare('sh-cross', 'dev-cross', 'cn')];
    rawClient.emitFrame({ v: 1, id: 'missing-share-frame', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
    assert.equal(h.published.length, 2);

    rawClient.emitFrame({ v: 1, id: 'missing-share-frame', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
    assert.equal(h.published.length, 2);

    h.armPublishFailure();
    rawClient.emitFrame({ v: 1, id: 'publish-throw-frame', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
    assert.equal(h.published.length, 2);

    rawClient.emitFrame({ v: 1, id: 'publish-throw-frame', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
    assert.equal(h.published.length, 4);

    rawClient.emitFrame({ v: 1, id: 'publish-throw-frame', kind: 'push', src: crossPeer, payload: { channel: MAKER_PUSH.PROVIDER_CHANGED } });
    assert.equal(h.published.length, 4);

    await h.core.stop();
  });
}
