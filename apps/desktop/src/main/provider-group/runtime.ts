/**
 * 供应商组的运行期单例：组内电脑目录与分配器。设置页(IPC)与任务生命周期(register)共用同一份，
 * 这样设置页看到的「正在运行 / 冷却中」与实际分配一致。
 *
 * 目录缓存、冷却、轮询位置都属于当前账号：换账号后另起一份，旧账号还在路上的远端读取只落进旧的那份，
 * 新账号看不到旧账号的电脑与冷却。冷却按账号落盘(coolingStore.ts)，新起的那份先读回来。
 * 调用方拿到的是固定的门面，每次调用按当前账号转发。
 */

import { app } from 'electron';

import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import {
  readProviderGroupSummary,
  type ProviderGroupRebalanceSuggestion,
  type ProviderGroupSessionGroup,
} from '../../shared/providerGroup.js';
import { captureProviderShareGroupRecovery, getReceivedShares, providerShareAccessEpoch } from '../device-link/providerShareGuest.js';
import { handleListDevices, defaultDeps as deviceDirectoryDeps } from '../device-link/ipc.js';
import { onRemotePushChannel, remoteBackgroundInvoke, getDeviceLinkStatus, getRemoteLinkCloseEpoch, getSelfDeviceId, hasOfflineDirectPath } from '../device-link/index.js';
import { captureProviderMetadataContinuityScope, isTemporaryProviderMetadataFailure } from '../device-link/providerMetadataContinuity.js';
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

/** 桌面窗口的端口：每次调用时读当时导入的实现，装配时不取值。 */
const runtime = createProviderGroupRuntime({
  ownerKey: () => activeOwnerScopeKey(),
  isBoundaryPending: () => isAppSessionBoundaryPending(),
  onSubscriptionAccountsChanged: (listener) => onSubscriptionAccountsChanged(listener),
  onRemotePushChannel: (listener) => onRemotePushChannel(listener),
  remoteBackgroundInvoke: (...args) => remoteBackgroundInvoke(...args),
  getRemoteLinkCloseEpoch: (deviceId) => getRemoteLinkCloseEpoch(deviceId),
  readSubscriptionPoolUsage: (...args) => readSubscriptionPoolUsage(...args),
  readSubscriptionPoolScheduling: (...args) => readSubscriptionPoolScheduling(...args),
  readSubscriptionPoolModelAvailability: (...args) => readSubscriptionPoolModelAvailability(...args),
  getReceivedShares: (...args) => getReceivedShares(...args),
  providerShareAccessEpoch: (shareId) => providerShareAccessEpoch(shareId),
  listLocalProviders: () => getDesktopProviderService().listProviders({ allowSideEffects: false }),
  localDeviceName: () => deviceName(),
  localAppVersion: () => app.getVersion(),
  listDevices: async () => (await handleListDevices(deviceDirectoryDeps())).devices,
  deviceLinkEndpoint: () => getClientEndpoint('deviceLinkApiBaseUrl'),
  prepareGroup: (...args) => prepareLegacyOpenAiPool(...args),
  readGroup: (providerId) => readProviderGroup(providerId),
  listBindings: () => listProviderGroupBindings(),
  readCooling: () => readProviderGroupCooling(),
  writeCooling: (value) => { void writeProviderGroupCooling(value); },
  captureShareRecovery: () => captureProviderShareGroupRecovery(),
});
const directoryFacade: ProviderGroupDirectory = runtime.directory;

let sessionGroupReader: ((sessionId: string) => Promise<ProviderGroupSessionGroup>) | null = null;

export function getProviderGroupDirectory(): ProviderGroupDirectory {
  return runtime.directory;
}

/** Capture this registry per owner; old application callbacks must never enter a new account's snapshot. */
export function getProviderGroupApplicationLoad() {
  return runtime.applicationLoad();
}

/** IPC registers once; forward only the active owner's subsequent application changes. */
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

/** 问其他电脑上的组(无状态，按调用时的账号经设备互联发出)。 */
export function getProviderGroupRemoteClient(): ProviderGroupRemoteClient {
  return runtime.remoteClient();
}

/**
 * 任务生命周期用的「另一台电脑上的组」：组设置读那台目录里的组摘要(与组内电脑状态共用同一份短时缓存)，
 * 选电脑、冷却与状态经 `provider-group:remote` 问那台。
 */
export function getProviderGroupRemoteGroups(): ProviderGroupRemoteGroups {
  const client = getProviderGroupRemoteClient();
  // Re-read the local generation on every use. Binding it once at factory creation
  // would make a later account/endpoint generation inherit the old routing scope.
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
      // dispatch reports an owner whose group handler has not registered yet as
      // [UNAVAILABLE]; that is the same temporary "not ready" condition as the
      // remote-agent channel and must not retire contexts already acknowledged
      // by this owner and the executor.
      || (error instanceof Error && /^\[(?:REMOTE_AGENT_UNAVAILABLE|UNAVAILABLE)\]/.test(error.message)
        && !/Fast policy/.test(error.message)),
    wall: Date.now, mono: () => performance.now(),
    scopeKey: continuityScopeKey,
  });
  return {
    async readGroup(ownerDeviceId, providerId, options) {
      const scope = continuityClient?.scope();
      const epoch = continuityClient?.scopeEpoch(ownerDeviceId, providerId);
      // A different account/endpoint generation means the reply may belong to the
      // previous account, so it is never used.
      const scopeChanged = () => !!continuityClient && continuityClient.scope() !== scope;
      // Only the destructive paths below (retiring acknowledged rows) need this
      // fence: a routing generation which a concurrent pick created or moved
      // during the read means those rows may be newer than this reply.
      const routesReplaced = () => !!continuityClient
        && continuityClient.scopeEpoch(ownerDeviceId, providerId) !== epoch;
      const targetScope = captureProviderMetadataContinuityScope(ownerDeviceId);
      // A full target registry deliberately makes an unregistered target fail the
      // offline capture, while invokeProviderMetadataContinuity still permits a
      // fenced live-only read. Do not discard that live result just because the
      // capture was already false before the read. Once it was true, a later false
      // still retires the old snapshot.
      const targetScopeAtStart = targetScope();
      // An explicit denial observed during the read retires its reply.
      const erased = () => targetScopeAtStart && !targetScope();
      let catalog: ProviderGroupCatalogRead;
      try {
        catalog = directoryFacade.readDeviceCatalogState
          ? await directoryFacade.readDeviceCatalogState(ownerDeviceId)
          : { views: await directoryFacade.readDeviceCatalog(ownerDeviceId), freshRead: true, stale: false };
      } catch {
        // A late directory result from an old local generation must not clear
        // a newer generation's acknowledged rows for the same remote owner.
        if (erased() || scopeChanged() || routesReplaced()) return undefined;
        // Only a new task's first assignment may use the config carried by an
        // earlier pick. Existing-task failover must wait for the owner.
        return options?.allowSnapshot
          ? continuityClient?.readConfig(ownerDeviceId, providerId) ?? undefined
          : undefined;
      }
      if (erased() || scopeChanged()) return undefined;
      const view = catalog.views.find((candidate) => candidate.id === providerId);
      if (!view) {
        // A cached or stale reply is not the owner's confirmation that the group is gone.
        // Only a read started by this call with a current (non-stale) directory may
        // retire acknowledged routes; otherwise keep them for the service snapshot path.
        if (!catalog.freshRead || catalog.stale || routesReplaced()) return undefined;
        continuityClient?.forgetGroup(ownerDeviceId, providerId);
        return null;
      }
      const config = readProviderGroupSummary((view as { group?: unknown }).group, providerId);
      // A stale reply is a snapshot, not current membership: it may predate a
      // member picked later, so it cannot authorize or release a binding.
      if (config) {
        // Only a new task's first assignment may use this live reply when a
        // concurrent pick created or replaced the routing generation during the
        // read: it writes a fresh binding from the owner's current config. An
        // existing binding's reconciliation stays conservative instead, because
        // a reply older than those routes must not retire them.
        if (routesReplaced() && options?.allowSnapshot !== true) return undefined;
        return catalog.stale ? undefined : config;
      }
      if (!catalog.freshRead || catalog.stale || routesReplaced()) return undefined;
      continuityClient?.forgetGroup(ownerDeviceId, providerId);
      return null;
    },
    // Keep the acknowledged-config read local, but preserve the service's async contract.
    readSnapshotGroup: async (ownerDeviceId, providerId) => continuityClient!.readConfig(ownerDeviceId, providerId),
    pick: (ownerDeviceId, input) => continuityClient!.pick(ownerDeviceId, input),
    cool: (ownerDeviceId, input) => client.cool(ownerDeviceId, input),
    view: (ownerDeviceId, providerId, model, agentKind) => client.view(ownerDeviceId, providerId, agentKind ? { model, agentKind } : model),
    invalidate: (ownerDeviceId) => directoryFacade.invalidate(ownerDeviceId),
  };
}

/** register 装配会话表后注入：分配器据此统计「正在运行」。 */
export function setProviderGroupTurnProbe(probe: (sessionId: string) => boolean): void {
  runtime.setTurnProbe(probe);
}

/** register 装配供应商组服务后注入：任务此刻归哪个组(模型列表用)。 */
export function setProviderGroupSessionGroupReader(reader: ((sessionId: string) => Promise<ProviderGroupSessionGroup>) | null): void {
  sessionGroupReader = reader;
}

/** 任务此刻归哪个组；还没装配或读不到时按没归组处理。 */
export async function readProviderGroupOfSession(sessionId: string): Promise<ProviderGroupSessionGroup> {
  if (!sessionGroupReader) return null;
  try {
    return await sessionGroupReader(sessionId);
  } catch {
    return null;
  }
}

/** register 装配供应商组服务后注入：任务进行中换号的提议与用户的决定(provider-groups.md §6.2「任务进行中换号」)。 */
export interface ProviderGroupSessionRebalance {
  suggest(sessionId: string): Promise<ProviderGroupRebalanceSuggestion>;
  decide(sessionId: string, memberKey: string, remember: boolean, clientId?: string): Promise<boolean>;
  preference(sessionId: string, enabled: boolean): Promise<boolean>;
}

let sessionRebalance: ProviderGroupSessionRebalance | null = null;

export function setProviderGroupSessionRebalance(value: ProviderGroupSessionRebalance | null): void {
  sessionRebalance = value;
}

/** 要不要提议换号；还没装配或读不到时不提议(照常发送)。 */
export async function readProviderGroupRebalanceSuggestion(sessionId: string): Promise<ProviderGroupRebalanceSuggestion> {
  if (!sessionRebalance) return null;
  try {
    return await sessionRebalance.suggest(sessionId);
  } catch {
    return null;
  }
}

/** 记下用户确认换号；没记上返回 false，这条消息照常发到原来的号。 */
export async function recordProviderGroupRebalanceDecision(sessionId: string, memberKey: string, remember: boolean, clientId?: string): Promise<boolean> {
  if (!sessionRebalance) return false;
  try {
    return await sessionRebalance.decide(sessionId, memberKey, remember, clientId);
  } catch {
    return false;
  }
}

/** 任务偏好由所属电脑保存；失败不伪报成功。 */
export async function setProviderGroupRebalancePreference(sessionId: string, enabled: boolean): Promise<boolean> {
  if (!sessionRebalance) return false;
  return sessionRebalance.preference(sessionId, enabled);
}

/** register 装配会话表后注入：这台电脑上每个供应商正在运行一轮的任务数(localLoad.ts)。 */
export function setProviderGroupLocalLoad(probe: (() => Promise<ReadonlyMap<string, number>>) | null): void {
  runtime.setLocalLoad(probe);
}

/** Reuse the CLI-backed subscription reader without importing the IPC adapter into routing. */
export function setProviderGroupClaudeUsageReader(reader: Parameters<typeof runtime.setClaudeUsageReader>[0]): void {
  runtime.setClaudeUsageReader(reader);
}

/**
 * The received-share quota read (provider-share insights, quota only) used for group ranking. Injected at the
 * composition boundary so routing does not load the provider-share runtime module graph.
 */
export function setProviderGroupShareQuotaReader(reader: Parameters<typeof runtime.setShareQuotaReader>[0]): void {
  runtime.setShareQuotaReader(reader);
}

export function setProviderGroupCodexUsageReader(
  reader: Parameters<typeof runtime.setCodexUsageReader>[0],
  rateLimits: Parameters<typeof runtime.setCodexUsageReader>[1] = null,
): void {
  runtime.setCodexUsageReader(reader, rateLimits);
}

/** 这台电脑上每个供应商正在运行一轮的任务数；还没装配或读不到时返回 null(调用方照旧只算经组的)。 */
export function readProviderRunningTurnsByProvider(): Promise<ReadonlyMap<string, number> | null> {
  return runtime.readRunningTurnsByProvider();
}
