import { randomUUID } from 'node:crypto';
import { classifyVisionCapability, isByokProviderId, type AgentKind, type CatalogModel, type ProviderView } from '@cindy/model-providers';

import { offersFastMode } from '@cindy/maker-shared/agent-capabilities';
import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import {
  hasResolvedPluginWindowModels,
  labelHasModelScope,
  pluginWindowScopeAppliesToModel,
  scopedLabelAppliesToModel,
} from '@cindy/maker-shared/mixed-balance';
import { claudeModelFamily, scopedWindowBelongsToFamily } from '@cindy/maker-shared/subscription-usage';
import { modelImageInputDefault } from '../../shared/modelImageInputOverride.js';
import { getModelPriceQuote } from '../../shared/modelPriceQuote.js';
import { type ModelPricingCatalog } from '../../shared/regionalMoney.js';
import { usdToCnyRate } from '../../shared/usdCnyRate.js';
import {
  DEFAULT_MODEL_GROUP_TIER,
  MODEL_GROUP_TIERS,
  expandMergedSources,
  modelGroupAutoSwitchFor,
  modelGroupCandidateKey,
  modelGroupCandidateRowKey,
  modelGroupWeight,
  resolveModelGroupCandidateEffort,
  type ModelGroupAppliedException,
  type ModelGroupCandidate,
  type ModelGroupResolveRequest,
  type ModelGroupResolveResult,
  type ModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupTraceQuota,
} from '../../shared/modelGroups.js';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  isPluginEngineEffort,
  isPluginEngineOfferedRemotely,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineKeyFromProviderId,
  resolveHostRoutedPluginProviderModel,
  type PluginEngineView,
} from '../../shared/pluginEngines.js';
import {
  formatPluginEngineAccountLabel,
  formatProviderAccountLabel,
} from '../../shared/subscriptionProviderName.js';
import { isPayAsYouGoRoute, isSameAccountRemoteOpenAiSubscription, routingPlanReaders, type RoutingQuotaPlan } from '../../shared/providerQuotaSource.js';
import { GHOST_REMOTE_AGENT_MODELS } from '../cindy-brain/ghostAgentModels.js';
import { isGhostCardModelRouteAvailable, isPluginModelPickerRouteAvailable } from '../cindy-brain/ghostModelPicker.js';
import { isDisallowedPluginEngineDeviceId } from '../maker-ipc/pluginEngineSessionAdmission.js';
import { applyRouteWeightStep, type RouteWeightStep } from '../provider-group/scheduler.js';
import { autoUsageSourceKey, type AutoUsageProfileSnapshot } from './autoUsageProfile.js';
import {
  candidateReservePercent,
  modelGroupCandidateHasQuota,
  pickModelGroupCandidate,
  type ModelGroupCandidateFacts,
  type ModelGroupCandidateFactsOptions,
  type ModelGroupInnerQuota,
  type ModelGroupQuotaLimit,
  type ModelGroupRemoteUnavailableReason,
} from './pick.js';
import { routeQualityPenalty } from './routeQuality.js';
import { routeSourceCooldownDetails, routeSourceCooldownUntil } from './sourceCooldown.js';
import type { SameAccountFailoverExpansion } from './sourceRoutes.js';
import { modelGroupRouteFor } from '../../shared/modelGroupRouteFor.js';
import type { ModelGroupStatefulPick, ModelGroupStatefulPickInput } from './turnRouting.js';

export interface ModelGroupLocalAccountFact {
  available: boolean;
  quotaLimit?: ModelGroupQuotaLimit;
  label: string;
  running?: number;
  payAsYouGo?: boolean;
  credits?: boolean;
  soleAccount?: true;
}

export interface LocalPluginEngineProbeResult {
  available: boolean;
  pending?: boolean;
  wait?: () => Promise<boolean>;
}

export interface ModelGroupQuotaWindow extends ModelGroupTraceQuota {
  plan?: RoutingQuotaPlan;
  agent?: AgentKind;
  scopedTo?: string | null;
  label?: string | null;
  models?: readonly string[];
}

export interface ModelGroupPoolQuotaFact {
  available: boolean;
  windows: readonly ModelGroupTraceQuota[] | null;
  inner?: ModelGroupInnerQuota | null;
  payAsYouGo?: boolean;
  credits?: true;
  readyAccounts?: number;
}

function runningPerAccount(running: number, pool: ModelGroupPoolQuotaFact | null): number {
  return Math.floor(running / Math.max(1, pool?.readyAccounts ?? 1));
}

export interface ModelGroupLocalSubscriptionQuota {
  credits: boolean;
  soleAccount?: true;
  windows?: readonly ModelGroupTraceQuota[];
  available?: boolean;
}

export interface ModelGroupResolverDeps {
  billingUnavailable?(providerId: string): boolean;
  config(): ModelGroupsConfig;
  views(): Promise<ProviderView[]>;
  pluginEngines?(): readonly PluginEngineView[];
  refreshPluginEngineModels?(providerId: string, model: string): Promise<void> | undefined;
  remotePluginEngines?(agentDeviceId: string): Promise<readonly PluginEngineView[]>;
  remoteInvocable?(providerId: string, model?: string): boolean;
  agents(): readonly string[];
  harnessInstalled(agent: string, agentDeviceId?: string): Promise<boolean>;
  quotaWindows(options?: {
    cached?: boolean;
    dryRun?: boolean;
    passive?: boolean;
    freshQuota?: boolean;
    hasRemote?: boolean;
  }): Promise<ReadonlyMap<string, readonly ModelGroupQuotaWindow[]>>;
  poolQuota?(
    source: {
      agentDeviceId?: string;
      providerId: string;
      sourceName?: string;
      model: string;
      modelName: string;
      agentKind: ModelGroupCandidate['agentKind'];
      reservePercent?: number;
    },
    now: number,
    quota?: ReadonlyMap<string, readonly ModelGroupQuotaWindow[]>,
  ): ModelGroupPoolQuotaFact | null;
  usageProfile?(options?: { dryRun?: boolean }): AutoUsageProfileSnapshot | null | Promise<AutoUsageProfileSnapshot | null>;
  runningSourceCounts?(): ReadonlyMap<string, number>;
  onCommitPick?(candidate: { providerId: string; agentDeviceId?: string | null; model: string }): void;
  localAccount?(providerId: string, accountId: string, model: string, agent: AgentKind | 'acp'): ModelGroupLocalAccountFact | null;
  localPluginEngineAvailable?(
    providerId: string,
    model: string,
    accountId?: string,
    options?: { mode?: 'cached' | 'budget' | 'wait' },
  ): boolean | LocalPluginEngineProbeResult | Promise<boolean | LocalPluginEngineProbeResult>;
  localCandidateAvailable?(view: ProviderView, agent: AgentKind, model: string): boolean;
  localSubscriptionQuota?(
    view: ProviderView,
    accountId: string | undefined,
    now: number,
    quota: ReadonlyMap<string, readonly ModelGroupQuotaWindow[]>,
    model: string,
    reservePercent?: number,
  ): ModelGroupLocalSubscriptionQuota | null | Promise<ModelGroupLocalSubscriptionQuota | null>;
  innerQuota?(source: { providerId: string; model: string; agentKind: ModelGroupCandidate['agentKind']; reservePercent?: number }): Promise<ModelGroupInnerQuota | null>;
  locations?(): Promise<{ locations: readonly { agentDeviceId: string }[] }>;
  remoteViews?(agentDeviceId: string): Promise<{ views: ProviderView[]; stale: boolean }>;
  remoteWaitMs?: number;
  providerUseFor?(providerId: string, agentDeviceId?: string | null): { mode: 'direct' } | { mode: 'via'; via: string } | { mode: 'off' } | null;
  scope(): string;
  recordDecision?(selection: ModelGroupResolveRequest['selection'], result: ModelGroupResolveResult): void;
  reportUnavailableRemoteSources?(reasons: readonly ModelGroupRemoteUnavailableReason[]): void;
  now(): number;
  sshFilter?(sshHostId: string, candidate: ModelGroupCandidate, view: ProviderView | undefined): Promise<boolean> | boolean;
  sshCodexViews?(sshHostId: string): Promise<ProviderView[] | null>;
  pricing?(): Promise<{ gateway: ModelPricingCatalog | null; reference: ModelPricingCatalog | null }>;
  augmentFailoverRoute?(route: ModelGroupRoute, config: ModelGroupsConfig): SameAccountFailoverExpansion;
}

const builtinAgentOf = (kind: Exclude<ModelGroupCandidate['agentKind'], 'acp'>): AgentKind =>
  (kind === 'cc' ? 'claude-code' : kind);

export interface ModelGroupResolveLimits {
  autoSwitchCandidate?: (candidate: ModelGroupCandidate) => boolean;
  excludeCandidate?: (candidate: ModelGroupCandidate) => boolean;
  readOnlyLocal?: boolean;
  acceptLocalModel?: NonNullable<ModelGroupResolverDeps['localCandidateAvailable']>;
}

export const MODEL_GROUP_REMOTE_WAIT_MS = 2_000;

export function modelGroupQuotaKey(
  agentDeviceId: string | null | undefined,
  providerId: string,
  accountId?: string | null,
): string {
  const base = agentDeviceId ? `${agentDeviceId}\u0000${providerId}` : providerId;
  return accountId && !agentDeviceId ? `${base}\u0000acct:${accountId}` : base;
}

function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('model group remote read timed out')), ms); }),
  ]).finally(() => clearTimeout(timer));
}

const remoteHarnessKey = (agentDeviceId: string, agent: AgentKind) => `${agentDeviceId}\u0000${agent}`;

interface Catalog { views: ProviderView[]; agents: readonly string[] }

type Pricing = Awaited<ReturnType<NonNullable<ModelGroupResolverDeps['pricing']>>>;

const validPrice = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

function listedPrice(view: ProviderView | undefined, agent: AgentKind, model: CatalogModel | undefined, pricing: Pricing | null): number | null {
  if (!view || !model || !pricing || view.access?.kind === 'subscription') return null;
  const quote = getModelPriceQuote(view.id === 'xd' ? pricing.gateway : pricing.reference, view.id, model.id, agent);
  if (!quote || quote.source === 'subscription-reference') return null;
  const effective = (view.id === 'xd' || isByokProviderId(view.id)) && validPrice(model.cost?.output) ? model.cost.output : quote.outputPerMtok;
  if (!validPrice(effective)) return null;
  return quote.currency === 'CNY' ? effective / usdToCnyRate() : effective;
}

function remoteListedPrice(view: ProviderView | undefined, model: CatalogModel | undefined): number | null {
  if (!view || !model || view.access?.kind === 'subscription') return null;
  const output = model.cost?.output;
  if (!validPrice(output)) return null;
  return model.currency === 'CNY' ? output / usdToCnyRate() : output;
}

export function scopedWindowApplies(scopedTo: string, modelId: string, modelName: string, scopeId?: string): boolean {
  const family = claudeModelFamily(modelId) ?? claudeModelFamily(modelName);
  if (family) return scopedWindowBelongsToFamily({ modelId: scopeId, modelDisplayName: scopedTo } as Parameters<typeof scopedWindowBelongsToFamily>[0], family);
  return Boolean(scopedTo) && modelName.toLowerCase().includes(scopedTo.toLowerCase());
}

export function filterAcpQuotaWindowsForModel(
  windows: readonly ModelGroupQuotaWindow[],
  source: { providerId: string; sourceName?: string; model: string; modelName: string },
  now: number,
): ModelGroupTraceQuota[] {
  const modelRef = { id: source.model, displayName: source.modelName };
  const legacyAntigravity = isAntigravityProviderId(source.providerId, source.sourceName);
  const hasResolvedModelScopes = hasResolvedPluginWindowModels(windows);
  return windows
    .filter(window => {
      if (window.resetAtMs !== null && window.resetAtMs <= now) return false;
      if (window.models !== undefined) return pluginWindowScopeAppliesToModel(window, modelRef, hasResolvedModelScopes);
      return !legacyAntigravity || !labelHasModelScope(window.label)
        || scopedLabelAppliesToModel(window.label, modelRef);
    })
    .map(({ usedPercent, resetAtMs, windowMs }) => ({ usedPercent, resetAtMs, windowMs }));
}

function weightSignature(route: ModelGroupRoute): string {
  const rows = new Map(route.candidates.map((candidate) => [
    modelGroupCandidateRowKey(candidate), modelGroupWeight(candidate.via ? candidate.via.weight : candidate.weight),
  ]));
  return JSON.stringify([...rows]);
}

function usesStrategy(route: ModelGroupRoute, strategy: ModelGroupRoute['strategy']): boolean {
  return route.strategy === strategy || route.candidates.some((candidate) => !candidate.off && candidate.via?.strategy === strategy);
}

function acpCandidateAcceptsImage(
  detail: { imageInput?: boolean } | undefined,
  modelId: string,
): boolean | undefined {
  if (typeof detail?.imageInput === 'boolean') return detail.imageInput;
  const capability = classifyVisionCapability(modelId);
  if (capability === 'vision') return true;
  if (capability === 'no-vision') return false;
  return undefined;
}

function pendingImprovesTier(route: ModelGroupRoute, candidate: ModelGroupCandidate, current: ModelGroupCandidate): boolean {
  const rank = (source: Pick<ModelGroupCandidate, 'tier'>) => MODEL_GROUP_TIERS.indexOf(source.tier ?? DEFAULT_MODEL_GROUP_TIER);
  if (candidate.via?.strategy === 'expiring' && candidate.via.key === current.via?.key) {
    return rank(candidate) < rank(current);
  }
  return route.strategy === 'expiring' && rank(candidate.via ?? candidate) < rank(current.via ?? current);
}

export function createModelGroupResolver(deps: ModelGroupResolverDeps) {
  const lastPicked = new Map<string, { sourceKey: string; rowKey: string }>();
  const weightCounters = new Map<string, { signature: string; counters: ReadonlyMap<string, number> }>();
  const countersFor = (key: string, signature: string) => {
    const stored = weightCounters.get(key);
    return stored?.signature === signature ? stored.counters : undefined;
  };
  interface AdoptedPick {
    routeId: string;
    rowKey: string;
    weightStep?: { step: RouteWeightStep; signature: string };
    countsUsage?: false;
  }
  const pending = new Map<string, {
    scope: string; at: number; selection: ModelGroupResolveRequest['selection']; result: ModelGroupResolveResult;
    pick?: AdoptedPick;
  }>();

  function prepare(
    request: ModelGroupResolveRequest, scope: string, result: ModelGroupResolveResult, pick?: AdoptedPick,
  ): ModelGroupResolveResult {
    if (request.dryRun || scope !== deps.scope()) return result;
    for (const [id, item] of pending) {
      if (item.scope !== scope || deps.now() - item.at > 60 * 60_000) pending.delete(id);
    }
    while (pending.size >= 128) pending.delete(pending.keys().next().value!);
    const decisionId = randomUUID();
    pending.set(decisionId, {
      scope, at: deps.now(), selection: { ...request.selection }, result, pick,
    });
    return { ...result, decisionId };
  }

  function commit(decisionId: string): boolean {
    const item = pending.get(decisionId);
    pending.delete(decisionId);
    if (!item || item.scope !== deps.scope() || deps.now() - item.at > 60 * 60_000) return false;
    deps.recordDecision?.(item.selection, item.result);
    if (item.result.outcome === 'routed' && item.pick) {
      const { routeId, rowKey, weightStep, countsUsage } = item.pick;
      const key = `${item.scope}\u0000${routeId}`;
      const sourceKey = modelGroupCandidateKey(item.result.route);
      lastPicked.set(key, { sourceKey, rowKey });
      if (countsUsage !== false) deps.onCommitPick?.(item.result.route);
      if (weightStep) {
        const config = deps.config();
        const routeNow = config.routes.find((route) => route.id === routeId);
        const { signature, step } = weightStep;
        if (routeNow?.strategy === 'weighted' && weightSignature(expandMergedSources(routeNow, config)) === signature) {
          weightCounters.set(key, { signature, counters: applyRouteWeightStep(countersFor(key, signature), step) });
        }
      }
    }
    return true;
  }

  function applyProviderUse(
    route: ModelGroupRoute,
    enabled: boolean,
    failoverCovers?: ReadonlyMap<string, readonly string[]>,
  ): { route: ModelGroupRoute; notUsedHere: ReadonlySet<number> } {
    const notUsedHere = new Set<number>();
    if (!enabled || !deps.providerUseFor) return { route, notUsedHere };
    const candidates = route.candidates.map((candidate, index) => {
      if (candidate.off || failoverCovers?.has(modelGroupCandidateKey(candidate))) return candidate;
      const decision = deps.providerUseFor!(candidate.providerId, candidate.agentDeviceId);
      if (!decision) return candidate;
      if (decision.mode === 'off') {
        notUsedHere.add(index);
        return candidate;
      }
      if (decision.mode === 'via') {
        const next = { ...candidate, agentDeviceId: decision.via };
        delete next.accountId;
        return next;
      }
      if (candidate.agentDeviceId) {
        const next = { ...candidate };
        delete next.agentDeviceId;
        return next;
      }
      return candidate;
    });
    return { route: { ...route, candidates }, notUsedHere };
  }

  function withFailoversNotUsedHere(
    route: ModelGroupRoute,
    notUsedHere: ReadonlySet<number>,
    failoverCovers: ReadonlyMap<string, readonly string[]> | undefined,
  ): ReadonlySet<number> {
    if (notUsedHere.size === 0 || !failoverCovers?.size) return notUsedHere;
    const unusedKeys = new Set([...notUsedHere].map((index) => modelGroupCandidateKey(route.candidates[index])));
    const next = new Set(notUsedHere);
    route.candidates.forEach((candidate, index) => {
      const covered = failoverCovers.get(modelGroupCandidateKey(candidate));
      if (covered?.length && covered.every((key) => unusedKeys.has(key))) next.add(index);
    });
    return next;
  }

  function remoteReads(
    route: ModelGroupRoute,
    continuingSourceKey?: string,
    skipKeys?: ReadonlySet<string>,
    notUsedHere?: ReadonlySet<number>,
  ) {
    const candidates = route.candidates.filter((candidate, index) => {
      if (notUsedHere?.has(index)) return false;
      const key = modelGroupCandidateKey(candidate);
      if (skipKeys?.has(key)) return false;
      return !candidate.off || key === continuingSourceKey;
    });
    const builtinIds = [...new Set(candidates.flatMap((candidate) =>
      (candidate.agentDeviceId && candidate.agentKind !== 'acp' ? [candidate.agentDeviceId] : [])))];
    const pluginIds = [...new Set(candidates.flatMap((candidate) =>
      (candidate.agentDeviceId && candidate.agentKind === 'acp' && !pluginEngineHostProviderIdFromProviderId(candidate.providerId)
        ? [candidate.agentDeviceId]
        : [])))];
    if (builtinIds.length === 0 && pluginIds.length === 0) return null;
    const wait = deps.remoteWaitMs ?? MODEL_GROUP_REMOTE_WAIT_MS;
    const read = <T>(start: (() => Promise<T>) | null): Promise<T | null> =>
      (start ? within(Promise.resolve().then(start), wait).catch(() => null) : Promise.resolve(null));
    const { locations, remoteViews, remotePluginEngines } = deps;
    const harness = new Map<string, Promise<boolean>>();
    for (const candidate of candidates) {
      if (!candidate.agentDeviceId || candidate.agentKind === 'acp') continue;
      const agent = builtinAgentOf(candidate.agentKind);
      const key = remoteHarnessKey(candidate.agentDeviceId, agent);
      const agentDeviceId = candidate.agentDeviceId;
      if (!harness.has(key)) {
        harness.set(key, within(Promise.resolve().then(() => deps.harnessInstalled(agent, agentDeviceId)), wait).catch(() => true));
      }
    }
    return {
      harness,
      locations: read(locations ? () => locations() : null),
      views: new Map(builtinIds.map((id) => [id, read(remoteViews
        ? () => remoteViews(id).then((catalog) => (catalog.stale ? null : catalog.views))
        : null)] as const)),
      pluginEngines: new Map(pluginIds.map((id) => [id, read(remotePluginEngines
        ? () => remotePluginEngines(id)
        : null)] as const)),
    };
  }

  async function inspect(
    route: ModelGroupRoute,
    views: ProviderView[],
    context?: ModelGroupResolveRequest['context'],
    cachedQuota = false,
    remoteInvocableOnly = false,
    sshHostId?: string,
    dryRun = false,
    passiveQuota = false,
    continuingSourceKey?: string,
    freshQuota = false,
    boundQuotaSource?: ModelGroupCandidateFactsOptions['boundQuotaSource'],
    failoverCovers?: ReadonlyMap<string, readonly string[]>,
    notUsedHere?: ReadonlySet<number>,
  ) {
    const now = deps.now();
    const agents = deps.agents();
    const qualityScope = deps.scope();
    const candidateIndexByKey = new Map<string, number>();
    for (let i = 0; i < route.candidates.length; i += 1) {
      candidateIndexByKey.set(modelGroupCandidateKey(route.candidates[i]), i);
    }
    const localViewsById = new Map(views.map((view) => [view.id, view]));
    const deferredFailoverKeys = new Set<string>();
    if (failoverCovers && failoverCovers.size > 0) {
      for (const [index, candidate] of route.candidates.entries()) {
        if (notUsedHere?.has(index)) continue;
        const key = modelGroupCandidateKey(candidate);
        const covered = failoverCovers.get(key);
        if (!covered?.length || key === continuingSourceKey || candidate.off) continue;
        const anyLocalLooksHealthy = covered.some((localKey) => {
          const localIdx = candidateIndexByKey.get(localKey);
          if (localIdx === undefined || notUsedHere?.has(localIdx)) return false;
          const localCandidate = route.candidates[localIdx];
          if (localCandidate.off) return false;
          if (routeSourceCooldownUntil(qualityScope, localCandidate, now) !== null) return false;
          const localView = localViewsById.get(localCandidate.providerId);
          return Boolean(localView && localView.connected && !localView.suspended && !localView.removed);
        });
        if (anyLocalLooksHealthy) deferredFailoverKeys.add(key);
      }
    }
    const remote = remoteReads(route, continuingSourceKey, deferredFailoverKeys, notUsedHere);
    const hasRemote = remote !== null;
    const hasSshCodex = Boolean(
      sshHostId && deps.sshCodexViews && route.candidates.some(
        (candidate) => !candidate.off && !candidate.agentDeviceId && candidate.agentKind === 'codex' && candidate.providerId === 'openai',
      ),
    );
    const sshCodexPromise = hasSshCodex
      ? within(Promise.resolve().then(() => deps.sshCodexViews!(sshHostId!)), deps.remoteWaitMs ?? MODEL_GROUP_REMOTE_WAIT_MS).catch(() => null)
      : Promise.resolve(null);
    const quotaOptions = cachedQuota || dryRun || passiveQuota || freshQuota
      ? {
          ...(cachedQuota ? { cached: true } : {}),
          ...(dryRun ? { dryRun: true } : {}),
          ...(passiveQuota ? { passive: true } : {}),
          ...(freshQuota ? { freshQuota: true } : {}),
          ...(hasRemote ? { hasRemote: true } : {}),
        }
      : undefined;
    const quota = await deps.quotaWindows(quotaOptions).catch(() => new Map<string, never[]>());
    const pricing = usesStrategy(route, 'cheapest') && deps.pricing ? await deps.pricing().catch(() => null) : null;
    const sshCodex = await sshCodexPromise;
    const installed = new Map<string, boolean>();
    for (const candidate of route.candidates) {
      if (candidate.agentKind === 'acp') continue;
      const agent = builtinAgentOf(candidate.agentKind);
      const useSshCodex = Boolean(
        sshHostId && !candidate.agentDeviceId && candidate.agentKind === 'codex' && candidate.providerId === 'openai' && deps.sshCodexViews,
      );
      if (!candidate.agentDeviceId && !useSshCodex && !installed.has(agent)) installed.set(agent, await deps.harnessInstalled(agent));
    }
    const normalizePluginProbe = (
      res: boolean | LocalPluginEngineProbeResult,
    ): { available: boolean; pending: boolean; wait?: () => Promise<boolean> } => (
      typeof res === 'boolean'
        ? { available: res, pending: false }
        : { available: res.available, pending: res.pending === true, ...(res.wait ? { wait: res.wait } : {}) }
    );
    const localPluginPoolCache = new Map<string, Promise<{ available: boolean; pending: boolean; wait?: () => Promise<boolean> }>>();
    const checkLocalPluginEngine = (
      providerId: string,
      model: string,
      accountId: string | undefined,
      mode: 'cached' | 'budget' | 'wait',
    ): Promise<{ available: boolean; pending: boolean; wait?: () => Promise<boolean> }> => {
      if (!deps.localPluginEngineAvailable) {
        const available = accountId ? (!deps.localAccount || deps.localAccount(providerId, accountId, model, 'acp')?.available === true) : true;
        return Promise.resolve({ available, pending: false });
      }
      const cacheKey = `${providerId}\u0000${model}\u0000${accountId ?? ''}\u0000${mode}`;
      const cached = localPluginPoolCache.get(cacheKey);
      if (cached !== undefined) return cached;
      const next = Promise.resolve(deps.localPluginEngineAvailable(providerId, model, accountId, { mode })).then(normalizePluginProbe);
      localPluginPoolCache.set(cacheKey, next);
      return next;
    };
    interface PendingLocalAcpEntry {
      optimisticEffort: ReturnType<typeof resolveModelGroupCandidateEffort>;
      probe(): Promise<{ fact: ModelGroupCandidateFacts; wait?: () => Promise<ModelGroupCandidateFacts> }>;
    }
    const pendingLocalAcp = new Map<number, PendingLocalAcpEntry>();
    const locations = remote ? await remote.locations : null;
    const heldProviders = new Set<string>();
    if (context?.scheduled && !sshHostId && deps.billingUnavailable) {
      const localProviders = new Set(route.candidates.flatMap((candidate) => {
        if (candidate.off || candidate.agentDeviceId) return [];
        if (candidate.agentKind === 'acp') {
          const hostProviderId = pluginEngineHostProviderIdFromProviderId(candidate.providerId);
          return hostProviderId ? [hostProviderId] : [];
        }
        return [candidate.providerId];
      }));
      for (const id of localProviders) if (deps.billingUnavailable(id)) heldProviders.add(id);
    }
    const runningSourceCounts = usesStrategy(route, 'expiring') && !sshHostId ? deps.runningSourceCounts?.() : undefined;
    const inspectBuiltinCandidate = async (
      candidate: ModelGroupCandidate,
      remoteSource: ReturnType<typeof remoteReads>,
      resolvedLocations: Awaited<NonNullable<ReturnType<typeof remoteReads>>['locations']> | null,
      coveredFailover: readonly string[] | undefined,
    ): Promise<ModelGroupCandidateFacts> => {
      const { agentDeviceId } = candidate;
      const qualityPenalty = !sshHostId && (route.strategy === 'expiring' || candidate.via?.strategy === 'expiring')
        ? routeQualityPenalty(qualityScope, candidate, now) : 0;
      const cooldown = !sshHostId ? routeSourceCooldownDetails(qualityScope, candidate, now) : null;
      const needsPrice = route.strategy === 'cheapest' || candidate.via?.strategy === 'cheapest';
      const running = runningSourceCounts?.get(autoUsageSourceKey(agentDeviceId, candidate.providerId)) ?? 0;
      const remoteAllowed = !remoteInvocableOnly || !!agentDeviceId || !!sshHostId
        || (deps.remoteInvocable
          ? deps.remoteInvocable(candidate.providerId, candidate.model)
          : views.some(view => view.id === candidate.providerId && view.remoteInvocationEnabled === true));
      const agent = builtinAgentOf(candidate.agentKind as Exclude<ModelGroupCandidate['agentKind'], 'acp'>);
      const remoteViews = agentDeviceId ? (await remoteSource?.views.get(agentDeviceId)) ?? null : null;
      const useSshCodex = Boolean(
        sshHostId && !agentDeviceId && candidate.agentKind === 'codex' && candidate.providerId === 'openai' && deps.sshCodexViews,
      );
      const catalog: Catalog = agentDeviceId
        ? { views: remoteViews ?? [], agents: GHOST_REMOTE_AGENT_MODELS }
        : useSshCodex
          ? { views: sshCodex ?? [], agents: ['codex'] }
          : { views, agents };
      const view = catalog.views.find((item) => item.id === candidate.providerId);
      const mergedAlias = !agentDeviceId && !sshHostId && !remoteInvocableOnly
        && view?.subscriptionPoolAlias === true && modelGroupCandidateKey(candidate) !== continuingSourceKey;
      const model = view?.models[agent]?.find((item) => item.id === candidate.model);
      const modelName = model?.name ?? candidate.model;
      const quotaAccountId = candidate.accountId ?? (boundQuotaSource?.key === modelGroupCandidateKey(candidate)
        ? boundQuotaSource.accountId : undefined);
      const accountFact = !agentDeviceId && quotaAccountId && deps.localAccount
        ? deps.localAccount(candidate.providerId, quotaAccountId, candidate.model, agent)
        : null;
      const windows = quota.get(modelGroupQuotaKey(agentDeviceId, candidate.providerId, quotaAccountId))
        ?.filter((window) => (!window.plan || (window.agent === agent && view && routingPlanReaders[window.plan](view, agent)))
          && (!window.scopedTo || scopedWindowApplies(window.scopedTo, candidate.model, modelName)))
        .map(({ usedPercent, resetAtMs, windowMs }) => ({ usedPercent, resetAtMs, windowMs }));
      const wantedFast = route.parent || route.strategy === 'expiring' || candidate.via?.strategy === 'expiring'
        ? context?.fastMode : undefined;
      const exact = { agentKind: candidate.agentKind, providerId: candidate.providerId, model: candidate.model, effort: '', fastMode: false as const };
      const reservePercent = candidateReservePercent(route, candidate);
      const inner = remoteAllowed && !mergedAlias && !agentDeviceId && !sshHostId && !quotaAccountId && !route.parent && deps.innerQuota
        ? await deps.innerQuota({ providerId: candidate.providerId, model: candidate.model, agentKind: candidate.agentKind,
            ...(reservePercent > 0 ? { reservePercent } : {}),
          }).catch(() => null)
        : null;
      const poolFact = !inner?.providerGroupMemberAvailable && !sshHostId && !quotaAccountId && deps.poolQuota
        ? deps.poolQuota({ agentDeviceId, providerId: candidate.providerId, model: candidate.model, modelName, agentKind: candidate.agentKind, reservePercent }, now, quota)
        : null;
      const effectiveInner = inner
        ? (inner.limited && inner.limitedUntilMs == null && poolFact?.inner?.limitedUntilMs != null
            ? { ...inner, limitedUntilMs: poolFact.inner.limitedUntilMs }
            : inner)
        : (poolFact?.inner ?? null);
      const sshAllowed = !sshHostId
        ? true
        : !agentDeviceId && (!deps.sshFilter || await Promise.resolve(deps.sshFilter(sshHostId, candidate, view)).catch(() => false));
      const remoteHarnessReady = !agentDeviceId
        || (await remoteSource?.harness.get(remoteHarnessKey(agentDeviceId, agent))) !== false;
      const baseAvailable = sshAllowed
        && (inner?.providerGroupMemberAvailable || !view || !!agentDeviceId || useSshCodex || !!candidate.accountId || deps.localCandidateAvailable?.(view, agent, candidate.model) !== false)
        && (poolFact === null || poolFact.available)
        && (!!agentDeviceId || !heldProviders.has(candidate.providerId)) && (agentDeviceId
        ? !!resolvedLocations && !!remoteViews && await isGhostCardModelRouteAvailable({ ...exact, agentDeviceId }, {
            localViews: async () => views,
            localAgents: () => agents,
            locations: async () => resolvedLocations,
            remoteViews: async () => remoteViews,
          }) && remoteHarnessReady
        : useSshCodex
          ? !!sshCodex && isPluginModelPickerRouteAvailable(exact, sshCodex, ['codex'])
          : installed.get(agent) === true && isPluginModelPickerRouteAvailable(exact, views, agents));
      const structurallyAvailable = remoteAllowed && !mergedAlias && baseAvailable && (!candidate.accountId || !deps.localAccount || accountFact?.available === true);
      const baseSourceName = view?.name ?? candidate.providerId;
      const sourceName = accountFact?.label
        ? formatProviderAccountLabel(view ?? { id: candidate.providerId, name: baseSourceName }, accountFact.label)
        : baseSourceName;
      const payAsYouGo = isPayAsYouGoRoute({
        agent,
        providerId: candidate.providerId,
        agentDeviceId,
        provider: view,
        accountPayAsYouGo: accountFact?.payAsYouGo ?? poolFact?.payAsYouGo,
      });
      const sourceRunning = candidate.accountId
        ? (!sshHostId && (route.strategy === 'expiring' || candidate.via?.strategy === 'expiring') ? accountFact?.running ?? 0 : 0)
        : runningPerAccount(running, poolFact);
      const subscriptionQuota = structurallyAvailable && view && !payAsYouGo && !agentDeviceId && !sshHostId
        ? await deps.localSubscriptionQuota?.(view, quotaAccountId, now, quota, candidate.model, reservePercent)
        : null;
      const available = structurallyAvailable && subscriptionQuota?.available !== false;
      const quotaLimit = !available && remoteAllowed && !mergedAlias && baseAvailable && candidate.accountId
        ? accountFact?.quotaLimit : undefined;
      const remoteUnavailableReason: ModelGroupRemoteUnavailableReason | undefined = !agentDeviceId || available || candidate.off
        ? undefined
        : !resolvedLocations ? 'locations-unread'
          : !resolvedLocations.locations.some((item) => item.agentDeviceId === agentDeviceId) ? 'not-listed'
            : !remoteViews ? 'catalog-unread'
              : poolFact?.available === false ? 'accounts-unavailable'
                : !remoteHarnessReady ? 'engine-not-ready'
                  : 'model-not-selectable';
      const ownRemoteSubscription = isSameAccountRemoteOpenAiSubscription(agentDeviceId, view);
      const credits = !payAsYouGo && (ownRemoteSubscription
        ? (view?.subscriptionAccountKeys?.length ?? 0) < 2 && poolFact?.credits === true
        : !agentDeviceId && !sshHostId && (subscriptionQuota?.credits === true || accountFact?.credits === true));
      const effectiveWindows = subscriptionQuota?.windows ?? (poolFact ? poolFact.windows : (windows && windows.length > 0 ? windows : null));
      return {
        available,
        ...(quotaLimit ? { quotaLimit } : {}),
        ...(remoteUnavailableReason ? { remoteUnavailableReason } : {}),
        ...(() => {
          const supportedEfforts = available
            ? (model?.efforts ?? []).filter((value) =>
                isPluginModelPickerRouteAvailable({ ...exact, effort: value }, catalog.views, catalog.agents),
              )
            : [];
          const effort = available
            ? resolveModelGroupCandidateEffort(route, candidate, supportedEfforts, context)
            : undefined;
          return effort ? { effort } : {};
        })(),
        ...(available && wantedFast && isPluginModelPickerRouteAvailable(
          { ...exact, fastMode: wantedFast }, catalog.views, catalog.agents,
        ) ? { fastMode: wantedFast } : {}),
        modelName,
        sourceName,
        windows: effectiveWindows,
        ...(effectiveInner ? { inner: effectiveInner } : {}),
        ...(ownRemoteSubscription ? { excludeLimitedFallback: true as const } : {}),
        ...(cooldown ? { coolingUntilMs: cooldown.untilMs, cooldownKind: cooldown.kind, cooldownScope: cooldown.scope } : {}),
        ...(coveredFailover?.length ? { sameAccountFailoverFor: coveredFailover } : {}),
        ...(payAsYouGo ? { payAsYouGo: true } : {}),
        ...(credits ? { credits: true as const } : {}),
        ...(subscriptionQuota?.soleAccount || (accountFact?.soleAccount && (view?.subscriptionAccountKeys?.length ?? 0) < 2)
          ? { soleSubscriptionAccount: true as const }
          : {}),
        ...(sourceRunning > 0 ? { running: sourceRunning } : {}),
        ...(qualityPenalty > 0 ? { qualityPenalty } : {}),
        ...(needsPrice
          ? { price: agentDeviceId ? remoteListedPrice(view, model) : listedPrice(view, agent, model, pricing) }
          : {}),
        acceptsImage: !!model && modelImageInputDefault({ ...model, imageInputDefault: undefined }, model.id) === true,
        contextWindow: typeof model?.contextWindow === 'number' && Number.isFinite(model.contextWindow) ? model.contextWindow : null,
        providerType: view?.subscriptionPool ?? view?.id ?? null,
      };
    };
    const localPluginEngines = route.candidates.some((c) => c.agentKind === 'acp' && !c.agentDeviceId)
      ? (deps.pluginEngines?.() ?? [])
      : [];
    const inspectCandidate = async (
      candidate: ModelGroupCandidate, index: number, refreshed = false,
    ): Promise<ModelGroupCandidateFacts> => {
      if (notUsedHere?.has(index)) {
        const engine = candidate.agentKind === 'acp'
          ? localPluginEngines.find((item) => item.key === pluginEngineKeyFromProviderId(candidate.providerId))
          : undefined;
        const view = candidate.agentKind === 'acp' ? undefined : views.find((item) => item.id === candidate.providerId);
        const modelName = candidate.agentKind === 'acp'
          ? engine?.models.find((item) => item.id === candidate.model)?.displayName
          : view?.models[builtinAgentOf(candidate.agentKind)]?.find((item) => item.id === candidate.model)?.name;
        return {
          available: false,
          skipWhy: 'notUsedHere',
          modelName: modelName ?? candidate.model,
          sourceName: engine?.name ?? view?.name ?? candidate.providerId,
          windows: null,
        };
      }
      const candidateKey = modelGroupCandidateKey(candidate);
      const coveredFailover = failoverCovers?.get(candidateKey);
      if (deferredFailoverKeys.has(candidateKey)) {
        return {
          available: false,
          modelName: candidate.model,
          sourceName: candidate.providerId,
          windows: null,
          ...(coveredFailover?.length ? { sameAccountFailoverFor: coveredFailover } : {}),
        };
      }
      const { agentDeviceId } = candidate;
      const qualityPenalty = !sshHostId && (route.strategy === 'expiring' || candidate.via?.strategy === 'expiring')
        ? routeQualityPenalty(qualityScope, candidate, now) : 0;
      const cooldown = !sshHostId ? routeSourceCooldownDetails(qualityScope, candidate, now) : null;
      const needsPrice = route.strategy === 'cheapest' || candidate.via?.strategy === 'cheapest';
      const running = runningSourceCounts?.get(autoUsageSourceKey(agentDeviceId, candidate.providerId)) ?? 0;
      const remoteAllowed = !remoteInvocableOnly || !!agentDeviceId || !!sshHostId
        || (deps.remoteInvocable
          ? deps.remoteInvocable(candidate.providerId, candidate.model)
          : views.some(view => view.id === candidate.providerId && view.remoteInvocationEnabled === true));
      if (candidate.agentKind === 'acp') {
        const key = pluginEngineKeyFromProviderId(candidate.providerId);
        const hostProviderId = pluginEngineHostProviderIdFromProviderId(candidate.providerId);
        if (hostProviderId) {
          const engineList = !agentDeviceId ? (refreshed ? deps.pluginEngines?.() : localPluginEngines) : null;
          const engine = key && engineList ? engineList.find((item) => item.key === key) : undefined;
          const view = !agentDeviceId ? views.find((item) => item.id === hostProviderId) : undefined;
          const resolved = engine && view ? resolveHostRoutedPluginProviderModel(engine, view, candidate.model) : null;
          const matchedAgent = resolved?.agent ?? 'codex';
          const matchedAgentKind: Exclude<ModelGroupCandidate['agentKind'], 'acp'> = matchedAgent === 'claude-code' ? 'cc' : matchedAgent;
          const model = resolved?.model;
          const modelName = model?.name ?? candidate.model;
          const quotaAccountId = candidate.accountId ?? (boundQuotaSource?.key === candidateKey
            ? boundQuotaSource.accountId : undefined);
          const accountFact = !agentDeviceId && quotaAccountId && deps.localAccount
            ? deps.localAccount(hostProviderId, quotaAccountId, candidate.model, matchedAgent)
            : null;
          const baseSourceName = view?.name ?? hostProviderId;
          const sourceName = accountFact?.label
            ? formatProviderAccountLabel(view ?? { id: hostProviderId, name: baseSourceName }, accountFact.label)
            : baseSourceName;
          const rawHostWindows = !agentDeviceId
            ? quota.get(modelGroupQuotaKey(undefined, hostProviderId, quotaAccountId))
            : undefined;
          const matchHostWindow = (window: ModelGroupQuotaWindow) =>
            !window.scopedTo
            || scopedWindowApplies(window.scopedTo, candidate.model, modelName)
            || (resolved?.wireModelId !== undefined
              && resolved.wireModelId !== candidate.model
              && scopedWindowApplies(window.scopedTo, resolved.wireModelId, modelName));
          const hostWindows = rawHostWindows
            ?.filter((window) => (!window.plan
              || ((!window.agent || window.agent === matchedAgent) && view && routingPlanReaders[window.plan](view, matchedAgent)))
              && matchHostWindow(window))
            .map(({ usedPercent, resetAtMs, windowMs }) => ({ usedPercent, resetAtMs, windowMs }));
          const localOnlyAllowed = !agentDeviceId && !sshHostId && !remoteInvocableOnly;
          const mergedAlias = localOnlyAllowed
            && view?.subscriptionPoolAlias === true
            && candidateKey !== continuingSourceKey;
          const reservePercent = candidateReservePercent(route, candidate);
          const inner = localOnlyAllowed && !mergedAlias && !quotaAccountId && !route.parent && deps.innerQuota
            ? await deps.innerQuota({
                providerId: hostProviderId,
                model: candidate.model,
                agentKind: matchedAgentKind,
                ...(reservePercent > 0 ? { reservePercent } : {}),
              }).catch(() => null)
            : null;
          const poolFact = localOnlyAllowed && !inner?.providerGroupMemberAvailable && !quotaAccountId && deps.poolQuota
            ? deps.poolQuota({
                providerId: hostProviderId,
                model: candidate.model,
                modelName,
                agentKind: matchedAgentKind,
                reservePercent,
              }, now, quota)
            : null;
          const effectiveInner = inner
            ? (inner.limited && inner.limitedUntilMs == null && poolFact?.inner?.limitedUntilMs != null
                ? { ...inner, limitedUntilMs: poolFact.inner.limitedUntilMs }
                : inner)
            : (poolFact?.inner ?? null);
          const engineAvailable = !!engine
            && !engine.suspended
            && engine.availability.state !== 'unavailable'
            && !engine.accountProviderOf
            && !engine.key.includes('~');
          const baseAvailable = localOnlyAllowed
            && (!candidate.off || candidateKey === continuingSourceKey)
            && engineAvailable
            && !!resolved
            && !mergedAlias
            && !heldProviders.has(hostProviderId)
            && (inner?.providerGroupMemberAvailable || !view || !!candidate.accountId || deps.localCandidateAvailable?.(view, matchedAgent, model?.id ?? candidate.model) !== false)
            && (poolFact === null || poolFact.available);
          const structurallyAvailable = baseAvailable
            && (!candidate.accountId || !deps.localAccount || accountFact?.available === true);
          const payAsYouGo = isPayAsYouGoRoute({
            agent: matchedAgent,
            providerId: hostProviderId,
            provider: view,
            accountPayAsYouGo: accountFact?.payAsYouGo ?? poolFact?.payAsYouGo,
          });
          const sourceRunning = candidate.accountId
            ? (!sshHostId && (route.strategy === 'expiring' || candidate.via?.strategy === 'expiring') ? accountFact?.running ?? 0 : 0)
            : running;
          const subscriptionQuota = structurallyAvailable && view && !payAsYouGo && localOnlyAllowed
            ? await deps.localSubscriptionQuota?.(view, quotaAccountId, now, quota, candidate.model, reservePercent)
            : null;
          const available = structurallyAvailable && subscriptionQuota?.available !== false;
          const credits = !payAsYouGo && localOnlyAllowed
            && (subscriptionQuota?.credits === true || accountFact?.credits === true);
          const effectiveWindows = subscriptionQuota?.windows ?? (poolFact ? poolFact.windows : (hostWindows && hostWindows.length > 0 ? hostWindows : null));
          const supportedEfforts = available ? (resolved?.efforts ?? []) : [];
          const effort = available
            ? resolveModelGroupCandidateEffort(route, candidate, supportedEfforts, context)
            : undefined;
          const acceptsImage = model
            ? modelImageInputDefault({ ...model, imageInputDefault: undefined }, model.id) === true
            : undefined;
          return {
            available,
            ...(effort ? { effort } : {}),
            modelName,
            sourceName,
            windows: effectiveWindows,
            ...(effectiveInner ? { inner: effectiveInner } : {}),
            ...(cooldown ? { coolingUntilMs: cooldown.untilMs, cooldownKind: cooldown.kind, cooldownScope: cooldown.scope } : {}),
            ...(payAsYouGo ? { payAsYouGo: true } : {}),
            ...(credits ? { credits: true as const } : {}),
            ...(subscriptionQuota?.soleAccount || (accountFact?.soleAccount && (view?.subscriptionAccountKeys?.length ?? 0) < 2)
              ? { soleSubscriptionAccount: true as const }
              : {}),
            ...(sourceRunning > 0 ? { running: sourceRunning } : {}),
            ...(qualityPenalty > 0 ? { qualityPenalty } : {}),
            ...(needsPrice ? { price: listedPrice(view, matchedAgent, model, pricing) } : {}),
            ...(acceptsImage !== undefined ? { acceptsImage } : {}),
            contextWindow: typeof model?.contextWindow === 'number' && Number.isFinite(model.contextWindow) ? model.contextWindow : null,
            providerType: view?.subscriptionPool ?? view?.id ?? null,
          };
        }
        const remoteEngines = agentDeviceId ? (await remote?.pluginEngines.get(agentDeviceId)) ?? null : null;
        const engineList = agentDeviceId ? remoteEngines : refreshed ? deps.pluginEngines?.() : localPluginEngines;
        const engine = key && engineList ? engineList.find((item) => item.key === key) : undefined;
        const modelEntry = engine?.models.find((item) => item.id === candidate.model);
        const modelName = modelEntry?.displayName ?? candidate.model;
        const accountFact = !agentDeviceId && candidate.accountId && deps.localAccount
          ? deps.localAccount(candidate.providerId, candidate.accountId, candidate.model, 'acp')
          : null;
        const baseSourceName = engine?.name ?? candidate.providerId;
        const sourceName = accountFact?.label
          ? formatPluginEngineAccountLabel(engine ?? { name: baseSourceName, providerId: candidate.providerId }, accountFact.label)
          : baseSourceName;
        const rawWindows = quota.get(modelGroupQuotaKey(agentDeviceId, candidate.providerId, candidate.accountId));
        const windows = rawWindows
          ? filterAcpQuotaWindowsForModel(rawWindows, {
              providerId: candidate.providerId,
              sourceName: baseSourceName,
              model: candidate.model,
              modelName,
            }, now)
          : undefined;
        const locationAllowed = !agentDeviceId
          || (!!locations && locations.locations.some((item) => item.agentDeviceId === agentDeviceId));
        const engineAvailable = !!engine
          && !engine.suspended
          && engine.availability.state !== 'unavailable'
          && (!agentDeviceId || isPluginEngineOfferedRemotely(engine))
          && (!remoteInvocableOnly || !!agentDeviceId || isPluginEngineOfferedRemotely(engine));
        const modelDisabled = !!engine?.disabledModels?.some((item) => item.id === candidate.model);
        const modelAllowed = !!engine
          && !modelDisabled
          && !(engine.defaultModelAllowed === false
            && (candidate.model === PLUGIN_ENGINE_DEFAULT_MODEL || !modelEntry))
          && (candidate.model === PLUGIN_ENGINE_DEFAULT_MODEL || engine.models.length === 0 || !!modelEntry);
        const sourceEligible = (!candidate.off || candidateKey === continuingSourceKey)
          && remoteAllowed
          && !(context?.scheduled && isDisallowedPluginEngineDeviceId(agentDeviceId))
          && !sshHostId
          && locationAllowed
          && engineAvailable;
        const baseEligible = sourceEligible && modelAllowed;
        const supportedEfforts = (modelEntry?.efforts ?? []).filter(isPluginEngineEffort);
        const wantedFast = route.parent || route.strategy === 'expiring' || candidate.via?.strategy === 'expiring'
          ? context?.fastMode : undefined;
        const fastMode = wantedFast && offersFastMode(modelEntry?.speeds, wantedFast) ? wantedFast : undefined;
        const detail = engine?.reportedModelDetails?.find((item) => item.modelId === candidate.model);
        const acceptsImage = acpCandidateAcceptsImage(detail, candidate.model);
        const buildFact = (probeAvailable: boolean): ModelGroupCandidateFacts => {
          const poolFact = baseEligible && !candidate.accountId && deps.poolQuota
            ? deps.poolQuota({ agentDeviceId, providerId: candidate.providerId, sourceName: baseSourceName, model: candidate.model, modelName, agentKind: 'acp', reservePercent: candidateReservePercent(route, candidate) }, now, quota)
            : null;
          const available = baseEligible && (poolFact?.available ?? true)
            && (probeAvailable || (!agentDeviceId && poolFact?.inner?.limited === true));
          const refreshedAccountFact = !agentDeviceId && candidate.accountId && deps.localAccount
            ? deps.localAccount(candidate.providerId, candidate.accountId, candidate.model, 'acp')
            : accountFact;
          const effectiveAccountFact = refreshedAccountFact ?? accountFact;
          const finalSourceName = effectiveAccountFact?.label
            ? formatPluginEngineAccountLabel(engine ?? { name: baseSourceName, providerId: candidate.providerId }, effectiveAccountFact.label)
            : sourceName;
          const sourceRunning = candidate.accountId
            ? (!sshHostId && (route.strategy === 'expiring' || candidate.via?.strategy === 'expiring') ? effectiveAccountFact?.running ?? 0 : 0)
            : runningPerAccount(running, poolFact);
          const effort = available
            ? resolveModelGroupCandidateEffort(route, candidate, supportedEfforts, context)
            : undefined;
          return {
            available,
            ...(!available && baseEligible && effectiveAccountFact?.quotaLimit
              ? { quotaLimit: effectiveAccountFact.quotaLimit } : {}),
            ...(effort ? { effort } : {}),
            ...(available && fastMode ? { fastMode } : {}),
            modelName,
            sourceName: finalSourceName,
            windows: poolFact ? poolFact.windows : (windows && windows.length > 0 ? windows : null),
            ...(poolFact?.inner ? { inner: poolFact.inner } : {}),
            ...(cooldown ? { coolingUntilMs: cooldown.untilMs, cooldownKind: cooldown.kind, cooldownScope: cooldown.scope } : {}),
            ...(needsPrice ? { price: null } : {}),
            ...(sourceRunning > 0 ? { running: sourceRunning } : {}),
            ...(qualityPenalty > 0 ? { qualityPenalty } : {}),
            ...(acceptsImage !== undefined ? { acceptsImage } : {}),
          };
        };
        const refresh = sourceEligible && !agentDeviceId && !refreshed && engine?.accounts
          ? deps.refreshPluginEngineModels?.(candidate.providerId, candidate.model) : undefined;
        if (refresh) {
          const unavailable = { ...buildFact(false), available: false };
          const ready = refresh.then(() => true, () => false);
          pendingLocalAcp.set(index, {
            optimisticEffort: resolveModelGroupCandidateEffort(route, candidate, supportedEfforts, context),
            probe: async () => {
              const result = ready.then(ok => ok && qualityScope === deps.scope()
                ? inspectCandidate(candidate, index, true) : unavailable);
              const fact = await within(result, MODEL_GROUP_REMOTE_WAIT_MS).catch(() => null);
              return fact ? { fact } : { fact: unavailable, wait: () => result };
            },
          });
          return unavailable;
        }
        if (!baseEligible) return buildFact(false);
        if (agentDeviceId) return buildFact(!candidate.accountId);
        const probe = (mode: 'cached' | 'budget' | 'wait') =>
          checkLocalPluginEngine(candidate.providerId, candidate.model, candidate.accountId, mode);
        const initialProbe = await probe(refreshed ? 'wait' : 'cached');
        if (initialProbe.pending) {
          pendingLocalAcp.set(index, {
            optimisticEffort: resolveModelGroupCandidateEffort(route, candidate, supportedEfforts, context),
            probe: async () => {
              const res = await probe('budget');
              const fact = buildFact(res.available);
              if (!res.pending || res.available) return { fact };
              return { fact, wait: async () => buildFact(res.wait ? await res.wait() : (await probe('wait')).available) };
            },
          });
        }
        return buildFact(initialProbe.available);
      }
      return inspectBuiltinCandidate(candidate, remote, locations, coveredFailover);
    };
    const facts = await Promise.all(route.candidates.map((candidate, index) => inspectCandidate(candidate, index)));

    if (deferredFailoverKeys.size > 0) {
      const neededDeferredIndices: number[] = [];
      for (let i = 0; i < route.candidates.length; i += 1) {
        const candidateKey = modelGroupCandidateKey(route.candidates[i]);
        if (!deferredFailoverKeys.has(candidateKey)) continue;
        const covered = failoverCovers?.get(candidateKey);
        if (!covered?.length) continue;
        const anyCoveredHealthy = covered.some((localKey) => {
          const localIdx = candidateIndexByKey.get(localKey);
          if (localIdx === undefined) return false;
          const localFact = facts[localIdx];
          return Boolean(
            modelGroupCandidateHasQuota(route.candidates[localIdx], localFact, now, route)
            && !(typeof localFact?.coolingUntilMs === 'number' && localFact.coolingUntilMs > now),
          );
        });
        if (!anyCoveredHealthy) neededDeferredIndices.push(i);
      }
      if (neededDeferredIndices.length > 0) {
        const neededRoute: ModelGroupRoute = {
          ...route,
          candidates: neededDeferredIndices.map((idx) => route.candidates[idx]),
        };
        const failoverRemote = remoteReads(neededRoute, continuingSourceKey);
        const failoverLocations = failoverRemote ? await failoverRemote.locations : locations;
        await Promise.all(neededDeferredIndices.map(async (idx) => {
          const candidate = route.candidates[idx];
          const coveredFailover = failoverCovers?.get(modelGroupCandidateKey(candidate));
          facts[idx] = await inspectBuiltinCandidate(candidate, failoverRemote, failoverLocations, coveredFailover);
        }));
      }
    }

    const settlePending = async (
      pickOpts: Parameters<typeof pickModelGroupCandidate>[2],
      options: {
        skipBudgetWhenCurrentWins: boolean;
        allowWaitBeyondBudget: boolean;
        allowWaitOnHigherPriority: boolean;
        continuingIdx?: number;
      },
    ): Promise<ModelGroupCandidateFacts[]> => {
      if (pendingLocalAcp.size === 0) return facts;
      const remaining = new Set<number>(pendingLocalAcp.keys());
      const budgetWaits = new Map<number, () => Promise<ModelGroupCandidateFacts>>();
      const optimisticFacts = (): ModelGroupCandidateFacts[] => facts.map((fact, idx) => {
        if (!remaining.has(idx)) return fact;
        const entry = pendingLocalAcp.get(idx);
        return {
          ...fact,
          available: true,
          ...(entry?.optimisticEffort ? { effort: entry.optimisticEffort } : {}),
        };
      });
      const continuingIdx = options.continuingIdx ?? -1;
      const pureOrderStrategy = route.strategy === 'order'
        && !route.candidates.some((c) => !c.off && c.via && c.via.strategy !== 'order');
      if (
        options.skipBudgetWhenCurrentWins
        && pureOrderStrategy
        && (continuingIdx < 0 || !remaining.has(continuingIdx))
      ) {
        const actual = pickModelGroupCandidate(route, facts, pickOpts);
        const optimisticPick = pickModelGroupCandidate(route, optimisticFacts(), pickOpts);
        if (actual.index !== null && optimisticPick.index === actual.index) {
          return facts;
        }
      }

      await Promise.all([...remaining].map(async (idx) => {
        const { fact, wait } = await pendingLocalAcp.get(idx)!.probe();
        facts[idx] = fact;
        if (wait) budgetWaits.set(idx, wait);
        else remaining.delete(idx);
      }));

      if (!options.allowWaitBeyondBudget || remaining.size === 0) return facts;

      while (remaining.size > 0) {
        let targets: number[];
        if (continuingIdx >= 0 && remaining.has(continuingIdx)) {
          targets = [continuingIdx];
        } else {
          const actual = pickModelGroupCandidate(route, facts, pickOpts);
          const optimistic = pickModelGroupCandidate(route, optimisticFacts(), pickOpts);
          const higherPriorityPending =
            options.allowWaitOnHigherPriority
            && optimistic.index !== null
            && remaining.has(optimistic.index)
            && (pureOrderStrategy || (actual.image === 'fallback' && optimistic.image === 'applied')
              || (actual.index !== null && pendingImprovesTier(
                route, route.candidates[optimistic.index], route.candidates[actual.index],
              )));
          if (actual.index === null && optimistic.index !== null) {
            targets = [...remaining];
          } else if (higherPriorityPending && optimistic.index !== null) {
            targets = [optimistic.index];
          } else {
            break;
          }
        }
        const settled = await Promise.race(
          targets.map(async (idx) => ({ idx, fact: await budgetWaits.get(idx)!() })),
        );
        facts[settled.idx] = settled.fact;
        remaining.delete(settled.idx);
        budgetWaits.delete(settled.idx);
      }
      return facts;
    };

    return { facts, settlePending };
  }

  async function resolve(request: ModelGroupResolveRequest, limits?: ModelGroupResolveLimits): Promise<ModelGroupResolveResult> {
    const scope = deps.scope();
    const now = deps.now();
    const allViews = await deps.views();
    const config = deps.config();
    const target = modelGroupRouteFor(config, request.selection, now);
    if (target.outcome === 'missing') return prepare(request, scope, { outcome: 'missing', groupName: target.groupName, trace: [] });
    const { groupName, via } = target;
    const location = request.sshHostId || limits?.readOnlyLocal ? { agentDeviceId: null } : request.location;
    const acceptLocalModel = limits?.acceptLocalModel;
    const autoSwitchCandidate = limits?.autoSwitchCandidate;
    if (autoSwitchCandidate && !modelGroupAutoSwitchFor(config, request.selection)) {
      return { outcome: 'unavailable', groupName, trace: [] };
    }
    const applied = applyProviderUse(
      target.route,
      !request.sshHostId && !limits?.readOnlyLocal && !request.remoteInvocableOnly,
    );
    const augmented = !request.sshHostId && !limits?.readOnlyLocal && !request.remoteInvocableOnly && deps.augmentFailoverRoute
      ? deps.augmentFailoverRoute(applied.route, config)
      : { route: applied.route, failoverCovers: undefined };
    const notUsedHere = withFailoversNotUsedHere(augmented.route, applied.notUsedHere, augmented.failoverCovers);
    const excludeCandidate = limits?.excludeCandidate;
    const route = location || acceptLocalModel || autoSwitchCandidate || excludeCandidate
      ? {
          ...augmented.route,
          candidates: augmented.route.candidates.map(candidate => {
            if (excludeCandidate?.(candidate) || (autoSwitchCandidate && !autoSwitchCandidate(candidate))
              || (location && (candidate.agentDeviceId ?? null) !== location.agentDeviceId)
              || (limits?.readOnlyLocal && candidate.agentKind === 'acp')) return { ...candidate, off: true };
            if (!acceptLocalModel || candidate.agentDeviceId || candidate.agentKind === 'acp') return candidate;
            const view = allViews.find(provider => provider.id === candidate.providerId);
            return view && acceptLocalModel(view, builtinAgentOf(candidate.agentKind), candidate.model)
              ? candidate : { ...candidate, off: true };
          }),
        }
      : augmented.route;
    const needsImage = request.context?.hasImages === true && (route.strategy === 'expiring' || !!route.exceptions?.some((item) => item.when.type === 'image'));
    const views = request.remoteInvocableOnly ? allViews.filter(view =>
      deps.remoteInvocable ? deps.remoteInvocable(view.id) : view.remoteInvocationEnabled === true,
    ) : allViews;
    const [inspected, usageProfile] = await Promise.all([
      inspect(
        route,
        views,
        request.context,
        request.cachedQuota === true,
        request.remoteInvocableOnly === true,
        request.sshHostId,
        request.dryRun === true,
        request.passiveQuota === true,
        undefined,
        false,
        undefined,
        augmented.failoverCovers,
        notUsedHere,
      ),
      usesStrategy(route, 'expiring') && deps.usageProfile
        ? Promise.resolve(deps.usageProfile({ dryRun: request.dryRun === true })).catch(() => null)
        : Promise.resolve(null),
    ]);
    const key = `${scope}\u0000${route.id}`;
    const last = lastPicked.get(key);
    const signature = route.strategy === 'weighted' ? weightSignature(target.route) : undefined;
    const pickOpts = {
      now,
      lastPickedKey: last?.sourceKey,
      lastPickedRowKey: last?.rowKey,
      needsImage,
      context: request.context,
      weightCounters: signature === undefined ? undefined : countersFor(key, signature),
      usageProfile,
    };
    const facts = await inspected.settlePending(pickOpts, {
      skipBudgetWhenCurrentWins: true,
      allowWaitBeyondBudget: request.dryRun !== true && request.passiveQuota !== true,
      allowWaitOnHigherPriority: true,
    });
    const picked = pickModelGroupCandidate(route, facts, pickOpts);
    const exceptions: ModelGroupAppliedException[] = [
      ...via,
      ...(picked.image ? [{ type: picked.image === 'applied' ? 'image' as const : 'imageFallback' as const }] : []),
    ];
    if (scope !== deps.scope()) return { outcome: 'unavailable', groupName, trace: [] };
    if (picked.index === null) {
      if (request.dryRun !== true && request.passiveQuota !== true) {
        const reasons = facts.flatMap((fact) => fact.remoteUnavailableReason ?? []);
        if (reasons.length > 0) deps.reportUnavailableRemoteSources?.(reasons);
      }
      const creditsExcludedSources = picked.creditsExcludedIndices?.map(index => {
        const { providerId, accountId } = route.candidates[index];
        return {
          providerId,
          ...(accountId ? { accountId } : {}),
          ...(facts[index].soleSubscriptionAccount ? { soleAccount: true as const } : {}),
        };
      });
      return prepare(request, scope, {
        outcome: 'unavailable', groupName, trace: picked.trace,
        ...(creditsExcludedSources ? { creditsExcludedSources } : {}),
      });
    }
    const candidate = route.candidates[picked.index];
    const entry = picked.trace[picked.index];
    const chosen = { agentKind: candidate.agentKind, providerId: candidate.providerId, model: candidate.model };
    const { effort, fastMode } = facts[picked.index];
    return prepare(request, scope, {
      outcome: 'routed', groupName,
      route: {
        ...chosen,
        ...(candidate.agentDeviceId ? { agentDeviceId: candidate.agentDeviceId } : {}),
        ...(candidate.accountId ? { accountId: candidate.accountId } : {}),
        ...(effort ? { effort } : {}),
        ...(fastMode ? { fastMode } : {}),
      },
      modelName: entry.modelName, sourceName: entry.sourceName,
      why: entry.why, quota: entry.quota, trace: picked.trace,
      ...(exceptions.length > 0 ? { exceptions } : {}),
    }, {
      routeId: route.id,
      rowKey: modelGroupCandidateRowKey(candidate),
      weightStep: picked.weightStep && signature !== undefined ? { step: picked.weightStep, signature } : undefined,
    });
  }

  async function pickWithRouteState(input: ModelGroupStatefulPickInput): Promise<ModelGroupStatefulPick> {
    const scope = deps.scope();
    const { route, facts, selection, groupName } = input;
    const usageProfile = usesStrategy(route, 'expiring') && deps.usageProfile
      ? await Promise.resolve(deps.usageProfile()).catch(() => null)
      : null;
    const key = `${scope}\u0000${route.id}`;
    const last = lastPicked.get(key);
    const signature = route.strategy === 'weighted' ? weightSignature(route) : undefined;
    const pick = pickModelGroupCandidate(route, facts, {
      now: deps.now(),
      lastPickedKey: last?.sourceKey,
      lastPickedRowKey: last?.rowKey,
      needsImage: input.needsImage,
      context: input.context,
      weightCounters: signature === undefined ? undefined : countersFor(key, signature),
      usageProfile,
    });
    if (pick.index === null || scope !== deps.scope()) return { pick };
    const candidate = route.candidates[pick.index];
    const entry = pick.trace[pick.index];
    const { effort, fastMode } = facts[pick.index];
    const exceptions: ModelGroupAppliedException[] = [
      ...input.via,
      ...(pick.image ? [{ type: pick.image === 'applied' ? 'image' as const : 'imageFallback' as const }] : []),
    ];
    const prepared = prepare({ selection }, scope, {
      outcome: 'routed', groupName,
      route: {
        agentKind: candidate.agentKind, providerId: candidate.providerId, model: candidate.model,
        ...(candidate.agentDeviceId ? { agentDeviceId: candidate.agentDeviceId } : {}),
        ...(candidate.accountId ? { accountId: candidate.accountId } : {}),
        ...(effort ? { effort } : {}),
        ...(fastMode ? { fastMode } : {}),
      },
      modelName: entry.modelName, sourceName: entry.sourceName,
      why: entry.why, quota: entry.quota, trace: pick.trace,
      ...(exceptions.length > 0 ? { exceptions } : {}),
    }, {
      routeId: route.id,
      rowKey: modelGroupCandidateRowKey(candidate),
      weightStep: pick.weightStep && signature !== undefined ? { step: pick.weightStep, signature } : undefined,
      countsUsage: false,
    });
    return { pick, ...(prepared.decisionId ? { decisionId: prepared.decisionId } : {}) };
  }

  async function candidateFacts(
    route: ModelGroupRoute,
    context?: ModelGroupResolveRequest['context'],
    options?: ModelGroupCandidateFactsOptions,
  ): Promise<ModelGroupCandidateFacts[]> {
    const applied = applyProviderUse(route, !options?.sshHostId && !options?.remoteInvocableOnly, options?.failoverCovers);
    const appliedKeys = new Map(route.candidates.map((candidate, index) =>
      [modelGroupCandidateKey(candidate), modelGroupCandidateKey(applied.route.candidates[index])]));
    const appliedKey = (key: string) => appliedKeys.get(key) ?? key;
    const failoverCovers = options?.failoverCovers
      && new Map([...options.failoverCovers].map(([key, covered]) => [key, covered.map(appliedKey)]));
    const notUsedHere = withFailoversNotUsedHere(applied.route, applied.notUsedHere, failoverCovers);
    const continuingSourceKey = options?.continuingSourceKey && appliedKey(options.continuingSourceKey);
    const boundQuotaSource = options?.boundQuotaSource
      && { ...options.boundQuotaSource, key: appliedKey(options.boundQuotaSource.key) };
    const inspected = await inspect(
      applied.route,
      await deps.views(),
      context,
      options?.cachedQuota === true,
      options?.remoteInvocableOnly === true,
      options?.sshHostId,
      false,
      false,
      continuingSourceKey,
      options?.freshQuota === true,
      boundQuotaSource,
      failoverCovers,
      notUsedHere,
    );
    const needsImage = context?.hasImages === true && (route.strategy === 'expiring' || !!applied.route.exceptions?.some((item) => item.when.type === 'image'));
    const continuingIdx = continuingSourceKey
      ? applied.route.candidates.findIndex((candidate) => modelGroupCandidateKey(candidate) === continuingSourceKey)
      : -1;
    const facts = await inspected.settlePending(
      { now: deps.now(), needsImage, context },
      {
        skipBudgetWhenCurrentWins: false,
        allowWaitBeyondBudget: true,
        allowWaitOnHigherPriority: false,
        continuingIdx,
      },
    );
    return facts.map((fact, index) => {
      const covered = fact.sameAccountFailoverFor && options?.failoverCovers?.get(modelGroupCandidateKey(route.candidates[index]));
      return covered ? { ...fact, sameAccountFailoverFor: covered } : fact;
    });
  }

  function dispose(): void {
    pending.clear();
    lastPicked.clear();
    weightCounters.clear();
  }

  return { resolve, commit, discard: (decisionId: string) => pending.delete(decisionId), candidateFacts, pickWithRouteState, dispose };
}
