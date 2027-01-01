import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { PROVIDER_SHARE_HOST_COMMAND } from '@cindy/maker-shared/provider-share-host-contract';
import {
  activeOwnerScopeKey, getActiveDataOwnerPushStamp, getDataOwnerLifetime, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { configureProviderShareGuestPrefs } from '../../../desktop/src/main/device-link/providerShareGuestPrefs.js';
import { createHostNativeOwnerEvents } from '../assembly/manifest.js';
import { createProviderShareFamily } from '../assembly/provider-share.js';
import { createHostPartyUsageGrant } from '../assembly/provider-share-attribution.js';
import { wireHostShares } from '../assembly/provider-share-command.js';
import { createHostProviderShareEntry } from '../assembly/provider-share-entry.js';
import { createHostProviderShareEvents } from '../assembly/provider-share-events.js';
import { createHostProviderShareLocalDomain, type HostProviderShareLocalDomainSources } from '../assembly/provider-share-local-domain.js';
import { createHostShareWriter, shareDeliveryScope } from '../assembly/provider-share-writer.js';
import { createReceivedCatalogOutboundInvoker } from '../device-link/receivedCatalogTransportCore.js';
import { lifoCleanup } from './cleanup.mjs';
import { createShareConfirmations, serveShareEntry } from './provider-share-window.js';
import { createShareWorld, DEVICE, INSIGHTS, received, refuse } from './provider-share-world.js';

export { latch, LINK, MEMBER, PROVIDER, received, RESHARE, SAMPLE, SHARE } from './provider-share-world.js';

let counter = 0;

export async function shareEntryFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const owner = 'share-entry-' + ++counter;
  const world = await createShareWorld(t, { prefix: 'share-entry-', owner });
  const { profile, state, seen, hub, runs, relay, lifecycle, admission, lease, notify } = world;
  state.accountKind = 'org';
  const ownerRoot = ownerScopedUserDataPath();
  const events = createHostProviderShareEvents({
    publish(event) { seen.pushes.push(event.channel); state.onPush(); hub.publish(event); }, ownerStamp: getActiveDataOwnerPushStamp, selfDeviceId: () => DEVICE,
  });
  const link = {
    invokeRemote: refuse, state: () => ({ enabled: true }) as never, getKnownDeviceName: () => null,
    createReceivedCatalogInvoke: (options, kind) => createReceivedCatalogOutboundInvoker({
      current: () => true, canRegister: () => true, ownerScopeKey: activeOwnerScopeKey, ownerLifetime: getDataOwnerLifetime,
      authRealm: () => 'global', readRegionScope: () => 'global', profileHoldGeneration: () => state.hold,
      receivedShareHost: shareId => shareId === received.shareId ? received.hostDeviceId : null,
      isLinkReady: () => true, isOutboundExplicitlyClosed: () => false,
      connectionIdentity: () => ({ connection: state, connectionEpoch: 1, peerLinkGeneration: 1, closeEpoch: 0 }), readCloseEpoch: () => 0,
      captureShareRevocation: () => ({ stamp: 'current', assertCurrent() {} }),
      async invokeGuardedDeviceRead() { await state.beforePeerReply(); return { ok: true, result: INSIGHTS }; },
      onAccessChanged: () => () => {}, onSharePeerClosed: () => () => {}, registerStop: () => () => {},
    }, options, kind),
    providerShareRuns: runs, async abortProviderShareReshare() {},
  } as NonNullable<ReturnType<HostProviderShareLocalDomainSources['deviceLink']>>;
  const domain = createHostProviderShareLocalDomain({ ...world.domainSources(() => link), events });
  t.after(() => domain.close());
  configureProviderShareGuestPrefs({ resolvePath: () => ownerScopedUserDataPath('provider-share-guest-prefs.json') });

  const service = wireHostShares({
    lifecycle, relay, authority: { lease: () => lease, leaseProfile: () => profile }, ...domain.share,
  }, {
    admission: () => admission, deliveryScope: shareDeliveryScope, partyGrant: createHostPartyUsageGrant, writer: createHostShareWriter, ...domain.inputs,
    attribution: domain.attribution(world.attribution), vault: world.vault(),
  });
  t.after(() => service.close());
  const confirmations = createShareConfirmations();
  t.after(() => confirmations.close());
  const entry = createHostProviderShareEntry({
    service: () => service, lifecycle, events, reads: domain.reads, sessionControl: { profile, current: () => lease }, captureDocument: confirmations.captureDocument,
  });
  t.after(() => entry.close());
  assert.equal(await service.start(), true);
  const arrivals = new Map<string, () => void>();
  const family = createProviderShareFamily(() => entry);
  const bindings = family.bind();
  const openWindow = await serveShareEntry(t, {
    confirmations, held: () => state.held && state.routeGate, events: hub, requiresNativeOwnerEvent: createHostNativeOwnerEvents([family]),
    entry: { entries: entry.entries, bindings: { ...bindings, [PROVIDER_SHARE_HOST_COMMAND](args, caller) {
      const reply = bindings[PROVIDER_SHARE_HOST_COMMAND](args, caller);
      arrivals.get((args[0] as { action: string }).action)?.();
      return reply;
    } } },
  });

  return {
    profile, owner, state, seen, hub, events, domain, service, entry, notify, openWindow,
    writeScoped(name: string, value: unknown) {
      const file = ownerScopedUserDataPath(name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));
    },
    files: () => world.files([ownerRoot, ownerScopedUserDataPath()]),
    arrival: (action: string) => new Promise<void>(resolve => { arrivals.set(action, resolve); }),
    pushed: (channel: string) => seen.pushes.filter(push => push === channel).length,
    hold() { state.held = true; state.hold++; notify(); },
    async release() { state.held = false; notify(); assert.equal(await service.current()!.settled(), true); },
  };
}

export type ShareEntryFixture = Awaited<ReturnType<typeof shareEntryFixture>>;
