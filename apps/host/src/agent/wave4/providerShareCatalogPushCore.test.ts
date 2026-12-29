import assert from 'node:assert/strict';
import test from 'node:test';
import { providerShareGuestPeer, providerShareHostPeer, type ProviderShareReceived } from '@cindy/device-link';
import { CONTROLLED_MODEL_CATALOG_CHANGED } from '../../../../desktop/src/shared/controlledModelCatalog.js';
import type { DataOwnerPushStamp } from '../../../../desktop/src/shared/dataOwnerPush.js';
import { DEVICE_LINK_PUSH } from '../../../../desktop/src/shared/deviceLinkIpc.js';
import { MAKER_PUSH } from '../../../../desktop/src/main/maker-ipc/channels.js';
import { createShareOwnerCatalogPush } from './providerShareCatalogPushCore.js';

function share(overrides: Partial<ProviderShareReceived> = {}): ProviderShareReceived {
  return {
    shareId: 'sh-1',
    memberId: 'm-1',
    providerId: 'openai',
    providerLabel: 'OpenAI',
    hostDeviceId: 'host-dev-1',
    deviceName: 'Host',
    owner: { displayName: 'Alice', avatarUrl: null, region: 'cn' },
    status: 'active',
    hostOnline: true,
    hostCapable: true,
    ...overrides,
  };
}

function setup() {
  let generation: string | null = 'gen-1';
  let owner: DataOwnerPushStamp | null = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  let received: readonly ProviderShareReceived[] | null = [share()];
  const trace: string[] = [];
  const published: Array<{ channel: string; payload: unknown; owner: DataOwnerPushStamp }> = [];
  const remotePushes: Array<{ deviceId: string; channel: string }> = [];
  const invalidated: string[] = [];
  let onInvalidate: (() => void) | null = null;
  let onRemotePush: (() => void) | null = null;
  let onPublish: ((channel: string) => void) | null = null;

  const core = createShareOwnerCatalogPush({
    generation: () => generation,
    ownerStamp: () => owner,
    received: () => received,
    notifyReceivedCatalogChanged(deviceId) {
      trace.push(`invalidate:${deviceId}`);
      invalidated.push(deviceId);
      onInvalidate?.();
    },
    notifyRemotePush(deviceId, channel) {
      trace.push(`remotePush:${deviceId}:${channel}`);
      remotePushes.push({ deviceId, channel });
      onRemotePush?.();
    },
    publish(channel, payload, stamp) {
      trace.push(`publish:${channel}`);
      onPublish?.(channel);
      published.push({ channel, payload, owner: stamp });
    },
  });

  return {
    core,
    trace,
    published,
    remotePushes,
    invalidated,
    setGeneration(next: string | null) { generation = next; },
    setOwner(next: DataOwnerPushStamp | null) { owner = next; },
    setReceived(next: readonly ProviderShareReceived[] | null) { received = next; },
    setOnInvalidate(fn: (() => void) | null) { onInvalidate = fn; },
    setOnRemotePush(fn: (() => void) | null) { onRemotePush = fn; },
    setOnPublish(fn: ((channel: string) => void) | null) { onPublish = fn; },
  };
}

test('same-region host peer push invalidates catalog, notifies remote push and publishes REMOTE_PUSH and controlled catalog change', () => {
  const f = setup();
  const hostPeer = providerShareHostPeer('sh-1', 'host-dev-1');
  assert.equal(f.core.receivePeerPush(hostPeer, MAKER_PUSH.PROVIDER_CHANGED), false);
  f.core.start();
  assert.equal(f.core.receivePeerPush(hostPeer, MAKER_PUSH.PROVIDER_CHANGED), true);
  assert.deepEqual(f.invalidated, ['share:sh-1']);
  assert.deepEqual(f.remotePushes, [{ deviceId: 'share:sh-1', channel: MAKER_PUSH.PROVIDER_CHANGED }]);
  assert.deepEqual(f.published, [
    {
      channel: DEVICE_LINK_PUSH.REMOTE_PUSH,
      payload: { deviceId: 'share:sh-1', channel: MAKER_PUSH.PROVIDER_CHANGED, payload: {} },
      owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
    },
    {
      channel: CONTROLLED_MODEL_CATALOG_CHANGED,
      payload: {},
      owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
    },
  ]);
  assert.deepEqual(f.trace, [
    'invalidate:share:sh-1',
    'remotePush:share:sh-1:maker:provider:changed',
    `publish:${DEVICE_LINK_PUSH.REMOTE_PUSH}`,
    `publish:${CONTROLLED_MODEL_CATALOG_CHANGED}`,
  ]);
});

test('same-region peer push rejects wrong channel, guest peer, mismatched host device, inactive share and missing list', () => {
  const f = setup();
  f.core.start();
  const hostPeer = providerShareHostPeer('sh-1', 'host-dev-1');
  const guestPeer = providerShareGuestPeer('sh-1', 'm-1', 'guest-dev-1');
  const spoofedGuest = providerShareGuestPeer('sh-1', 'm-1', 'host-dev-1');
  const wrongHost = providerShareHostPeer('sh-1', 'host-dev-other');

  assert.equal(f.core.receivePeerPush(hostPeer, 'maker:agents:changed'), false);
  assert.equal(f.core.receivePeerPush(guestPeer, MAKER_PUSH.PROVIDER_CHANGED), false);
  assert.equal(f.core.receivePeerPush(spoofedGuest, MAKER_PUSH.PROVIDER_CHANGED), false);
  assert.equal(f.core.receivePeerPush('plain-device-id', MAKER_PUSH.PROVIDER_CHANGED), false);
  assert.equal(f.core.receivePeerPush(wrongHost, MAKER_PUSH.PROVIDER_CHANGED), false);

  f.setReceived([share({ status: 'paused' })]);
  assert.equal(f.core.receivePeerPush(hostPeer, MAKER_PUSH.PROVIDER_CHANGED), false);

  f.setReceived(null);
  assert.equal(f.core.receivePeerPush(hostPeer, MAKER_PUSH.PROVIDER_CHANGED), false);

  assert.deepEqual(f.published, []);
  assert.deepEqual(f.invalidated, []);
  assert.deepEqual(f.remotePushes, []);
});

test('cross-region notifyCatalogChanged publishes for active received share and rejects invalid or inactive targets', () => {
  const f = setup();
  f.core.start();
  assert.equal(f.core.notifyCatalogChanged('plain-device'), false);
  assert.equal(f.core.notifyCatalogChanged('share:missing'), false);

  f.setReceived([share({ shareId: 'sh-cross', status: 'paused' })]);
  assert.equal(f.core.notifyCatalogChanged('share:sh-cross'), false);

  f.setReceived([share({ shareId: 'sh-cross', status: 'active' })]);
  assert.equal(f.core.notifyCatalogChanged('share:sh-cross'), true);
  assert.deepEqual(f.invalidated, ['share:sh-cross']);
  assert.deepEqual(f.remotePushes, [{ deviceId: 'share:sh-cross', channel: MAKER_PUSH.PROVIDER_CHANGED }]);
  assert.equal(f.published.length, 2);
  assert.deepEqual(f.published[0]?.payload, {
    deviceId: 'share:sh-cross',
    channel: MAKER_PUSH.PROVIDER_CHANGED,
    payload: {},
  });
});

test('stops publishing when stopped, generation clears, owner switches mid-emit, or owner is held', () => {
  const f = setup();
  f.core.start();
  const hostPeer = providerShareHostPeer('sh-1', 'host-dev-1');

  f.setGeneration(null);
  assert.equal(f.core.receivePeerPush(hostPeer, MAKER_PUSH.PROVIDER_CHANGED), false);
  f.setGeneration('gen-1');

  f.setOwner(null);
  assert.equal(f.core.receivePeerPush(hostPeer, MAKER_PUSH.PROVIDER_CHANGED), false);
  f.setOwner({ dataOwnerId: 'owner-a', ownerGeneration: 1 });

  f.setOnInvalidate(() => { f.setOwner({ dataOwnerId: 'owner-b', ownerGeneration: 2 }); });
  assert.equal(f.core.receivePeerPush(hostPeer, MAKER_PUSH.PROVIDER_CHANGED), false);
  assert.deepEqual(f.remotePushes, []);
  assert.deepEqual(f.published, []);
  f.setOnInvalidate(null);

  f.setOwner({ dataOwnerId: 'owner-a', ownerGeneration: 1 });
  f.setOnRemotePush(() => { f.setGeneration('gen-2'); });
  assert.equal(f.core.receivePeerPush(hostPeer, MAKER_PUSH.PROVIDER_CHANGED), false);
  assert.deepEqual(f.published, []);
  f.setOnRemotePush(null);

  f.setOnPublish(channel => {
    if (channel === DEVICE_LINK_PUSH.REMOTE_PUSH) f.setOwner(null);
  });
  assert.equal(f.core.receivePeerPush(hostPeer, MAKER_PUSH.PROVIDER_CHANGED), true);
  assert.deepEqual((f.published as Array<{ channel: string }>).map(item => item.channel), [DEVICE_LINK_PUSH.REMOTE_PUSH]);
  f.setOnPublish(null);

  f.setOwner({ dataOwnerId: 'owner-a', ownerGeneration: 1 });
  f.core.stop();
  assert.equal(f.core.receivePeerPush(hostPeer, MAKER_PUSH.PROVIDER_CHANGED), false);
});

test('callback exceptions do not throw out and publish failure returns false without emitting controlled catalog change', () => {
  const f = setup();
  f.core.start();
  const hostPeer = providerShareHostPeer('sh-1', 'host-dev-1');

  f.setOnInvalidate(() => { throw new Error('invalidate boom'); });
  f.setOnRemotePush(() => { throw new Error('remote push boom'); });
  assert.equal(f.core.receivePeerPush(hostPeer, MAKER_PUSH.PROVIDER_CHANGED), true);
  assert.equal(f.published.length, 2);

  f.setOnInvalidate(null);
  f.setOnRemotePush(null);
  f.published.length = 0;
  f.setOnPublish(channel => {
    if (channel === DEVICE_LINK_PUSH.REMOTE_PUSH) throw new Error('publish boom');
  });
  assert.equal(f.core.receivePeerPush(hostPeer, MAKER_PUSH.PROVIDER_CHANGED), false);
  assert.deepEqual(f.published, []);
});
