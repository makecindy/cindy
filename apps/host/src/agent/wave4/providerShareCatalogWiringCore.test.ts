import assert from 'node:assert/strict';
import test from 'node:test';
import {
  providerShareGuestPeer,
  providerShareHostPeer,
  type ProviderShareOwned,
  type ProviderShareReceived,
} from '@cindy/device-link';
import type { DataOwnerPushStamp } from '../../../../desktop/src/shared/dataOwnerPush.js';
import { MAKER_PUSH } from '../../../../desktop/src/main/maker-ipc/channels.js';
import {
  createShareCatalogWiringCore,
  type ShareCatalogPushPort,
  type ShareCatalogWiringTarget,
  type ShareEventsPort,
} from './providerShareCatalogWiringCore.js';

const OWNER_A: DataOwnerPushStamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
const OWNER_B: DataOwnerPushStamp = { dataOwnerId: 'owner-b', ownerGeneration: 2 };

function makeReceived(
  shareId: string,
  hostDeviceId: string,
  overrides: Partial<ProviderShareReceived> = {},
): ProviderShareReceived {
  return {
    shareId,
    memberId: 'member-1',
    providerId: 'openai',
    providerLabel: 'OpenAI',
    hostDeviceId,
    deviceName: 'Studio',
    owner: { displayName: 'Alice', avatarUrl: null, region: 'global' },
    status: 'active',
    hostOnline: true,
    hostCapable: true,
    ...overrides,
  };
}

function createFakeCommand(initialRuntimeKey: string | null, shares: () => readonly ProviderShareReceived[]) {
  let runtimeKey = initialRuntimeKey;
  let authorityCurrent = true;
  const ownedListeners = new Set<() => void>();
  const receivedListeners = new Set<() => void>();
  const runtimeListeners = new Set<() => void>();
  let captures = 0;

  const command: ShareCatalogWiringTarget = {
    access: {
      ownedShares: () => [] as ProviderShareOwned[],
      receivedShares: () => ({ list: () => shares() }) as never,
      onOwnedChanged(listener) {
        ownedListeners.add(listener);
        return () => { ownedListeners.delete(listener); };
      },
      onReceivedChanged(listener) {
        receivedListeners.add(listener);
        return () => { receivedListeners.delete(listener); };
      },
    },
    lifecycle: {
      runtimeKey: () => runtimeKey,
      owner: () => ({ running: () => runtimeKey !== null, refresh: async () => {}, complete: () => [] }),
      onRuntimeChanged(listener) {
        runtimeListeners.add(listener);
        return () => { runtimeListeners.delete(listener); };
      },
    },
    owner: {
      capture() {
        captures += 1;
        return () => {
          if (!authorityCurrent) throw new Error('authority lost');
        };
      },
    },
    authority: {
      current: () => authorityCurrent,
    },
  };

  return {
    command,
    ownedListeners,
    receivedListeners,
    runtimeListeners,
    captures: () => captures,
    setRuntimeKey(next: string | null) {
      runtimeKey = next;
      for (const listener of [...runtimeListeners]) listener();
    },
    setAuthorityCurrent(next: boolean) {
      authorityCurrent = next;
    },
    emitOwned() {
      for (const listener of [...ownedListeners]) listener();
    },
    emitReceived() {
      for (const listener of [...receivedListeners]) listener();
    },
  };
}

test('keeps a single events/catalogPush instance, rolls back construction and half-way attach failures, and detaches in strict reverse order idempotently', () => {
  assert.throws(() => createShareCatalogWiringCore({
    createEvents: () => ({ attach: () => () => {}, guestEventsFor: () => ({ settled: () => {} }) }),
    createCatalogPush: () => { throw new Error('catalog-construct-boom'); },
    ownerStamp: () => OWNER_A,
  }), /catalog-construct-boom/);

  const order: string[] = [];
  let eventsCreated = 0;
  let catalogCreated = 0;
  let failCatalogAttach = true;
  let failInvalidatedSubscribe = false;
  let failCatalogDetach = false;
  const invalidatedListeners = new Set<() => void>();
  const shares: ProviderShareReceived[] = [makeReceived('sh-1', 'host-1')];

  const wiring = createShareCatalogWiringCore({
    createEvents(): ShareEventsPort {
      eventsCreated += 1;
      let attached: ShareCatalogWiringTarget | null = null;
      return {
        attach(target) {
          if (attached) throw new Error('events already attached');
          attached = target;
          order.push('attach:events');
          const offOwned = target.access.onOwnedChanged(() => { order.push('cb:owned'); });
          const offReceived = target.access.onReceivedChanged(() => { order.push('cb:received'); });
          return () => {
            if (attached !== target) return;
            attached = null;
            offOwned();
            offReceived();
            order.push('detach:events');
          };
        },
        guestEventsFor: () => ({ settled: () => {} }),
      };
    },
    createCatalogPush(): ShareCatalogPushPort {
      catalogCreated += 1;
      let attached: ShareCatalogWiringTarget | null = null;
      return {
        attach(target) {
          if (failCatalogAttach) throw new Error('catalog-attach-boom');
          if (attached) throw new Error('catalog already attached');
          attached = target;
          order.push('attach:catalog');
          return () => {
            if (attached !== target) return;
            attached = null;
            order.push('detach:catalog');
            if (failCatalogDetach) throw new Error('catalog-detach-boom');
          };
        },
        guestCatalogChangedFor: () => () => {},
        receivePeerPush: () => true,
      };
    },
    ownerStamp: () => OWNER_A,
    onInvalidated(listener) {
      if (failInvalidatedSubscribe) throw new Error('invalidated-subscribe-boom');
      invalidatedListeners.add(listener);
      order.push('attach:invalidated');
      return () => {
        invalidatedListeners.delete(listener);
        order.push('detach:invalidated');
      };
    },
  });

  assert.equal(eventsCreated, 1);
  assert.equal(catalogCreated, 1);

  const cmd1 = createFakeCommand('rt-1', () => shares);
  assert.throws(() => wiring.shareEvents.attach(cmd1.command), /catalog-attach-boom/);
  assert.equal(wiring.isAttached(), false);
  assert.equal(cmd1.ownedListeners.size, 0);
  assert.equal(cmd1.receivedListeners.size, 0);
  assert.deepEqual(order, ['attach:events', 'detach:events']);

  order.length = 0;
  failCatalogAttach = false;
  failInvalidatedSubscribe = true;
  assert.throws(() => wiring.shareEvents.attach(cmd1.command), /invalidated-subscribe-boom/);
  assert.equal(wiring.isAttached(), false);
  assert.deepEqual(order, ['attach:events', 'attach:catalog', 'detach:catalog', 'detach:events']);

  order.length = 0;
  failInvalidatedSubscribe = false;
  const detach1 = wiring.shareEvents.attach(cmd1.command);
  assert.equal(wiring.isAttached(), true);
  assert.throws(() => wiring.shareEvents.attach(cmd1.command), /already attached/);

  detach1();
  assert.equal(wiring.isAttached(), false);
  assert.equal(cmd1.ownedListeners.size, 0);
  assert.equal(cmd1.receivedListeners.size, 0);
  assert.equal(invalidatedListeners.size, 0);
  assert.deepEqual(order, [
    'attach:events',
    'attach:catalog',
    'attach:invalidated',
    'detach:invalidated',
    'detach:catalog',
    'detach:events',
  ]);

  order.length = 0;
  detach1();
  assert.deepEqual(order, []);

  const cmd2 = createFakeCommand('rt-2', () => shares);
  const detach2 = wiring.shareEvents.attach(cmd2.command);
  assert.equal(wiring.isAttached(), true);

  order.length = 0;
  detach1();
  assert.equal(wiring.isAttached(), true);
  assert.deepEqual(order, []);
  cmd2.emitOwned();
  assert.deepEqual(order, ['cb:owned']);

  order.length = 0;
  failCatalogDetach = true;
  assert.throws(() => detach2(), /catalog-detach-boom/);
  assert.equal(wiring.isAttached(), false);
  assert.deepEqual(order, ['detach:invalidated', 'detach:catalog', 'detach:events']);
  assert.equal(eventsCreated, 1);
  assert.equal(catalogCreated, 1);
});

test('revokes subscriptions on hold, owner switch, and lost write authority; blocks stale callbacks across generations', () => {
  let owner: DataOwnerPushStamp | null = OWNER_A;
  let held = false;
  let writable = true;
  const invalidated = new Set<() => void>();
  const triggerInvalidated = () => { for (const fn of [...invalidated]) fn(); };
  const log: string[] = [];
  const shares: ProviderShareReceived[] = [makeReceived('sh-1', 'host-1')];

  const wiring = createShareCatalogWiringCore({
    createEvents(): ShareEventsPort {
      let target: ShareCatalogWiringTarget | null = null;
      return {
        attach(next) {
          if (target) throw new Error('events already attached');
          target = next;
          log.push('events:attach');
          const off = next.access.onOwnedChanged(() => { log.push(`events:owned:${next.lifecycle.runtimeKey()}`); });
          return () => {
            if (target !== next) return;
            target = null;
            off();
            log.push('events:detach');
          };
        },
        guestEventsFor(current) {
          return {
            settled(state) {
              if (current()) log.push(`events:settled:${state.requestId}`);
            },
          };
        },
      };
    },
    createCatalogPush(): ShareCatalogPushPort {
      let target: ShareCatalogWiringTarget | null = null;
      return {
        attach(next) {
          if (target) throw new Error('catalog already attached');
          target = next;
          log.push('catalog:attach');
          return () => {
            if (target !== next) return;
            target = null;
            log.push('catalog:detach');
          };
        },
        guestCatalogChangedFor(current) {
          return (deviceId) => {
            if (current()) log.push(`catalog:guest:${deviceId}`);
          };
        },
        receivePeerPush(srcPeer) {
          log.push(`catalog:peer:${srcPeer}`);
          return true;
        },
      };
    },
    ownerStamp: () => owner,
    authRealm: () => 'global',
    isHeld: () => held,
    isWritable: () => writable,
    onInvalidated(listener) {
      invalidated.add(listener);
      return () => { invalidated.delete(listener); };
    },
  });

  const cmd1 = createFakeCommand('rt-1', () => shares);
  const detach1 = wiring.shareEvents.attach(cmd1.command);
  let gen1Current = true;
  const guest1 = wiring.shareEvents.guestEventsFor(() => gen1Current);
  guest1.catalogChanged('share:sh-1');
  assert.ok(log.includes('catalog:guest:share:sh-1'));

  log.length = 0;
  held = true;
  triggerInvalidated();
  assert.equal(wiring.isAttached(), false);
  assert.deepEqual(log, ['catalog:detach', 'events:detach']);
  guest1.catalogChanged('share:sh-1');
  guest1.settled({ requestId: 'r-hold', status: 'approved', pairingCode: '1', expiresAt: '' }, null);
  assert.equal(wiring.receivePeerPush(providerShareHostPeer('sh-1', 'host-1'), MAKER_PUSH.PROVIDER_CHANGED), false);
  assert.deepEqual(log, ['catalog:detach', 'events:detach']);

  log.length = 0;
  held = false;
  const guestAfterHold = wiring.shareEvents.guestEventsFor(() => true);
  assert.equal(wiring.isAttached(), true);
  assert.deepEqual(log, ['events:attach', 'catalog:attach']);
  guest1.catalogChanged('share:sh-1');
  guestAfterHold.catalogChanged('share:sh-1');
  assert.deepEqual(log, ['events:attach', 'catalog:attach', 'catalog:guest:share:sh-1']);

  log.length = 0;
  owner = OWNER_B;
  triggerInvalidated();
  assert.equal(wiring.isAttached(), false);
  assert.deepEqual(log, ['catalog:detach', 'events:detach']);
  guestAfterHold.catalogChanged('share:sh-1');
  assert.equal(wiring.receivePeerPush(providerShareHostPeer('sh-1', 'host-1'), MAKER_PUSH.PROVIDER_CHANGED), false);
  assert.deepEqual(log, ['catalog:detach', 'events:detach']);

  const cmd2 = createFakeCommand('rt-2', () => shares);
  const detach2 = wiring.shareEvents.attach(cmd2.command);
  assert.equal(wiring.isAttached(), true);
  detach1();
  assert.equal(wiring.isAttached(), true);

  log.length = 0;
  writable = false;
  triggerInvalidated();
  assert.equal(wiring.isAttached(), false);
  assert.deepEqual(log, ['catalog:detach', 'events:detach']);

  writable = true;
  assert.equal(wiring.sync(), false);
  assert.equal(wiring.isAttached(), false);
  detach2();

  const cmd3 = createFakeCommand('rt-3', () => shares);
  const detach3 = wiring.shareEvents.attach(cmd3.command);
  log.length = 0;
  cmd3.setAuthorityCurrent(false);
  assert.equal(wiring.receivePeerPush(providerShareHostPeer('sh-1', 'host-1'), MAKER_PUSH.PROVIDER_CHANGED), false);
  assert.equal(wiring.isAttached(), false);
  assert.deepEqual(log, ['catalog:detach', 'events:detach']);
  detach3();
});

test('narrow receivePeerPush rejects wrong peer, wrong channel, cross-region peer, revoked peer, account switch, late callback, and duplicate/reentrant callbacks', () => {
  let owner: DataOwnerPushStamp | null = OWNER_A;
  let realm: 'cn' | 'global' = 'global';
  let transportCurrent = true;
  const revokedPeers = new Set<string>();
  let shares: ProviderShareReceived[] = [
    makeReceived('sh-same', 'host-same', { owner: { displayName: 'Alice', avatarUrl: null, region: 'global' } }),
    makeReceived('sh-cross', 'host-cross', { owner: { displayName: 'Bob', avatarUrl: null, region: 'cn' } }),
    makeReceived('sh-paused', 'host-paused', { status: 'paused' }),
  ];
  const delivered: string[] = [];
  let reentrantTrigger: (() => void) | null = null;

  const wiring = createShareCatalogWiringCore({
    createEvents: (): ShareEventsPort => ({
      attach: () => () => {},
      guestEventsFor: () => ({ settled: () => {} }),
    }),
    createCatalogPush: (): ShareCatalogPushPort => ({
      attach: () => () => {},
      guestCatalogChangedFor: () => () => {},
      receivePeerPush(srcPeer, channel) {
        delivered.push(`${srcPeer}|${channel}`);
        const trigger = reentrantTrigger;
        reentrantTrigger = null;
        trigger?.();
        return true;
      },
    }),
    ownerStamp: () => owner,
    authRealm: () => realm,
    isPeerAllowed: peer => !revokedPeers.has(peer),
  });

  const cmd = createFakeCommand('rt-1', () => shares);
  const detach = wiring.shareEvents.attach(cmd.command);
  const inbound = wiring.createInboundPeerPushHandler(() => transportCurrent);
  const validPeer = providerShareHostPeer('sh-same', 'host-same');

  assert.equal(inbound('', MAKER_PUSH.PROVIDER_CHANGED, 'd-bad-1'), false);
  assert.equal(inbound('plain-device-id', MAKER_PUSH.PROVIDER_CHANGED, 'd-bad-2'), false);
  assert.equal(inbound('not-json-peer', MAKER_PUSH.PROVIDER_CHANGED, 'd-bad-3'), false);
  assert.equal(inbound(providerShareGuestPeer('sh-same', 'member-1', 'guest-dev'), MAKER_PUSH.PROVIDER_CHANGED, 'd-bad-4'), false);
  assert.equal(inbound(JSON.stringify(['provider-share', 'sh-same', 'reshare', 'member-1', 'reshare-dev']), MAKER_PUSH.PROVIDER_CHANGED, 'd-bad-5'), false);
  assert.equal(inbound(providerShareHostPeer('sh-same', 'wrong-host'), MAKER_PUSH.PROVIDER_CHANGED, 'd-bad-6'), false);
  assert.equal(inbound(providerShareHostPeer('sh-unknown', 'host-same'), MAKER_PUSH.PROVIDER_CHANGED, 'd-bad-7'), false);
  assert.equal(inbound(providerShareHostPeer('sh-cross', 'host-cross'), MAKER_PUSH.PROVIDER_CHANGED, 'd-bad-8'), false);
  assert.equal(inbound(providerShareHostPeer('sh-paused', 'host-paused'), MAKER_PUSH.PROVIDER_CHANGED, 'd-bad-9'), false);
  assert.equal(inbound(validPeer, 'device-link:access-revoked', 'd-valid-1'), false);
  assert.equal(inbound(validPeer, 'provider-share:owned-changed', 'd-valid-1'), false);
  assert.deepEqual(delivered, []);

  assert.equal(inbound(validPeer, MAKER_PUSH.PROVIDER_CHANGED, 'd-valid-1'), true);
  assert.equal(inbound(validPeer, MAKER_PUSH.PROVIDER_CHANGED, 'd-valid-1'), false);
  assert.deepEqual(delivered, [`${validPeer}|${MAKER_PUSH.PROVIDER_CHANGED}`]);

  reentrantTrigger = () => {
    assert.equal(inbound(validPeer, MAKER_PUSH.PROVIDER_CHANGED, 'd-reentrant'), false);
  };
  assert.equal(inbound(validPeer, MAKER_PUSH.PROVIDER_CHANGED, 'd-valid-2'), true);
  assert.equal(delivered.length, 2);

  revokedPeers.add(validPeer);
  assert.equal(inbound(validPeer, MAKER_PUSH.PROVIDER_CHANGED, 'd-revoked'), false);
  revokedPeers.delete(validPeer);

  transportCurrent = false;
  assert.equal(inbound(validPeer, MAKER_PUSH.PROVIDER_CHANGED, 'd-late-transport'), false);
  transportCurrent = true;

  shares = [];
  assert.equal(inbound(validPeer, MAKER_PUSH.PROVIDER_CHANGED, 'd-removed-share'), false);
  shares = [makeReceived('sh-same', 'host-same', { owner: { displayName: 'Alice', avatarUrl: null, region: 'global' } })];

  owner = OWNER_B;
  assert.equal(inbound(validPeer, MAKER_PUSH.PROVIDER_CHANGED, 'd-owner-switched'), false);
  assert.equal(wiring.isAttached(), false);

  owner = OWNER_A;
  realm = 'global';
  assert.equal(inbound(validPeer, MAKER_PUSH.PROVIDER_CHANGED, 'd-after-close'), false);
  assert.equal(delivered.length, 2);
  detach();
});
