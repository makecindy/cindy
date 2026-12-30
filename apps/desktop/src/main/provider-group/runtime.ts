import { desktopPluginGroupPorts } from './pluginGroupRuntime.desktop.js';
import { app } from 'electron';

import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import {
  readProviderGroupSummary,
  type ProviderGroupRebalanceSuggestion,
  type ProviderGroupSessionGroup,
} from '../../shared/providerGroup.js';
import { captureProviderShareGroupRecovery, getReceivedShares, providerShareAccessEpoch, receivedShareRemoved } from '../device-link/providerShareGuest.js';
import { handleListDevices, defaultDeps as deviceDirectoryDeps } from '../device-link/ipc.js';
import { onRemotePushChannel, remoteBackgroundInvoke, getDeviceLinkStatus, getRemoteLinkCloseEpoch, getSelfDeviceId, hasOfflineDirectPath } from '../device-link/index.js';
import { captureProviderMetadataContinuityScope, captureProviderMetadataReadAccess, isTemporaryProviderMetadataFailure } from '../device-link/providerMetadataContinuity.js';
import { deviceName } from '../device-link/deviceName.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { listProviderGroupBindings } from './bindings.desktop.js';
import { readProviderGroupCooling, writeProviderGroupCooling } from './coolingStore.js';
import type { ProviderGroupCatalogRead, ProviderGroupDirectory } from './directory.js';
import type { ProviderGroupRemoteClient } from './remoteClient.js';
import { captureProviderManagementScope } from './managementScope.js';
import type { ProviderGroupRouter } from './router.js';
import { createProviderGroupRuntime, type ProviderGroupOwnerScope } from './runtimeCore.js';
import type { ProviderGroupRemoteGroups } from './service.js';
import { readProviderGroup } from './store.js';
import {
  onSubscriptionAccountsChanged,
  readSubscriptionPoolModelAvailability,
  readSubscriptionPoolScheduling,
  readSubscriptionPoolUsage,
} from '../subscription-accounts/runtime.js';
import { prepareLegacyOpenAiPool } from '../subscription-accounts/openAiPoolMerge.js';
import { createGroupContinuityClient } from './continuityClient.js';

export type { ProviderGroupOwnerScope } from './runtimeCore.js';

const runtime = createProviderGroupRuntime({
  pluginGroups: desktopPluginGroupPorts(),
  ownerKey: () => activeOwnerScopeKey(),
  isBoundaryPending: () => isAppSessionBoundaryPending(),
  onSubscriptionAccountsChanged: (listener) => onSubscriptionAccountsChanged(listener),
  onRemotePushChannel: (listener) => onRemotePushChannel(listener),
  remoteBackgroundInvoke: (...args) => remoteBackgroundInvoke(...args),
  getRemoteLinkCloseEpoch: (deviceId) => getRemoteLinkCloseEpoch(deviceId),
  captureRemoteReadAccess: (deviceId) => captureProviderMetadataReadAccess(deviceId),
  readSubscriptionPoolUsage: (...args) => readSubscriptionPoolUsage(...args),
  readSubscriptionPoolScheduling: (...args) => readSubscriptionPoolScheduling(...args),
  readSubscriptionPoolModelAvailability: (...args) => readSubscriptionPoolModelAvailability(...args),
  getReceivedShares: (...args) => getReceivedShares(...args),
  providerShareAccessEpoch: (shareId) => providerShareAccessEpoch(shareId),
  receivedShareRemoved: (shareId) => receivedShareRemoved(shareId),
  captureCatalogAccess: null,
  listLocalProviders: () => getDesktopProviderService().listProviders({ allowSideEffects: false }),
  localDeviceName: () => deviceName(),
  localAppVersion: () => app.getVersion(),
  listDevices: async () => (await handleListDevices(deviceDirectoryDeps())).devices,
  deviceLinkEndpoint: () => getClientEndpoint('deviceLinkApiBaseUrl'),
  prepareGroup: (...args) => prepareLegacyOpenAiPool(...args),
  readGroup: (providerId) => readProviderGroup(providerId),
  listBindings: () => listProviderGroupBindings(),
  readCooling: () => readProviderGroupCooling(),
  writeCooling: (value, recovered) => { void writeProviderGroupCooling(value, undefined, recovered).catch(() => undefined); },
  captureShareRecovery: () => captureProviderShareGroupRecovery(),
});
const directoryFacade: ProviderGroupDirectory = runtime.directory;

let sessionGroupReader: ((sessionId: string) => Promise<ProviderGroupSessionGroup>) | null = null;

export function getProviderGroupDirectory(): ProviderGroupDirectory {
  return runtime.directory;
}

export function getProviderGroupApplicationLoad() {
  return runtime.applicationLoad();
}

export function setProviderGroupApplicationLoadListener(listener: (sessionId: string) => void): void {
  runtime.setApplicationLoadListener(listener);
}

export function getProviderGroupRouter(): ProviderGroupRouter {
  return runtime.router;
}

export function getProviderGroupOwnerScope(): ProviderGroupOwnerScope {
  return runtime.ownerScope();
}

let continuityClient: ReturnType<typeof createGroupContinuityClient> | null = null;
let localContinuityHandler: ((controller: string, raw: unknown) => Promise<unknown>) | null = null;
export function setProviderGroupContinuityHandler(handler: typeof localContinuityHandler): void { localContinuityHandler = handler; }
export function hasProviderGroupContinuityHandler(): boolean { return localContinuityHandler !== null; }

export function getProviderGroupRemoteClient(): ProviderGroupRemoteClient {
  return runtime.remoteClient();
}

export function getProviderGroupRemoteGroups(): ProviderGroupRemoteGroups {
  const client = getProviderGroupRemoteClient();
  const continuityScopeKey = () => `${activeOwnerScopeKey()}|${getClientEndpoint('deviceLinkApiBaseUrl')}`;
  continuityClient ??= createGroupContinuityClient({
    livePick: client.pick,
    invoke: async (deviceId, channel, args, options) => {
      options?.preSend?.();
      if (deviceId === getSelfDeviceId()) {
        if (!localContinuityHandler) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Group continuity is not ready');
        return { ok: true, result: await localContinuityHandler(deviceId, args[0]) };
      }
      return remoteBackgroundInvoke(deviceId, channel, args, options);
    },
    capture(ownerDeviceId, executor) {
      const ownerScope = captureProviderMetadataContinuityScope(ownerDeviceId);
      const executorScope = executor ? captureProviderMetadataContinuityScope(executor) : () => true;
      const ownerEpoch = getRemoteLinkCloseEpoch(ownerDeviceId), executorEpoch = executor ? getRemoteLinkCloseEpoch(executor) : 0;
      return () => ownerScope() && executorScope() && ownerEpoch === getRemoteLinkCloseEpoch(ownerDeviceId)
        && (!executor || executorEpoch === getRemoteLinkCloseEpoch(executor));
    },
    onlineCapture(ownerDeviceId) {
      let ownerScope: (() => void) | null = null;
      try { ownerScope = captureProviderManagementScope(); } catch { return () => false; }
      const closeEpoch = getRemoteLinkCloseEpoch(ownerDeviceId);
      return () => {
        try { ownerScope!(); } catch { return false; }
        return closeEpoch === getRemoteLinkCloseEpoch(ownerDeviceId);
      };
    },
    ownerMayRespond: owner => getDeviceLinkStatus() === 'online' || hasOfflineDirectPath(owner),
    retryable: error => isTemporaryProviderMetadataFailure(error)
      || (error instanceof Error && /^\[(?:REMOTE_AGENT_UNAVAILABLE|UNAVAILABLE)\]/.test(error.message)
        && !/Fast policy/.test(error.message)),
    wall: Date.now, mono: () => performance.now(),
    scopeKey: continuityScopeKey,
  });
  return {
    async readGroup(ownerDeviceId, providerId, options) {
      const scope = continuityClient?.scope();
      const epoch = continuityClient?.scopeEpoch(ownerDeviceId, providerId);
      const scopeChanged = () => !!continuityClient && continuityClient.scope() !== scope;
      const routesReplaced = () => !!continuityClient
        && continuityClient.scopeEpoch(ownerDeviceId, providerId) !== epoch;
      const targetScope = captureProviderMetadataContinuityScope(ownerDeviceId);
      const targetScopeAtStart = targetScope();
      const erased = () => targetScopeAtStart && !targetScope();
      let catalog: ProviderGroupCatalogRead;
      try {
        catalog = directoryFacade.readDeviceCatalogState
          ? await directoryFacade.readDeviceCatalogState(ownerDeviceId)
          : { views: await directoryFacade.readDeviceCatalog(ownerDeviceId), freshRead: true, stale: false };
      } catch {
        if (erased() || scopeChanged() || routesReplaced()) return undefined;
        return options?.allowSnapshot
          ? continuityClient?.readConfig(ownerDeviceId, providerId) ?? undefined
          : undefined;
      }
      if (erased() || scopeChanged()) return undefined;
      const view = catalog.views.find((candidate) => candidate.id === providerId);
      if (!view) {
        if (!catalog.freshRead || catalog.stale || routesReplaced()) return undefined;
        continuityClient?.forgetGroup(ownerDeviceId, providerId);
        return null;
      }
      const config = readProviderGroupSummary((view as { group?: unknown }).group, providerId);
      if (config) {
        if (routesReplaced() && options?.allowSnapshot !== true) return undefined;
        return catalog.stale ? undefined : config;
      }
      if (!catalog.freshRead || catalog.stale || routesReplaced()) return undefined;
      continuityClient?.forgetGroup(ownerDeviceId, providerId);
      return null;
    },
    readSnapshotGroup: async (ownerDeviceId, providerId) => continuityClient!.readConfig(ownerDeviceId, providerId),
    pick: (ownerDeviceId, input) => continuityClient!.pick(ownerDeviceId, input),
    boundReserve: (device, providerId, sessionId, model, reservePercent) =>
      client.boundReserve(device, providerId, sessionId, model, reservePercent),
    cool: (ownerDeviceId, input) => client.cool(ownerDeviceId, input),
    view: (ownerDeviceId, providerId, model, agentKind, reservePercent) =>
      client.view(ownerDeviceId, providerId, agentKind || reservePercent ? { model, agentKind, reservePercent } : model),
    invalidate: (ownerDeviceId) => directoryFacade.invalidate(ownerDeviceId),
  };
}

export function setProviderGroupTurnProbe(probe: (sessionId: string) => boolean): void {
  runtime.setTurnProbe(probe);
}

export function setProviderGroupSessionGroupReader(reader: ((sessionId: string) => Promise<ProviderGroupSessionGroup>) | null): void {
  sessionGroupReader = reader;
}

export async function readProviderGroupOfSession(sessionId: string): Promise<ProviderGroupSessionGroup> {
  if (!sessionGroupReader) return null;
  try {
    return await sessionGroupReader(sessionId);
  } catch {
    return null;
  }
}

export interface ProviderGroupSessionRebalance {
  suggest(sessionId: string): Promise<ProviderGroupRebalanceSuggestion>;
  decide(sessionId: string, memberKey: string, remember: boolean, clientId?: string): Promise<boolean>;
  preference(sessionId: string, enabled: boolean): Promise<boolean>;
}

let sessionRebalance: ProviderGroupSessionRebalance | null = null;

export function setProviderGroupSessionRebalance(value: ProviderGroupSessionRebalance | null): void {
  sessionRebalance = value;
}

export async function readProviderGroupRebalanceSuggestion(sessionId: string): Promise<ProviderGroupRebalanceSuggestion> {
  if (!sessionRebalance) return null;
  try {
    return await sessionRebalance.suggest(sessionId);
  } catch {
    return null;
  }
}

export async function recordProviderGroupRebalanceDecision(sessionId: string, memberKey: string, remember: boolean, clientId?: string): Promise<boolean> {
  if (!sessionRebalance) return false;
  try {
    return await sessionRebalance.decide(sessionId, memberKey, remember, clientId);
  } catch {
    return false;
  }
}

export async function setProviderGroupRebalancePreference(sessionId: string, enabled: boolean): Promise<boolean> {
  if (!sessionRebalance) return false;
  return sessionRebalance.preference(sessionId, enabled);
}

export function setProviderGroupLocalLoad(probe: (() => Promise<ReadonlyMap<string, number>>) | null): void {
  runtime.setLocalLoad(probe);
}

export function setProviderGroupClaudeUsageReader(reader: Parameters<typeof runtime.setClaudeUsageReader>[0]): void {
  runtime.setClaudeUsageReader(reader);
}

export function setProviderGroupShareQuotaReader(reader: Parameters<typeof runtime.setShareQuotaReader>[0]): void {
  runtime.setShareQuotaReader(reader);
}

export function setProviderGroupCodexUsageReader(
  reader: Parameters<typeof runtime.setCodexUsageReader>[0],
  rateLimits: Parameters<typeof runtime.setCodexUsageReader>[1] = null,
): void {
  runtime.setCodexUsageReader(reader, rateLimits);
}

export function readProviderRunningTurnsByProvider(): Promise<ReadonlyMap<string, number> | null> {
  return runtime.readRunningTurnsByProvider();
}
