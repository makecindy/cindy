import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import { isSessionActivityRunning } from '@cindy/maker-shared/session-activity';
import type { AgentKind, ProviderView } from '@cindy/model-providers';
import { routableHarnessUsage } from '@cindy/plugin-protocol';
import type { ModelGroupAgentKind, ModelGroupTraceQuota } from '../../shared/modelGroups.js';
import { isRoutingQuotaPlan } from '../../shared/providerQuotaSource.js';
import { providerGroupBindingMatchesLocation, withLocalProviderGroupAccounts } from '../../shared/providerGroup.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineKeyFromProviderId,
  type PluginEngineView,
} from '../../shared/pluginEngines.js';
import { isSubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { getAgentIslandService } from '../agent-island/service.js';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { getPluginModelPickerAgents, isPluginRouteHarnessInstalled } from '../cindy-brain/ghostModelPicker.js';
import { getSelfDeviceId, remoteBackgroundInvoke } from '../device-link/index.js';
import { findReceivedShare, onReceivedShareCatalogChanged, onProviderShareReceivedChanged } from '../device-link/providerShareGuest.js';
import { remoteModelAccess } from '../device-link/remoteModelAccess.js';
import { isSessionSharedTaskActive } from '../device-link/sharedTaskDispatch.js';
import { getGoalController } from '../goal-host/index.js';
import { t } from '../i18n.desktop.js';
import { getSessionRowSnapshot } from '../localDb/sessionDispatchSnapshot.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { isRemoteProviderInvocationAllowed } from '../maker-host/remote-provider-access-store.js';
import * as pluginEnginesIpc from '../maker-ipc/pluginEnginesIpc.js';
import { readWorkerAgentLocations } from '../maker-ipc/workerAgentLocations.js';
import { pluginEngineUsageWindows, subscriptionAccountUsageWindows } from '../menubar/collect.js';
import { isDisplayOnlyQuota, type MenubarSubscriptionInput, type MenubarWindowInput, type QuotaRoutingPoolAccount } from '../menubar/snapshot.js';
import { readProviderGroupBinding } from '../provider-group/bindings.desktop.js';
import { activePoolCooldowns } from '../provider-group/cooling.js';
import { isOpenAiGroupAccountUnavailable } from '../provider-group/localOpenAiAccounts.js';
import { getProviderGroupRemoteGroups, getProviderGroupRouter } from '../provider-group/runtime.js';
import { fiveHourTightFor } from '../provider-group/scheduler.js';
import { PROVIDER_GROUP_ADOPT_TIMEOUT_MS, withTimeout } from '../provider-group/sessionGroupCore.js';
import { onProviderGroupChanged, readProviderGroup } from '../provider-group/store.js';
import { FIVE_HOURS_MS, quotaWindowsScheduleState, scheduleAfterReserve } from '../provider-group/usage.js';
import { combineReserve, reservedWindow, type AccountReserveSetting, type QuotaReserve } from '../../shared/accountReserve.js';
import { registerMenubarRouteCatalogRefresh } from '../menubar/routeConfig.js';
import { getQuotaOverviewService, type QuotaOverviewBuild } from '../quota-overview/service.js';
import { readDeviceProviderCatalog } from '../remote-agent/controller/deviceCatalog.js';
import { readRemotePluginEngines } from '../remote-agent/controller/deviceCatalog.desktop.js';
import {
  listPluginEnginePoolSources,
  onPluginEngineAccountsChanged,
  probeLocalPluginEngineCandidateAvailable,
  readSessionBoundPluginEngineAccount,
  warmPluginEnginePoolAccounts,
} from '../plugin-engine-accounts/runtime.js';
import {
  isSubscriptionPoolAccountCooling,
  listSubscriptionPoolSources,
  readCachedSubscriptionPoolUsage,
  readSubscriptionPoolAccountCoolingScopes,
  readSessionBoundSubscriptionAccount,
  readSubscriptionAccountCreditsAvailable,
  onSubscriptionAccountsChanged,
  readSubscriptionPool,
  readSubscriptionPoolScheduling,
} from '../subscription-accounts/runtime.js';
import { resolveSubscriptionPoolProvider } from '../subscription-accounts/placement.js';
import { getGatewayModelPricing } from '../usage/modelPricing.js';
import { getReferenceModelPricing } from '../usage/referenceModelPricing.js';
import { createAutoUsageProfileStore, readLocalAutoUsageSamples } from './autoUsageProfile.js';
import { localAccountAvailability } from './localAccountAvailabilityCore.js';
import { innerAfterReserve, type ModelGroupInnerQuota } from './pick.js';
import {
  filterAcpQuotaWindowsForModel,
  modelGroupQuotaKey,
  MODEL_GROUP_REMOTE_WAIT_MS,
  scopedWindowApplies,
  type ModelGroupLocalAccountFact,
  type ModelGroupLocalSubscriptionQuota,
  type ModelGroupPoolQuotaFact,
  type ModelGroupQuotaWindow,
} from './resolver.js';
import { createModelGroupRuntime, type ModelGroupRunningSession } from './runtimeCore.js';
import { clearRouteScopeFailures } from './sourceCooldown.js';
import type { SourceCatalogAccount } from './sourceRoutes.js';

const QUOTA_LEASE_MS = 5 * 60_000;
const QUOTA_WAIT_MS = MODEL_GROUP_REMOTE_WAIT_MS;
const QUOTA_COLD_WAIT_MS = 400;
const QUOTA_STALE_OK_MS = 5 * 60_000;
const QUOTA_REMOTE_SWITCH_MAX_AGE_MS = 60_000;
const QUOTA_LOCAL_SWITCH_MAX_AGE_MS = 5_000;
const INNER_GROUP_TTL_MS = 60_000;
const innerGroups = new Map<string, { at: number; value: Promise<ModelGroupInnerQuota | null> }>();
const buildByQuotaMap = new WeakMap<ReadonlyMap<string, readonly ModelGroupQuotaWindow[]>, QuotaOverviewBuild | null>();

function clearInnerGroupCache(providerId?: string): void {
  if (!providerId) {
    innerGroups.clear();
    return;
  }
  const needle = `\u0000${providerId}\u0000`;
  for (const key of innerGroups.keys()) {
    if (key.includes(needle)) innerGroups.delete(key);
  }
}

const autoUsageProfileStore = createAutoUsageProfileStore({
  scope: () => activeOwnerScopeKey(),
  readSamples: (sinceMs, nowMs) => readLocalAutoUsageSamples(sinceMs, nowMs),
});

export function toModelGroupWindows(windows: readonly MenubarWindowInput[], source?: Pick<MenubarSubscriptionInput, 'family' | 'routingAgent'>): ModelGroupQuotaWindow[] {
  return windows.map((window) => {
    const label = window.displayLabel ?? window.label ?? null;
    const windowMs = window.windowMinutes > 0
      ? window.windowMinutes * 60_000
      : window.kind === 'session'
        ? FIVE_HOURS_MS
        : 0;
    return {
      usedPercent: window.usedPercent,
      resetAtMs: window.resetsAtMs,
      windowMs,
      ...(source && isRoutingQuotaPlan(source.family) ? { plan: source.family, agent: source.routingAgent } : {}),
      ...(label ? { label } : {}),
      ...(window.models !== undefined ? { models: window.models } : {}),
      ...(window.kind === 'scoped' ? { scopedTo: window.label ?? null } : {}),
    };
  });
}

function filterPoolWindowsForModel(
  windows: readonly ModelGroupQuotaWindow[],
  source: { providerId: string; sourceName?: string; model: string; modelName: string; agentKind: ModelGroupAgentKind },
  now: number,
): ModelGroupTraceQuota[] {
  if (source.agentKind === 'acp' && !pluginEngineHostProviderIdFromProviderId(source.providerId)) {
    return filterAcpQuotaWindowsForModel(windows, source, now);
  }
  return windows
    .filter((window) => !window.scopedTo || scopedWindowApplies(window.scopedTo, source.model, source.modelName))
    .map(({ usedPercent, resetAtMs, windowMs }) => ({ usedPercent, resetAtMs, windowMs }));
}

function subscriptionKindOf(view: ProviderView | undefined, providerId: string): 'anthropic' | 'openai' {
  return (view?.subscriptionAccountPool ?? view?.subscriptionPool ?? providerId) === 'openai' ? 'openai' : 'anthropic';
}

function accountReserveOfSource(reserve: QuotaReserve | undefined): AccountReserveSetting {
  return reserve ? { reservePercent: reserve.percent, ...(reserve.untilReset ? { reserveUntilReset: true as const } : {}) } : {};
}

function evaluatePoolQuota(
  accounts: readonly QuotaRoutingPoolAccount[],
  source: { agentDeviceId?: string; providerId: string; sourceName?: string; model: string; modelName: string; agentKind: ModelGroupAgentKind; reservePercent?: number },
  now: number,
  statusFromSnapshot = false,
): ModelGroupPoolQuotaFact {
  const usable = accounts.filter((account) => !account.paused && (account.status === 'ready' || account.status === 'limited'));
  if (usable.length === 0) return { available: false, windows: null };
  const isStandaloneAcp = source.agentKind === 'acp' && !pluginEngineHostProviderIdFromProviderId(source.providerId);
  const normalizedModel = isStandaloneAcp ? source.model : source.model.replace(/^chatgpt\//, '');
  const evaluated = usable.map((account) => {
    const applicable = filterPoolWindowsForModel(toModelGroupWindows(account.windows), source, now);
    const state = applicable.length > 0 ? quotaWindowsScheduleState(applicable, now) : null;
    const coolingUntil = Math.max(0, ...activePoolCooldowns(account.coolingScopes, normalizedModel, now).map(item => item.retryAt));
    const hasAccountLimitDetails = (isStandaloneAcp && account.coolingScopes?.[''] !== undefined)
      || account.windows.some(window => window.models === undefined && window.usedPercent >= 100
        && (isStandaloneAcp || window.kind !== 'scoped'));
    const statusLimited = account.status === 'limited' && !(statusFromSnapshot && hasAccountLimitDetails);
    const limited = statusLimited || coolingUntil > now || state?.limited === true;
    const resets = [
      coolingUntil > now ? coolingUntil : null,
      state?.limited ? state.resetAtMs : null,
    ].filter((value): value is number => value !== null);
    const unknownReset = (statusFromSnapshot && statusLimited) || (state?.limited && state.resetAtMs === null);
    const limitedUntilMs = limited && !unknownReset && resets.length > 0 ? Math.max(...resets) : null;
    const reserve = combineReserve(account, 0);
    const held = !account.payAsYouGo && reservedWindow(applicable, reserve, now) !== null;
    const rank = account.payAsYouGo ? state : scheduleAfterReserve(applicable, reserve, now) ?? state;
    return { account, applicable, state, reserve, held, rank, limited, limitedUntilMs };
  });
  const accountsWithModelQuota = isStandaloneAcp && source.model !== PLUGIN_ENGINE_DEFAULT_MODEL
    && isProviderShareAgentDeviceId(source.agentDeviceId)
    ? evaluated.filter((item) => item.applicable.length > 0) : [];
  const routingAccounts = accountsWithModelQuota.length > 0 ? accountsWithModelQuota : evaluated;
  const reservePercent = source.reservePercent ?? 0;
  const ready = routingAccounts.filter((item) => !item.limited && !item.held && (item.account.payAsYouGo || reservePercent <= 0
    || item.state?.minWindowLeft == null || item.state.minWindowLeft > reservePercent));
  if (ready.length === 0) {
    const held = routingAccounts.find((item) => !item.limited && item.held);
    if (held) return { available: true, windows: held.applicable,
      inner: { limited: false, urgency: null, fiveHourTight: false, headroom: 0, reserveHeld: true } };
    const soonest = routingAccounts.reduce((best, item) =>
      (item.limitedUntilMs ?? Number.POSITIVE_INFINITY) < (best.limitedUntilMs ?? Number.POSITIVE_INFINITY) ? item : best);
    return {
      available: true,
      windows: soonest.applicable.length > 0 ? soonest.applicable : null,
      inner: {
        limited: true,
        limitedUntilMs: soonest.limitedUntilMs,
        urgency: null,
        fiveHourTight: false,
        headroom: 0,
      },
    };
  }
  const preferred = ready.some((item) => !item.account.payAsYouGo)
    ? ready.filter((item) => !item.account.payAsYouGo)
    : ready;
  if (preferred.every((item) => item.account.payAsYouGo === true)) {
    return { available: true, windows: null, payAsYouGo: true };
  }
  const nonTight = preferred.filter((item) => !item.state?.fiveHourTight);
  const band = nonTight.length > 0 ? nonTight : preferred;
  const withWindows = band.filter((item) => item.applicable.length > 0);
  if (withWindows.length === 0) {
    return {
      available: true,
      windows: null,
      inner: { limited: false, urgency: null, fiveHourTight: false, headroom: null },
      readyAccounts: band.length,
    };
  }
  const best = withWindows.reduce((top, item) => {
    const topUrgency = top.rank?.urgency;
    const curUrgency = item.rank?.urgency;
    if (curUrgency !== null && curUrgency !== undefined && (topUrgency === null || topUrgency === undefined || curUrgency > topUrgency)) {
      return item;
    }
    if ((curUrgency ?? null) === (topUrgency ?? null)) {
      const topHeadroom = top.rank?.headroom ?? -1;
      const curHeadroom = item.rank?.headroom ?? -1;
      if (curHeadroom > topHeadroom) return item;
    }
    return top;
  });
  const inner = innerAfterReserve(best.applicable, best.reserve, now);
  return { available: true, windows: best.applicable, readyAccounts: band.length, ...(inner ? { inner } : {}) };
}

function readPoolQuota(
  source: {
    agentDeviceId?: string;
    providerId: string;
    sourceName?: string;
    model: string;
    modelName: string;
    agentKind: ModelGroupAgentKind;
    reservePercent?: number;
  },
  now: number,
  quota?: ReadonlyMap<string, readonly ModelGroupQuotaWindow[]>,
): ModelGroupPoolQuotaFact | null {
  const hostProviderId = !source.agentDeviceId ? pluginEngineHostProviderIdFromProviderId(source.providerId) : null;
  const effectiveProviderId = hostProviderId ?? source.providerId;
  const build = (quota ? buildByQuotaMap.get(quota) : undefined) ?? getQuotaOverviewService().latest();
  const matchedPool = build?.routing?.pools.find(
    (pool) => (pool.deviceId ?? undefined) === source.agentDeviceId && pool.providerId === effectiveProviderId,
  );

  if (source.agentDeviceId) {
    if (matchedPool) {
      if (isProviderShareAgentDeviceId(source.agentDeviceId) && source.agentKind === 'acp') {
        if (source.model === PLUGIN_ENGINE_DEFAULT_MODEL || !matchedPool.accounts.some(account =>
          account.windows.some(window => window.models?.includes(source.model)))) return null;
        return evaluatePoolQuota(matchedPool.accounts.filter(account =>
          account.routingModelIds?.includes(source.model)), source, now, true);
      }
      const fact = evaluatePoolQuota(matchedPool.accounts, source, now, true);
      const credits = matchedPool.accounts.length === 1 ? matchedPool.accounts[0]?.codexCredits : undefined;
      return fact.windows?.length && (credits?.unlimited || (credits?.remaining ?? 0) > 0)
        ? { ...fact, credits: true } : fact;
    }
    if (build && !build.routing) {
      const pooledInputs = (build.input.sources ?? []).filter(
        (item): item is MenubarSubscriptionInput =>
          item.kind === 'subscription'
          && item.pooled === true
          && item.device?.id === source.agentDeviceId
          && item.lastSeenAtMs == null
          && item.providerId === effectiveProviderId,
      );
      if (pooledInputs.length >= 2) {
        const accounts: QuotaRoutingPoolAccount[] = pooledInputs.map((item) => ({
          id: item.id,
          paused: false,
          status: 'ready',
          windows: item.windowsTruncated ? [] : item.windows,
        }));
        return evaluatePoolQuota(accounts, source, now);
      }
    }
    return null;
  }

  if (source.agentKind === 'acp' && !hostProviderId) {
    const live = listPluginEnginePoolSources?.(source.providerId, source.model) ?? null;
    if (live !== null) {
      if (live.length === 0) return { available: false, windows: null };
      const prevById = new Map((matchedPool?.accounts ?? []).map((account) => [account.id, account]));
      const accounts: QuotaRoutingPoolAccount[] = live.map((item) => {
        const prev = prevById.get(item.id);
        const structurallyUsable = item.admissible ?? item.usable;
        const liveWindows = structurallyUsable && item.usage
          ? pluginEngineUsageWindows(routableHarnessUsage(item.usage), now)
          : [];
        const windows = liveWindows.length > 0 ? liveWindows : (structurallyUsable ? (prev?.windows ?? []) : []);
        const coolingScopes = structurallyUsable ? (item.coolingScopes ?? prev?.coolingScopes) : undefined;
        return {
          id: item.id,
          paused: item.paused,
          status: !structurallyUsable
            ? 'unavailable'
            : !item.usable && item.admissible === true
              ? 'limited'
              : 'ready',
          windows,
          ...accountReserveOfSource(item.reserve),
          ...(coolingScopes ? { coolingScopes } : {}),
        };
      });
      return evaluatePoolQuota(accounts, source, now);
    }
    return matchedPool ? evaluatePoolQuota(matchedPool.accounts, source, now, true) : null;
  }

  const view = desktopModelGroupRuntime.localProviderView(effectiveProviderId);
  const isLocalSubPool = isSubscriptionProvider(effectiveProviderId) || !!view?.subscriptionPool || !!view?.subscriptionAccountPool;
  if (!isLocalSubPool) return null;
  const kind = subscriptionKindOf(view, effectiveProviderId);
  const agent = source.agentKind === 'cc' ? 'claude-code' as const : source.agentKind === 'acp' ? 'codex' as const : source.agentKind;
  const live = listSubscriptionPoolSources(effectiveProviderId);
  const apiBlocked = (apiConnectionId?: string) =>
    Boolean(apiConnectionId && isOpenAiGroupAccountUnavailable(apiConnectionId, agent));
  if (live !== null) {
    if (live.length === 0) return { available: false, windows: null };
    const prevById = new Map((matchedPool?.accounts ?? []).map((account) => [account.id, account]));
    const normalized = source.model.replace(/^chatgpt\//, '');
    const accounts: QuotaRoutingPoolAccount[] = live.map((item) => {
      const prev = prevById.get(item.id);
      const modelOk = !item.supportedModelIds || item.supportedModelIds.has(normalized);
      const structurallyUsable = item.usable && modelOk && !apiBlocked(item.apiConnectionId);
      const cooling = structurallyUsable && isSubscriptionPoolAccountCooling(effectiveProviderId, item.id, source.model);
      const liveCoolingScopes = cooling
        ? (readSubscriptionPoolAccountCoolingScopes?.(effectiveProviderId, item.id, now) ?? prev?.coolingScopes)
        : undefined;
      const liveWindows = structurallyUsable && !item.apiConnectionId
        ? subscriptionAccountUsageWindows(kind, readCachedSubscriptionPoolUsage?.(effectiveProviderId, item.id), now)
        : [];
      const windows = liveWindows.length > 0
        ? liveWindows
        : (structurallyUsable && !item.apiConnectionId ? (prev?.windows ?? []) : []);
      return {
        id: item.id,
        paused: item.paused,
        status: !structurallyUsable ? 'unavailable' : cooling ? 'limited' : 'ready',
        windows,
        ...accountReserveOfSource(item.reserve),
        ...(liveCoolingScopes ? { coolingScopes: liveCoolingScopes } : {}),
        ...(item.apiConnectionId ? { payAsYouGo: true } : {}),
      };
    });
    return evaluatePoolQuota(accounts, source, now);
  }
  return matchedPool ? evaluatePoolQuota(matchedPool.accounts, source, now, true) : null;
}

export function readSharedRouteQuota(shareId: string, providerId: string) {
  const share = findReceivedShare(shareId);
  return share?.status === 'active' && share.hostOnline && share.hostCapable && share.providerId === providerId
    ? getQuotaOverviewService().cachedSharedQuota(shareId) : null;
}

async function quotaWindows(options?: {
  cached?: boolean;
  dryRun?: boolean;
  passive?: boolean;
  freshQuota?: boolean;
  hasRemote?: boolean;
}) {
  const overview = getQuotaOverviewService();
  if (!options?.passive) overview.lease(QUOTA_LEASE_MS);
  const existing = overview.latest();
  const age = existing ? Date.now() - existing.builtAtMs : Number.POSITIVE_INFINITY;
  const wantsFresh = options?.dryRun === true || options?.freshQuota === true;
  const maxRemoteAgeMs = wantsFresh && options?.hasRemote ? QUOTA_REMOTE_SWITCH_MAX_AGE_MS : undefined;
  const maxBuildAgeMs = wantsFresh ? QUOTA_LOCAL_SWITCH_MAX_AGE_MS : undefined;
  const remoteStale = maxRemoteAgeMs !== undefined && overview.isRemoteStale?.(maxRemoteAgeMs) === true;
  let build = existing;
  if (options?.passive) {
  } else if (options?.cached) {
    if (!existing || existing.stale || age >= QUOTA_STALE_OK_MS) void overview.fresh(0);
  } else if (existing && !existing.stale && age < (maxBuildAgeMs ?? QUOTA_STALE_OK_MS) && !options?.dryRun && !remoteStale) {
    void overview.fresh(0);
  } else {
    const freshOptions = maxRemoteAgeMs !== undefined || maxBuildAgeMs !== undefined
      ? {
          ...(maxRemoteAgeMs !== undefined ? { maxRemoteAgeMs } : {}),
          ...(maxBuildAgeMs !== undefined ? { maxBuildAgeMs } : {}),
        }
      : undefined;
    build = await overview.fresh(
      wantsFresh ? QUOTA_WAIT_MS : QUOTA_COLD_WAIT_MS,
      freshOptions,
    );
  }
  const byProvider = new Map<string, ModelGroupQuotaWindow[]>();
  const sources = build?.routing?.subscriptions ?? build?.input.sources ?? [];
  for (const source of sources) {
    if (source.kind !== 'subscription' || isDisplayOnlyQuota(source.family) || (source.device && source.lastSeenAtMs != null)) continue;
    const windows = source.windowsTruncated ? [] : toModelGroupWindows(source.windows, source);
    const location = source.shared ? source.id : source.device?.id;
    if (!location && source.pooled) {
      const prefix = `${source.providerId}:account:`;
      const accountId = source.id === source.providerId
        ? 'default'
        : source.id.startsWith(prefix)
          ? source.id.slice(prefix.length)
          : null;
      if (accountId) {
        const accountKey = modelGroupQuotaKey(undefined, source.providerId, accountId);
        if (windows.length > 0 || !byProvider.has(accountKey)) byProvider.set(accountKey, windows);
      }
      if (!byProvider.has(modelGroupQuotaKey(undefined, source.providerId))) {
        byProvider.set(modelGroupQuotaKey(undefined, source.providerId), windows);
      }
      continue;
    }
    const key = modelGroupQuotaKey(location, source.providerId);
    if (source.routingAgent) {
      if (windows.length > 0) byProvider.set(key, [...(byProvider.get(key) ?? []), ...windows]);
    } else if (windows.length > 0 || !byProvider.has(key)) byProvider.set(key, windows);
  }
  for (const pool of build?.routing?.pools ?? []) {
    if (pool.deviceId) continue;
    for (const account of pool.accounts) {
      if (account.paused || (account.status !== 'ready' && account.status !== 'limited') || account.payAsYouGo) continue;
      const windows = toModelGroupWindows(account.windows);
      const accountKey = modelGroupQuotaKey(undefined, pool.providerId, account.id);
      if (windows.length > 0 || !byProvider.has(accountKey)) byProvider.set(accountKey, windows);
    }
  }
  const nowMs = Date.now();
  for (const view of desktopModelGroupRuntime.localProviderViews()) {
    if (!isSubscriptionProvider(view.id) && !view.subscriptionPool && !view.subscriptionAccountPool) continue;
    const accounts = listSubscriptionPoolSources(view.id);
    if (!accounts || accounts.length === 0) continue;
    const kind = subscriptionKindOf(view, view.id);
    for (const account of accounts) {
      if (!account.usable || account.apiConnectionId) continue;
      const cached = readCachedSubscriptionPoolUsage?.(view.id, account.id);
      if (!cached) continue;
      const windows = toModelGroupWindows(subscriptionAccountUsageWindows(kind, cached, nowMs));
      if (windows.length > 0) byProvider.set(modelGroupQuotaKey(undefined, view.id, account.id), windows);
    }
  }
  buildByQuotaMap.set(byProvider, build ?? null);
  return byProvider;
}

function runningSessions(): ModelGroupRunningSession[] {
  const activities = getAgentIslandService()?.getSessionActivitySnapshots() ?? [];
  if (activities.length === 0) return [];
  const routes = autoUsageProfileStore.peek()?.sessionRoutes;
  return activities
    .filter(activity => activity.currentTurnActive ?? isSessionActivityRunning(activity))
    .map(({ sessionId }) => ({ id: sessionId, ...routes?.get(sessionId) }));
}

function accountDisplayLabel(label: string, index: number): string {
  return label || t('providerGroup.member.accountFallback').replaceAll('{{index}}', String(index + 1));
}

function readLocalAccounts(
  views: readonly ProviderView[],
  pluginEngines?: readonly PluginEngineView[],
): ReadonlyMap<string, readonly SourceCatalogAccount[]> {
  const map = new Map<string, readonly SourceCatalogAccount[]>();
  for (const view of views) {
    if (!view.connected || view.suspended || view.removed || view.subscriptionPoolAlias) continue;
    if (!isSubscriptionProvider(view.id) && !view.subscriptionPool && !view.subscriptionAccountPool) continue;
    const raw = listSubscriptionPoolSources(view.id);
    if (!raw || raw.length === 0) continue;
    map.set(view.id, raw.map((item, index) => ({
      ...item,
      label: accountDisplayLabel(item.label, index),
    })));
  }
  for (const engine of pluginEngines ?? []) {
    if (engine.suspended || engine.availability.state === 'unavailable' || !engine.accounts?.methods.length) continue;
    const raw = listPluginEnginePoolSources(engine.providerId);
    if (!raw) continue;
    map.set(engine.providerId, raw.map((item, index) => ({
      ...item,
      label: accountDisplayLabel(item.label, index),
    })));
  }
  return map;
}

async function warmLocalAccounts(
  views: readonly ProviderView[],
  pluginEngines?: readonly PluginEngineView[],
): Promise<void> {
  const coldIds = views
    .filter((view) => view.connected && !view.suspended && !view.removed && !view.subscriptionPoolAlias
      && (isSubscriptionProvider(view.id) || !!view.subscriptionPool || !!view.subscriptionAccountPool))
    .filter((view) => {
      const list = listSubscriptionPoolSources(view.id);
      if (!list || list.length < 2) return false;
      return list.some((item) => !item.paused && !item.apiConnectionId && (!item.accountKey || !item.label));
    })
    .map((view) => view.id);
  const coldPluginIds = (pluginEngines ?? [])
    .filter((engine) => !engine.suspended && engine.availability.state !== 'unavailable' && !!engine.accounts?.methods.length)
    .filter((engine) => {
      const list = listPluginEnginePoolSources(engine.providerId);
      if (!list || list.length < 2) return false;
      return list.some((item) => !item.paused && (!item.accountKey || !item.label));
    })
    .map((engine) => engine.providerId);
  if (coldIds.length === 0 && coldPluginIds.length === 0) return;
  const warmOne = (run: () => Promise<unknown>) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const warm = run().then(() => {
      if (settled) desktopModelGroupRuntime.refreshLocalAccounts();
    }, () => undefined);
    return Promise.race([
      warm,
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 1_500); }),
    ]).finally(() => {
      settled = true;
      clearTimeout(timer);
    });
  };
  await Promise.all([
    ...coldIds.map((providerId) => warmOne(() => readSubscriptionPool(providerId))),
    ...coldPluginIds.map((providerId) => warmOne(() => warmPluginEnginePoolAccounts(providerId, { background: true }))),
  ]);
}

function readLocalAccountFact(providerId: string, accountId: string, model: string, agent: AgentKind | 'acp'): ModelGroupLocalAccountFact | null {
  const hostProviderId = pluginEngineHostProviderIdFromProviderId(providerId);
  if (!hostProviderId && pluginEngineKeyFromProviderId(providerId)) {
    const list = listPluginEnginePoolSources(providerId, model);
    if (!list) return null;
    const index = list.findIndex((item) => item.id === accountId);
    if (index < 0) return null;
    const item = list[index];
    const now = Date.now();
    const cooling = item.admissible === true && !item.usable
      && activePoolCooldowns(item.coolingScopes, model, now).length > 0;
    return {
      ...localAccountAvailability({
        usable: item.usable || cooling,
        cooling,
        coolingScopes: item.coolingScopes,
        model,
        now,
      }),
      label: accountDisplayLabel(item.label, index),
      running: item.running,
      ...(item.reserve ? { reserve: item.reserve } : {}),
    };
  }
  const effectiveProviderId = hostProviderId ?? providerId;
  const list = listSubscriptionPoolSources(effectiveProviderId);
  if (!list) return null;
  const index = list.findIndex((item) => item.id === accountId);
  if (index < 0) return null;
  const item = list[index];
  const modelOk = !item.supportedModelIds || item.supportedModelIds.has(model.replace(/^chatgpt\//, ''));
  const now = Date.now();
  const cooling = isSubscriptionPoolAccountCooling(effectiveProviderId, accountId, model);
  return {
    ...localAccountAvailability({
      usable: item.usable && modelOk
        && (!item.apiConnectionId || agent === 'acp' || !isOpenAiGroupAccountUnavailable(item.apiConnectionId, agent)),
      cooling,
      coolingScopes: cooling ? readSubscriptionPoolAccountCoolingScopes(effectiveProviderId, accountId, now) : undefined,
      model: model.replace(/^chatgpt\//, ''),
      now,
    }),
    label: accountDisplayLabel(item.label, index),
    running: item.running,
    payAsYouGo: Boolean(item.apiConnectionId),
    ...(item.reserve ? { reserve: item.reserve } : {}),
    credits: !item.apiConnectionId && readSubscriptionAccountCreditsAvailable(effectiveProviderId, accountId),
    ...(list.length === 1 ? { soleAccount: true } : {}),
  };
}

function readLocalSubscriptionQuota(
  view: ProviderView,
  accountId: string | undefined,
  _now: number,
  quota: ReadonlyMap<string, readonly ModelGroupQuotaWindow[]>,
): ModelGroupLocalSubscriptionQuota {
  const { id: providerId } = view;
  const pool = accountId === undefined ? (listSubscriptionPoolSources(providerId) ?? []) : [];
  if (accountId === undefined && Math.max(pool.length, view.subscriptionAccountKeys?.length ?? 0) > 1) return { credits: false };
  const build = buildByQuotaMap.get(quota);
  const accountSourceId = accountId && accountId !== 'default' ? `${providerId}:account:${accountId}` : providerId;
  const localQuotas = (build?.routing?.subscriptions ?? build?.input.sources ?? []).filter((source): source is MenubarSubscriptionInput => source.kind === 'subscription'
    && source.family === 'codex' && source.providerId === providerId && !source.device && !source.shared);
  const creditsFromQuota = localQuotas.some(source => (accountId === undefined || source.id === accountSourceId)
    && (source.creditsUnlimited || (source.credits ?? 0) > 0));
  const creditsFromPool = pool.some((item) =>
    item.usable && !item.apiConnectionId && readSubscriptionAccountCreditsAvailable(providerId, item.id));
  const soleAccount = accountId === undefined
    && (pool.length === 1 || (!view.subscriptionAccountPool && localQuotas.length === 1));
  return { credits: creditsFromQuota || creditsFromPool, ...(soleAccount ? { soleAccount: true } : {}) };
}

function innerQuota(source: { providerId: string; model: string; agentKind: ModelGroupAgentKind; reservePercent?: number }): Promise<ModelGroupInnerQuota | null> {
  const hostProviderId = pluginEngineHostProviderIdFromProviderId(source.providerId);
  if (source.agentKind === 'acp' && !hostProviderId) return Promise.resolve(null);
  const effectiveProviderId = hostProviderId ?? source.providerId;
  const agent = source.agentKind === 'cc' ? 'claude-code' as const : source.agentKind === 'acp' ? 'codex' as const : source.agentKind;
  const config = readProviderGroup(effectiveProviderId);
  if (config) {
    return (async (): Promise<ModelGroupInnerQuota | null> => {
      const router = getProviderGroupRouter();
      const progress = router.pickProgress?.(effectiveProviderId);
      const prefix = [activeOwnerScopeKey(), effectiveProviderId, source.model, agent, source.reservePercent ?? 0].join('\u0000');
      const key = `${prefix}\u0000${progress?.lastPicked ?? ''}\u0000${progress?.roundPicks ?? 0}\u0000${JSON.stringify([...(progress?.weightCounters ?? [])])}`;
      const cached = innerGroups.get(key);
      if (cached && Date.now() - cached.at < INNER_GROUP_TTL_MS) return cached.value;
      const value = router.pick({ providerId: effectiveProviderId, agentKind: agent, model: source.model, localTask: true, preview: true, reservePercent: source.reservePercent })
        .then((picked): ModelGroupInnerQuota | null => {
          if (picked.kind === 'none') return null;
          if (picked.kind === 'unavailable') return { limited: !picked.full, urgency: null, fiveHourTight: false, headroom: null };
          const facts = picked.facts;
          return {
            providerGroupMemberAvailable: true,
            limited: false,
            urgency: facts?.urgency ?? null,
            fiveHourTight: facts ? fiveHourTightFor(facts) : false,
            headroom: facts?.headroom ?? null,
            ...(facts?.minWindowLeft !== undefined ? { minWindowLeft: facts.minWindowLeft } : {}),
          };
        })
        .catch(() => null);
      const entryRecord = { at: Date.now(), value };
      innerGroups.set(key, entryRecord);
      void value.then((resolved) => {
        if ((!resolved || resolved.limited) && innerGroups.get(key) === entryRecord) {
          innerGroups.delete(key);
        }
      });
      for (const [entry, item] of innerGroups) {
        if (Date.now() - item.at >= INNER_GROUP_TTL_MS || (entry !== key && entry.startsWith(`${prefix}\u0000`))) innerGroups.delete(entry);
      }
      return value;
    })();
  }
  const view = desktopModelGroupRuntime.localProviderView(effectiveProviderId);
  if ((view?.subscriptionAccountKeys?.length ?? 0) < 2 && (listSubscriptionPoolSources(effectiveProviderId)?.length ?? 0) < 2) {
    return Promise.resolve(null);
  }
  return readSubscriptionPoolScheduling(effectiveProviderId, source.model, { agent, excludeCreditsFallback: true, reservePercent: source.reservePercent }).then((summary) => summary && {
    limited: summary.accounts === 0 && !summary.full && !summary.reserveHeld,
    ...(summary.reserveHeld ? { reserveHeld: true as const } : {}),
    urgency: summary.urgency,
    fiveHourTight: summary.fiveHourTight,
    headroom: summary.headroom ?? null,
    ...(summary.minWindowLeft !== undefined ? { minWindowLeft: summary.minWindowLeft } : {}),
  }, () => null);
}

let sshCodexProvidersReader: ((hostId: string) => Promise<ProviderView[]>) | null = null;
let remoteCatalogUpdatedNotifier: (() => void) | null = null;

export function registerDesktopSshCodexProvidersReader(
  reader: ((hostId: string) => Promise<ProviderView[]>) | null,
): void {
  sshCodexProvidersReader = reader;
}

export function registerDesktopModelGroupRemoteCatalogUpdatedNotifier(
  notifier: (() => void) | null,
): void {
  remoteCatalogUpdatedNotifier = notifier;
}

let pluginEnginesSubscribed = false;
function ensurePluginEnginesSubscription(): void {
  if (pluginEnginesSubscribed) return;
  pluginEnginesSubscribed = true;
  pluginEnginesIpc.onPluginEnginesChanged?.(() => {
    desktopModelGroupRuntime.refreshLocalPluginEngines();
  });
  onProviderGroupChanged((providerId) => {
    clearInnerGroupCache(providerId);
    clearRouteScopeFailures(activeOwnerScopeKey(), { providerId });
  });
  onSubscriptionAccountsChanged((provider, resetAccountId, change) => {
    clearInnerGroupCache();
    if (change !== 'usage' && change !== 'load') {
      clearRouteScopeFailures(activeOwnerScopeKey(), {
        agentDeviceId: null,
        providerMatches: (providerId) =>
          providerId === provider || resolveSubscriptionPoolProvider(providerId)?.kind === provider,
        ...(resetAccountId ? { accountId: resetAccountId } : {}),
      });
    }
    desktopModelGroupRuntime.refreshLocalAccounts();
  });
  onPluginEngineAccountsChanged((providerId, change) => {
    if (change !== 'usage' && change !== 'load') {
      clearRouteScopeFailures(activeOwnerScopeKey(), { agentDeviceId: null, providerId });
    }
    desktopModelGroupRuntime.refreshLocalAccounts();
  });
  onProviderShareReceivedChanged((changed) => {
    if (!changed) return;
    clearInnerGroupCache();
    clearRouteScopeFailures(activeOwnerScopeKey());
    desktopModelGroupRuntime.invalidateRemoteCatalogs();
    void desktopModelGroupRuntime.refreshAutoModelGroupRoutes();
  });
  onReceivedShareCatalogChanged(() => {
    clearInnerGroupCache();
    clearRouteScopeFailures(activeOwnerScopeKey());
    desktopModelGroupRuntime.invalidateRemoteCatalogs();
    void desktopModelGroupRuntime.refreshAutoModelGroupRoutes();
  });
}

export function isDesktopRemoteModelSourceAllowed(providerId: string, model?: string): boolean {
  return isRemoteProviderInvocationAllowed(providerId)
    && (model === undefined || remoteModelAccess.allows(providerId, model));
}

export function readDesktopModelGroupTaskAccount(
  sessionId: string,
  providerId: string,
  nativeSessionId?: string | null,
): string | undefined {
  const hostProviderId = pluginEngineHostProviderIdFromProviderId(providerId);
  if (!hostProviderId && pluginEngineKeyFromProviderId(providerId)) {
    return nativeSessionId
      ? readSessionBoundPluginEngineAccount(sessionId, providerId, nativeSessionId)
      : readSessionBoundPluginEngineAccount(sessionId, providerId);
  }
  const effectiveProviderId = hostProviderId ?? providerId;
  return nativeSessionId
    ? readSessionBoundSubscriptionAccount(sessionId, effectiveProviderId, nativeSessionId)
    : readSessionBoundSubscriptionAccount(sessionId, effectiveProviderId);
}

export const desktopModelGroupRuntime = createModelGroupRuntime({
  readSourceDisableOverrides: () => readModelDisableOverrides(),
  scope: () => activeOwnerScopeKey(),
  localViews: () => {
    ensurePluginEnginesSubscription();
    return getDesktopProviderService({ allowSideEffects: false }).listProviders({ allowSideEffects: false, snapshotOnly: true });
  },
  localAccounts: (views, pluginEngines) => readLocalAccounts(views, pluginEngines),
  warmLocalAccounts: (views, pluginEngines) => warmLocalAccounts(views, pluginEngines),
  localCandidateAvailable: (view, agent, model) => {
    if (readProviderGroup(view.id)) return true;
    if (isSubscriptionProvider(view.id) || view.subscriptionPool || view.subscriptionAccountPool) {
      const poolAccounts = listSubscriptionPoolSources(view.id);
      if (poolAccounts && poolAccounts.length > 0) {
        const normalized = model.replace(/^chatgpt\//, '');
        return poolAccounts.some((item) => item.usable
          && (!item.supportedModelIds || item.supportedModelIds.has(normalized))
          && (!item.apiConnectionId || !isOpenAiGroupAccountUnavailable(item.apiConnectionId, agent)));
      }
      if (poolAccounts !== null) return false;
    }
    return !isOpenAiGroupAccountUnavailable(view.id, agent);
  },
  localAccount: readLocalAccountFact,
  localSubscriptionQuota: readLocalSubscriptionQuota,
  localPluginEngineAvailable: (providerId, model, accountId, options) =>
    probeLocalPluginEngineCandidateAvailable(providerId, model, accountId, options),
  taskAccount: readDesktopModelGroupTaskAccount,
  pluginEngines: () => pluginEnginesIpc.listPluginEngineViewsWithDetails({ allowStaleModels: true }),
  refreshPluginEngineModels: (providerId, model) => pluginEnginesIpc.refreshPluginEngineModelsForAdmission(providerId, model),
  localAgents: () => getPluginModelPickerAgents(),
  harnessInstalled: (agent, agentDeviceId) => isPluginRouteHarnessInstalled(agent, agentDeviceId, async (deviceId, name) => {
    const result = await remoteBackgroundInvoke(deviceId, 'maker:agent:status', [name]);
    if (!result.ok) throw new Error(result.error?.message ?? 'Remote agent status unavailable');
    return result.result as { binaryReady?: boolean } | null | undefined;
  }),
  quotaWindows: (options) => quotaWindows(options),
  poolQuota: readPoolQuota,
  innerQuota: (source) => innerQuota(source),
  usageProfile: (options) => (options?.dryRun ? autoUsageProfileStore.readForPreview(200) : autoUsageProfileStore.peek()),
  runningSessions: () => runningSessions(),
  onCommitPick: (candidate) => autoUsageProfileStore.recordPick(candidate),
  onCatalogInvalidated: () => clearInnerGroupCache(),
  onRemoteCatalogUpdated: () => remoteCatalogUpdatedNotifier?.(),
  onDispose: () => {
    clearInnerGroupCache();
    autoUsageProfileStore.dispose();
  },
  remoteInvocable: isDesktopRemoteModelSourceAllowed,
  locations: () => readWorkerAgentLocations({ favoriteSources: true }),
  remoteViews: (agentDeviceId) => readDeviceProviderCatalog(remoteBackgroundInvoke, agentDeviceId, { sourceStatus: true }),
  remotePluginEngines: (agentDeviceId, captureSourceStatus, options) => readRemotePluginEngines(agentDeviceId, {
    catalog: true,
    ...(options?.background ? {} : { forAdmission: true }),
    ...(captureSourceStatus ? { live: true, captureSourceStatus } : {}),
  }),
  pricing: async () => ({ gateway: await getGatewayModelPricing(), reference: getReferenceModelPricing() }),
  listSshCodexProviders: (hostId) => sshCodexProvidersReader ? sshCodexProvidersReader(hostId) : Promise.resolve([]),
  readSession: (sessionId) => getSessionRowSnapshot(sessionId),
  isShared: (sessionId) => isSessionSharedTaskActive(sessionId),
  hasGoal: async (sessionId: string) => {
    const goals = getGoalController();
    return !!goals && (await goals.getStatus(sessionId).catch(() => null)) !== null;
  },
  readProviderGroupBinding: (sessionId) => readProviderGroupBinding(sessionId),
  localDeviceId: () => getSelfDeviceId() ?? null,
  readExhaustedProviderGroup: async (sessionId, current) => {
    const selfDeviceId = getSelfDeviceId() ?? null;
    const rawBinding = readProviderGroupBinding(sessionId);
    const binding = rawBinding && providerGroupBindingMatchesLocation(
      rawBinding,
      { agentDeviceId: current.agentDeviceId || null, providerId: current.providerId },
      selfDeviceId,
    ) ? rawBinding : null;
    const ownerDeviceId = binding ? (binding.groupDeviceId ?? null) : (current.agentDeviceId || null);
    const providerId = binding ? binding.providerId : current.providerId;
    const rawConfig = ownerDeviceId === null
      ? readProviderGroup(providerId)
      : await withTimeout(
          getProviderGroupRemoteGroups().readGroup(ownerDeviceId, providerId, { allowSnapshot: true }),
          PROVIDER_GROUP_ADOPT_TIMEOUT_MS,
        ).catch(() => undefined);
    if (rawConfig === null) return null;
    const config = rawConfig && ownerDeviceId === null
      ? withLocalProviderGroupAccounts(rawConfig, providerId)
      : rawConfig;
    const activeMemberKeys = config
      ? new Set(
          config.members
            .filter((member) => !member.paused || (ownerDeviceId === null && member.key === 'local'))
            .map((member) => member.key),
        )
      : null;
    return {
      ownerDeviceId,
      providerId,
      activeMemberKeys,
      localDeviceId: selfDeviceId,
    };
  },
  now: () => Date.now(),
});

registerMenubarRouteCatalogRefresh(({ remoteMaxAgeMs }) => desktopModelGroupRuntime.refreshAutoModelGroupRoutes({
  waitRemote: false,
  ...(remoteMaxAgeMs !== undefined ? { remoteMaxAgeMs } : {}),
}), desktopModelGroupRuntime);

export const resolver = desktopModelGroupRuntime.resolver;
export const localProviderView = desktopModelGroupRuntime.localProviderView;
export const refreshAutoModelGroupRoutes = desktopModelGroupRuntime.refreshAutoModelGroupRoutes;
export const readModelGroupRecoveryOffer = desktopModelGroupRuntime.readModelGroupRecoveryOffer;
export const evaluateDesktopModelGroupBeforeSend = desktopModelGroupRuntime.evaluateTurnRouting;
export const resolveDesktopBoundScheduleModelGroup = desktopModelGroupRuntime.resolveBoundScheduleModelGroup;
export const pickModelGroupRoute = desktopModelGroupRuntime.pickModelGroupRoute;
export const warmDesktopAutoUsageProfile = (): void => {
  void autoUsageProfileStore.peek();
};
