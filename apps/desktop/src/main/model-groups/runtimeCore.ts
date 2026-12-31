import { isDeepStrictEqual } from 'node:util';
import { scheduledBillingHold } from '../scheduler-host/billingHolds.js';
import type { ModelDisableOverrides, ProviderView } from '@cindy/model-providers';
import { modelGroupCandidateBaseKey, modelGroupCandidateKey, type ModelGroupAgentKind, type ModelGroupResolveRequest } from '../../shared/modelGroups.js';
import { pluginEngineKeyFromProviderId, type PluginEngineView } from '../../shared/pluginEngines.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import type { ModelPricingCatalog } from '../../shared/regionalMoney.js';
import { isPluginModelPickerRouteAvailable } from '../cindy-brain/ghostModelPicker.js';
import { createLogger } from '../logger.js';
import { getSessionProvider, hasSessionProvider } from '../maker-host/session-provider-store.js';
import { createModelGroupAlignmentRuntime } from './alignmentSessionCore.js';
import { recordModelGroupDecision } from './decisionLog.js';
import { autoUsageSourceKey, type AutoUsageProfileSnapshot } from './autoUsageProfile.js';
import {
  resolveBoundScheduleModelGroup as resolveBoundScheduleModelGroupCore,
  type BoundScheduleModelGroupPorts,
  type BoundScheduleModelGroupRequest,
  type BoundScheduleModelGroupResolution,
} from './boundScheduleRouting.js';
import type { ModelGroupInnerQuota } from './pick.js';
import type { ModelGroupPlacementDeps } from './providerUseRoute.js';
import { createModelGroupResolver, MODEL_GROUP_REMOTE_WAIT_MS, type ModelGroupResolveLimits, type ModelGroupResolverDeps } from './resolver.js';
import { resolveModelGroupWithRemoteRecheck } from './remoteRecheckCore.js';
import { clearModelGroupAlignments, readModelGroupBindingForDispatch, readModelGroupSessionBinding } from './sessionBindings.js';
import { augmentRouteWithSameAccountRemoteFailovers, type SourceCatalogAccount } from './sourceRoutes.js';
import { modelGroupCustomProviderDeletionVersion, modelGroupSourceStatus, readModelGroupCustomProviderDeletions, type ModelGroupSourceIdentity, type ModelGroupSourceStatusQuery, type ModelGroupPluginSourceView } from './sourceStatus.js';
import { isModelGroupRecoverySource } from './recoveryPick.js';
import { recordModelGroupStartFailure } from './startRetry.js';
import { createSshModelGroupSupport } from './sshFilter.js';
import { readModelGroupsConfigForSelected, setModelGroupSourceCatalog } from './store.js';
import {
  computeModelGroupSwitchOffer,
  type ExhaustedProviderGroupScope,
  type ModelGroupRecoveryRequest,
  type ModelGroupSwitchOfferHint,
  type ModelGroupSwitchOfferSessionRow,
} from './switchOffer.js';
import {
  evaluateModelGroupBeforeSend,
  type ModelGroupTurnContext,
  type ModelGroupTurnCurrentRoute,
  type ModelGroupTurnDecision,
  type ModelGroupTurnRoutingDeps,
} from './turnRouting.js';

const pickLog = createLogger('model-groups:pick');

const REMOTE_CATALOG_TTL_MS = 60_000;
const LOCAL_CATALOG_TTL_MS = 1_000;

function orderedRemoteCatalog<T>(entries: Map<string, T>): Map<string, T> {
  return new Map([...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

function sameRemoteCatalogEntries(a?: ReadonlyMap<string, unknown>, b?: ReadonlyMap<string, unknown>): boolean {
  return a === b || (!a?.size && !b?.size) || isDeepStrictEqual(a, b);
}

export interface ModelGroupRunningSession {
  id: string;
  agentDeviceId?: string | null;
  providerId?: string;
}

export interface ModelGroupRuntimePorts {
  scope(): string;
  localViews(): Promise<ProviderView[]>;
  readSourceDisableOverrides?(): ModelDisableOverrides;
  localAccounts?(views: readonly ProviderView[], pluginEngines?: readonly PluginEngineView[]): ReadonlyMap<string, readonly SourceCatalogAccount[]>;
  warmLocalAccounts?(views: readonly ProviderView[], pluginEngines?: readonly PluginEngineView[]): Promise<void>;
  localAccount?: ModelGroupResolverDeps['localAccount'];
  localPluginEngineAvailable?: ModelGroupResolverDeps['localPluginEngineAvailable'];
  localCandidateAvailable?: ModelGroupResolverDeps['localCandidateAvailable'];
  localSubscriptionQuota: NonNullable<ModelGroupResolverDeps['localSubscriptionQuota']>;
  taskAccount?: ModelGroupTurnRoutingDeps['readTaskAccount'];
  pluginEngines?(): readonly PluginEngineView[];
  refreshPluginEngineModels?: ModelGroupResolverDeps['refreshPluginEngineModels'];
  localAgents(): readonly string[];
  harnessInstalled(agent: string, agentDeviceId?: string): Promise<boolean>;
  quotaWindows: ModelGroupResolverDeps['quotaWindows'];
  poolQuota?: ModelGroupResolverDeps['poolQuota'];
  innerQuota?(source: { providerId: string; model: string; agentKind: ModelGroupAgentKind }): Promise<ModelGroupInnerQuota | null>;
  usageProfile?(options?: { dryRun?: boolean }): AutoUsageProfileSnapshot | null | Promise<AutoUsageProfileSnapshot | null>;
  runningSessions(): readonly ModelGroupRunningSession[];
  onCommitPick?(candidate: { providerId: string; agentDeviceId?: string | null; model: string }): void;
  onCatalogInvalidated?(): void;
  onRemoteCatalogUpdated?(): void;
  onDispose?(): void;
  remoteInvocable?: ModelGroupResolverDeps['remoteInvocable'];
  locations?(): Promise<{
    status?: 'complete' | 'degraded';
    locations: readonly {
      agentDeviceId: string;
      providerIds?: readonly string[];
      favoriteSource?: { providerId?: string } | null;
    }[];
  }>;
  remoteViews?(agentDeviceId: string): Promise<{ views: ProviderView[]; stale: boolean; sourceStatusViews?: readonly ProviderView[] }>;
  remotePluginEngines?(
    agentDeviceId: string,
    captureSourceStatus?: (views: readonly ModelGroupPluginSourceView[]) => void,
    options?: { background?: boolean },
  ): Promise<readonly PluginEngineView[]>;
  providerUseFor?: ModelGroupPlacementDeps['providerUseFor'];
  pricing?(): Promise<{ gateway: ModelPricingCatalog | null; reference: ModelPricingCatalog | null }>;
  listSshCodexProviders?(hostId: string): Promise<ProviderView[]>;
  readSession(sessionId: string): Promise<ModelGroupSwitchOfferSessionRow | null>;
  isShared(sessionId: string): boolean;
  hasGoal(sessionId: string): Promise<boolean>;
  readProviderGroupBinding?(sessionId: string): {
    providerId: string;
    memberKey: string;
    groupDeviceId?: string | null;
  } | null;
  localDeviceId?(): string | null;
  readExhaustedProviderGroup?(
    sessionId: string,
    current: { agentDeviceId?: string; providerId: string },
  ): Promise<ExhaustedProviderGroupScope | null> | ExhaustedProviderGroupScope | null;
  now?(): number;
}

export function createModelGroupRuntime(ports: ModelGroupRuntimePorts) {
  const now = ports.now ?? Date.now;

  let remoteCatalogs: {
    scope: string;
    at: number;
    provisional: boolean;
    incomplete: boolean;
    pluginsReadLive: boolean;
    retryOnDisplay: boolean;
    value: Map<string, ProviderView[]>;
    sourceStatusViews: ReadonlyMap<string, readonly ProviderView[]>;
    pluginStatusViews: ReadonlyMap<string, readonly ModelGroupPluginSourceView[]>;
    pluginEngines: Map<string, PluginEngineView[]>;
  } | null = null;
  let remoteReading: {
    scope: string;
    promise: Promise<void>;
    live: boolean;
    invalidated: boolean;
    notifyReadersOnChange: boolean;
  } | null = null;
  let lastLocal: { scope: string; deletionVersion: number; views: ProviderView[]; pluginEngines: readonly PluginEngineView[] } | null = null;
  let publishedCatalog: { scope: string; catalog: Parameters<typeof setModelGroupSourceCatalog>[0] } | null = null;
  let refreshing: Promise<boolean> | null = null;
  let refreshedAt = 0;
  let localRefreshSucceeded = false;
  let localCatalogInvalidated = false;

  function publishCatalog(retryOnDisplay = false): void {
    const scope = ports.scope();
    if (lastLocal?.scope !== scope) return;
    const { views, pluginEngines } = lastLocal;
    const localAccounts = ports.localAccounts ? ports.localAccounts(views, pluginEngines) : undefined;
    const catalog: Parameters<typeof setModelGroupSourceCatalog>[0] = {
      views,
      ...(localAccounts && localAccounts.size > 0 ? { localAccounts } : {}),
      pluginEngines,
      agents: ports.localAgents(),
      ...(remoteCatalogs?.scope === scope ? {
        remote: remoteCatalogs.value,
        remotePluginEngines: remoteCatalogs.pluginEngines,
      } : {}),
      available: (candidate, locationViews, agents) => (candidate.agentKind === 'acp'
        ? true
        : isPluginModelPickerRouteAvailable({ ...candidate, agentKind: candidate.agentKind, effort: '', fastMode: false }, locationViews as ProviderView[], agents)),
      ...(ports.providerUseFor ? {
        usedThrough: (providerId: string) => {
          const decision = ports.providerUseFor!(providerId);
          return decision?.mode === 'via' ? decision.via : null;
        },
      } : {}),
    };
    publishedCatalog = { scope, catalog };
    setModelGroupSourceCatalog(catalog, retryOnDisplay);
  }

  const providerUseFor: ModelGroupPlacementDeps['providerUseFor'] = ports.providerUseFor
    ? (providerId, agentDeviceId) => ports.providerUseFor!(providerId, agentDeviceId)
    : undefined;

  function augmentFailoverRoute(
    route: Parameters<typeof augmentRouteWithSameAccountRemoteFailovers>[0],
    config: Parameters<typeof augmentRouteWithSameAccountRemoteFailovers>[2],
  ) {
    const catalog = publishedCatalog?.scope === ports.scope() ? publishedCatalog.catalog : null;
    return augmentRouteWithSameAccountRemoteFailovers(route, catalog, config);
  }

  function refreshLocalPluginEngines(): void {
    const scope = ports.scope();
    if (lastLocal?.scope === scope && ports.pluginEngines) {
      lastLocal = { ...lastLocal, pluginEngines: ports.pluginEngines() };
      publishCatalog();
    }
  }

  function refreshLocalAccounts(): void {
    const scope = ports.scope();
    if (lastLocal?.scope === scope) {
      publishCatalog();
    }
  }

  function invalidateLocalCatalog(): void {
    localCatalogInvalidated = true;
    refreshedAt = 0;
    ports.onCatalogInvalidated?.();
  }

  function needsRemoteCatalogRecovery(peer: string | null): boolean {
    if (!remoteCatalogs || remoteCatalogs.scope !== ports.scope()) return true;
    if (remoteCatalogs.incomplete) return true;
    if (peer === null) return remoteCatalogs.provisional && !Number.isFinite(remoteCatalogs.at);
    return remoteCatalogs.provisional
      || (!remoteCatalogs.value.has(peer) && !remoteCatalogs.pluginEngines.has(peer));
  }

  function invalidateRemoteCatalogs(): void {
    if (remoteCatalogs) remoteCatalogs = { ...remoteCatalogs, at: -Infinity, provisional: true };
    if (remoteReading?.scope === ports.scope()) remoteReading.invalidated = true;
    refreshedAt = 0;
    ports.onCatalogInvalidated?.();
  }

  function readRemoteCatalogs(
    waitForStartup = false,
    maxAgeMs?: number,
    force = false,
    notifyReadersOnChange = false,
  ): Promise<void> {
    if (!ports.locations || (!ports.remoteViews && !ports.remotePluginEngines)) return Promise.resolve();
    const scope = ports.scope();
    const live = waitForStartup || !ports.remotePluginEngines
      || remoteCatalogs?.scope !== scope || !Number.isFinite(remoteCatalogs.at);
    const replacedReading = remoteReading?.scope === scope ? remoteReading : null;
    if (replacedReading) {
      if (notifyReadersOnChange) replacedReading.notifyReadersOnChange = true;
      if (replacedReading.live || !waitForStartup) return replacedReading.promise;
    }
    if (!replacedReading && remoteCatalogs?.scope === scope) {
      const retry = maxAgeMs !== undefined && remoteCatalogs.retryOnDisplay;
      let ttl = REMOTE_CATALOG_TTL_MS;
      if (remoteCatalogs.provisional && waitForStartup) ttl = LOCAL_CATALOG_TTL_MS;
      else if (!remoteCatalogs.provisional && !remoteCatalogs.incomplete) ttl = Math.max(ttl, maxAgeMs ?? 0);
      const needsLiveRead = waitForStartup && !remoteCatalogs.pluginsReadLive;
      if (!force && !retry && !needsLiveRead && now() - remoteCatalogs.at < ttl) return Promise.resolve();
      remoteCatalogs.retryOnDisplay = false;
    }
    const timeout = <T>(work: Promise<T>): Promise<T | null> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        work.catch(() => null),
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), MODEL_GROUP_REMOTE_WAIT_MS); }),
      ]).finally(() => clearTimeout(timer));
    };
    const readPlugins = (agentDeviceId: string, onStatus?: (views: readonly ModelGroupPluginSourceView[]) => void) => {
      if (!live) return ports.remotePluginEngines!(agentDeviceId, onStatus, { background: true });
      return onStatus ? ports.remotePluginEngines!(agentDeviceId, onStatus) : ports.remotePluginEngines!(agentDeviceId);
    };
    const promise: Promise<void> = Promise.resolve().then(async () => {
      const { status, locations } = await ports.locations!();
      if (scope !== ports.scope() || remoteReading?.promise !== promise || remoteReading.invalidated) return;
      const prev = remoteCatalogs?.scope === scope ? remoteCatalogs : null;
      const nextProviders = new Map<string, ProviderView[]>();
      const sourceStatusViews = new Map<string, readonly ProviderView[]>();
      const pluginStatusViews = new Map<string, readonly ModelGroupPluginSourceView[]>();
      const nextPlugins = new Map<string, PluginEngineView[]>();
      const present = new Set<string>();
      let incomplete = status === 'degraded';
      await Promise.all(locations.map(async ({ agentDeviceId, providerIds, favoriteSource }) => {
        present.add(agentDeviceId);
        const isShare = isProviderShareAgentDeviceId(agentDeviceId);
        const shareProviderIds = providerIds?.length
          ? providerIds
          : (favoriteSource?.providerId ? [favoriteSource.providerId] : []);
        const isPluginShare = isShare && shareProviderIds.length > 0 && shareProviderIds.every((id) => pluginEngineKeyFromProviderId(id) !== null);
        const isProviderOnlyShare = isShare && shareProviderIds.length > 0 && shareProviderIds.every((id) => pluginEngineKeyFromProviderId(id) === null);
        let pluginStatus: readonly ModelGroupPluginSourceView[] | undefined;
        const [catalog, plugins] = await Promise.all([
          !isPluginShare && ports.remoteViews ? timeout(ports.remoteViews(agentDeviceId)) : Promise.resolve(null),
          !isProviderOnlyShare && ports.remotePluginEngines
            ? timeout(readPlugins(agentDeviceId, isShare || !live ? undefined : views => { pluginStatus = views; }))
            : Promise.resolve(null),
        ]);
        if ((!isPluginShare && ports.remoteViews && (!catalog || catalog.stale))
          || (!isProviderOnlyShare && ports.remotePluginEngines && plugins === null)) incomplete = true;
        if (catalog && !catalog.stale) {
          sourceStatusViews.set(agentDeviceId, catalog.sourceStatusViews ?? catalog.views);
          nextProviders.set(agentDeviceId, catalog.views);
        } else if (!isPluginShare && prev?.value.has(agentDeviceId)) {
          nextProviders.set(agentDeviceId, prev.value.get(agentDeviceId)!);
        }
        if (plugins !== null) {
          if (pluginStatus) pluginStatusViews.set(agentDeviceId, pluginStatus);
          if (plugins.length > 0) nextPlugins.set(agentDeviceId, [...plugins]);
        } else if (!isProviderOnlyShare && prev?.pluginEngines.has(agentDeviceId)) {
          nextPlugins.set(agentDeviceId, prev.pluginEngines.get(agentDeviceId)!);
        }
      }));
      if (scope !== ports.scope() || remoteReading?.promise !== promise || remoteReading.invalidated) return;
      if (status === 'degraded' && prev) {
        for (const [id, views] of prev.value) {
          if (!isProviderShareAgentDeviceId(id) && !present.has(id)) nextProviders.set(id, views);
        }
        for (const [id, engines] of prev.pluginEngines) {
          if (!isProviderShareAgentDeviceId(id) && !present.has(id)) nextPlugins.set(id, engines);
        }
      }
      const nextValue = orderedRemoteCatalog(nextProviders);
      const nextPluginEngines = orderedRemoteCatalog(nextPlugins);
      const changed = !sameRemoteCatalogEntries(prev?.value, nextValue)
        || !sameRemoteCatalogEntries(prev?.pluginEngines, nextPluginEngines);
      const shouldNotify = remoteReading.notifyReadersOnChange && changed && lastLocal?.scope === scope;
      const provisional = locations.length === 0 && (!prev || prev.provisional);
      remoteCatalogs = {
        scope, at: now(), provisional, incomplete, pluginsReadLive: live,
        retryOnDisplay: !prev && incomplete,
        value: nextValue,
        sourceStatusViews,
        pluginStatusViews,
        pluginEngines: nextPluginEngines,
      };
      publishCatalog(remoteCatalogs.retryOnDisplay);
      if (shouldNotify) {
        remoteReading = null;
        ports.onRemoteCatalogUpdated?.();
      }
    }).catch(() => {
    }).finally(() => {
      if (remoteReading?.promise !== promise) return;
      const { invalidated, notifyReadersOnChange: carryNotify } = remoteReading;
      remoteReading = null;
      if (invalidated && scope === ports.scope()) return readRemoteCatalogs(waitForStartup, undefined, false, carryNotify);
    });
    remoteReading = {
      scope, promise, live, invalidated: false,
      notifyReadersOnChange: notifyReadersOnChange || replacedReading?.notifyReadersOnChange === true,
    };
    return promise;
  }

  async function loadLocalViews(): Promise<ProviderView[]> {
    const scope = ports.scope();
    const deletionVersion = modelGroupCustomProviderDeletionVersion(scope);
    const views = await ports.localViews();
    if (scope !== ports.scope()) throw new Error('MODEL_GROUP_OWNER_CHANGED');
    lastLocal = { scope, deletionVersion, views, pluginEngines: ports.pluginEngines ? ports.pluginEngines() : [] };
    publishCatalog();
    if (ports.warmLocalAccounts) {
      await ports.warmLocalAccounts(views, lastLocal.pluginEngines).catch(() => undefined);
      if (lastLocal?.scope === scope) publishCatalog();
    }
    return views;
  }

  async function readLocalViews(): Promise<ProviderView[]> {
    const views = await loadLocalViews();
    void readRemoteCatalogs();
    return views;
  }

  async function refreshLocalCatalog(): Promise<boolean> {
    while (true) {
      localCatalogInvalidated = false;
      const succeeded = await loadLocalViews().then(() => true, () => false);
      if (!localCatalogInvalidated && (!succeeded || currentLocalCatalog(ports.scope()))) {
        refreshedAt = now();
        localRefreshSucceeded = succeeded;
        return succeeded;
      }
    }
  }

  function currentLocalCatalog(scope: string) {
    return lastLocal?.scope === scope && lastLocal.deletionVersion >= modelGroupCustomProviderDeletionVersion(scope)
      ? lastLocal : null;
  }

  function localProviderView(providerId: string): ProviderView | undefined {
    return lastLocal?.scope === ports.scope() ? lastLocal.views.find((item) => item.id === providerId) : undefined;
  }

  function localProviderViews(): readonly ProviderView[] {
    return lastLocal?.scope === ports.scope() ? lastLocal.views : [];
  }

  function hasUsableRemoteCatalog(scope: string): boolean {
    return remoteCatalogs?.scope === scope
      && (!remoteCatalogs.provisional || remoteCatalogs.value.size > 0 || remoteCatalogs.pluginEngines.size > 0);
  }

  function refreshAutoModelGroupRoutes(options: {
    waitRemote?: boolean;
    preferCachedRemote?: boolean;
    forceRemote?: boolean;
    requireLocalCatalog?: boolean;
    remoteMaxAgeMs?: number;
  } = {}): Promise<void> {
    const refresh = !refreshing && !localCatalogInvalidated && currentLocalCatalog(ports.scope())
      && now() - refreshedAt < LOCAL_CATALOG_TTL_MS
      ? Promise.resolve(localRefreshSucceeded)
      : (refreshing ??= refreshLocalCatalog().finally(() => { refreshing = null; }));
    return refresh.then(succeeded => {
      if (!succeeded && options.requireLocalCatalog) throw new Error('MODEL_GROUP_LOCAL_CATALOG_UNAVAILABLE');
      if (options.waitRemote) {
        if (options.preferCachedRemote && !options.forceRemote && hasUsableRemoteCatalog(ports.scope())) {
          void readRemoteCatalogs(false, options.remoteMaxAgeMs, false, true);
          return;
        }
        return readRemoteCatalogs(true, undefined, options.forceRemote);
      }
      if (succeeded) void readRemoteCatalogs(false, options.remoteMaxAgeMs);
    });
  }

  async function refreshForSourceStatus(current?: ModelGroupSourceIdentity, waitRemote = false): Promise<void> {
    const deviceId = current?.agentDeviceId;
    const catalog = remoteCatalogs;
    const needsStatus = !!deviceId && !isProviderShareAgentDeviceId(deviceId)
      && !!ports.locations && !!(current.agentKind === 'acp' ? ports.remotePluginEngines : ports.remoteViews)
      && (!catalog || catalog.scope !== ports.scope() || now() - catalog.at >= REMOTE_CATALOG_TTL_MS
        || !(current.agentKind === 'acp' ? catalog.pluginStatusViews : catalog.sourceStatusViews).has(deviceId));
    if (!needsStatus) return refreshAutoModelGroupRoutes({ waitRemote });
    const refresh = readRemoteCatalogs(true, undefined, true);
    await refreshAutoModelGroupRoutes();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([refresh, new Promise<void>(resolve => {
      timer = setTimeout(resolve, 2 * MODEL_GROUP_REMOTE_WAIT_MS);
    })]).finally(() => clearTimeout(timer));
  }

  function readSourceStatus(): ModelGroupSourceStatusQuery {
    const scope = ports.scope();
    let access: ModelDisableOverrides = {};
    try {
      access = ports.readSourceDisableOverrides?.() ?? {};
    } catch {
    }
    const local = localRefreshSucceeded && !localCatalogInvalidated ? currentLocalCatalog(scope) : null;
    const remote = remoteCatalogs?.scope === scope && now() - remoteCatalogs.at < REMOTE_CATALOG_TTL_MS
      ? remoteCatalogs : null;
    const deletions = readModelGroupCustomProviderDeletions(scope, local ?? undefined);
    return (source) => {
      if (scope !== ports.scope()) return { kind: 'unknown' };
      const deviceId = source.agentDeviceId;
      const views = deviceId
        ? (remote?.sourceStatusViews.get(deviceId) ?? [])
        : local?.views ?? [];
      return modelGroupSourceStatus(source, views, deviceId ? remote?.pluginStatusViews.get(deviceId) ?? [] : local?.pluginEngines ?? [], access, deletions);
    };
  }

  async function isBoundSourceDisabled(sessionId: string, current: ModelGroupTurnCurrentRoute): Promise<boolean> {
    if (current.remoteHostId || current.readOnlyLocal || !isModelGroupRecoverySource(current.source)) return false;
    const scope = ports.scope();
    const binding = await readModelGroupBindingForDispatch(sessionId);
    if (!binding || modelGroupCandidateBaseKey(binding.pickedKey) !== modelGroupCandidateKey({
      ...current, agentDeviceId: current.agentDeviceId || undefined,
    })) return false;
    await refreshForSourceStatus(current);
    return scope === ports.scope() && readSourceStatus()(current).kind === 'disabled';
  }

  const { sshFilter, sshCodexViews } = createSshModelGroupSupport({
    listSshCodexProviders: ports.listSshCodexProviders
      ? (hostId) => ports.listSshCodexProviders!(hostId)
      : undefined,
    now,
  });

  const resolver = createModelGroupResolver({
    billingUnavailable: id => !!scheduledBillingHold(id),
    config: readModelGroupsConfigForSelected,
    recordDecision: recordModelGroupDecision,
    reportUnavailableRemoteSources: reasons => { pickLog.info('model group found no usable source', { remoteReasons: reasons }); },
    views: readLocalViews,
    pluginEngines: ports.pluginEngines ? () => ports.pluginEngines!() : undefined,
    refreshPluginEngineModels: ports.refreshPluginEngineModels,
    remoteInvocable: ports.remoteInvocable ? (providerId, model) => ports.remoteInvocable!(providerId, model) : undefined,
    agents: () => ports.localAgents(),
    harnessInstalled: (agent, agentDeviceId) => ports.harnessInstalled(agent, agentDeviceId),
    quotaWindows: (options) => ports.quotaWindows(options),
    poolQuota: ports.poolQuota ? (source, nowMs, quota) => ports.poolQuota!(source, nowMs, quota) : undefined,
    localCandidateAvailable: ports.localCandidateAvailable ? (view, agent, model) => ports.localCandidateAvailable!(view, agent, model) : undefined,
    localAccount: ports.localAccount ? (providerId, accountId, model, agent) => ports.localAccount!(providerId, accountId, model, agent) : undefined,
    localSubscriptionQuota: (view, accountId, now, quota, model) => ports.localSubscriptionQuota(view, accountId, now, quota, model),
    localPluginEngineAvailable: ports.localPluginEngineAvailable
      ? (providerId, model, accountId, options) => ports.localPluginEngineAvailable!(providerId, model, accountId, options)
      : undefined,
    innerQuota: ports.innerQuota ? (source) => ports.innerQuota!(source) : undefined,
    usageProfile: ports.usageProfile ? (options) => ports.usageProfile!(options) : undefined,
    runningSourceCounts: () => {
      const counts = new Map<string, number>();
      for (const session of ports.runningSessions()) {
        const providerId = hasSessionProvider(session.id) ? getSessionProvider(session.id) : session.providerId;
        if (!providerId) continue;
        const key = autoUsageSourceKey(session.agentDeviceId, providerId);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      return counts;
    },
    onCommitPick: ports.onCommitPick ? (candidate) => ports.onCommitPick!(candidate) : undefined,
    locations: ports.locations ? () => ports.locations!() : undefined,
    remoteViews: ports.remoteViews ? (agentDeviceId) => ports.remoteViews!(agentDeviceId) : undefined,
    remotePluginEngines: ports.remotePluginEngines ? (agentDeviceId) => ports.remotePluginEngines!(agentDeviceId) : undefined,
    providerUseFor,
    scope: () => ports.scope(),
    now,
    pricing: ports.pricing ? () => ports.pricing!() : undefined,
    sshFilter,
    sshCodexViews,
    augmentFailoverRoute,
  });

  const switchOfferDeps = {
    readBinding: readModelGroupSessionBinding,
    readSession: (sessionId: string) => ports.readSession(sessionId),
    isShared: (sessionId: string) => ports.isShared(sessionId),
    hasGoal: (sessionId: string) => ports.hasGoal(sessionId),
    config: readModelGroupsConfigForSelected,
    augmentFailoverRoute,
    providerUseFor,
    candidateFacts: (
      route: Parameters<typeof resolver.candidateFacts>[0],
      context?: ModelGroupResolveRequest['context'],
      options?: Parameters<typeof resolver.candidateFacts>[2],
    ) => resolver.candidateFacts(route, context, { ...options, freshQuota: options?.freshQuota ?? true }),
    ...(ports.taskAccount ? { readTaskAccount: ports.taskAccount } : {}),
    ...(ports.readProviderGroupBinding ? { readProviderGroupBinding: ports.readProviderGroupBinding } : {}),
    ...(ports.localDeviceId ? { localDeviceId: ports.localDeviceId } : {}),
    ...(ports.readExhaustedProviderGroup ? { readExhaustedProviderGroup: ports.readExhaustedProviderGroup } : {}),
    now,
  };

  async function readModelGroupRecoveryOffer(sessionId: string, recovery?: ModelGroupRecoveryRequest, hint?: ModelGroupSwitchOfferHint) {
    await refreshAutoModelGroupRoutes({ waitRemote: true });
    return computeModelGroupSwitchOffer(switchOfferDeps, sessionId, recovery, hint);
  }

  const alignment = (
    pendingTarget: Parameters<typeof createModelGroupAlignmentRuntime>[0]['pendingTarget'],
    profileHeld: () => boolean,
  ) =>
    createModelGroupAlignmentRuntime({
      scope: () => ports.scope(),
      profileHeld,
      now,
      refresh: () => refreshAutoModelGroupRoutes({ requireLocalCatalog: true }),
      candidateFacts: (route, options) => resolver.candidateFacts(route, undefined, options),
      providerUseFor,
      running: () => new Set(ports.runningSessions().map(session => session.id)),
      taskAccount: (sessionId, providerId) => ports.taskAccount?.(sessionId, providerId),
      pendingTarget,
    });

  async function evaluateTurnRouting(
    sessionId: string,
    current: ModelGroupTurnCurrentRoute,
    turn: ModelGroupTurnContext = {},
  ): Promise<ModelGroupTurnDecision> {
    const ownerScope = ports.scope();
    let waitedForRemote = false;
    let sourceStatus: ModelGroupSourceStatusQuery | undefined;
    const runEvaluate = (forceWaitRemote = false) => evaluateModelGroupBeforeSend(
      {
        readBinding: readModelGroupBindingForDispatch,
        clearAlignment: (sessionId, expected) => { clearModelGroupAlignments(expected.routeId, expected.id, sessionId); },
        ...(ports.taskAccount ? { readTaskAccount: ports.taskAccount } : {}),
        config: async (boundSource) => {
          const scope = ports.scope();
          waitedForRemote = forceWaitRemote || Boolean(
            ports.locations && (ports.remoteViews || ports.remotePluginEngines)
            && (!remoteCatalogs || remoteCatalogs.scope !== scope || remoteCatalogs.provisional || !Number.isFinite(remoteCatalogs.at)),
          );
          await refreshForSourceStatus(boundSource, waitedForRemote);
          if (ownerScope !== ports.scope()) throw new Error('MODEL_GROUP_OWNER_CHANGED');
          sourceStatus = readSourceStatus();
          return readModelGroupsConfigForSelected();
        },
        sourceStatus: source => sourceStatus?.(source) ?? { kind: 'unknown' },
        augmentFailoverRoute,
        providerUseFor,
        candidateFacts: (route, context, options) => resolver.candidateFacts(route, context, options),
        pickWithRouteState: (input) => resolver.pickWithRouteState(input),
        now,
      },
      sessionId,
      current,
      turn,
    );
    const first = await runEvaluate();
    if (ownerScope !== ports.scope()) throw new Error('MODEL_GROUP_OWNER_CHANGED');
    if (first.action === 'keep' && (first.reason === 'route-missing' || first.reason === 'no-alternative') && !waitedForRemote) {
      const refreshed = await runEvaluate(true);
      if (ownerScope !== ports.scope()) throw new Error('MODEL_GROUP_OWNER_CHANGED');
      return refreshed;
    }
    return first;
  }

  async function resolveBoundScheduleModelGroup(
    request: BoundScheduleModelGroupRequest,
    readPermanentBinding: BoundScheduleModelGroupPorts['readPermanentBinding'],
  ): Promise<BoundScheduleModelGroupResolution> {
    const ownerScope = ports.scope();
    if (request.retry) recordModelGroupStartFailure(ownerScope, request.retry.failed, request.retry);
    let waitedForRemote = false;
    let sourceStatus: ModelGroupSourceStatusQuery | undefined;
    const runResolve = (forceWaitRemote = false) => resolveBoundScheduleModelGroupCore(
      {
        readPermanentBinding,
        ...(ports.taskAccount ? { readTaskAccount: ports.taskAccount } : {}),
        config: async () => {
          const scope = ports.scope();
          waitedForRemote = forceWaitRemote || Boolean(
            ports.locations && (ports.remoteViews || ports.remotePluginEngines)
            && (!remoteCatalogs || remoteCatalogs.scope !== scope || remoteCatalogs.provisional || !Number.isFinite(remoteCatalogs.at)),
          );
          const agentKind = request.target.agentKind === 'claude-code' ? 'cc' : request.target.agentKind;
          const source: ModelGroupSourceIdentity | undefined = (agentKind === 'cc' || agentKind === 'codex' || agentKind === 'pi' || agentKind === 'acp')
            && request.target.providerId && request.target.model
            ? { ...request.target, agentKind, providerId: request.target.providerId, model: request.target.model }
            : undefined;
          await refreshForSourceStatus(source, waitedForRemote);
          if (ownerScope !== ports.scope()) throw new Error('MODEL_GROUP_OWNER_CHANGED');
          sourceStatus = readSourceStatus();
          return readModelGroupsConfigForSelected();
        },
        sourceStatus: source => sourceStatus?.(source) ?? { kind: 'unknown' },
        augmentFailoverRoute,
        providerUseFor,
        candidateFacts: (route, context, options) => resolver.candidateFacts(route, context, options),
        resolve: (resolveRequest, limits) => resolver.resolve(resolveRequest, limits),
        now,
      },
      request,
    );
    const first = await runResolve();
    if (ownerScope !== ports.scope()) throw new Error('MODEL_GROUP_OWNER_CHANGED');
    if ((first.kind === 'missing' || first.kind === 'unavailable') && !waitedForRemote) {
      const refreshed = await runResolve(true);
      if (ownerScope !== ports.scope()) throw new Error('MODEL_GROUP_OWNER_CHANGED');
      return refreshed;
    }
    return first;
  }

  async function pickModelGroupRoute(
    groupId: string,
    options: ModelGroupResolveLimits & { dryRun: boolean; sshHostId?: string; location?: { agentDeviceId: string | null }; context?: ModelGroupResolveRequest['context'] },
  ) {
    let result: Awaited<ReturnType<typeof resolver.resolve>>;
    try {
      result = await resolveModelGroupWithRemoteRecheck({ resolver, refreshAutoModelGroupRoutes }, {
        selection: { type: 'route', id: groupId },
        dryRun: options.dryRun,
        ...(options.sshHostId ? { sshHostId: options.sshHostId } : {}),
        ...(options.location ? { location: options.location } : {}),
        ...(options.context ? { context: options.context } : {}),
      }, { readOnlyLocal: options.readOnlyLocal, acceptLocalModel: options.acceptLocalModel });
    } catch (error) {
      pickLog.warn('model group pick failed; keeping the saved model', { error: error instanceof Error ? error.message : String(error) });
      return null;
    }
    if (result.outcome !== 'routed') return null;
    const { decisionId } = result;
    return {
      route: result.route,
      result,
      commit: () => { if (decisionId) resolver.commit(decisionId); },
    };
  }

  async function autoModelPriorities(): Promise<Record<string, number> | undefined> {
    const scope = ports.scope();
    const cached = await ports.usageProfile?.();
    const profile = cached ?? await ports.usageProfile?.({ dryRun: true });
    const map = profile?.modelPriorities;
    return scope === ports.scope() && map && Object.keys(map).length > 0 ? map : undefined;
  }

  function dispose(): void {
    remoteCatalogs = null;
    remoteReading = null;
    lastLocal = null;
    publishedCatalog = null;
    refreshing = null;
    refreshedAt = 0;
    localRefreshSucceeded = false;
    localCatalogInvalidated = false;
    resolver.dispose();
    ports.onDispose?.();
  }

  return {
    resolver,
    alignment,
    localProviderView,
    isBoundSourceDisabled,
    localProviderViews,
    autoModelPriorities,
    refreshLocalPluginEngines,
    refreshLocalAccounts,
    invalidateLocalCatalog,
    invalidateRemoteCatalogs,
    needsRemoteCatalogRecovery,
    refreshAutoModelGroupRoutes,
    readModelGroupRecoveryOffer,
    evaluateTurnRouting,
    resolveBoundScheduleModelGroup,
    pickModelGroupRoute,
    dispose,
  };
}

export type ModelGroupRuntime = ReturnType<typeof createModelGroupRuntime>;
