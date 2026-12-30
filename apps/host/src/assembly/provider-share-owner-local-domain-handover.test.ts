import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  REMOTE_AGENT_CHANNEL,
  isProviderSharePeer,
  providerShareGuestPeer,
  type ProviderShareOwned,
} from '@cindy/device-link';
import { PROVIDER_SHARE_HOST_COMMAND } from '@cindy/maker-shared/provider-share-host-contract';
import {
  activeOwnerScopeKey,
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  getDataOwnerLifetime,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.ts';
import { configureProviderShareApprovalWindows } from '../../../desktop/src/main/device-link/providerShareApprovalWindows.ts';
import { providerShareMemberNotes } from '../../../desktop/src/main/device-link/providerShareMemberNotes.js';
import {
  pruneProviderShareReshares,
  readProviderShareReshares,
  syncProviderShareReshare,
} from '../../../desktop/src/main/device-link/providerShareReshareStore.js';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { createRemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createHostBuiltinRemoteHosting } from '../agent/remote-agent-builtin-hosting.js';
import { createEventHub } from '../events.mjs';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  DELEGATION_PARITY_ENDPOINT,
  attachDelegationHoldSync,
  buildDelegationOpenPayload,
  connectDelegationGuest,
  connectDelegationNormal,
  createDelegationDispatch,
  createDelegationFakeMaker,
  createDelegationLocalRelay,
  createDelegationVaultConfig,
  makeDelegationProviderView,
  pollUntil,
  readRecordedTurns,
  runCleanupSteps,
  waitUntil,
} from '../test-support/provider-share-owner-delegation.fixture.js';
import { createShareConfirmations, serveShareEntry } from '../test-support/provider-share-window.js';
import { createHostNativeOwnerEvents } from './manifest.js';
import { createProviderShareFamily } from './provider-share.js';
import { createHostPartyUsageGrant } from './provider-share-attribution.js';
import { wireHostShares } from './provider-share-command.js';
import { createHostShareDelegation } from './provider-share-delegation.js';
import { createHostProviderShareEntry } from './provider-share-entry.js';
import { createHostProviderShareEvents } from './provider-share-events.ts';
import {
  createHostShareGuestRuntime,
  type HostShareGuestJournalSources,
  type HostShareGuestRuntimeSources,
} from './provider-share-guest-runtime.js';
import { createHostShareLease } from './provider-share-lease.js';
import { createHostProviderShareLocalDomain, type HostProviderShareLocalDomainSources } from './provider-share-local-domain.ts';
import { createHostProviderShareOwnerAccess, type HostShareOwnerAccessScope } from './provider-share-owner-access.js';
import { createHostShareOwnerDelegationFactory } from './provider-share-owner-delegation.js';
import { createHostShareOwnerDomain } from './provider-share-owner-domain.js';
import { createHostProviderShareOwnerInbound } from './provider-share-owner-inbound.js';
import { createNodeStandbyFileIo } from './provider-share-standby-file-io.js';
import { createHostStandbyMembers } from './provider-share-standby-members.js';
import type { BoundGuests } from './provider-share-wiring.js';
import { createHostShareWriter, shareDeliveryScope } from './provider-share-writer.js';
import { createHostSubscriptionAccountFactsSource } from './subscription-account-facts.ts';

const JOINED_AT = '2026-12-26T00:00:00.000Z';
const PROVIDER_BUILTIN = 'provider-handover-builtin';
const PROVIDER_DELEG = 'provider-handover-deleg';
const PROVIDER_NORMAL = 'provider-handover-normal';
const DELEG_OWNER_DEVICE = 'handover-deleg-owner-pc';
const DELEG_GUEST_DEVICE = 'handover-deleg-guest-pc';
const MEMBER_A = 'member-alice';
const MEMBER_DELEG = 'member-deleg';
const RESHARE_GEN1_KEY = 'relay-key-0000000001';
const RESHARE_GEN2_KEY = 'relay-key-0000000002';
const RESHARE_OWNER_B_KEY = 'relay-key-0000000003';

interface OwnerNodeOptions {
  readonly profileDir: string;
  readonly relay: Awaited<ReturnType<typeof createDelegationLocalRelay>>;
  readonly owner: string;
  readonly ownerDevice: string;
  readonly normalDevice: string;
  readonly shareBuiltinId: string;
  readonly shareDelegId: string;
  readonly ownedSharesByOwner: Map<string, ProviderShareOwned[]>;
  readonly beforeMemberNoteWrite?: () => Promise<void>;
}

async function createIntegratedOwnerNode(t: TestContext, opts: OwnerNodeOptions) {
  const { profileDir, relay, owner, ownerDevice, normalDevice, shareBuiltinId, shareDelegId } = opts;
  const delegPeer = providerShareGuestPeer(shareDelegId, MEMBER_DELEG, DELEG_GUEST_DEVICE);
  const ownedShares: ProviderShareOwned[] = [{
    shareId: shareBuiltinId,
    providerId: PROVIDER_BUILTIN,
    providerLabel: `Owned ${owner}`,
    hostDeviceId: ownerDevice,
    createdAt: JOINED_AT,
    requests: [],
    members: [{
      memberId: MEMBER_A,
      displayName: 'Alice',
      avatarUrl: null,
      region: 'global',
      status: 'active',
      joinedAt: JOINED_AT,
    }],
  }];
  opts.ownedSharesByOwner.set(owner, ownedShares);
  const db = new Database(':memory:');
  const dbClient = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(dbClient, owner);
  t.after(() => runCleanupSteps([
    () => clearCurrentDbClient(dbClient),
    () => db.close(),
  ]));

  const state = {
    current: true,
    authenticated: true,
    boundary: false,
    held: false,
    holdGeneration: 1,
    policyRevision: 1,
    connected: true,
    online: true,
    remoteControlEnabled: true,
    ownerScopeOverride: null as string | null,
    controlEpoch: 1,
    providerAllowed: true,
    providerEpoch: 'prov-ep-1',
    delegProofActive: true,
    delegGeneration: randomUUID(),
    delegProofId: `proof-${owner}`,
    delegationFactoryBuilds: 0,
    originWrites: 0,
    receiveWrites: 0,
    suppressWrites: 0,
    beforeModelSave: async () => {},
    warnings: [] as string[],
    published: [] as string[],
    abortedReshares: [] as string[],
  };

  const shareOwnerKey = () => (state.ownerScopeOverride !== null ? state.ownerScopeOverride : `cloud:${owner}`);
  const ownerDeviceId = () => ownerDevice;
  const fakeMaker = createDelegationFakeMaker({ inputPerTurn: 10, outputPerTurn: 5 });
  const boundaries = new Set<() => void>();
  const relayListeners = new Set<() => void>();

  const models = createRemoteModelAccessStore({
    filePath: () => ownerScopedUserDataPath('remote-model-access.json'),
    scopeKey: shareOwnerKey,
    async withMutation(_id, work) {
      await state.beforeModelSave();
      return work();
    },
  });
  await models.set(PROVIDER_BUILTIN, ['model-allowed'], undefined, () => {});
  await models.set(PROVIDER_BUILTIN, ['model-allowed'], MEMBER_A, () => {});
  await models.set(PROVIDER_NORMAL, ['model-normal'], undefined, () => {});

  const standbyMembersFile = path.join(profileDir, `standby-members-${owner}.json`);
  const standbyMembers = createHostStandbyMembers(createNodeStandbyFileIo(() => standbyMembersFile));
  const facts = createHostSubscriptionAccountFactsSource({
    owner: () => owner,
    held: () => state.held,
    holdGeneration: () => state.holdGeneration,
    codexHome: () => path.join(profileDir, `codex-home-${owner}`),
    signingIn: () => false,
    claude: { async refreshClaudeCliLoginStatus() { return { loggedIn: false }; }, async readClaudeCliPlanUsage() { return null; } },
    codexRateLimits: { async readRateLimits() { throw new Error('unexpected codex rate limits read'); } },
  });
  t.after(() => facts.close());

  const lease = {
    profile: profileDir,
    assertCurrent() { if (!state.current) throw new Error('Host owner authority lost'); },
    assertDeliveryCurrent() { if (!state.current) throw new Error('Host owner delivery authority lost'); },
  };
  const serverApi = createHostServerApi({
    token: () => `synthetic-token:${owner}`,
    refresh: async () => false,
    invalidate: async () => {},
    locale: () => 'en',
  });
  const lists: HostProviderShareLocalDomainSources['lifecycle']['lists'] = {
    serverApi,
    endpoint: () => DELEGATION_PARITY_ENDPOINT,
    authorityOwnerKey: () => owner,
    ownerLifetime: getDataOwnerLifetime,
    ownerScopeKey: activeOwnerScopeKey,
    ownerPushStamp: getActiveDataOwnerPushStamp,
    shareOwnerKey,
    authRealm: () => 'global',
    isAuthenticated: () => state.authenticated,
    isBoundaryPending: () => state.boundary,
    isProfileHeld: () => state.held,
    encryptedSharing: () => false,
    sharingPolicyGeneration: () => state.policyRevision,
  };
  const lifecycle: HostProviderShareLocalDomainSources['lifecycle'] = {
    userDataDir: profileDir,
    connected: () => state.connected,
    onBoundary: listener => { boundaries.add(listener); return () => boundaries.delete(listener); },
    onMembershipChange: () => () => {},
    lists,
    owned: {
      profileHoldGeneration: () => state.holdGeneration,
      selfDeviceId: ownerDeviceId,
      remoteControlEnabled: () => state.remoteControlEnabled,
      providerRemote: id => id === PROVIDER_BUILTIN,
    },
    directory: {
      revocation: () => null,
      read: async () => { throw new Error('unexpected directory read'); },
    },
  };
  const relayPort: HostProviderShareLocalDomainSources['relay'] = {
    online: () => state.online,
    onChanged: listener => { relayListeners.add(listener); return () => relayListeners.delete(listener); },
  };
  const events = createHostProviderShareEvents({
    publish: event => { state.published.push(event.channel); },
    ownerStamp: getActiveDataOwnerPushStamp,
    selfDeviceId: ownerDeviceId,
  });

  let remoteAgentHost!: ReturnType<typeof createRemoteAgentHost>;
  const localDomain = createHostProviderShareLocalDomain({
    events,
    lifecycle,
    relay: relayPort,
    deviceLink: () => ({
      invokeRemote: async () => ({ ok: false, error: { code: 'UNAVAILABLE', message: 'unused' } }),
      invokeBackground: async () => ({ ok: false, error: { code: 'UNAVAILABLE', message: 'unused' } }),
      state: () => ({ enabled: true }) as never,
      getKnownDeviceName: () => null,
      createReceivedCatalogInvoke: () => null as never,
      providerShareRuns: {
        activeControllers: () => remoteAgentHost.activeControllers(),
        turnRunningControllers: () => remoteAgentHost.turnRunningControllers(),
        limitUsage: () => remoteAgentHost.limitUsage(),
        revalidateModelAccess: () => remoteAgentHost.revalidateModelAccess(),
      },
      abortProviderShareReshare: async (match, key) => {
        state.abortedReshares.push(key);
        await remoteAgentHost.abortReshare(match, key);
      },
    }),
    remoteManage: () => ({ captureConnection: () => () => {} }),
    groupOwner: () => null,
    lastKnownDeviceNames: () => ({}),
    selfDeviceId: ownerDeviceId,
    endpoints: () => ({
      authApiBaseUrl: DELEGATION_PARITY_ENDPOINT,
      deviceLinkApiBaseUrl: DELEGATION_PARITY_ENDPOINT,
      modelAccessApiBaseUrl: DELEGATION_PARITY_ENDPOINT,
    }),
    invitationApp: () => 'cindy',
    listProviders: async () => [makeDelegationProviderView(PROVIDER_BUILTIN, ['model-allowed'])],
    catalog: () => ({ providers: [{ id: PROVIDER_BUILTIN, models: { chat: [{ id: 'model-allowed' }] } }] }),
    pluginEngines: {
      list: () => [],
      listForAdmission: async () => [],
      remoteUse: { isPluginEngineOfferedToGuests: () => false },
      remoteModelAccess: models,
    },
    remoteInvocationAllowed: () => true,
    pricing: { getGatewayModelPricing: async () => null },
    usageService: () => null,
    enterpriseQuota: { readSnapshot: () => null, readQuotaClear: () => null, async triggerRefresh() {} },
    accountKind: () => 'personal',
    serverApi,
    accountFacts: facts,
    providerConfig: () => null,
    readProviderGroup: () => null,
    owner: () => owner,
    pushes: { providerChanged() {}, catalogChanged() {} },
  });
  t.after(() => localDomain.close());

  const builtinHosting = createHostBuiltinRemoteHosting({
    getMaker: () => fakeMaker.maker as never,
    readProviders: async () => [makeDelegationProviderView(PROVIDER_NORMAL, ['model-normal'])],
    isRemoteProviderInvocationAllowed: id => id === PROVIDER_NORMAL,
    modelAccess: () => models as never,
    piAgentHome: () => path.join(profileDir, `pi-agent-home-${owner}`),
    readInheritedReserve: () => 0,
    readBoundSubscriptionBelowReserve: async () => undefined,
    readBoundPluginEngineBelowReserve: async () => undefined,
    purge: { claudeTranscripts: async () => {}, claudeArtifacts: async () => {}, piSubagentRuns: async () => {} },
  });

  let writerInstances = 0;
  let serviceCloseCalls = 0;
  let writerCloseCalls = 0;
  const clearCounts = new WeakMap<object, number>();
  const createdDelegations: object[] = [];

  const createDelegationSession = createHostShareOwnerDelegationFactory({
    factories: {
      createDelegation: live => {
        const inner = createHostShareDelegation(live);
        const origClear = inner.clear.bind(inner);
        const wrapped = {
          ...inner,
          clear() {
            clearCounts.set(wrapped, (clearCounts.get(wrapped) ?? 0) + 1);
            return origClear();
          },
        };
        clearCounts.set(wrapped, 0);
        createdDelegations.push(wrapped);
        return wrapped;
      },
      createLease: createHostShareLease,
    },
    sources: {
      policyRevision: () => state.policyRevision,
      fence: peer => standbyMembers.members.fence(peer),
      authorization: {
        control: () => ({
          enabled: state.remoteControlEnabled,
          epoch: state.controlEpoch,
          revoked: () => false,
        }),
        provider: id => ({
          allowed: state.providerAllowed && id === PROVIDER_DELEG,
          epoch: state.providerEpoch,
        }),
      },
      delegation: () => {
        state.delegationFactoryBuilds++;
        const readProof = () => (state.delegProofActive
          ? {
            generation: state.delegGeneration,
            ownerDeviceId: DELEG_OWNER_DEVICE,
            expiresAt: Date.now() + 3_600_000,
            delegation: { id: state.delegProofId },
          }
          : null);
        return {
          allowLegacy: () => true,
          legacyEndpoint: () => DELEGATION_PARITY_ENDPOINT,
          origin: () => null,
          writer: () => ({
            private: { grant: async () => null, revoke: async () => false },
            linked: { grant: async () => null, revoke: async () => false },
          }),
          routes: { proof: () => null, check: async () => null },
          private: { proof: () => readProof(), wait: async () => readProof() },
          linked: { proof: () => null, connected: () => false, wait: async () => ({ active: false }) },
          legacy: { grant: async () => ({}), revoke: async () => {}, check: async () => ({ active: false }) },
          cleanup: async () => {},
        };
      },
      lease: () => ({
        running: async () => new Map(),
        origin(_peer, _id, _owner, beforeWrite) { beforeWrite(); state.originWrites++; },
        receive: async (_peer, _id, _owner, _policy, beforeWrite) => { beforeWrite(); state.receiveWrites++; },
        suppress(_peer, _id, _owner, _group, beforeWrite) { beforeWrite(); state.suppressWrites++; },
      }),
    },
  });

  const domain = createHostShareOwnerDomain({
    factories: {
      wireShares: (guests: (
        attribution: ReturnType<ReturnType<typeof localDomain.attribution>>,
        binding: Parameters<NonNullable<Parameters<typeof wireHostShares>[1]['guests']>>[1],
      ) => BoundGuests) => {
        const wired = wireHostShares(
          {
            lifecycle,
            relay: relayPort,
            authority: { lease: () => lease, leaseProfile: () => profileDir },
            ...localDomain.share,
          },
          {
            admission: () => lease,
            writer: input => {
              writerInstances++;
              const realWriter = createHostShareWriter(input);
              const originalClose = realWriter.close.bind(realWriter);
              return {
                ...realWriter,
                close() {
                  writerCloseCalls++;
                  return originalClose();
                },
                transact: (<T>(
                  file: string,
                  run: Parameters<typeof realWriter.transact<T>>[1],
                  options?: Parameters<typeof realWriter.transact<T>>[2],
                ) => {
                  if (opts.beforeMemberNoteWrite && file.endsWith('provider-share-member-notes.json')) {
                    return realWriter.transact<T>(file, async tx => {
                      await opts.beforeMemberNoteWrite!();
                      return run(tx);
                    }, options);
                  }
                  return realWriter.transact<T>(file, run, options);
                }) as typeof realWriter.transact,
              };
            },
            ...localDomain.inputs,
            attribution: localDomain.attribution({
              selfDeviceId: ownerDeviceId,
              session: { providerOf: () => PROVIDER_BUILTIN, bindingOf: () => null },
              recordFailed: () => {},
            }),
            guests,
            vault: createDelegationVaultConfig({ owner, ownerDevice }),
            deliveryScope: shareDeliveryScope,
            partyGrant: createHostPartyUsageGrant,
          },
        );
        const origClose = wired.close.bind(wired);
        return {
          ...wired,
          close() {
            serviceCloseCalls++;
            return origClose();
          },
        };
      },
      createGuestRuntime: ({ binding, runHost, access, execution, journal, warn }: {
        readonly attribution: ReturnType<ReturnType<typeof localDomain.attribution>>;
        readonly binding: Parameters<NonNullable<Parameters<typeof wireHostShares>[1]['guests']>>[1];
        runHost(): ReturnType<typeof createRemoteAgentHost> | null;
        access: HostShareGuestRuntimeSources['access'];
        execution: HostShareGuestRuntimeSources['execution'];
        journal: HostShareGuestRuntimeSources['journal'];
        warn: HostShareGuestRuntimeSources['warn'];
      }) => createHostShareGuestRuntime({
        scope: binding.scope,
        usage: binding.usage,
        captureWritable: binding.captureWritable,
        reconcileLinked: binding.reconcileLinked,
        handover: binding.handover,
        runHost,
        access,
        execution,
        journal,
        warn,
      }),
      createOwnerAccess: (live: () => HostShareOwnerAccessScope | null) => createHostProviderShareOwnerAccess(live),
      createDelegationSession,
      createInbound: live => createHostProviderShareOwnerInbound({
        live,
        current: () => state.current,
        assertCurrent: () => { if (!state.current) throw new Error('Host owner changed'); },
        refuseWhileHeld: () => { if (state.held) throw new Error('[PRECONDITION_FAILED] Profile held'); },
        businessWriteHold: () => state.held,
        isControllerAuthorized: c => c === normalDevice,
        remoteModels: providerId => models.read(providerId).models ?? null,
        pluginEngines: {
          getMaker: () => fakeMaker.maker as never,
          supportsHostToolsOnly: () => true,
          isOffered: () => false,
        },
        pluginRemoteUse: { isOfferedToGuests: () => false, isModelTurnedOff: () => false },
        builtin: builtinHosting,
        guestHosting: { getMaker: () => fakeMaker.maker as never },
      }),
    },
    sources: {
      ownerScope: shareOwnerKey,
      ownerDeviceId,
      models,
      policyRevision: () => state.policyRevision,
      modelAvailable: (_providerId, model) => model !== 'model-unavailable',
      buildAccessInput({ active, lifecycle: accessLifecycle, ownerScope }): HostShareOwnerAccessScope {
        return {
          lifecycle: accessLifecycle,
          scopeKey: () => ownerScope,
          policyRevision: () => state.policyRevision,
          captureOwner: active.command.owner.capture,
          remoteControlEnabled: () => state.remoteControlEnabled,
          models,
        };
      },
      buildExecutionInput({ active }): NonNullable<ReturnType<HostShareGuestRuntimeSources['execution']>> {
        return {
          models,
          policyRevision: () => state.policyRevision,
          ownerLifetime: getDataOwnerLifetime,
          captureOwner: active.command.owner.capture,
          providerAllowed: (id: string) => id === PROVIDER_BUILTIN,
          readProviders: async () => [makeDelegationProviderView(PROVIDER_BUILTIN, ['model-allowed'])],
          modelAvailable: (_id: string, model: string) => model !== 'model-unavailable',
          reshares: {
            read: readProviderShareReshares,
            sync: syncProviderShareReshare,
            prune: pruneProviderShareReshares,
            abortRuns: (match: (controller: string) => boolean, key: string) => remoteAgentHost.abortReshare(match, key),
            requested: () => {},
            changed: () => {},
            warn: () => {},
          },
        };
      },
      buildJournalInput({ active }): HostShareGuestJournalSources {
        return {
          captureOwner: active.command.owner.capture,
          policyRevision: () => state.policyRevision,
          executorAllowed: () => false,
          targetAllowed: () => false,
          standbyLimit: () => null,
          transport: {
            forget: async () => true,
            renew: async () => { throw new Error('unexpected direct renew'); },
            grant: async () => {},
            disarm: async () => {},
            revoke: async () => {},
            revokePair: async () => {},
          },
        };
      },
      warn: msg => { state.warnings.push(`domain:${msg}`); },
    },
    cleanup: { maxRetries: 2, retryDelayMs: 15 },
  });
  t.after(async () => {
    await domain.close();
  });

  remoteAgentHost = createRemoteAgentHost({
    checkHostedReserve: builtinHosting.checkHostedReserve,
    ...domain.inbound.remoteAgentHostDeps,
    isControllerAuthorized: domain.inbound.isControllerAuthorized,
    controllerTrust: controller => (isProviderSharePeer(controller) ? 'guest' : 'owner'),
    captureOwner: () => ({ owner: shareOwnerKey() }),
    isOwnerCurrent: () => state.current,
    runsRoot: path.join(profileDir, `remote-agent-${owner}`),
    log: { info: () => {}, warn: (m: string, meta?: unknown) => { state.warnings.push(`host:${m}:${JSON.stringify(meta)}`); }, debug: () => {} },
  });
  domain.attachRunHost(remoteAgentHost);
  t.after(() => runCleanupSteps([
    () => domain.attachRunHost(null),
    () => remoteAgentHost.dispose(),
  ]));

  const dispatch = createDelegationDispatch({
    dispatchDelegationPorts: domain.inbound.dispatchDelegationPorts as unknown as Record<string, unknown>,
    isControllerAuthorized: domain.inbound.isControllerAuthorized,
    providerShareAccess: domain.inbound.providerShareAccess,
    remoteAgentHandler: domain.inbound.createRemoteAgentHandler(remoteAgentHost),
    deviceName: ownerDevice,
    shareOwnerKey,
    isCurrent: () => state.current,
    isRemoteControlEnabled: () => state.remoteControlEnabled,
  });
  t.after(() => runCleanupSteps([
    () => dispatch.setRemoteAgentHandler(null),
    () => dispatch.setProviderShareAccess(null),
  ]));
  const detachHoldSync = attachDelegationHoldSync({
    boundaries,
    isHeld: () => state.held,
    settled: () => domain.service.current()?.settled(),
    syncOnHold: () => domain.syncGeneration(),
    syncOnUnhold: () => domain.syncAccess(),
  });
  t.after(detachHoldSync);
  const ownerClient = relay.spawnClient(ownerDevice);
  const unbind = dispatch.wireInboundDispatch(ownerClient);
  t.after(() => runCleanupSteps([
    () => unbind(),
    () => dispatch.dropAllControllers(ownerClient, 'shutdown', []),
  ]));

  const confirmations = createShareConfirmations();
  t.after(() => confirmations.close());
  const hub = createEventHub();
  const entry = createHostProviderShareEntry({
    service: () => domain.service,
    lifecycle,
    events,
    reads: localDomain.reads,
    sessionControl: { profile: profileDir, current: () => lease },
    captureDocument: confirmations.captureDocument,
  });
  t.after(() => entry.close());
  const family = createProviderShareFamily(() => entry);
  const openWindow = await serveShareEntry(t, {
    confirmations,
    held: () => state.held,
    events: hub,
    requiresNativeOwnerEvent: createHostNativeOwnerEvents([family]),
    entry: { entries: entry.entries, bindings: family.bind() },
  });
  const shareWindow = await openWindow();

  await waitUntil(() => ownerClient.getStatus() === 'online', `owner client ${ownerDevice} online`);

  async function sendLocal(action: string, args: Record<string, unknown> = {}) {
    const reply = await shareWindow.send(PROVIDER_SHARE_HOST_COMMAND, [{ action, ...args }]);
    if (!reply.ok) {
      throw new Error(`${reply.code ?? 'IPC_ERROR'}: ${reply.message ?? `share command ${action} failed`}`);
    }
    return reply.result;
  }

  const connectGuest = (deviceId: string) =>
    connectDelegationGuest(relay, { deviceId, shareId: shareBuiltinId, memberId: MEMBER_A, hostDevice: ownerDevice });
  const connectNormal = () =>
    connectDelegationNormal(relay, { deviceId: normalDevice, targetDevice: ownerDevice });
  const openPayload = (opts2: { sessionId: string; agentKind: string; providerId: string; model: string }) =>
    buildDelegationOpenPayload(profileDir, opts2);

  async function grantDelegation(handle: NonNullable<ReturnType<typeof domain.currentDelegation>>, sessionId: string) {
    return handle.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
      op: 'delegate',
      action: 'grant',
      shareId: shareDelegId,
      memberId: MEMBER_DELEG,
      guestDeviceId: DELEG_GUEST_DEVICE,
      sessionId,
      providerId: PROVIDER_DELEG,
      model: 'codex-deleg',
      generation: state.delegGeneration,
      cleanupEpoch: 1,
      fastPolicy: { group: PROVIDER_DELEG, revision: 1, allowFast: false },
    }, { current() {}, check() {}, signal: handle.signal });
  }

  async function runGuestTurn(guestDevice: string, sessionId: string) {
    const guest = await connectGuest(guestDevice);
    const req = openPayload({ sessionId, agentKind: 'claude-code', providerId: PROVIDER_BUILTIN, model: 'model-allowed' });
    const countBefore = fakeMaker.runs.length;
    assert.equal((await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [req] })).ok, true);
    await waitUntil(() => fakeMaker.runs.length === countBefore + 1, `guest run ${sessionId} started`);
    const run = fakeMaker.runs[countBefore]!;
    assert.equal((await guest.invoke({
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'call', runId: req.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: sessionId }] } }],
    })).ok, true);
    await pollUntil(guest.invoke, req.runId, [/reply:1/]);
    assert.equal((await guest.invoke({
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'close', runId: req.runId, mode: 'close', reason: 'navigation' }],
    })).ok, true);
    await waitUntil(() => run.closed, `guest run ${sessionId} closed`);
    await domain.service.guests!.settled();
  }

  async function revokeDelegation(handle: NonNullable<ReturnType<typeof domain.currentDelegation>>, sessionId: string) {
    return handle.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
      op: 'delegate',
      action: 'revoke',
      shareId: shareDelegId,
      memberId: MEMBER_DELEG,
      guestDeviceId: DELEG_GUEST_DEVICE,
      sessionId,
      providerId: PROVIDER_DELEG,
      model: 'codex-deleg',
      generation: state.delegGeneration,
    }, { current() {}, check() {}, signal: handle.signal });
  }

  return {
    owner,
    ownerDevice,
    shareBuiltinId,
    shareDelegId,
    delegPeer,
    state,
    models,
    entry,
    localDomain,
    domain,
    remoteAgentHost,
    fakeMaker,
    sendLocal,
    connectGuest,
    connectNormal,
    openPayload,
    grantDelegation,
    revokeDelegation,
    runGuestTurn,
    writerInstances: () => writerInstances,
    serviceCloseCalls: () => serviceCloseCalls,
    writerCloseCalls: () => writerCloseCalls,
    clearCalls: (handle: NonNullable<ReturnType<typeof domain.currentDelegation>>) => clearCounts.get(handle.delegation) ?? 0,
    allClearCalls: () => createdDelegations.map(d => clearCounts.get(d) ?? 0),
    emitBoundary: () => { for (const fn of [...boundaries]) fn(); },
    emitRelay: () => { for (const fn of [...relayListeners]) fn(); },
  };
}

async function setupProfileEnv(t: TestContext) {
  const profileDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-handover-local-')));
  configureUserDataDir(profileDir);
  configureAppDataDir(path.join(profileDir, 'app-data'));
  t.after(() => {
    fs.rmSync(profileDir, { recursive: true, force: true });
  });
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
  });
  t.after(() => {
    configureProviderShareApprovalWindows(null);
  });
  const ownedSharesByOwner = new Map<string, ProviderShareOwned[]>();
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, dispatch?: () => void) => {
    dispatch?.();
    if (url.endsWith('/received')) return Response.json({ shares: [] });
    if (request.method && request.method !== 'GET') throw new Error('Unexpected fetch ' + url);
    const headers = request.headers as Record<string, string> | undefined;
    const auth = headers?.authorization ?? headers?.Authorization ?? '';
    const owner = auth.replace(/^Bearer synthetic-token:/, '');
    return Response.json({ shares: structuredClone(ownedSharesByOwner.get(owner) ?? []) });
  });
  const relay = await createDelegationLocalRelay(t);
  return { profileDir, relay, ownedSharesByOwner };
}

test('local domain + owner domain + real delegation factory: hold blocks rebuild and rejects paused B11 write before atomic write with zero disk writes', async context => {
  const t = lifoCleanup(context);
  const env = await setupProfileEnv(t);
  const owner = `handover-hold-${randomUUID().slice(0, 8)}`;
  commitVolatileAppSession('cloud', owner, true);

  let holdWriteGate: (() => Promise<void>) | null = null;
  const node = await createIntegratedOwnerNode(t, {
    ...env,
    owner,
    ownerDevice: 'handover-hold-owner',
    normalDevice: 'handover-hold-normal',
    shareBuiltinId: 'share-hold-builtin',
    shareDelegId: 'share-hold-deleg',
    beforeMemberNoteWrite: async () => { if (holdWriteGate) await holdWriteGate(); },
  });

  assert.equal(await node.domain.start(), true);
  assert.equal(node.writerInstances(), 1);
  assert.equal(node.localDomain.session()?.lifecycle, node.domain.service.current()!.command.lifecycle);

  const d1 = node.domain.currentDelegation()!;
  assert.ok(d1);
  assert.equal(node.state.delegationFactoryBuilds, 1);
  await node.grantDelegation(d1, 'hold-deleg-pre');

  await node.sendLocal('set-member-note', { memberId: MEMBER_A, note: 'before-hold' });
  assert.equal(providerShareMemberNotes.read()[MEMBER_A], 'before-hold');

  const notesFile = ownerScopedUserDataPath('provider-share-member-notes.json');
  const notesBefore = fs.readFileSync(notesFile);
  const notesMtimeBefore = fs.statSync(notesFile).mtimeMs;

  let enteredPreAtomic = false;
  let releaseWrite!: () => void;
  holdWriteGate = () => new Promise<void>(resolve => {
    enteredPreAtomic = true;
    releaseWrite = resolve;
  });
  const pausedWrite = node.sendLocal('set-member-note', { memberId: MEMBER_A, note: 'must-not-land-during-hold' });
  await waitUntil(() => enteredPreAtomic, 'B11 member note write paused before atomic commit');

  node.state.held = true;
  node.state.holdGeneration++;
  node.emitBoundary();
  releaseWrite();
  holdWriteGate = null;

  await assert.rejects(() => pausedWrite);
  assert.deepEqual(fs.readFileSync(notesFile), notesBefore);
  assert.equal(fs.statSync(notesFile).mtimeMs, notesMtimeBefore);
  assert.equal(providerShareMemberNotes.read()[MEMBER_A], 'before-hold');

  await node.sendLocal('get-visibility', { providerId: PROVIDER_BUILTIN });
  await assert.rejects(() => node.sendLocal('set-member-note', { memberId: MEMBER_A, note: 'blocked-during-hold' }));
  assert.equal(providerShareMemberNotes.read()[MEMBER_A], 'before-hold');

  node.state.ownerScopeOverride = '';
  assert.equal(d1.port.guestAccess(node.delegPeer), null);
  node.state.ownerScopeOverride = null;
  assert.equal(d1.signal.aborted, true);

  assert.equal(node.domain.currentDelegation(), null, 'must not rebuild delegation handle during profile hold');
  assert.deepEqual(node.domain.inbound.dispatchDelegationPorts.delegatedProviderShareLeases(), []);
  await node.domain.syncAccess();
  await node.domain.syncGeneration();
  assert.equal(node.state.delegationFactoryBuilds, 1);
  await assert.rejects(() => node.grantDelegation(d1, 'hold-stale-deleg'));
  assert.equal(node.state.originWrites, 1);

  node.state.held = false;
  node.emitBoundary();
  assert.equal(await node.domain.service.current()!.refresh(), true);
  const d2 = node.domain.currentDelegation()!;
  assert.ok(d2);
  assert.notEqual(d2, d1);
  assert.equal(node.state.delegationFactoryBuilds, 2);
  await node.sendLocal('set-member-note', { memberId: MEMBER_A, note: 'after-unhold' });
  assert.equal(providerShareMemberNotes.read()[MEMBER_A], 'after-unhold');
});

test('local domain + owner domain + real delegation factory: handover blocks paused B11 write and late gen-1 cleanup/usage/delegation while gen-2 takes over cleanly', async context => {
  const t = lifoCleanup(context);
  const env = await setupProfileEnv(t);
  const owner = `handover-gen-${randomUUID().slice(0, 8)}`;
  commitVolatileAppSession('cloud', owner, true);

  let noteWriteGate: (() => Promise<void>) | null = null;
  const node = await createIntegratedOwnerNode(t, {
    ...env,
    owner,
    ownerDevice: 'handover-gen-owner',
    normalDevice: 'handover-gen-normal',
    shareBuiltinId: 'share-gen-builtin',
    shareDelegId: 'share-gen-deleg',
    beforeMemberNoteWrite: async () => { if (noteWriteGate) await noteWriteGate(); },
  });

  assert.equal(await node.domain.start(), true);
  const gen1Command = node.localDomain.session();
  assert.ok(gen1Command);
  const d1 = node.domain.currentDelegation()!;
  await node.grantDelegation(d1, 'gen1-deleg-1');
  await node.runGuestTurn('gen1-guest-1', 'gen1-turn-1');
  assert.deepEqual(readRecordedTurns(node.domain.service.writer.usageFile, node.shareBuiltinId, MEMBER_A), { turns: 1, tokens: 15 });

  const guestPeer1 = providerShareGuestPeer(node.shareBuiltinId, MEMBER_A, 'gen1-guest-1');
  const oldExec = node.domain.inbound.remoteAgentHostDeps.captureGuestExecution!(guestPeer1);
  const oldSession = node.domain.session.live()!;
  const oldOwnerCheck = oldSession.captureOwner();
  await node.domain.inbound.remoteAgentHostDeps.reshare!.sync(guestPeer1, [{
    key: RESHARE_GEN1_KEY,
    name: 'Gen1 Reshare',
  }]);
  assert.equal(readProviderShareReshares().some(entry => entry.key === RESHARE_GEN1_KEY), true);

  await node.sendLocal('set-member-note', { memberId: MEMBER_A, note: 'gen1-note' });
  let enteredPreAtomic = false;
  let releaseNoteWrite!: () => void;
  noteWriteGate = () => new Promise<void>(resolve => {
    enteredPreAtomic = true;
    releaseNoteWrite = resolve;
  });
  const staleNoteWrite = node.sendLocal('set-member-note', { memberId: MEMBER_A, note: 'stale-gen1-after-handover' });
  await waitUntil(() => enteredPreAtomic, 'gen1 B11 note write paused before atomic commit');

  const handoverTask = node.domain.handover({ confirmRetired: () => true });
  await waitUntil(() => d1.signal.aborted, 'handover aborts gen1 delegation immediately');
  releaseNoteWrite();
  noteWriteGate = null;

  await assert.rejects(() => staleNoteWrite);
  assert.equal(await handoverTask, true);
  assert.equal(providerShareMemberNotes.read()[MEMBER_A], 'gen1-note');
  assert.notEqual(node.localDomain.session(), gen1Command);
  assert.equal(node.localDomain.session()?.lifecycle, node.domain.service.current()!.command.lifecycle);

  const d2 = node.domain.currentDelegation()!;
  assert.ok(d2);
  assert.notEqual(d2, d1);
  assert.equal(node.state.delegationFactoryBuilds, 2);
  await node.grantDelegation(d2, 'gen2-deleg-1');

  await node.sendLocal('set-member-note', { memberId: MEMBER_A, note: 'gen2-note' });
  const guestPeer2 = providerShareGuestPeer(node.shareBuiltinId, MEMBER_A, 'gen2-guest-1');
  await node.domain.inbound.remoteAgentHostDeps.reshare!.sync(guestPeer2, [{
    key: RESHARE_GEN2_KEY,
    name: 'Gen2 Reshare',
  }]);
  await node.runGuestTurn('gen2-guest-1', 'gen2-turn-1');

  assert.throws(() => oldExec.recordGuestUsage(guestPeer1, {
    kind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    memberKey: MEMBER_A,
    samples: [{
      model: 'model-allowed',
      turns: 1,
      inputTokens: 99,
      outputTokens: 99,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      sdkCostUsd: 0,
    }],
  }, 'stale-sess'));
  await assert.rejects(() => oldSession.pruneReshares(() => true, oldOwnerCheck));
  await assert.rejects(() => node.grantDelegation(d1, 'stale-gen1-deleg'));
  assert.equal(d1.signal.aborted, true);
  assert.equal(node.clearCalls(d1), 1, 'gen-1 delegation clears strictly once on handover');
  assert.equal(node.domain.currentDelegation(), d2);

  assert.equal(readProviderShareReshares().some(entry => entry.key === RESHARE_GEN2_KEY), true, 'late gen1 cleanup must not wipe gen2 reshare index');
  assert.equal(providerShareMemberNotes.read()[MEMBER_A], 'gen2-note', 'stale gen1 write must not overwrite gen2 note');
  assert.deepEqual(
    readRecordedTurns(node.domain.service.writer.usageFile, node.shareBuiltinId, MEMBER_A),
    { turns: 2, tokens: 30 },
    'gen2 usage must remain exact with zero stale gen1 write or wipe',
  );
  assert.equal(node.domain.inbound.dispatchDelegationPorts.delegatedProviderShareLeases().length, 1);
  assert.equal(node.writerInstances(), 1);
});

test('local domain + owner domain + real delegation factory: old owner authority loss and late cleanup cannot wipe new owner index/usage or resurrect delegation, and shutdown drains once', async context => {
  const t = lifoCleanup(context);
  const env = await setupProfileEnv(t);
  const ownerA = `handover-owner-a-${randomUUID().slice(0, 8)}`;
  const ownerB = `handover-owner-b-${randomUUID().slice(0, 8)}`;

  commitVolatileAppSession('cloud', ownerA, true);
  const nodeA = await createIntegratedOwnerNode(t, {
    ...env,
    owner: ownerA,
    ownerDevice: 'handover-owner-a-dev',
    normalDevice: 'handover-normal-a-dev',
    shareBuiltinId: 'share-owner-a-builtin',
    shareDelegId: 'share-owner-a-deleg',
  });
  assert.equal(await nodeA.domain.start(), true);
  const dA = nodeA.domain.currentDelegation()!;
  await nodeA.grantDelegation(dA, 'owner-a-deleg');
  await nodeA.runGuestTurn('owner-a-guest-1', 'owner-a-turn-1');
  await nodeA.sendLocal('set-member-note', { memberId: MEMBER_A, note: 'owner-a-note' });
  const guestPeerA = providerShareGuestPeer(nodeA.shareBuiltinId, MEMBER_A, 'owner-a-guest-1');
  const oldExecA = nodeA.domain.inbound.remoteAgentHostDeps.captureGuestExecution!(guestPeerA);
  const oldSessionA = nodeA.domain.session.live()!;
  const oldCheckA = oldSessionA.captureOwner();
  const usageFileA = nodeA.domain.service.writer.usageFile;

  nodeA.state.current = false;
  commitVolatileAppSession('cloud', ownerB, true);
  nodeA.emitBoundary();

  const nodeB = await createIntegratedOwnerNode(t, {
    ...env,
    owner: ownerB,
    ownerDevice: 'handover-owner-b-dev',
    normalDevice: 'handover-normal-b-dev',
    shareBuiltinId: 'share-owner-b-builtin',
    shareDelegId: 'share-owner-b-deleg',
  });
  assert.equal(await nodeB.domain.start(), true);
  assert.equal(nodeB.localDomain.session()?.lifecycle, nodeB.domain.service.current()!.command.lifecycle);

  const normalB = await nodeB.connectNormal();
  const normalReqB = nodeB.openPayload({
    sessionId: 'owner-b-normal-session',
    agentKind: 'claude-code',
    providerId: PROVIDER_NORMAL,
    model: 'model-normal',
  });
  assert.equal((await normalB.client.invoke(normalB.target, { channel: REMOTE_AGENT_CHANNEL, args: [normalReqB] })).ok, true);
  await waitUntil(() => nodeB.fakeMaker.runs.length === 1, 'owner B normal peer started');
  const normalRunB = nodeB.fakeMaker.runs[0]!;

  const dB = nodeB.domain.currentDelegation()!;
  assert.ok(dB);
  assert.notEqual(dB, dA);
  await nodeB.grantDelegation(dB, 'owner-b-deleg');
  await nodeB.sendLocal('set-member-note', { memberId: MEMBER_A, note: 'owner-b-note' });
  const guestPeerB = providerShareGuestPeer(nodeB.shareBuiltinId, MEMBER_A, 'owner-b-guest-1');
  await nodeB.domain.inbound.remoteAgentHostDeps.reshare!.sync(guestPeerB, [{
    key: RESHARE_OWNER_B_KEY,
    name: 'Owner B Reshare',
  }]);
  await nodeB.runGuestTurn('owner-b-guest-1', 'owner-b-turn-1');
  const usageFileB = nodeB.domain.service.writer.usageFile;
  assert.equal(usageFileB, usageFileA);

  assert.throws(() => oldExecA.recordGuestUsage(guestPeerA, {
    kind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    memberKey: MEMBER_A,
    samples: [{
      model: 'model-allowed',
      turns: 1,
      inputTokens: 77,
      outputTokens: 77,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      sdkCostUsd: 0,
    }],
  }, 'stale-a'));
  await assert.rejects(() => oldSessionA.pruneReshares(() => true, oldCheckA));
  await assert.rejects(() => nodeA.grantDelegation(dA, 'stale-owner-a-deleg'));
  await nodeA.domain.syncAccess();
  assert.equal(dA.signal.aborted, true);
  assert.equal(nodeA.domain.currentDelegation(), null);

  nodeA.entry.close();
  await assert.rejects(() => nodeA.sendLocal('get-visibility', { providerId: PROVIDER_BUILTIN }));
  const [closeA1, closeA2] = await Promise.all([nodeA.domain.close(), nodeA.domain.close()]);
  assert.equal(closeA1.ok, true);
  assert.equal(closeA2.ok, true);
  const closeA3 = await nodeA.domain.close();
  assert.equal(closeA3.ok, true);
  nodeA.localDomain.close();
  assert.equal(nodeA.serviceCloseCalls(), 1, 'owner A concurrent + repeated close() must drain wiredService strictly once');
  assert.equal(nodeA.writerCloseCalls(), 1, 'owner A single writer must close strictly once');
  assert.deepEqual(nodeA.allClearCalls(), [1], 'owner A delegation clears strictly once');
  assert.equal(nodeA.localDomain.session(), null);
  assert.equal(nodeA.domain.currentDelegation(), null);

  assert.equal(readProviderShareReshares().some(entry => entry.key === RESHARE_OWNER_B_KEY), true, 'owner A late cleanup/close must not wipe owner B reshare index');
  assert.equal(providerShareMemberNotes.read()[MEMBER_A], 'owner-b-note', 'owner A late cleanup/close must not overwrite owner B member notes');
  assert.deepEqual(
    readRecordedTurns(usageFileB, nodeB.shareBuiltinId, MEMBER_A),
    { turns: 1, tokens: 15 },
    'owner B usage ledger must remain intact',
  );
  assert.deepEqual(
    readRecordedTurns(usageFileA, nodeA.shareBuiltinId, MEMBER_A),
    { turns: 1, tokens: 15 },
    'owner A recorded usage must remain uncorrupted by stale writes',
  );
  assert.equal(dB.signal.aborted, false);
  assert.equal(nodeB.domain.inbound.dispatchDelegationPorts.delegatedProviderShareLeases().length, 1);
  assert.equal(await nodeB.revokeDelegation(dB, 'owner-b-deleg'), true, 'first return of owner B lease succeeds once');
  assert.deepEqual(nodeB.domain.inbound.dispatchDelegationPorts.delegatedProviderShareLeases(), []);
  assert.equal(await nodeB.revokeDelegation(dB, 'owner-b-deleg'), false, 'second return of owner B lease is a no-op');
  await nodeB.grantDelegation(dB, 'owner-b-deleg-2');
  assert.equal(nodeB.domain.inbound.dispatchDelegationPorts.delegatedProviderShareLeases().length, 1);

  const sessionB = nodeB.domain.session.live()!;
  const rkBeforeB = sessionB.runtimeKey();
  assert.ok(rkBeforeB);
  const writableBeforeB = sessionB.captureWritable();
  writableBeforeB();
  nodeB.state.online = false;
  nodeB.emitRelay();
  assert.equal(sessionB.runtimeKey(), null, 'owner B relay disconnect drops runtimeKey');
  assert.throws(() => writableBeforeB(), /Shared provider joint session expired|unavailable/i);
  nodeB.state.online = true;
  nodeB.emitRelay();
  await waitUntil(() => nodeB.domain.session.live()?.runtimeKey() !== null, 'owner B relay reconnect recovers admission');
  const rkAfterB = nodeB.domain.session.live()!.runtimeKey();
  assert.ok(rkAfterB);
  assert.notEqual(rkAfterB, rkBeforeB, 'owner B relay reconnect advances runtimeKey without ABA');
  assert.throws(() => writableBeforeB(), /Shared provider joint session expired|unavailable/i);
  assert.equal(normalRunB.closed, false, 'owner B normal same-account peer must remain unaffected');

  nodeB.entry.close();
  await assert.rejects(() => nodeB.sendLocal('get-visibility', { providerId: PROVIDER_BUILTIN }));
  const [closeB1, closeB2] = await Promise.all([nodeB.domain.close(), nodeB.domain.close()]);
  assert.equal(closeB1.ok, true);
  assert.equal(closeB2.ok, true);
  await nodeB.domain.close();
  nodeB.localDomain.close();
  assert.equal(nodeB.serviceCloseCalls(), 1, 'owner B concurrent + repeated close() must drain wiredService strictly once');
  assert.equal(nodeB.writerCloseCalls(), 1, 'owner B single writer must close strictly once');
  assert.deepEqual(nodeB.allClearCalls(), [1], 'owner B delegation clears strictly once');
  assert.deepEqual(nodeB.domain.inbound.dispatchDelegationPorts.delegatedProviderShareLeases(), []);
});
