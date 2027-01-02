import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { providerShareHostPeer, type ProviderShareReceived } from '@cindy/device-link';
import { CONTROLLED_MODEL_CATALOG_CHANGED } from '../../../desktop/src/shared/controlledModelCatalog.js';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import { DEVICE_LINK_PUSH } from '../../../desktop/src/shared/deviceLinkIpc.js';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.js';
import { parityRow } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { createHostProviderShareGuest } from '../agent/provider-share-received.js';
import { createHostShareOwnerCatalogPush } from './provider-share-catalog-push.js';

function share(id: string, hostDeviceId: string, overrides: Partial<ProviderShareReceived> = {}): ProviderShareReceived {
  return {
    ...parityRow(id),
    owner: { displayName: 'Alice', avatarUrl: null, region: 'cn' },
    hostDeviceId,
    status: 'active',
    hostOnline: true,
    ...overrides,
  };
}

test('assembly attaches to real HostProviderShareGuest, fences stale generations, and routes both same-region and cross-region catalog changes', async () => {
  let owner: DataOwnerPushStamp | null = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
  let runtimeKey: string | null = 'share-runtime:1';
  const crossHolder: { current: { catalogChanged(device: string): void } | null } = { current: null };
  const published: Array<{ type: 'plugin_push'; channel: string; payload: unknown; ownerStamp: DataOwnerPushStamp }> = [];
  const remotePushes: Array<{ deviceId: string; channel: string }> = [];
  const guestCatalogEvents: string[] = [];

  const guest = createHostProviderShareGuest({
    serverApi: (async () => ({ shares: [share('sh-1', 'host-dev-1')] })) as never,
    endpoint: () => 'https://api.example.test',
    authorityOwnerKey: () => 'owner-1',
    ownerScopeKey: () => 'owner-1',
    ownerLifetime: () => 1,
    ownerPushStamp: () => owner ?? { dataOwnerId: '', ownerGeneration: 0 },
    shareOwnerKey: () => 'owner-1',
    isAuthenticated: () => true,
    isBoundaryPending: () => false,
    isProfileHeld: () => false,
    authRealm: () => 'cn',
    encryptedSharing: () => false,
    sharingPolicyGeneration: () => 1,
    guestEvents: {
      settled: () => {},
      catalogChanged: deviceId => { guestCallback(deviceId); },
    },
    crossRegion: {
      received: () => [share('sh-cross', 'host-cross')],
      isShareListUnavailable: () => false,
      hasUnconfirmedReceivedList: () => false,
      membershipConfirmedRegions: () => ['global'],
      unavailableShareIds: () => [],
      confirmedRegionBudgets: () => ({}),
      confirmedRegions: () => ['global'],
      isReceivedComplete: () => true,
      isReceivedReady: () => true,
      ensureReceivedForFavorites: () => {},
      retryReceivedForShare: () => undefined,
      restoreReceivedForRemoteGroup: async () => {},
      waitForReceived: async () => true,
      start(events) { crossHolder.current = events; },
      stop() { crossHolder.current = null; },
    },
  });

  const catalogPush = createHostShareOwnerCatalogPush({
    publish: event => { published.push(event); },
    ownerStamp: () => owner,
    notifyRemotePush: (deviceId, channel) => { remotePushes.push({ deviceId, channel }); },
  });

  const offGuestCatalog = guest.onCatalogChanged(deviceId => { guestCatalogEvents.push(deviceId); });
  const detach = catalogPush.attach({
    access: { receivedShares: () => guest as never },
    lifecycle: { runtimeKey: () => runtimeKey },
  });
  let current = true;
  const guestCallback = catalogPush.guestCatalogChangedFor(() => current);

  try {
    guest.start({ userDataDir: '/tmp/cindy-catalog-push-test' });
    await guest.refresh('test');

    assert.equal(catalogPush.receivePeerPush(providerShareHostPeer('sh-1', 'host-dev-1'), MAKER_PUSH.PROVIDER_CHANGED), true);
    assert.deepEqual(guestCatalogEvents, ['share:sh-1']);
    assert.deepEqual(remotePushes, [{ deviceId: 'share:sh-1', channel: MAKER_PUSH.PROVIDER_CHANGED }]);
    assert.deepEqual(published, [
      {
        type: 'plugin_push',
        channel: DEVICE_LINK_PUSH.REMOTE_PUSH,
        payload: { deviceId: 'share:sh-1', channel: MAKER_PUSH.PROVIDER_CHANGED, payload: {} },
        ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      },
      {
        type: 'plugin_push',
        channel: CONTROLLED_MODEL_CATALOG_CHANGED,
        payload: {},
        ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      },
    ]);

    published.length = 0;
    remotePushes.length = 0;
    guestCatalogEvents.length = 0;

    const crossEvents = crossHolder.current;
    assert.ok(crossEvents);
    crossEvents.catalogChanged('share:sh-cross');
    assert.deepEqual(guestCatalogEvents, ['share:sh-cross']);
    assert.deepEqual(remotePushes, [{ deviceId: 'share:sh-cross', channel: MAKER_PUSH.PROVIDER_CHANGED }]);
    assert.equal(published.length, 2);
    assert.deepEqual(published[0]?.payload, {
      deviceId: 'share:sh-cross',
      channel: MAKER_PUSH.PROVIDER_CHANGED,
      payload: {},
    });

    published.length = 0;
    current = false;
    crossEvents.catalogChanged('share:sh-cross');
    assert.deepEqual(published, []);

    current = true;
    runtimeKey = 'share-runtime:2';
    crossEvents.catalogChanged('share:sh-cross');
    assert.deepEqual(published, []);

    assert.throws(() => catalogPush.attach({
      access: { receivedShares: () => guest as never },
      lifecycle: { runtimeKey: () => runtimeKey },
    }), /already attached/);

    detach();
    assert.equal(catalogPush.receivePeerPush(providerShareHostPeer('sh-1', 'host-dev-1'), MAKER_PUSH.PROVIDER_CHANGED), false);
    assert.deepEqual(published, []);
  } finally {
    detach();
    offGuestCatalog();
    guest.stop();
  }
});

test('guestCatalogChangedFor latches runtimeKey lazily after openSnapshot and stays pinned to its attach generation', () => {
  let owner: DataOwnerPushStamp | null = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
  let runtimeKey: string | null = null;
  const published: Array<{ channel: string; payload: unknown }> = [];
  const shares: ProviderShareReceived[] = [share('sh-cross', 'host-cross')];
  const fakeGuest = { list: () => shares, notifyCatalogChanged: () => {} };

  const catalogPush = createHostShareOwnerCatalogPush({
    publish: event => { published.push({ channel: event.channel, payload: event.payload }); },
    ownerStamp: () => owner,
  });

  const beforeAttach = catalogPush.guestCatalogChangedFor(() => true);
  const target1 = { access: { receivedShares: () => fakeGuest as never }, lifecycle: { runtimeKey: () => runtimeKey } };
  const detach1 = catalogPush.attach(target1);
  let current = true;
  const callback = catalogPush.guestCatalogChangedFor(() => current);

  callback('share:sh-cross');
  assert.equal(published.length, 0);

  runtimeKey = 'share-runtime:1';
  beforeAttach('share:sh-cross');
  assert.equal(published.length, 0);

  callback('share:sh-cross');
  assert.equal(published.length, 2);

  published.length = 0;
  runtimeKey = 'share-runtime:2';
  callback('share:sh-cross');
  assert.equal(published.length, 0);

  runtimeKey = 'share-runtime:1';
  detach1();
  const target2 = { access: { receivedShares: () => fakeGuest as never }, lifecycle: { runtimeKey: () => runtimeKey } };
  const detach2 = catalogPush.attach(target2);
  callback('share:sh-cross');
  assert.equal(published.length, 0);

  detach2();
});

test('catalog push module is loaded only through the share activation, without a channel or timer of its own', () => {
  const apps = path.join(import.meta.dirname, '..', '..', '..');
  const mine = [
    path.join('host', 'src', 'assembly', 'provider-share-catalog-push.ts'),
    path.join('host', 'src', 'agent', 'wave4', 'providerShareCatalogPushCore.ts'),
    path.join('host', 'src', 'assembly', 'provider-share-guest-joint.ts'),
  ];
  const users = ['host', 'desktop'].flatMap(app => fs.readdirSync(path.join(apps, app, 'src'), { recursive: true }).map(String)
    .map(file => path.join(app, 'src', file))
    .filter(file => /\.[cm]?[jt]sx?$/.test(file) && !/\.test\.|__tests__/.test(file) &&
      /provider-share-catalog-push|providerShareCatalogPushCore|createHostShareOwnerCatalogPush|createShareOwnerCatalogPush/
        .test(fs.readFileSync(path.join(apps, file), 'utf8'))));
  assert.deepEqual(users.filter(file => !mine.includes(file)), [path.join('host', 'src', 'assembly', 'provider-share-activation.ts')]);
  assert.equal(users.length, mine.length + 1);
  for (const file of mine) {
    const text = fs.readFileSync(path.join(apps, file), 'utf8');
    assert.doesNotMatch(text, /set(?:Interval|Timeout)\(|hostIpcEntries|ipcMain|from 'electron'/, file);
  }
});
