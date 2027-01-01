import { DeviceLinkError, type DeviceLinkClientOptions } from '@cindy/device-link';
import type { DelegationRequest } from '@cindy/agent-net-protocol';
import type { Maker, StartSessionOptions } from '@cindy/maker-core';
import { supportsSubscriptionFastPolicy, type ProviderView } from '@cindy/model-providers';
import {
  activeOwnerScopeKey,
  getActiveAppSession,
  getDataOwnerLifetime,
} from '../../../desktop/src/main/appSessionState.js';
import type { SharingVaultCodec } from '../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import { clearStandbyPublishedPolicyForShare } from '../../../desktop/src/main/device-link/providerShareAvailabilityBackoff.js';
import type { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import type { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import {
  pruneProviderShareReshares,
  readProviderShareReshares,
  syncProviderShareReshare,
} from '../../../desktop/src/main/device-link/providerShareReshareStore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { getSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';
import type { RemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { PluginEngineView } from '../../../desktop/src/shared/pluginEngines.js';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import type { ModelPricingCatalog } from '../../../desktop/src/shared/regionalMoney.js';
import type { HostEnterpriseQuotaReader } from '../agent/enterprise-quota.js';
import type { createHostProviderConfig } from '../agent/provider-config.js';
import type { SessionControlAdmission } from '../agent/session-control-admission.js';
import { activeHostSubscriptionAccounts } from '../agent/subscriptionAccountsCore.js';
import type { HostUsageService } from '../agent/usage-service.js';
import { createShareCatalogRead } from '../agent/wave4/providerShareCatalogRouteCore.js';
import type { ShareLinkHandle } from '../agent/wave4/providerShareReopenCore.js';
import type { createHostDeviceLink, HostDeviceLinkPorts } from '../device-link.js';
import { linkRevocation } from '../device-link/hostShareRevocationCore.js';
import type { createHostServerApi } from '../server-api.js';
import {
  createHostProviderShareActivation,
  type HostProviderShareActivation,
  type HostProviderShareActivationOwner,
  type HostShareService,
  type HostShareServiceSlots,
  type HostShareSwitchEvidence,
} from './provider-share-activation.js';
import {
  createHostProviderShareBoundary,
  type HostProviderShareBoundarySources,
} from './provider-share-boundary.js';
import { createHostShareDeletion, type HostShareAccess } from './provider-share-deletion.js';
import { createHostShareCutoverExecution, type HostShareCutoverExecution, type HostShareCutoverGroupOwner } from './provider-share-cutover-execution.js';
import {
  createHostProviderShareDeviceLinkInboundBridge,
  type ProviderShareDeviceLinkInboundBridge,
} from './provider-share-device-link-inbound.js';
import type { ProviderDirectoryServices } from './provider-share-directory.js';
import type { HostProviderShareEntrySources } from './provider-share-entry.js';
import type { HostProviderShareEventsDeps } from './provider-share-events.js';
import { createHostShareExecutorProof } from './provider-share-executor-proof.js';
import { createHostProviderShareGroupSources } from './provider-share-group-sources.js';
import type { HostShareGuestRuntime, HostShareGuestRuntimeSources } from './provider-share-guest-runtime.js';
import {
  createHostShareAdmission,
  createHostShareAvailability,
  createHostShareCrossRegion,
  createHostShareVaultSources,
  type HostShareCrossRegionDeps,
  type HostShareVaultDeps,
} from './provider-share-host-sources.js';
import { composeHostProviderShareLinkedInbound } from './provider-share-linked-inbound.js';
import type { HostShareLocalPortsSources } from './provider-share-local-ports.js';
import type { HostShareOwnerAccessScope } from './provider-share-owner-access.js';
import { createHostProviderShareOwnerActivation } from './provider-share-owner-activation.js';
import {
  createHostProviderShareOwnerDeviceLinkAdapter,
  type HostProviderShareOwnerDeviceLinkAdapter,
} from './provider-share-owner-device-link.js';
import { createHostProviderShareStartup } from './provider-share-startup.js';
import type { SharedModelSharing } from './shared-model-source.js';

const log = createLogger('provider-share:cutover');

type HostDeviceLinkInstance = ReturnType<typeof createHostDeviceLink>;
type ShareOpened = NonNullable<Awaited<ReturnType<HostProviderShareActivation['open']>>>;
type ShareDirectoryOwner = ShareOpened['providerDirectory'];
type PluginEnginesLike = Pick<HostShareLocalPortsSources['pluginEngines'], 'listForAdmission'> & {
  list(): readonly PluginEngineView[];
  remoteUse: {
    isPluginEngineOfferedToGuests(providerId: string): boolean;
    isPluginEngineModelTurnedOff(providerId: string, model?: string): boolean;
  };
  remoteModelAccess: HostShareLocalPortsSources['pluginEngines']['remoteModelAccess']
    & Pick<ReturnType<typeof createRemoteModelAccessStore>, 'allowsDelegatedExecution'>;
};

export interface HostProviderShareCutoverDeps {
  readonly profile: string;
  readonly userDataDir: string;
  readonly sessionControl: SessionControlAdmission | undefined;
  readonly captureDocument: HostProviderShareEntrySources['captureDocument'];
  readonly directoryServices: ProviderDirectoryServices;
  readonly boundaryServices: HostProviderShareBoundarySources['services'];
  onDesktopSettingsCommitted: HostProviderShareBoundarySources['onDesktopSettingsCommitted'];
  refreshModelCatalog?(): Promise<unknown>;
  onWritable(listener: () => void): () => void;
  publish: HostProviderShareEventsDeps['publish'];
  notifyRemotePush?(deviceId: string, channel: string): void;
  onSharingChanged?(): void;
  deviceLink(): HostDeviceLinkInstance | null;
  buildLink(directory: ShareDirectoryOwner | null): ShareLinkHandle;
  groupOwner(): HostShareCutoverGroupOwner | null;
  realm(): 'cn' | 'global' | null;
  selfDeviceId(): string | null;
  userId(): string | null;
  displayName(): string;
  appVersion(): string;
  invitationApp(): 'cindy' | 'cindycn' | 'cindydev';
  accountKind(): 'personal' | 'org' | null;
  endpoints(realm: 'cn' | 'global'): {
    readonly authApiBaseUrl: string;
    readonly deviceLinkApiBaseUrl: string;
    readonly modelAccessApiBaseUrl: string;
    readonly agentNetApiBaseUrl?: string | null;
  };
  readonly crossRegionEndpoints?: HostShareCrossRegionDeps['endpoints'];
  readonly serverApi: ReturnType<typeof createHostServerApi>;
  listProviders(options: { allowSideEffects: false }): Promise<readonly ProviderView[]>;
  catalog(): ReturnType<HostShareLocalPortsSources['catalog']>;
  pluginEngines(): PluginEnginesLike | null;
  remoteInvocationAllowed(providerId: string): boolean;
  remoteProviderEpoch(providerId: string): string;
  shareAccess(): HostShareAccess | null;
  readonly pricing: { getGatewayModelPricing(): Promise<ModelPricingCatalog | null> };
  usageService(): (Pick<HostUsageService, 'readCodexRateLimits'> & {
    readClaudeSubscription: Parameters<typeof createHostProviderShareCutover>[0] extends never ? never : NonNullable<ReturnType<HostShareLocalPortsSources['usageService']>>['readClaudeSubscription'];
    readXaiSubscription: NonNullable<ReturnType<HostShareLocalPortsSources['usageService']>>['readXaiSubscription'];
  }) | null;
  enterpriseQuota(): Pick<HostEnterpriseQuotaReader, 'readSnapshot' | 'readQuotaClear' | 'triggerRefresh'> | null;
  providerConfig(): ReturnType<typeof createHostProviderConfig> | null;
  maker(): Pick<Maker, 'startHostedAgentSession' | 'readAgentAccountRateLimits'> | null;
  credentials(): SharingVaultCodec | null;
  availabilityPolicy(): Pick<ReturnType<typeof createAvailabilityPolicy>, 'withAvailabilityPolicyLock' | 'rememberAvailabilityShare'> | null;
  readGroup(providerId: string): ProviderGroupConfig | null;
  readProviderGroupBinding: HostProviderShareActivationOwner['attribution']['session']['bindingOf'];
  createFastModePolicy?(
    hostSessionId: string,
    providerId: () => string | null | undefined,
    requireGroupPolicy?: boolean,
  ): StartSessionOptions['fastModePolicy'] | undefined;
  readonly pushes: { providerChanged(): void; catalogChanged(providerId: string): void };
  fetch: HostShareVaultDeps['fetch'];
  createWebSocket: NonNullable<DeviceLinkClientOptions['createWebSocket']>;
  createVaultWebSocket?: HostShareVaultDeps['createWebSocket'];
  readonly peerSocket?: DeviceLinkClientOptions['createWebSocket'];
  readonly evidence?: HostShareSwitchEvidence;
}

interface ActiveCutoverRound {
  opened: ShareOpened | null;
  readonly bridge: ProviderShareDeviceLinkInboundBridge;
  readonly ownerActivation: { close(): Promise<void> };
  readonly adapter: HostProviderShareOwnerDeviceLinkAdapter;
  readonly execution: Pick<HostShareCutoverExecution, 'close' | 'direct'>;
  readonly deletion: { close(): void };
  authorizeDelegation(request: DelegationRequest): Promise<boolean>;
  partyUsage(): HostShareService['attribution']['party'] | null;
  disconnectApprovals: (() => void) | null;
  disposed: boolean;
}

export function createHostProviderShareCutover(deps: HostProviderShareCutoverDeps) {
  const linkReplacedListeners = new Set<() => void>();
  function notifyDeviceLinkReplaced(): void {
    deps.groupOwner()?.sync();
    for (const listener of [...linkReplacedListeners]) {
      try { listener(); } catch (error) {
        log.warn('share device link replaced listener failed', { error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  const boundary = createHostProviderShareBoundary({
    services: deps.boundaryServices,
    deviceLink: () => deps.deviceLink(),
    onDeviceLinkReplaced(listener) {
      linkReplacedListeners.add(listener);
      return () => { linkReplacedListeners.delete(listener); };
    },
    onDesktopSettingsCommitted: deps.onDesktopSettingsCommitted,
  });

  const groupSources = createHostProviderShareGroupSources({
    group: deps.groupOwner,
    deviceLink: deps.deviceLink,
  });

  const admission = createHostShareAdmission({
    profile: deps.profile,
    sessionControl: deps.sessionControl,
    held: boundary.lifecycle.lists.isProfileHeld,
    holdGeneration: boundary.lifecycle.owned.profileHoldGeneration,
  });

  const activation = createHostProviderShareActivation(
    {
      profile: deps.profile,
      admission: admission.admission,
      group: deps.groupOwner,
      publish: deps.publish,
      ...(deps.notifyRemotePush ? { notifyRemotePush: deps.notifyRemotePush } : {}),
      directory: {
        services: deps.directoryServices,
        ...(deps.peerSocket ? { peerSocket: deps.peerSocket } : {}),
      },
    },
    deps.evidence,
  );

  let activeRound: ActiveCutoverRound | null = null;
  let pendingRound: ActiveCutoverRound | null = null;

  async function cleanupRound(round: ActiveCutoverRound | null): Promise<void> {
    if (!round || round.disposed) return;
    round.disposed = true;
    if (activeRound === round) {
      activeRound = null;
      deps.onSharingChanged?.();
    }
    if (pendingRound === round) pendingRound = null;
    const errors: unknown[] = [];
    const run = (fn: () => void) => {
      try { fn(); } catch (error) { errors.push(error); }
    };
    run(() => { round.disconnectApprovals?.(); round.disconnectApprovals = null; });
    run(() => round.deletion.close());
    run(() => round.adapter.close());
    try { await round.execution.close(); } catch (error) { errors.push(error); }
    try { await round.ownerActivation.close(); } catch (error) { errors.push(error); }
    run(() => round.bridge.close());
    if (errors.length) {
      log.warn('share round cleanup reported errors', { count: errors.length });
    }
  }

  function buildOwner(): Omit<HostProviderShareActivationOwner, 'stopLink'> {
    const started: Array<() => unknown> = [];
    try {
      return assembleOwner(started);
    } catch (error) {
      for (const stop of started.reverse()) {
        void Promise.resolve().then(stop).catch(() => { log.warn('share round cleanup reported errors', { count: 1 }); });
      }
      throw error;
    }
  }

  function assembleOwner(started: Array<() => unknown>): Omit<HostProviderShareActivationOwner, 'stopLink'> {
    const realm = deps.realm() ?? throwIpcError('PRECONDITION_FAILED', 'Host account region is unavailable');
    const credentials = deps.credentials();
    if (!credentials) throwIpcError('PRECONDITION_FAILED', 'Host credential codec is unavailable');
    const policy = deps.availabilityPolicy();
    if (!policy) throwIpcError('PRECONDITION_FAILED', 'Host availability policy is unavailable');
    const device = deps.selfDeviceId();
    if (!device) throwIpcError('PRECONDITION_FAILED', 'Host device identity is unavailable');

    const accountFacts = activeHostSubscriptionAccounts()?.facts;
    if (!accountFacts) throwIpcError('PRECONDITION_FAILED', 'Host subscription accounts are unavailable');

    const modelAvailable = (providerId: string, model: string): boolean => {
      const provider = deps.catalog().providers.find(item => item.id === providerId);
      return Object.values(provider?.models ?? {}).some(models => models?.some(item => item.id === model && !item.disabled));
    };

    const modelAccess = () => deps.pluginEngines()?.remoteModelAccess
      ?? throwIpcError('PRECONDITION_FAILED', 'Host model access store is unavailable');

    const pluginEnginesProxy: PluginEnginesLike = {
      list: () => deps.pluginEngines()?.list() ?? [],
      listForAdmission: async target => await deps.pluginEngines()?.listForAdmission(target) ?? [],
      remoteUse: {
        isPluginEngineOfferedToGuests: id => deps.pluginEngines()?.remoteUse.isPluginEngineOfferedToGuests(id) === true,
        isPluginEngineModelTurnedOff: (id, model) => deps.pluginEngines()?.remoteUse.isPluginEngineModelTurnedOff(id, model) === true,
      },
      remoteModelAccess: {
        read: (providerId, memberId) => deps.pluginEngines()?.remoteModelAccess.read(providerId, memberId) ?? {
          models: [],
          providerModels: [],
          memberBudget: null,
          memberTokenLimit: null,
          ownerTokenLimit: null,
        },
        allows: (providerId, model, memberId) => deps.pluginEngines()?.remoteModelAccess.allows(providerId, model, memberId) === true,
        allowsDelegatedExecution: (providerId, model, memberId) =>
          deps.pluginEngines()?.remoteModelAccess.allowsDelegatedExecution(providerId, model, memberId) === true,
        set: (...args) => modelAccess().set(...args),
        setTokenLimit: (...args) => modelAccess().setTokenLimit(...args),
        setOwnerTokenLimit: (...args) => modelAccess().setOwnerTokenLimit(...args),
      },
    };

    const enterpriseQuotaProxy: Pick<HostEnterpriseQuotaReader, 'readSnapshot' | 'readQuotaClear' | 'triggerRefresh'> = {
      readSnapshot: (...args) => deps.enterpriseQuota()?.readSnapshot(...args) ?? null,
      readQuotaClear: (...args) => deps.enterpriseQuota()?.readQuotaClear(...args) ?? null,
      triggerRefresh: (...args) => deps.enterpriseQuota()?.triggerRefresh(...args) ?? Promise.resolve(),
    };

    const deletion = createHostShareDeletion({
      region: realm,
      access: deps.shareAccess,
      service: () => service,
      selfDeviceId: deps.selfDeviceId,
      endpoint: boundary.lifecycle.lists.endpoint,
      pluginOffered: pluginEnginesProxy.remoteUse.isPluginEngineOfferedToGuests,
      afterPolicyChanges: policy.withAvailabilityPolicyLock,
      warn: (message, details) => { log.warn(message, details); },
    });
    started.push(deletion.close);

    const domainLifecycle: HostProviderShareActivationOwner['domain']['lifecycle'] = {
      ...boundary.lifecycle,
      lists: {
        ...boundary.lifecycle.lists,
        serverApi: deps.serverApi,
      },
      owned: {
        ...boundary.lifecycle.owned,
        remoteControlEnabled: () => deps.deviceLink()?.state().enabled === true,
        providerRemote: deletion.shareAllowed,
      },
      userDataDir: deps.userDataDir,
      onMembershipChange: () => () => {},
      directory: {
        revocation() {
          const link = deps.deviceLink();
          return link && linkRevocation(link);
        },
        read: createShareCatalogRead({
          realm,
          received: () => service?.current()?.command.access.receivedShares()?.list() ?? [],
          crossRegion: () => round.opened?.crossRegion()?.ports ?? null,
          async sameRegion(read) {
            const link = deps.deviceLink();
            if (!link) throw new DeviceLinkError('NOT_CONNECTED', 'Device link is not ready');
            return link.invokeGuardedDeviceRead(read);
          },
        }),
      },
    };

    const policyRevision = () => boundary.lifecycle.lists.sharingPolicyGeneration();
    const listProviders = () => deps.listProviders({ allowSideEffects: false });

    let service: HostShareService | null = null;
    let runHost: RemoteAgentHost | null = null;
    const guestRuntime = (): HostShareGuestRuntime | null => ownerActivation.active()?.service.guests ?? null;
    const execution = createHostShareCutoverExecution({
      onBoundary: boundary.lifecycle.onBoundary,
      lists: boundary.lifecycle.lists,
      models: pluginEnginesProxy.remoteModelAccess,
      serverApi: deps.serverApi,
      device,
      selfDeviceId: deps.selfDeviceId,
      link: deps.deviceLink,
      groupOwner: deps.groupOwner,
      readGroup: deps.readGroup,
      fastPolicyRequired: id => supportsSubscriptionFastPolicy(getActiveCatalog().providers.find(provider => provider.id === id)),
      readProviders: async () => [...await listProviders()],
      providerAllowed: deps.remoteInvocationAllowed,
      shareAllowed: deletion.shareAllowed,
      providerEpoch: deps.remoteProviderEpoch,
      policyRevision,
      ...(deps.refreshModelCatalog ? { refreshModelCatalog: deps.refreshModelCatalog } : {}),
      agentAvailable: kind => bridge.inboundDeps.builtin?.isAgentAvailable(kind) === true,
      service: () => service,
      guests: guestRuntime,
      session: () => ownerActivation.currentDelegation(),
      runHost: () => runHost,
    });
    started.push(execution.close);

    const linkedInbound = composeHostProviderShareLinkedInbound({
      scope: () => service?.current()?.command.lifecycle.runtimeKey() ?? null,
      device: deps.selfDeviceId,
      official: () => deps.endpoints(realm).agentNetApiBaseUrl?.replace(/\/+$/, '') || null,
      policyRevision,
      held: () => boundary.lifecycle.lists.isProfileHeld() || boundary.lifecycle.lists.isBoundaryPending(),
      node: () => deps.deviceLink()?.agentNetSharingNode() ?? null,
      linked() {
        const view = service?.current()?.vault.linkedView;
        return view ? { admission: view.admission, executorSource: () => null } : null;
      },
      routeView: () => service?.current()?.vault.routeView ?? null,
      guests() {
        const current = service?.current();
        const guests = guestRuntime();
        return current && guests ? {
          refresh: reason => current.command.lifecycle.refresh(reason ?? 'agent-net-transport'),
          authorize: peer => guests.admission.access.guestAccess(peer),
          ready: () => guests.admission.state().phase === 'ready',
        } : null;
      },
      authority: { capture: () => (service ?? throwIpcError('PRECONDITION_FAILED', 'Shared delegation is not ready')).authority.capture() },
      reserve: () => throwIpcError('UNSUPPORTED_CAPABILITY', 'Encrypted shared execution is not available on this computer'),
    });

    async function authorizeDelegation(request: DelegationRequest): Promise<boolean> {
      const active = service?.current();
      if (!active) return false;
      try {
        if (active.vault.linkedView.admission(request) === true && !await active.vault.admission(request, active.check)) return false;
      } catch {
        return false;
      }
      return linkedInbound.authorize(request);
    }

    const vault = createHostShareVaultSources({
      realm,
      app: deps.invitationApp(),
      displayName: deps.displayName,
      onlyEncrypted: () => boundary.lifecycle.lists.encryptedSharing(),
      captureWrite: admission.captureWrite,
      link: () => deps.deviceLink(),
      credentials,
      serverApi: deps.serverApi,
      endpoints: () => deps.endpoints(realm),
      invalidateExecutor: execution.executor.withdraw,
      supportsLinked: linkedInbound.supportsLinked,
      fetch: deps.fetch,
      createWebSocket: deps.createVaultWebSocket
        ?? ((url, options) => deps.createWebSocket(url, (options?.headers as Record<string, string> | undefined) ?? {}) as never),
    });

    const availability = createHostShareAvailability({
      domain: {
        lifecycle: domainLifecycle,
        serverApi: deps.serverApi,
        listProviders: deps.listProviders,
        remoteInvocationAllowed: deletion.legacyAllowed,
      },
      captureWrite: admission.captureWrite,
      policy,
      readGroup: deps.readGroup,
      settings() {
        const read = deps.deviceLink()?.settings.inspectDeviceLinkSettings();
        if (read?.status === 'ready') {
          return {
            remoteControlEnabled: read.value.remoteControlEnabled === true,
            revokedControllers: read.value.revokedControllers,
            disabledControlDeviceIds: read.value.disabledControlDeviceIds,
          };
        }
        return { remoteControlEnabled: false, revokedControllers: [], disabledControlDeviceIds: [] };
      },
      resolveMembers: execution.group.resolveMembers,
      usage: execution.executor.usage,
      allowsDelegatedExecution: pluginEnginesProxy.remoteModelAccess.allowsDelegatedExecution,
    });

    const proofSlot: NonNullable<HostShareServiceSlots['proof']> = input =>
      createHostShareExecutorProof({ ...input, executors: execution.executor.executors });

    const bridge = createHostProviderShareDeviceLinkInboundBridge({
      pluginRemoteUse: {
        isOfferedToGuests: pluginEnginesProxy.remoteUse.isPluginEngineOfferedToGuests,
        isModelTurnedOff: pluginEnginesProxy.remoteUse.isPluginEngineModelTurnedOff,
      },
      guestHosting: {
        getMaker: deps.maker,
        ...(deps.createFastModePolicy ? { createFastModePolicy: deps.createFastModePolicy } : {}),
        bindLocalGroupFastPolicy: execution.group.bindLocalGroupFastPolicy,
      },
      groupRelay: execution.group.groupRelay,
      sharedGroupStatus: execution.group.sharedGroupStatus,
      canSwitchLocalAccount: execution.group.canSwitchLocalAccount,
      directGuestExecution: execution.direct.direct,
    });

    const ownerActivation = createHostProviderShareOwnerActivation({
      inbound: bridge.inboundDeps,
      sources: {
        ownerScope: () => boundary.lifecycle.lists.shareOwnerKey(),
        ownerDeviceId: deps.selfDeviceId,
        models: pluginEnginesProxy.remoteModelAccess,
        policyRevision,
        modelAvailable,
        buildAccessInput({ active, lifecycle, ownerScope }): HostShareOwnerAccessScope {
          return {
            lifecycle,
            scopeKey: () => ownerScope,
            policyRevision,
            captureOwner: active.command.owner.capture,
            remoteControlEnabled: () => deps.deviceLink()?.state().enabled === true,
            models: pluginEnginesProxy.remoteModelAccess,
          };
        },
        buildExecutionInput({ active }): NonNullable<ReturnType<HostShareGuestRuntimeSources['execution']>> {
          return {
            models: pluginEnginesProxy.remoteModelAccess,
            policyRevision,
            ownerLifetime: getDataOwnerLifetime,
            captureOwner: active.command.owner.capture,
            providerAllowed: deps.remoteInvocationAllowed,
            readProviders: listProviders,
            modelAvailable,
            reshares: {
              read: readProviderShareReshares,
              sync: syncProviderShareReshare,
              prune: pruneProviderShareReshares,
              abortRuns: (match, key) => deps.deviceLink()?.abortProviderShareReshare(match, key) ?? Promise.resolve(),
              requested: records => { round.opened?.events.reshare.requested(records); },
              changed: () => { round.opened?.events.reshare.changed(); },
              warn: message => { log.warn(message); },
            },
          };
        },
        buildJournalInput: () => execution.direct.sources,
        warn: message => { log.warn(message); },
      },
      slots: {
        availability: availability.slot,
        proof: proofSlot,
        standby: execution.executor.bindStandby,
        ready: deletion.ready,
      },
      createDelegationSession: execution.createDelegationSession,
      wrapGuest: execution.executor.guest,
      onServiceStarted(service: HostShareService) {
        availability.begin(service);
      },
    });

    const adapter = createHostProviderShareOwnerDeviceLinkAdapter({
      owner: {
        ...ownerActivation,
        attachRunHost(host) {
          runHost = host;
          ownerActivation.attachRunHost(host);
        },
        async syncAccess(options) {
          try { return await ownerActivation.syncAccess(options); } finally { void execution.direct.refresh(); }
        },
      },
      createSeam: bridge.createSeam,
    });

    const previousPending = pendingRound;
    const round: ActiveCutoverRound = {
      opened: null,
      bridge,
      ownerActivation,
      adapter,
      disconnectApprovals: null,
      execution,
      deletion,
      authorizeDelegation,
      partyUsage: () => service?.attribution.party ?? null,
      disposed: false,
    };
    pendingRound = round;
    if (previousPending) void cleanupRound(previousPending);

    return {
      realm,
      directoryLink: () => deps.deviceLink(),
      authority: admission.authority,
      entry: admission.entry(deps.captureDocument),
      domain: {
        lifecycle: domainLifecycle,
        relay: boundary.relay,
        ...groupSources.domain,
        lastKnownDeviceNames() {
          const read = deps.deviceLink()?.settings.inspectDeviceLinkSettings();
          return read?.status === 'ready' ? read.value.lastKnownDeviceNames : {};
        },
        selfDeviceId: deps.selfDeviceId,
        endpoints: () => deps.endpoints(realm),
        invitationApp: deps.invitationApp,
        listProviders: deps.listProviders,
        readProviderGroup: deps.readGroup,
        catalog: deps.catalog,
        pluginEngines: pluginEnginesProxy,
        remoteInvocationAllowed: deps.remoteInvocationAllowed,
        shareLinkAllowed: deletion.linkAllowed,
        beforeShareLink: deletion.beforeLink,
        pricing: deps.pricing,
        usageService: deps.usageService,
        enterpriseQuota: enterpriseQuotaProxy,
        accountKind: deps.accountKind,
        serverApi: deps.serverApi,
        accountFacts,
        providerConfig: deps.providerConfig,
        owner: () => activeOwnerScopeKey(),
        pushes: deps.pushes,
        crossRegion: createHostShareCrossRegion({
          realm,
          pushes: deps.pushes,
          userId: deps.userId,
          device() {
            const id = deps.selfDeviceId();
            return id ? { id, name: deps.displayName(), platform: process.platform } : null;
          },
          appVersion: deps.appVersion,
          ...(deps.crossRegionEndpoints ? { endpoints: deps.crossRegionEndpoints } : {}),
          createWebSocket: deps.createWebSocket,
        }),
      },
      attribution: {
        selfDeviceId: deps.selfDeviceId,
        session: {
          providerOf: getSessionProvider,
          bindingOf: deps.readProviderGroupBinding,
        },
        recordFailed: error => {
          log.warn('provider share party usage record failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        },
      },
      vault,
      compose: wire => ownerActivation.compose(slots => (service = wire(slots))),
    };
  }

  const wrappedActivation: Pick<HostProviderShareActivation, 'decide' | 'open' | 'entry' | 'retire' | 'close'> = {
    decide: activation.decide,
    entry: activation.entry,
    async open(owner) {
      const round = pendingRound;
      pendingRound = null;
      let opened: ShareOpened | null;
      try {
        opened = await activation.open(owner);
      } catch (error) {
        await cleanupRound(round);
        throw error;
      }
      if (!opened) {
        await cleanupRound(round);
        return null;
      }
      const previous = activeRound;
      if (round) {
        round.opened = opened;
        activeRound = round;
        deps.onSharingChanged?.();
      }
      if (previous && previous !== round) {
        await cleanupRound(previous);
      }
      return {
        ...opened,
        async start() {
          try {
            const started = await opened.start();
            deps.groupOwner()?.sync();
            if (round && !round.disposed && activation.entry() !== null) {
              try {
                round.disconnectApprovals = groupSources.connect(activation, opened);
              } catch (error) {
                log.warn('share approval bridge connect deferred', {
                  error: error instanceof Error ? error.message : String(error),
                });
              }
            }
            return started;
          } catch (error) {
            await cleanupRound(round);
            throw error;
          }
        },
        async retire() {
          try {
            await opened.retire();
          } finally {
            await cleanupRound(round);
          }
        },
      };
    },
    async retire() {
      try {
        await activation.retire();
      } finally {
        await cleanupRound(activeRound);
        await cleanupRound(pendingRound);
      }
    },
    async close() {
      try {
        await activation.close();
      } finally {
        await cleanupRound(activeRound);
        await cleanupRound(pendingRound);
      }
    },
  };

  const startup = createHostProviderShareStartup({
    activation: wrappedActivation,
    owner: buildOwner,
    realm: deps.realm,
    device: deps.selfDeviceId,
    build: deps.buildLink,
    onWritable: deps.onWritable,
  });

  function deviceLinkOptions(
    directory: ShareDirectoryOwner | null,
    fallbackDirectory: HostDeviceLinkPorts['providerDirectory'],
  ): Pick<HostDeviceLinkPorts, 'providerDirectory' | 'sharePeerPush' | 'providerShareGuestInbound' | 'withdrawLentShareTasks'> {
    if (!directory) {
      return { providerDirectory: fallbackDirectory };
    }
    const round = activeRound;
    return {
      providerDirectory: directory,
      sharePeerPush: () => (round && !round.disposed ? round.opened?.sharePeerPush ?? null : null),
      ...(round && !round.disposed ? {
        providerShareGuestInbound: round.adapter.seam,
        withdrawLentShareTasks: async () => { if (!round.disposed) await round.execution.direct.refresh(); },
      } : {}),
    };
  }

  async function close(): Promise<void> {
    try {
      await startup.close();
    } finally {
      boundary.close();
    }
  }

  return {
    decide: activation.decide,
    directory: activation.directory,
    entry: activation.entry,
    approvals: groupSources.approvals,
    partyUsage: () => (activeRound && !activeRound.disposed ? activeRound.partyUsage() : null),
    sharing(): SharedModelSharing | null {
      const opened = activeRound && !activeRound.disposed ? activeRound.opened : null;
      return opened && { session: opened.session(), crossRegion: opened.crossRegion() };
    },
    boundary,
    begin: () => startup.begin(),
    retire: () => startup.retire(),
    close,
    notifyDeviceLinkReplaced,
    deviceLinkOptions,
    authorizeDelegation: async (request: DelegationRequest): Promise<boolean> =>
      activeRound !== null && !activeRound.disposed && await activeRound.authorizeDelegation(request),
    clearAvailabilityCache: (shareId: string) => { clearStandbyPublishedPolicyForShare(shareId); },
    activeAdapterState: () => activeRound?.adapter.state() ?? null,
    activeOwnerActivation: () => activeRound?.ownerActivation ?? null,
  };
}

export type HostProviderShareCutover = ReturnType<typeof createHostProviderShareCutover>;
