import { providerAdminFor } from '../../ipc-bindings/provider-custom.js';
import type { createProviderGroupBindings } from '../../../../desktop/src/main/provider-group/bindings.js';
import type { createProviderGroupStore } from '../../../../desktop/src/main/provider-group/storeCore.js';
import type { createHostAuxiliaryModels } from '../../agent/auxiliary-models.js';
import type { createByokProjection } from '../../agent/byok-projection.js';
import type { HostByokSurface } from '../../agent/byok-runtime.js';
import type { HostUsageService } from '../../agent/usage-service.js';
import { installHostByokMediaRuntime } from '../../agent/byok-media.js';
import { bindHostPriceProviders } from '../../agent/modelPriceOverridesCore.js';
import type { createHostProviderConfig } from '../../agent/provider-config.js';
import { activeOwnerScopeKey, getActiveAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { getActiveCatalog } from '../../../../desktop/src/main/maker-host/active-catalog.js';
import { withProviderGroupMutation } from '../../../../desktop/src/main/provider-group/managementScope.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { hostCindyCodexHome, scanHostLocalCli } from '../../agent/local-cli-scan.js';
import { readAuthEndpoints } from '../../auth/endpoints.mjs';
import { readDefaultSubscriptionPoolUsage } from '../../device-link-usage-plugins.js';
import { hostOutbound } from '../../outbound.mjs';
import { createHostProviderMediaSources } from '../provider-media.js';
import { hostClaudeOAuthPorts } from '../../ipc-bindings/maker-provider-auth.js';
import { readHostProviderAccountUsage } from '../../provider-account-usage.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import type { HostAssemblySources } from '../context.js';
import type { SharedWiringServices } from './services.js';

export interface ProfileModelsServices extends Pick<SharedWiringServices,
  'account' | 'accountUser' | 'agentGraph' | 'currentGateway' | 'hostLog' | 'inputQueue'
  | 'ownerBoundary' | 'profileDir' | 'serverApi' | 'taskWriteAdmission'
> {
  readonly byokProjection: ReturnType<typeof createByokProjection> | HostByokSurface | null;
  readonly claudeStartupProbe: { owner: string; done: Promise<void> } | undefined;
  readonly currentSessionToken: string | null;
  readonly hostAuxiliaryModels: ReturnType<typeof createHostAuxiliaryModels>;
  readonly hostProfile: HostAssemblySources['profile'];
  readonly hostProviderBindings: ReturnType<typeof createProviderGroupBindings>;
  readonly hostProviderGroups: ReturnType<typeof createProviderGroupStore>;
  readonly hostProviderSettings: Pick<HostAssemblySources['providerCustom'], 'providerSettingsQueues' | 'withAvailabilityPolicyMutation' | 'stageClearRemoteProviderAccess' | 'broadcastProviderChanged' | 'broadcastReferenceModelPricingChanged'>;
  readonly hostUsageService: Pick<HostUsageService, 'readClaudeSubscription' | 'readXaiSubscription'> | null;
  readonly ownerLocations: Omit<ReturnType<NonNullable<HostAssemblySources['ownerLocationResets']>>, keyof HostAssemblySources['localDbAdmission']>;
  readonly profileWritableListeners: Set<() => void>;
  readonly providerConfig: ReturnType<typeof createHostProviderConfig> | null;
  readonly refreshByokOwner: () => void;
}

type Writers = import('../provider-custom.js').HostProviderCustomAssemblyPorts;
export type WriterSource = Pick<ProfileModelsServices, 'hostProviderSettings' | 'providerConfig' | 'agentGraph'
  | 'hostProviderGroups' | 'hostProviderBindings' | 'profileWritableListeners' | 'inputQueue'>;
const writers = new WeakMap<WriterSource, { settings: WriterSource['hostProviderSettings']; value: Writers }>();
export function providerWriters(ports: WriterSource) {
  const settings = ports.hostProviderSettings;
  const existing = writers.get(ports);
  if (existing && existing.settings === settings &&
      existing.value.providerSettingsQueues === settings?.providerSettingsQueues &&
      existing.value.withAvailabilityPolicyMutation === settings?.withAvailabilityPolicyMutation &&
      existing.value.stageClearRemoteProviderAccess === settings?.stageClearRemoteProviderAccess &&
      existing.value.broadcastProviderChanged === settings?.broadcastProviderChanged &&
      existing.value.broadcastReferenceModelPricingChanged === settings?.broadcastReferenceModelPricingChanged) return existing.value;
  const source: Writers = {
    ...settings,
    providerCustom: {
      getConfig: () => ports.providerConfig,
      codexHostChange: () => ports.agentGraph?.codexCustomProviderHostChange ?? null,
      hasProviderGroup: providerId => ports.hostProviderGroups.readProviderGroup(providerId) !== null,
      withProviderGroupMutation: (run, options) => withProviderGroupMutation(run, options),
      pruneProviderGroupBindings: (providerId, assertWritable) =>
        ports.hostProviderBindings.pruneProviderGroupBindings(providerId, null, undefined, { assertWritable }),
      onProfileWritable: listener => { ports.profileWritableListeners.add(listener); },
    },
    isOwnerCurrent: ingress => {
      const now = getActiveDataOwnerPushStamp();
      return now.dataOwnerId === ingress.dataOwnerId && now.ownerGeneration === ingress.ownerGeneration;
    },
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: () => ports.inputQueue.profileHoldGeneration(),
  };
  const result = { ...source, admin: providerAdminFor(source, source.providerSettingsQueues) };
  writers.set(ports, { settings, value: result });
  return result;
}

export function wireProfileModels(ports: ProfileModelsServices) {
  installHostByokMediaRuntime({
    directory: () => {
      ports.refreshByokOwner();
      return ports.byokProjection?.peekMedia() ?? null;
    },
    waitForDirectory: async () => {
      ports.refreshByokOwner();
      const projection = ports.byokProjection;
      if (!projection) return;
      const unsubscribe = ports.ownerBoundary.onStop(() => projection.setOwner(null, null, null, 0));
      try {
        await projection.readMedia();
      } finally {
        unsubscribe();
      }
    },
    refresh: async () => { await ports.byokProjection?.refreshMedia(); },
    sources: createHostProviderMediaSources({
      providerConfig: () => ports.providerConfig,
      gateway: () => ports.currentGateway(),
      outboundFetch: (...args) => hostOutbound.outboundFetch(...args),
    }),
  });
  bindHostPriceProviders(() => ports.agentGraph?.modelContext.getSelectableCatalog().providers);
  return {
    billing: {
      request: ports.serverApi, token: () => ports.currentSessionToken,
      membershipKind: () => ports.accountUser?.membershipKind, now: () => Date.now(),
      baseUrl: () => readAuthEndpoints((ports.account.realm ?? resolveHostRegion()) as 'cn' | 'global').modelAccessApiBaseUrl,
      shareBaseUrl: () => readAuthEndpoints((ports.account.realm ?? resolveHostRegion()) as 'cn' | 'global').shareBaseUrl,
      ...ports.taskWriteAdmission,
    },
    ownerLocationResets: () => ({ ...ports.ownerLocations, ...ports.taskWriteAdmission }),
    profile: ports.hostProfile,
    providerCustom: providerWriters(ports),
    auxiliaryModels: ports.hostAuxiliaryModels.ipc,
    chatEmbedding: {
      userDataDir: getUserDataDir,
      context: () => ({
        mode: getActiveAppSession().mode, isAuthenticated: ports.account.authenticated,
        userId: ports.accountUser?.id ?? null,
      membershipKind: ports.accountUser?.membershipKind ?? null,
      }),
      logPersistError: (message, error) => ports.hostLog.error(message, { error: error instanceof Error ? error.message : String(error) }),
    },
    claudeOAuth: hostClaudeOAuthPorts({
      isProfileHeld: () => ports.inputQueue.isHeldForDesktop(),
      refresh: async maxAgeMs => { await ports.providerConfig?.claudeNative.readClaudeCliLoginStatus({ maxAgeMs }); },
    }),
    onNativeOAuthCommitted: channel => { ports.providerConfig?.onNativeOAuthCommitted(channel); },
    ownerIngress: {
      isOwnerCurrent: ingress => {
        if (isAppSessionBoundaryPending()) return false;
        const now = getActiveDataOwnerPushStamp();
        return now.dataOwnerId === ingress.dataOwnerId && now.ownerGeneration === ingress.ownerGeneration;
      },
      isOwnerBoundaryPending: isAppSessionBoundaryPending,
    },
    subscriptionPoolQuota: {
      readUsage: readDefaultSubscriptionPoolUsage,
      readProviderAccountUsage: providerId => {
        const generation = ports.inputQueue.profileHoldGeneration();
        return readHostProviderAccountUsage(
          () => ports.providerConfig?.publicViewsReadOnly(Boolean(ports.currentGateway())) ?? Promise.resolve([]),
          ports.hostUsageService,
          id => ports.providerConfig?.codexAccounts.codexAccountState(id).authenticated === true,
          providerId,
          () => !ports.inputQueue.isHeldForDesktop() && ports.inputQueue.profileHoldGeneration() === generation,
        );
      },
    },
    byok: () => { ports.refreshByokOwner(); return ports.byokProjection; },
    providerCatalog: {
      listPresets: () => getActiveCatalog().presets ?? [],
      getModelRegistry: () => getActiveCatalog().modelRegistry,
      scanLocalCli: includeLocalPi => scanHostLocalCli(hostCindyCodexHome(ports.profileDir),
        includeLocalPi && ports.providerConfig?.piGoogleAiUltra.hasLocalLogin()),
      getPendingClaudeStartupProbe: () => !ports.inputQueue.isHeldForDesktop() && ports.claudeStartupProbe?.owner === activeOwnerScopeKey()
        ? ports.claudeStartupProbe.done : undefined,
    },
    agentBinaries: { piKernel: () => ports.agentGraph?.piKernel ?? null },
  } satisfies Partial<HostAssemblySources>;
}
