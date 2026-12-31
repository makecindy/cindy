import fs from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
import WebSocket from 'ws';
import { providerShareHostPeer } from '@cindy/device-link';
import { DEVICE_LINK_REVOCATION_COUNTS_V1 } from '@cindy/maker-shared/device-link-revocation';
import { findHostIpcEntry, HOST_IPC_ENTRIES, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { PROVIDER_SHARE_HOST_COMMAND, PROVIDER_SHARE_IPC } from '@cindy/maker-shared/provider-share-host-contract';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.js';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { createDeviceLinkSettingsStore, getRemoteControlAccountForSession } from '../../../desktop/src/main/device-link/settings-store.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import type { DomainAdmissionLease } from '../assembly/domain-admission.js';
import { createHostNativeOwnerEvents } from '../assembly/manifest.js';
import { providerDirectoryFamily } from '../assembly/provider-directory.js';
import { createProviderShareFamily } from '../assembly/provider-share.js';
import {
  createHostProviderShareActivation, type HostProviderShareActivationOwner, type HostProviderShareActivationSources, type HostShareSwitchEvidence,
} from '../assembly/provider-share-activation.js';
import type { HostProviderShareLocalDomainSources } from '../assembly/provider-share-local-domain.js';
import { createHostDeviceLink, type HostDeviceLinkPorts } from '../device-link.js';
import { captureDirIdentity } from '../device-link/fsDomainKey.js';
import { PROVIDER_GROUP_COMMAND_IPC } from '../ipc-bindings/provider-group.js';
import type { ProviderDirectoryServices } from '../assembly/wiring/provider-directory.js';
import { createSessionControlAdmission } from '../assembly/wiring/services.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import { lifoCleanup } from './cleanup.mjs';
import { startSharePeer, startShareRelay, until } from './provider-share-relay.js';
import { createShareConfirmations, serveShareEntry } from './provider-share-window.js';
import { createShareWorld, DEVICE, INSIGHTS, received, receivedIn, refuse, shareEndpoint, type ShareHostForm, type ShareRealm } from './provider-share-world.js';

export const RECEIVED_CATALOGS = 'maker:provider-share:received-catalogs';
export const RELEASED = { version: '9.9.9', commit: 'c'.repeat(40), region: 'global' } as const;
export const SWITCHED_ON: HostShareSwitchEvidence = { entries: [...PROVIDER_SHARE_IPC, PROVIDER_GROUP_COMMAND_IPC], release: () => RELEASED };
export const BEFORE_SWITCH: HostShareSwitchEvidence = {
  entries: HOST_IPC_ENTRIES.filter(entry => !PROVIDER_SHARE_IPC.some(share => share.channel === entry.channel)), release: () => RELEASED,
};
type DeviceLink = ReturnType<typeof createHostDeviceLink>;
let counter = 0;

export async function shareActivationFixture(context: TestContext, options: {
  evidence?: HostShareSwitchEvidence | null;
  window?: { readonly entries: readonly HostIpcEntry[]; readonly bindings: Record<string, HostIpcBinding> };
  attached?: boolean;
  form?: ShareHostForm;
  settingsAuthority?: HostDeviceLinkPorts['settingsAuthority'];
  adapt?(sources: HostProviderShareActivationSources): HostProviderShareActivationSources;
} = {}) {
  const t = lifoCleanup(context);
  const owner = 'share-activation-' + ++counter;
  const environment = { endpoints: process.env.CINDY_HOST_ENDPOINT_DIR, region: process.env.CINDY_REGION };
  t.after(() => {
    for (const [name, value] of [['CINDY_HOST_ENDPOINT_DIR', environment.endpoints], ['CINDY_REGION', environment.region]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  const world = await createShareWorld(t, { prefix: 'share-activation-', owner, attached: options.attached, form: options.form });
  const { profile, state, seen, hub } = world;
  process.env.CINDY_HOST_ENDPOINT_DIR = profile;
  for (const [file, realm] of [['endpoint.global.json', 'global'], ['endpoint.json', 'cn']] as const) {
    fs.writeFileSync(path.join(profile, file), JSON.stringify({ authApiBaseUrl: 'https://account.invalid', deviceLinkApiBaseUrl: shareEndpoint(realm) }));
  }
  const settings = createDeviceLinkSettingsStore({
    getUserDataDir: () => profile, getRemoteControlAccount: getRemoteControlAccountForSession, ...createAvailabilityPolicy(async () => {}), preserveUnreadable: false,
  });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));

  const relay = await startShareRelay(t, DEVICE);
  const wirePeer = providerShareHostPeer(received.shareId, received.hostDeviceId);
  const peer = await startSharePeer(t, relay.url, DEVICE, wirePeer, async () => { await state.beforePeerReply(); return INSIGHTS; });

  const link: { current: DeviceLink | null } = { current: null };
  const exclusive: DomainAdmissionLease = world.admission;
  const control: { admission: DomainAdmissionLease | null; group: object | null } = { admission: exclusive, group: {} };
  const delivery = { profile: exclusive.profile, assertCurrent: () => exclusive.assertCurrent(), assertDeliveryCurrent: () => world.admission.assertCurrent() };
  const general = options.attached || options.form ? createSessionControlAdmission(exclusive,
    () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(), onAppSessionInvalidated) : undefined;
  t.after(() => general?.dispose());
  const confirmations = createShareConfirmations();
  t.after(() => confirmations.close());

  const services: ProviderDirectoryServices = {
    profileDir: profile, sessionControlAdmission: general ?? { profile, current: () => delivery }, taskWriteAdmission: { profileHoldGeneration: () => state.hold },
    get account() { return { authenticated: true, realm: state.realm }; },
    get accountUser() { return { id: state.owner, passportId: 'passport-' + state.owner }; },
    currentDeviceId: DEVICE, serverApi: world.serverApi, hostWriteRefusal: () => state.held ? 'profile-hold' : null,
    captureDocument(caller) {
      const lease = general ? general.current() : exclusive;
      return lease && !(general && state.held) ? confirmations.captureDocument(caller, getActiveDataOwnerPushStamp, lease) : null;
    },
  };
  const base: HostProviderShareActivationSources = {
    profile, admission: () => control.admission, group: () => control.group, directory: { services },
    publish(event) { seen.pushes.push(event.channel); state.onPush(); hub.publish(event); },
  };
  const sources = options.adapt?.(base) ?? base;
  const activation = options.evidence === null ? createHostProviderShareActivation(sources) : createHostProviderShareActivation(sources, options.evidence ?? SWITCHED_ON);
  t.after(() => activation.close());

  async function stopLink() {
    const stopping = link.current;
    link.current = null;
    await stopping?.stop();
  }
  t.after(stopLink);

  function ownerSources(change: Partial<HostProviderShareActivationOwner> = {}): HostProviderShareActivationOwner {
    const deviceLink: HostProviderShareLocalDomainSources['deviceLink'] = () => link.current && {
      invokeRemote: refuse, state: link.current.state, getKnownDeviceName: link.current.getKnownDeviceName,
      createReceivedCatalogInvoke: link.current.createReceivedCatalogInvoke, providerShareRuns: world.runs, async abortProviderShareReshare() {},
    };
    return {
      realm: state.realm, directoryLink: () => link.current, stopLink,
      domain: {
        ...world.domainSources(deviceLink),
        relay: { online: () => link.current?.relay.online() ?? false, onChanged: listener => link.current?.relay.onChanged(listener) ?? (() => {}) },
      },
      authority: { lease: () => delivery, leaseProfile: () => profile },
      attribution: world.attribution, vault: world.vault(),
      entry: { sessionControl: { profile, current: () => delivery }, captureDocument: confirmations.captureDocument },
      ...change,
    };
  }

  async function connect(providerDirectory: NonNullable<HostDeviceLinkPorts['providerDirectory']>) {
    const refuseWrite = () => { throw new Error('unexpected write'); };
    const next = link.current = createHostDeviceLink({
      profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'fixture', settingsAuthority: options.settingsAuthority ?? 'desktop',
      revocationEvidence: () => ({ format: DEVICE_LINK_REVOCATION_COUNTS_V1, counts: {} }),
      providerDirectory, profileHoldGeneration: () => state.hold,
      businessWriteHold: () => state.held ? { reason: 'profile-hold' } as never : null,
      getWsUrl: () => relay.url, getToken: async () => `synthetic-${DEVICE}`, canRegister: () => true,
      createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
      invoke: async () => ({ status: 404, body: {} }), subscribe: () => () => {},
      atContext: refuseWrite, disableShareAvailability: refuseWrite, send: refuseWrite, preparePiSkillRuntime: refuseWrite, createRuntimeSession: refuseWrite,
      publish: refuseWrite, closeRuntimeSession: refuseWrite, abortRuntimeSession: refuseWrite, onProjectTaskStatus: refuseWrite,
      assertRemoteInputControlBoundary: refuseWrite, setExtraDirs: refuseWrite,
      piSubagent: { control: refuseWrite, stopDetachedTask: refuseWrite, getLiveSession: () => undefined },
      isBusyForProjectArchive: () => false, sessionInTurn: () => false, hasPendingInteraction: () => false, isSessionClaimed: async () => false,
    });
    await until(() => next.relay.online(), 'Host device link online');
  }

  async function enter(nextOwner: string, realm: ShareRealm = 'global') {
    state.received = [receivedIn(realm)];
    process.env.CINDY_REGION = realm;
    world.changeAccount(nextOwner, realm);
    configureHostOwner({ userDataDir: profile, ownerId: nextOwner });
    world.notify();
    await settings.writeDeviceLinkSetting('agentNetEnabled', false);
    await settings.writeDeviceLinkSetting('remoteControlEnabled', true);
    world.openDatabase();
  }
  await enter(owner);

  const open = (change: Partial<HostProviderShareActivationOwner> = {}) => openOwner(ownerSources(change));
  async function openOwner(next: HostProviderShareActivationOwner) {
    const prepared = await activation.open(next);
    if (!prepared) throw new Error('Provider sharing is switched off');
    await stopLink();
    await connect(prepared.providerDirectory);
    return prepared;
  }

  async function start(change: Partial<HostProviderShareActivationOwner> = {}) {
    const prepared = await open(change);
    return { ...prepared, ...await prepared.start() };
  }

  const family = createProviderShareFamily(activation.entry);
  const share = family.bind();
  const arrived: string[] = [];
  const directory = activation.directory();
  const catalogs = findHostIpcEntry(RECEIVED_CATALOGS)!;
  const openWindow = await serveShareEntry(t, {
    confirmations, held: () => state.held && state.routeGate, events: hub, requiresNativeOwnerEvent: createHostNativeOwnerEvents([family]),
    entry: {
      entries: [...PROVIDER_SHARE_IPC, ...directory ? [catalogs] : [], ...options.window?.entries ?? []],
      bindings: { ...share, [PROVIDER_SHARE_HOST_COMMAND](args, caller) {
        const reply = share[PROVIDER_SHARE_HOST_COMMAND](args, caller);
        arrived.push((args[0] as { action: string }).action);
        return reply;
      }, ...directory ? providerDirectoryFamily.bind(directory.directory) : {}, ...options.window?.bindings },
    },
  });

  return {
    ...world, arrived, owner, confirmations, delivery, activation, control, sources, ownerSources, connect, link, stopLink, relay, peer, enter, open, openOwner, start, openWindow, exclusive,
    trusted: captureDirIdentity(profile, { followSymlink: true }).kind === 'directory',
    hold() { state.held = true; state.hold++; world.notify(); },
    release() { state.held = false; world.notify(); },
  };
}

export type ShareActivationFixture = Awaited<ReturnType<typeof shareActivationFixture>>;
