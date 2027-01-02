import { isSharedTaskPeer } from '@cindy/device-link';
import { clampEffortToSupported, nearestSupportedEffort, type Effort as CatalogEffort } from '@cindy/model-providers';
import { pluginEngineKeyFromProviderId } from './pluginEngines.js';
import type { ProviderShareQuotaAccount } from './providerShareInsights.js';
import { isProviderShareAgentDeviceId } from './providerShare.js';
import { ROUTE_STRATEGIES, type RouteStrategy } from './routeStrategy.js';

export const MODEL_GROUPS_IPC = {
  GET: 'model-groups:get',
  SET: 'model-groups:set',
  RESOLVE: 'model-groups:resolve',
  COMMIT: 'model-groups:commit',
  BIND_SESSION: 'model-groups:bind-session',
  UNBIND_SESSION: 'model-groups:unbind-session',
  GET_SESSION_BINDING: 'model-groups:get-session-binding',
  SWITCH_OFFER: 'model-groups:switch-offer',
  APPLY_SWITCH_OFFER: 'model-groups:apply-switch-offer',
  ROUTE_NOTE: 'model-groups:route-note',
  ALIGNMENT_PLAN: 'model-groups:alignment-plan',
  ALIGNMENT_APPLY: 'model-groups:alignment-apply',
  ALIGNMENT_UNDO: 'model-groups:alignment-undo',
  ALIGNMENT_PENDING: 'model-groups:alignment-pending',
} as const;

export const MODEL_GROUPS_REMOTE_CHANNELS = [
  MODEL_GROUPS_IPC.GET,
  MODEL_GROUPS_IPC.RESOLVE,
  MODEL_GROUPS_IPC.COMMIT,
  MODEL_GROUPS_IPC.BIND_SESSION,
  MODEL_GROUPS_IPC.UNBIND_SESSION,
  MODEL_GROUPS_IPC.GET_SESSION_BINDING,
  MODEL_GROUPS_IPC.SWITCH_OFFER,
  MODEL_GROUPS_IPC.ROUTE_NOTE,
] as const;

export type ModelGroupDeferredChoice = {
  effort?: string;
  taskEffort?: true;
  fastMode?: boolean | 'ultrafast';
  location?: { agentDeviceId: string | null };
};

export interface ModelGroupBindSessionRequest {
  sessionId: string;
  selection: ModelGroupSelection;
  route?: Pick<ModelGroupResolvedRoute, 'agentKind' | 'providerId' | 'model' | 'agentDeviceId' | 'accountId'>;
  taskEffort?: boolean;
  taskEffortLevel?: string;
  deferSelection?: ModelGroupDeferredChoice;
  confirmBinding?: true;
}

export type ModelGroupBindSessionResult = { deferred: true } | void | {
  deferred: false;
  sessionId: string;
  selection: ModelGroupSelection;
  pickedKey: string;
  taskEffort?: true;
  taskEffortLevel?: string;
};

export interface ModelGroupGetOptions {
  includeSourceRoutes?: boolean;
}

export interface ModelGroupSessionBindingView {
  selection: ModelGroupSelection;
  routeName: string;
  parentId?: string;
  parentName?: string;
  isSourceRoute?: boolean;
  autoSwitch: boolean;
  pendingSwitch?: boolean;
  currentSelection?: ModelGroupSelection;
  pendingAccountId?: string;
  alignmentTarget?: Pick<ModelGroupResolvedRoute, 'agentKind' | 'providerId' | 'model' | 'accountId' | 'agentDeviceId'>;
  currentAccountId?: string;
  taskEffort?: true;
  taskEffortLevel?: string;
  deferredEffort?: string;
  deferredFastMode?: boolean | 'ultrafast';
}

export interface ModelGroupSessionListBindingView {
  modelGroupBinding: ModelGroupSessionBindingView | null;
  modelGroupCurrentBinding: {
    currentSelection: ModelGroupSelection;
    parentId?: string;
    currentAccountId?: string;
  } | null;
}

export type ModelGroupAlignmentActivityWindow = '1' | '3' | '7';

export interface ModelGroupAlignmentPlanView {
  planId: string;
  total: number;
  unassigned: number;
  sources: { key: string; actual: number; target: number | null; projected: number; retiring?: true }[];
  aligned: boolean | null;
  moves: { sessionId: string; title: string; from: string; to: string; targetKey: string }[];
  blocked: ('context' | 'unavailable' | 'engine' | 'running' | 'pending')[];
  details?: ModelGroupAlignmentDetails;
}

export type ModelGroupAlignmentStayReason = 'running' | 'at-target' | 'pending' | 'unassigned' | 'context' | 'unavailable' | 'engine' | 'not-needed';
export type ModelGroupAlignmentMoveReason = 'cache-expired' | 'shorter' | 'account-only' | 'recently-aligned';

export interface ModelGroupAlignmentTaskView {
  sessionId: string;
  title: string;
  model: string;
  agentKind: ModelGroupAgentKind;
  activeAt: number;
  running: boolean;
  providerId?: string;
  source?: string;
  destination?: { source: string; model: string; providerId?: string; agentDeviceId?: string; accountId?: string };
  reasons?: ModelGroupAlignmentMoveReason[];
  fromDisabledSource?: true;
  stayReason?: ModelGroupAlignmentStayReason;
}

export interface ModelGroupAlignmentDetails {
  older: number;
  otherComputers?: number;
  retiringSources?: { key: string; count: number }[];
  actualRatio: number[];
  targetRatio: number[];
  pending: (ModelGroupAlignmentTaskView & { planId: string })[];
  proposed: ModelGroupAlignmentTaskView[];
  unchanged: ModelGroupAlignmentTaskView[];
  unchangedCounts: { reason: ModelGroupAlignmentStayReason; count: number }[];
  sources: ModelGroupAlignmentPlanView['sources'];
}

export interface ModelGroupAlignmentPendingView {
  sessionId: string;
  planId: string;
  targetKey: string;
}

export const DEFAULT_PROMPT_CACHE_TTL_MS = 5 * 60_000;

export const MODEL_GROUP_REVISIT_IDLE_MS = 24 * 60 * 60_000;
export const MODEL_GROUP_REVISIT_CONTEXT_SHARE = 0.6;

export function promptCacheTtlMsForProvider(provider?: {
  type?: string | null;
  id?: string | null;
  model?: string | null;
}): number {
  const id = (provider?.id ?? '').toLowerCase();
  const type = (provider?.type ?? '').toLowerCase();
  const model = (provider?.model ?? '').toLowerCase();
  if (type === 'anthropic' || id.includes('anthropic') || id.includes('claude') || model.includes('claude')) {
    return 5 * 60_000;
  }
  if (type === 'openai' || id.includes('openai') || id.includes('codex') || model.includes('gpt-')) {
    return 5 * 60_000;
  }
  if (type === 'google' || type === 'gemini' || id.includes('gemini') || model.includes('gemini')) {
    return 5 * 60_000;
  }
  return DEFAULT_PROMPT_CACHE_TTL_MS;
}

export const MODEL_GROUP_STRATEGIES = ROUTE_STRATEGIES;
export type ModelGroupStrategy = RouteStrategy;

const LEGACY_STRATEGY: Record<ModelGroupStrategy, 'expiring' | 'order' | 'rotate' | 'cheapest'> = {
  expiring: 'expiring', order: 'order', rotate: 'rotate', cheapest: 'cheapest',
  drain: 'order', headroom: 'expiring', weighted: 'rotate',
};

export interface ModelGroupsRemoteConfig extends ModelGroupsConfig {
  expandedRoutes?: ModelGroupRoute[];
}

function legacyStrategyRoute<T extends { strategy: ModelGroupStrategy }>(route: T): T {
  return LEGACY_STRATEGY[route.strategy] === route.strategy
    ? route
    : { ...route, strategy: LEGACY_STRATEGY[route.strategy], pick: route.strategy };
}

function withoutCreditsSetting<T extends { allowCredits?: true }>(source: T): T {
  if (source.allowCredits !== true) return source;
  const { allowCredits: _allowCredits, ...rest } = source;
  return rest as T;
}

function legacyRemoteModelRoute(route: ModelGroupRoute): ModelGroupRoute {
  return legacyStrategyRoute({ ...route, candidates: route.candidates.map(withoutCreditsSetting) });
}

export function modelGroupsConfigForRemote(
  config: ModelGroupsConfig,
  options?: ModelGroupGetOptions,
): ModelGroupsRemoteConfig {
  const routes = config.routes
    .filter((route) => !route.hidden && !route.parent)
    .map(legacyRemoteModelRoute);
  if (!options?.includeSourceRoutes) return { routes };
  const sourceRoutes = (config.sourceRoutes ?? [])
    .filter((route) => !route.hidden)
    .map((route) => Object.fromEntries(Object.entries(route).filter(([key]) => key !== 'modelShown' && key !== 'stoppedModels' && key !== 'accountSettings' && key !== 'sourceOrder' && key !== 'note')) as ModelGroupSourceRoute)
    .map((route) => legacyStrategyRoute({ ...route, sources: route.sources.map(withoutCreditsSetting) }));
  const expandedRoutes = config.routes
    .filter((route) => !route.hidden && !!route.parent)
    .map(legacyRemoteModelRoute);
  return {
    routes,
    ...(sourceRoutes.length > 0 ? { sourceRoutes } : {}),
    ...(expandedRoutes.length > 0 ? { expandedRoutes } : {}),
  };
}

export function modelGroupsConfigFromRemote(raw: unknown): ModelGroupsConfig {
  const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const baseRoutes = Array.isArray(value.routes) ? value.routes : [];
  const expandedRoutes = Array.isArray(value.expandedRoutes) ? value.expandedRoutes : [];
  if (expandedRoutes.length === 0) return normalizeModelGroupsConfig(raw);
  return normalizeModelGroupsConfig({
    ...value,
    routes: [...baseRoutes, ...expandedRoutes],
  });
}

const LEGACY_WHY: Partial<Record<ModelGroupTraceWhy, ModelGroupTraceWhy>> = {
  drain: 'order',
  drainNext: 'order',
  headroom: 'expiring',
  weighted: 'rotate',
  usageHabit: 'expiring',
  autoBalance: 'expiring',
  lessBusy: 'expiring',
  paygFallback: 'order',
  paygReserve: 'standby',
  secondaryFallback: 'order',
  secondaryReserve: 'standby',
  tierFallback: 'order',
  tierReserve: 'standby',
  creditsFallback: 'soonest',
  belowReserve: 'limited',
  cooldown: 'unavailable',
  notUsedHere: 'off',
};

type WithPickWhy<T> = T & { pickWhy?: ModelGroupTraceWhy };

function legacyWhy<T extends { why: ModelGroupTraceWhy }>(entry: T): WithPickWhy<T> {
  const legacy = LEGACY_WHY[entry.why];
  return legacy ? { ...entry, why: legacy, pickWhy: entry.why } : entry;
}

function realWhy<T extends { why: ModelGroupTraceWhy }>(entry: WithPickWhy<T>): T {
  const { pickWhy, ...rest } = entry;
  const known = typeof pickWhy === 'string' && (Object.keys(LEGACY_WHY) as string[]).includes(pickWhy);
  return (known ? { ...rest, why: pickWhy } : rest) as unknown as T;
}

export function modelGroupResolveResultForRemote(result: ModelGroupResolveResult): ModelGroupResolveResult {
  const trace = result.trace.map(legacyWhy);
  if (result.outcome === 'routed') return { ...legacyWhy(result), trace };
  const { creditsExcludedSources, ...remoteResult } = result;
  const blockedFallbackProviderIds = [...new Set(creditsExcludedSources
    ?.filter(source => source.soleAccount).map(source => source.providerId))];
  return { ...remoteResult, trace, ...(blockedFallbackProviderIds.length ? { blockedFallbackProviderIds } : {}) };
}

export function modelGroupResolveResultFromRemote(result: ModelGroupResolveResult): ModelGroupResolveResult {
  const trace = (result.trace ?? []).map((entry) => realWhy(entry as WithPickWhy<ModelGroupTraceEntry>));
  return result.outcome === 'routed'
    ? { ...realWhy(result as WithPickWhy<typeof result>), trace }
    : { ...result, trace };
}

export type ModelGroupAgentKind = 'cc' | 'codex' | 'pi' | 'acp';

export const MODEL_GROUP_TIERS = ['primary', 'secondary', 'fallback'] as const;
export type ModelGroupTier = (typeof MODEL_GROUP_TIERS)[number];
export const DEFAULT_MODEL_GROUP_TIER: ModelGroupTier = 'primary';

export function modelGroupTier(value: unknown): ModelGroupTier | undefined {
  return value === 'primary' || value === 'secondary' || value === 'fallback' ? value : undefined;
}

export interface ModelGroupCandidate {
  agentKind: ModelGroupAgentKind;
  providerId: string;
  model: string;
  agentDeviceId?: string;
  accountId?: string;
  off?: boolean;
  weight?: number;
  tier?: ModelGroupTier;
  effort?: string;
  allowCredits?: true;
  reservePercent?: number;
  merged?: { id: string; model: string };
  via?: {
    key: string;
    sourceRouteId?: string;
    strategy: ModelGroupStrategy;
    name: string;
    weight?: number;
    tier?: ModelGroupTier;
    reservePercent?: number;
  };
}

export type ModelGroupException =
  | { when: { type: 'image' }; use: 'vision' }
  | { when: { type: 'hours'; from: number; to: number; days?: number[] }; use: { type: 'route'; routeId: string } };

export interface ModelGroupRoute {
  id: string;
  name: string;
  note?: string;
  strategy: ModelGroupStrategy;
  candidates: ModelGroupCandidate[];
  exceptions?: ModelGroupException[];
  effort?: string;
  autoSwitch?: false;
  reservePercent?: number;
  parent?: {
    id: string;
    name: string;
    model?: string;
  };
  hidden?: true;
  shown?: true;
}

export interface ModelGroupSource {
  providerId: string;
  agentDeviceId?: string;
  accountId?: string;
  off?: boolean;
  weight?: number;
  tier?: ModelGroupTier;
  allowCredits?: true;
  sameModelsOnly?: true;
}

export interface ModelGroupAccountSettings {
  providerId: string;
  accountId: string;
  off?: boolean;
  weight?: number;
  tier?: ModelGroupTier;
  allowCredits?: true;
}

export function isMergedRouteSource(source: Pick<ModelGroupSource, 'off' | 'sameModelsOnly'>): boolean {
  return !source.off && !source.sameModelsOnly;
}

export interface ModelGroupSourceRoute {
  id: string;
  name: string;
  note?: string;
  strategy: ModelGroupStrategy;
  sources: ModelGroupSource[];
  accountSettings?: ModelGroupAccountSettings[];
  sourceOrder?: string[];
  effort?: string;
  autoSwitch?: false;
  reservePercent?: number;
  exceptions?: ModelGroupException[];
  modelShown?: Record<string, boolean>;
  stoppedModels?: { model: string; name: string }[];
  auto?: true;
  customName?: true;
  hidden?: true;
}

export function replaceModelGroupSources(route: ModelGroupSourceRoute, sources: ModelGroupSource[]): ModelGroupSourceRoute {
  const { accountSettings: _settings, sourceOrder: _order, ...rest } = route;
  return { ...rest, sources };
}

export interface ModelGroupsConfig {
  localRevision?: string | null;
  routes: ModelGroupRoute[];
  sourceRoutes?: ModelGroupSourceRoute[];
  hiddenAuto?: string[];
  autoName?: Record<string, string>;
  autoStrategy?: Record<string, ModelGroupStrategy>;
  autoSwitchOff?: string[];
  autoReservePercent?: Record<string, number>;
  autoEffort?: Record<string, ModelGroupEffort>;
  autoSources?: Record<string, ModelGroupSource[]>;
  autoExceptions?: Record<string, ModelGroupException[]>;
  autoModelPriorities?: Record<string, number>;
  autoModelShown?: Record<string, Record<string, boolean>>;
}

export const SOURCE_ROUTE_METADATA_FIELDS = ['name', 'strategy', 'effort', 'autoSwitch', 'reservePercent', 'exceptions', 'modelShown'] as const;

export type ModelGroupSourceRowEdit =
  | { id: string; change: 'order' }
  | { id: string; change: 'setting'; key: string; field: 'off' | 'weight' | 'tier' | 'allowCredits' };

export type ModelGroupSourceRouteEdit = ModelGroupSourceRowEdit
  | { id: string; change: 'metadata' | 'members' | 'remove'; metadataFields?: (typeof SOURCE_ROUTE_METADATA_FIELDS[number])[] };

export interface ModelGroupsSettingsUpdate extends ModelGroupsConfig {
  sourceRouteEdits?: ModelGroupSourceRouteEdit[];
}

export function sourceRouteModelShown(route: Pick<ModelGroupSourceRoute, 'modelShown'>, child: Pick<ModelGroupRoute, 'parent'>, membersShow: boolean): boolean {
  const model = child.parent?.model;
  return (model ? route.modelShown?.[model] : undefined) ?? membersShow;
}

export function modelGroupAutoSwitchOn(route: Pick<ModelGroupRoute, 'autoSwitch'>): boolean {
  return route.autoSwitch !== false;
}

export function modelGroupAutoSwitchFor(config: ModelGroupsConfig, selection: ModelGroupSelection | null | undefined): boolean {
  const route = findModelGroupRoute(config, selection);
  return !!route && modelGroupAutoSwitchOn(route);
}

export const MODEL_GROUP_AUTO_PREFIX = 'auto:';
export const MODEL_GROUP_EXPANDED_PREFIX = 'src:';
export const SOURCE_ROUTE_PROVIDER_PREFIX = 'sroute:';
export const isAutoModelGroupId = (id: string): boolean => id.startsWith(MODEL_GROUP_AUTO_PREFIX);
export const isExpandedModelGroupId = (id: string): boolean => id.startsWith(MODEL_GROUP_EXPANDED_PREFIX);
export const isSourceRouteProviderId = (providerId: string | null | undefined): boolean =>
  typeof providerId === 'string' && providerId.startsWith(SOURCE_ROUTE_PROVIDER_PREFIX);

export const MODEL_GROUPS_DEFAULTS: ModelGroupsConfig = { routes: [] };

export const MODEL_GROUP_EXPANDED_LIMIT = 512;
export const MODEL_GROUP_HIDDEN_AUTO_LIMIT = 128;
export const MODEL_GROUP_MODEL_SHOWN_LIMIT = 256;

export const MODEL_GROUP_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ModelGroupEffort = (typeof MODEL_GROUP_EFFORTS)[number];
export const DEFAULT_MODEL_GROUP_EFFORT: ModelGroupEffort = 'medium';

export const MAX_MODEL_GROUP_RESERVE_PERCENT = 99;
export const MODEL_GROUP_RESERVE_PERCENTS = [10, 20, 30, 50] as const;
export const RECOMMENDED_MODEL_GROUP_RESERVE_PERCENT = 10;

export function sanitizeModelGroupReservePercent(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined;
  return value >= 1 && value <= MAX_MODEL_GROUP_RESERVE_PERCENT ? value : undefined;
}

export const MODEL_GROUP_SOURCE_PREFERENCE_LIMIT = 512;
export const MODEL_GROUP_LIMITS = { routes: 32, candidates: 16, exceptions: 8, name: 40, note: 300, id: 64, field: 256, effort: 32, weight: 1000 } as const;

export function sanitizeModelGroupNote(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, MODEL_GROUP_LIMITS.note)
    .trim();
  return cleaned || undefined;
}

export interface ModelGroupSelection {
  type: 'route';
  id: string;
  deviceId?: string;
}

export interface ModelGroupRouteNote {
  pluginName: string;
  outcome: 'routed' | 'kept';
  modelName: string;
  effort?: string;
  reason?: string;
  why?: 'unavailable-route';
  source: 'model-group';
}

export type ModelGroupTraceState = 'picked' | 'standby' | 'skipped';
export type ModelGroupTraceWhy =
  | 'expiring' | 'order' | 'rotate' | 'cheapest' | 'cheapestFree' | 'only' | 'soonest'
  | 'drain' | 'drainNext' | 'headroom' | 'weighted'
  | 'usageHabit' | 'autoBalance' | 'lessBusy' | 'secondaryFallback' | 'paygFallback' | 'tierFallback' | 'creditsFallback'
  | 'standby' | 'secondaryReserve' | 'paygReserve' | 'tierReserve'
  | 'off' | 'notUsedHere' | 'unavailable' | 'cooldown' | 'limited' | 'belowReserve' | 'tight' | 'noVision';

export interface ModelGroupTraceQuota {
  usedPercent: number;
  resetAtMs: number | null;
  windowMs: number;
}

export interface ModelGroupTraceEntry {
  agentKind: ModelGroupAgentKind;
  providerId: string;
  model: string;
  agentDeviceId?: string;
  accountId?: string;
  modelName: string;
  sourceName: string;
  state: ModelGroupTraceState;
  why: ModelGroupTraceWhy;
  quota: ModelGroupTraceQuota | null;
  limitedUntilMs?: number | null;
  coolingUntilMs?: number;
  cooldownRemainingSeconds?: number;
  cooldownKind?: 'connection' | 'billing' | 'model' | 'device';
  cooldownScope?: 'device' | 'provider' | 'account' | 'model';
  reservePercent?: number;
}

export interface ModelGroupResolvedRoute {
  agentKind: ModelGroupAgentKind;
  providerId: string;
  model: string;
  agentDeviceId?: string;
  accountId?: string;
  effort?: string;
  fastMode?: true | 'ultrafast';
}

export interface ModelGroupAppliedException {
  type: 'image' | 'imageFallback' | 'hours';
  viaRouteName?: string;
}

interface ModelGroupFallbackExclusions {
  blockedFallbackProviderIds?: string[];
  creditsExcludedSources?: { providerId: string; accountId?: string; soleAccount?: true }[];
}

export type ModelGroupResolveResult = {
  sharedQuotaAccounts?: Record<string, Pick<ProviderShareQuotaAccount, 'state' | 'windows' | 'capacityTier'>[]>;
  decisionId?: string;
  supportsDeferredSessionSelection?: true;
} & (
  | {
      outcome: 'routed';
      groupName: string;
      route: ModelGroupResolvedRoute;
      modelName: string;
      sourceName: string;
      why: ModelGroupTraceWhy;
      quota: ModelGroupTraceQuota | null;
      trace: ModelGroupTraceEntry[];
      exceptions?: ModelGroupAppliedException[];
    }
  | {
      outcome: 'missing' | 'unavailable';
      groupName: string;
      trace: ModelGroupTraceEntry[];
    } & ModelGroupFallbackExclusions);

export function isCreditsExcludedFallback(
  result: ModelGroupResolveResult | ({ outcome?: string } & ModelGroupFallbackExclusions) | null | undefined,
  fallback: { providerId: string | null; accountId?: string },
): boolean {
  if (result?.outcome !== 'unavailable') return false;
  if (fallback.accountId === undefined && fallback.providerId && result.blockedFallbackProviderIds?.includes(fallback.providerId)) return true;
  return result.creditsExcludedSources?.some(source =>
    source.providerId === fallback.providerId && (fallback.accountId !== undefined
      ? source.accountId === fallback.accountId || (source.accountId === undefined && source.soleAccount === true)
      : source.soleAccount === true)) === true;
}

export function isBelowReserveUnavailable(result: ModelGroupResolveResult | { outcome?: string; trace?: unknown } | null | undefined): boolean {
  return result?.outcome === 'unavailable' && Array.isArray(result.trace) && result.trace.some((entry: unknown) => {
    if (!entry || typeof entry !== 'object') return false;
    const { state, why, reservePercent } = entry as Partial<ModelGroupTraceEntry>;
    return state === 'skipped'
      && (why === 'belowReserve' || (why === 'limited' && sanitizeModelGroupReservePercent(reservePercent) !== undefined));
  });
}

export interface ModelGroupSwitchOffer {
  groupName: string;
  selection: ModelGroupSelection;
  agentKind: ModelGroupAgentKind;
  providerId: string;
  model: string;
  agentDeviceId?: string;
  accountId?: string;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  modelName: string;
  sourceName: string;
  crossEngine: boolean;
  crossLocation?: boolean;
}

export type ModelGroupApplySwitchOfferResult = 'switched' | 'stale' | 'failed';

export interface ModelGroupResolveRequest {
  existingSession?: true;
  selection: ModelGroupSelection;
  dryRun?: boolean;
  cachedQuota?: boolean;
  passiveQuota?: boolean;
  context?: {
    scheduled?: boolean;
    hasImages?: boolean;
    effort?: string;
    fastMode?: true | 'ultrafast';
    taskEffort?: true;
  };
  location?: { agentDeviceId: string | null };
  remoteInvocableOnly?: boolean;
  sshHostId?: string;
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function agentKind(value: unknown): ModelGroupAgentKind | null {
  return value === 'cc' || value === 'codex' || value === 'pi' || value === 'acp' ? value : null;
}

function canConfigureSourceCredits(deviceId: string | undefined): boolean {
  return !isProviderShareAgentDeviceId(deviceId) && !isSharedTaskPeer(deviceId);
}

function candidate(raw: unknown): ModelGroupCandidate | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const kind = agentKind(value.agentKind);
  const providerId = text(value.providerId, MODEL_GROUP_LIMITS.field);
  const model = text(value.model, MODEL_GROUP_LIMITS.field);
  if (!kind || !providerId || !model) return null;
  if (kind === 'acp' && !pluginEngineKeyFromProviderId(providerId)) return null;
  let agentDeviceId: string | undefined;
  if (value.agentDeviceId !== undefined && value.agentDeviceId !== null) {
    agentDeviceId = modelGroupAgentDeviceId(value.agentDeviceId) ?? undefined;
    if (!agentDeviceId) return null;
  }
  let accountId: string | undefined;
  if (value.accountId !== undefined && value.accountId !== null) {
    if (agentDeviceId) return null;
    accountId = modelGroupAccountId(value.accountId) ?? undefined;
    if (!accountId) return null;
  }
  const weight = modelGroupWeight(value.weight);
  const tier = modelGroupTier(value.tier);
  const effort = text(value.effort, MODEL_GROUP_LIMITS.effort);
  const mergedRaw = value.merged && typeof value.merged === 'object' ? value.merged as Record<string, unknown> : null;
  const mergedId = mergedRaw ? text(mergedRaw.id, MODEL_GROUP_LIMITS.id) : '';
  const mergedModel = mergedRaw ? text(mergedRaw.model, MODEL_GROUP_LIMITS.field) : '';
  return {
    agentKind: kind, providerId, model,
    ...(agentDeviceId ? { agentDeviceId } : {}),
    ...(accountId ? { accountId } : {}),
    ...(mergedId && mergedModel ? { merged: { id: mergedId, model: mergedModel } } : {}),
    ...(value.off === true ? { off: true } : {}),
    ...(weight !== 1 ? { weight } : {}),
    ...(tier ? { tier } : {}),
    ...(effort ? { effort } : {}),
    ...(canConfigureSourceCredits(agentDeviceId) && !mergedId && value.allowCredits === true ? { allowCredits: true as const } : {}),
  };
}

const KNOWN_CATALOG_EFFORTS_MAP: Record<CatalogEffort, true> = {
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
  ultra: true,
  persistent: true,
};
const KNOWN_CATALOG_EFFORTS: ReadonlySet<string> = new Set(Object.keys(KNOWN_CATALOG_EFFORTS_MAP));
const CUSTOM_MODEL_GROUP_EFFORTS: ReadonlySet<string> = new Set(MODEL_GROUP_EFFORTS);

export function isModelGroupTaskEffort(value: unknown): value is CatalogEffort {
  return typeof value === 'string' && KNOWN_CATALOG_EFFORTS.has(value);
}

export function sanitizeModelGroupRouteEffort(value: string | null | undefined): ModelGroupEffort | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) return null;
  if (CUSTOM_MODEL_GROUP_EFFORTS.has(trimmed)) return trimmed as ModelGroupEffort;
  if (!KNOWN_CATALOG_EFFORTS.has(trimmed)) return null;
  const clamped = nearestSupportedEffort(trimmed, MODEL_GROUP_EFFORTS)
    ?? clampEffortToSupported(trimmed, MODEL_GROUP_EFFORTS);
  return clamped && CUSTOM_MODEL_GROUP_EFFORTS.has(clamped) ? (clamped as ModelGroupEffort) : null;
}

export function modelGroupRouteEffort(
  route: Pick<ModelGroupRoute, 'effort' | 'parent' | 'candidates'>,
): string | null {
  if (route.parent) return route.effort || null;
  const direct = sanitizeModelGroupRouteEffort(route.effort);
  if (direct) return direct;
  const enabledEfforts = route.candidates
    .filter((item) => !item.off)
    .map((item) => sanitizeModelGroupRouteEffort(item.effort));
  if (
    enabledEfforts.length > 0
    && enabledEfforts.every((item): item is ModelGroupEffort => item !== null && item === enabledEfforts[0])
  ) {
    return enabledEfforts[0];
  }
  return DEFAULT_MODEL_GROUP_EFFORT;
}

export function modelGroupCandidateEffort(
  route: Pick<ModelGroupRoute, 'effort' | 'parent'> & { candidates?: readonly Pick<ModelGroupCandidate, 'effort' | 'off'>[] },
  candidate: Pick<ModelGroupCandidate, 'effort'>,
): string | null {
  if (route.parent) return candidate.effort || route.effort || null;
  const direct = sanitizeModelGroupRouteEffort(candidate.effort);
  if (direct) return direct;
  return route.candidates
    ? (modelGroupRouteEffort({ effort: route.effort, parent: route.parent, candidates: route.candidates as ModelGroupCandidate[] })
        ?? DEFAULT_MODEL_GROUP_EFFORT)
    : (sanitizeModelGroupRouteEffort(route.effort) ?? DEFAULT_MODEL_GROUP_EFFORT);
}

export function modelGroupUniformEffort(
  route: Pick<ModelGroupRoute, 'effort' | 'parent' | 'candidates'>,
): string | null {
  if (route.parent) return route.effort || null;
  const enabled = route.candidates.filter((item) => !item.off);
  if (enabled.length === 0) return modelGroupRouteEffort(route);
  const efforts = enabled.map((item) => modelGroupCandidateEffort(route, item));
  const first = efforts[0] ?? null;
  if (!first) return null;
  return efforts.every((item) => item === first) ? first : null;
}

export function modelGroupEffortChain(
  route: Pick<ModelGroupRoute, 'effort' | 'parent'>,
  candidate: Pick<ModelGroupCandidate, 'effort'>,
  context?: Pick<NonNullable<ModelGroupResolveRequest['context']>, 'effort' | 'taskEffort'>,
): string[] {
  const candidateTarget = !route.parent ? sanitizeModelGroupRouteEffort(candidate.effort) : null;
  const routeTarget = route.parent
    ? route.effort
    : (sanitizeModelGroupRouteEffort(route.effort) ?? DEFAULT_MODEL_GROUP_EFFORT);
  const chain = [
    context?.taskEffort ? context.effort : undefined,
    candidateTarget ?? undefined,
    routeTarget,
    route.parent ? context?.effort : undefined,
  ];
  return chain.filter((value, index): value is string => !!value && chain.indexOf(value) === index);
}

function clampEffortForTarget(target: string, supportedEfforts: readonly string[]): string | undefined {
  if (supportedEfforts.includes(target)) return target;
  if (!KNOWN_CATALOG_EFFORTS.has(target)) return undefined;
  return nearestSupportedEffort(target, supportedEfforts)
    ?? clampEffortToSupported(target, supportedEfforts)
    ?? undefined;
}

export function resolveModelGroupCandidateEffort(
  route: Pick<ModelGroupRoute, 'effort' | 'parent'> & { candidates?: readonly Pick<ModelGroupCandidate, 'effort' | 'off'>[] },
  candidate: Pick<ModelGroupCandidate, 'effort'>,
  supportedEfforts: readonly string[],
  context?: Pick<NonNullable<ModelGroupResolveRequest['context']>, 'effort' | 'taskEffort'>,
): string | undefined {
  if (supportedEfforts.length === 0) return undefined;
  if (context?.taskEffort && context.effort) {
    const clamped = clampEffortForTarget(context.effort, supportedEfforts);
    if (clamped) return clamped;
  }
  if (!route.parent) {
    const target = modelGroupCandidateEffort(route, candidate) ?? DEFAULT_MODEL_GROUP_EFFORT;
    return clampEffortForTarget(target, supportedEfforts);
  }
  return modelGroupEffortChain(route, candidate, context)
    .find((value) => supportedEfforts.includes(value));
}

export function modelGroupUsesAlignment(strategy: ModelGroupStrategy): boolean {
  return strategy === 'weighted' || strategy === 'rotate';
}

export function modelGroupWeight(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
  return Math.min(MODEL_GROUP_LIMITS.weight, Math.max(1, Math.round(value)));
}

export function modelGroupAgentDeviceId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return id && id.length <= MODEL_GROUP_LIMITS.field ? id : null;
}

const ACCOUNT_ID_PATTERN = /^[a-zA-Z0-9:._-]{1,128}$/;

export function modelGroupAccountId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return ACCOUNT_ID_PATTERN.test(id) ? id : null;
}

const CANDIDATE_ACCOUNT_MARKER = '\u0000\u0000acct:';
const CANDIDATE_MERGED_MARKER = '\u0000\u0000merged:';

export function modelGroupCandidateKey(
  value: Pick<ModelGroupCandidate, 'providerId' | 'model'> & {
    agentKind: ModelGroupAgentKind | 'claude-code'; agentDeviceId?: string | null; accountId?: string | null; merged?: { id: string; model: string } | null;
  },
): string {
  if (value.merged) return `${CANDIDATE_MERGED_MARKER}${value.merged.id}\u0000${value.merged.model}`;
  const base = `${value.agentKind}\u0000${value.providerId}\u0000${value.model}`;
  const located = value.agentDeviceId ? `${base}\u0000${value.agentDeviceId}` : base;
  return value.accountId ? `${located}${CANDIDATE_ACCOUNT_MARKER}${value.accountId}` : located;
}

export function modelGroupCandidateBaseKey(key: string): string {
  const marker = key.indexOf(CANDIDATE_ACCOUNT_MARKER);
  return marker >= 0 ? key.slice(0, marker) : key;
}

export function modelGroupCandidateRowKey(candidate: ModelGroupCandidate): string {
  return candidate.via?.key ?? modelGroupCandidateKey(candidate);
}

export function modelGroupCandidateAccountId(key: string): string | undefined {
  const marker = key.indexOf(CANDIDATE_ACCOUNT_MARKER);
  return marker >= 0 ? key.slice(marker + CANDIDATE_ACCOUNT_MARKER.length) || undefined : undefined;
}

export function modelGroupMergedSourceId(key: string): string | undefined {
  if (!key.startsWith(CANDIDATE_MERGED_MARKER)) return undefined;
  const rest = key.slice(CANDIDATE_MERGED_MARKER.length);
  const sep = rest.indexOf('\u0000');
  const id = sep >= 0 ? rest.slice(0, sep) : rest;
  return id || undefined;
}

function normalizeModelGroupRoute(raw: unknown): ModelGroupRoute | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const id = text(value.id, MODEL_GROUP_LIMITS.id);
  const name = text(value.name, MODEL_GROUP_LIMITS.name);
  if (!id || !name) return null;
  const seen = new Set<string>();
  const candidates = (Array.isArray(value.candidates) ? value.candidates : [])
    .map(candidate)
    .filter((item): item is ModelGroupCandidate => {
      if (!item) return false;
      const key = modelGroupCandidateKey(item);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MODEL_GROUP_LIMITS.candidates);
  const strategy = MODEL_GROUP_STRATEGIES.find((item) => item === value.pick)
    ?? MODEL_GROUP_STRATEGIES.find((item) => item === value.strategy) ?? 'expiring';
  const exceptions = (Array.isArray(value.exceptions) ? value.exceptions : [])
    .map(exception)
    .filter((item): item is ModelGroupException => !!item)
    .slice(0, MODEL_GROUP_LIMITS.exceptions);
  const effort = text(value.effort, MODEL_GROUP_LIMITS.effort);
  const parentRaw = isExpandedModelGroupId(id) && value.parent && typeof value.parent === 'object' ? value.parent as Record<string, unknown> : null;
  const parentModel = parentRaw ? text(parentRaw.model, MODEL_GROUP_LIMITS.field) : '';
  const parent = parentRaw
    ? { id: text(parentRaw.id, MODEL_GROUP_LIMITS.id), name: text(parentRaw.name, MODEL_GROUP_LIMITS.name), ...(parentModel ? { model: parentModel } : {}) }
    : null;
  const isExpanded = !!(parent?.id && parent.name);
  const sanitizedRouteEffort = !isExpanded ? sanitizeModelGroupRouteEffort(effort) : null;
  const legacyEnabledEfforts = !isExpanded && !sanitizedRouteEffort
    ? candidates
        .filter((item) => !item.off)
        .map((item) => sanitizeModelGroupRouteEffort(item.effort))
    : [];
  const legacyUniformEffort = legacyEnabledEfforts.length > 0
    && legacyEnabledEfforts.every((item): item is ModelGroupEffort => item !== null && item === legacyEnabledEfforts[0])
    ? legacyEnabledEfforts[0]
    : null;
  const resolvedEffort = isExpanded ? effort : (sanitizedRouteEffort ?? legacyUniformEffort ?? DEFAULT_MODEL_GROUP_EFFORT);
  const normalizedCandidates = isExpanded
    ? candidates
    : candidates.map((item) => {
        const sanitizedCandidateEffort = sanitizeModelGroupRouteEffort(item.effort);
        if (sanitizedCandidateEffort) {
          return sanitizedCandidateEffort === item.effort ? item : { ...item, effort: sanitizedCandidateEffort };
        }
        if (item.effort === undefined) return item;
        const { effort: _invalidEffort, ...rest } = item;
        void _invalidEffort;
        return rest;
      });
  const note = !isExpanded ? sanitizeModelGroupNote(value.note) : undefined;
  const reservePercent = sanitizeModelGroupReservePercent(value.reservePercent);
  return {
    id, name, ...(note ? { note } : {}), strategy, candidates: normalizedCandidates,
    ...(exceptions.length > 0 ? { exceptions } : {}),
    ...(resolvedEffort ? { effort: resolvedEffort } : {}),
    ...(value.autoSwitch === false ? { autoSwitch: false as const } : {}),
    ...(reservePercent !== undefined ? { reservePercent } : {}),
    ...(isExpanded ? { parent } : {}),
    ...(parent?.id && value.hidden === true ? { hidden: true as const } : {}),
    ...(parent?.id && value.shown === true ? { shown: true as const } : {}),
  };
}

export function modelGroupSourceKey(source: Pick<ModelGroupSource, 'providerId' | 'agentDeviceId' | 'accountId'>): string {
  const base = `${source.agentDeviceId ?? ''}\u0000${source.providerId}`;
  return source.accountId ? `${base}\u0000${source.accountId}` : base;
}

function normalizeSources(raw: unknown): ModelGroupSource[] {
  const seen = new Set<string>();
  return (Array.isArray(raw) ? raw : []).flatMap((item): ModelGroupSource[] => {
    const entry = item && typeof item === 'object' ? item as Record<string, unknown> : null;
    const providerId = entry ? text(entry.providerId, MODEL_GROUP_LIMITS.field) : '';
    const location = entry && entry.agentDeviceId !== undefined && entry.agentDeviceId !== null
      ? modelGroupAgentDeviceId(entry.agentDeviceId) : undefined;
    const account = entry && entry.accountId !== undefined && entry.accountId !== null
      ? (location ? null : modelGroupAccountId(entry.accountId))
      : undefined;
    if (!entry || !providerId || location === null || account === null) return [];
    const key = modelGroupSourceKey({ providerId, ...(location ? { agentDeviceId: location } : {}), ...(account ? { accountId: account } : {}) });
    if (seen.has(key)) return [];
    seen.add(key);
    const weight = modelGroupWeight(entry.weight);
    const tier = modelGroupTier(entry.tier);
    return [{
      providerId,
      ...(location ? { agentDeviceId: location } : {}),
      ...(account ? { accountId: account } : {}),
      ...(entry.off === true ? { off: true } : {}),
      ...(weight !== 1 ? { weight } : {}),
      ...(tier ? { tier } : {}),
      ...(canConfigureSourceCredits(location) && entry.allowCredits === true ? { allowCredits: true as const } : {}),
      ...(entry.sameModelsOnly === true ? { sameModelsOnly: true as const } : {}),
    }];
  }).slice(0, MODEL_GROUP_LIMITS.candidates);
}

function normalizeExceptions(raw: unknown): ModelGroupException[] {
  return (Array.isArray(raw) ? raw : []).map(exception)
    .filter((item): item is ModelGroupException => !!item)
    .slice(0, MODEL_GROUP_LIMITS.exceptions);
}

function normalizeModelShown(raw: unknown): Record<string, boolean> {
  return Object.fromEntries(Object.entries(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {})
    .map(([model, shown]) => [text(model, MODEL_GROUP_LIMITS.field), shown] as const)
    .filter((entry): entry is readonly [string, boolean] => !!entry[0] && typeof entry[1] === 'boolean')
    .slice(0, MODEL_GROUP_MODEL_SHOWN_LIMIT));
}

function normalizeAccountSettings(raw: unknown): ModelGroupAccountSettings[] {
  const settings = new Map<string, ModelGroupAccountSettings>();
  for (const row of Array.isArray(raw) ? raw : []) {
    const providerId = text(row?.providerId, MODEL_GROUP_LIMITS.field);
    const accountId = modelGroupAccountId(row?.accountId);
    if (!providerId || !accountId) continue;
    const tier = modelGroupTier(row.tier);
    const setting = {
      providerId, accountId,
      ...(typeof row.off === 'boolean' ? { off: row.off } : {}),
      ...(typeof row.weight === 'number' ? { weight: modelGroupWeight(row.weight) } : {}),
      ...(row.allowCredits === true ? { allowCredits: true as const } : {}),
      ...(tier ? { tier } : {}),
    };
    settings.set(modelGroupSourceKey(setting), setting);
    if (settings.size >= MODEL_GROUP_SOURCE_PREFERENCE_LIMIT) break;
  }
  return [...settings.values()];
}

function normalizeSourceRoute(raw: unknown): ModelGroupSourceRoute | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const id = text(value.id, MODEL_GROUP_LIMITS.id);
  const name = text(value.name, MODEL_GROUP_LIMITS.name);
  if (!id || !name || isExpandedModelGroupId(id)) return null;
  const sources = normalizeSources(value.sources);
  const accountSettings = normalizeAccountSettings(value.accountSettings);
  const sourceOrder = Array.isArray(value.sourceOrder)
    ? [...new Set(value.sourceOrder.filter((key): key is string => typeof key === 'string' && key.length <= MODEL_GROUP_LIMITS.field * 3 + 2))].slice(0, MODEL_GROUP_SOURCE_PREFERENCE_LIMIT)
    : [];
  const strategy = MODEL_GROUP_STRATEGIES.find((item) => item === value.pick)
    ?? MODEL_GROUP_STRATEGIES.find((item) => item === value.strategy) ?? 'expiring';
  const effort = text(value.effort, MODEL_GROUP_LIMITS.effort);
  const reservePercent = sanitizeModelGroupReservePercent(value.reservePercent);
  const auto = isAutoModelGroupId(id);
  const note = !auto ? sanitizeModelGroupNote(value.note) : undefined;
  const exceptions = normalizeExceptions(value.exceptions);
  const modelShown = normalizeModelShown(value.modelShown);
  return {
    id, name, ...(note ? { note } : {}), strategy, sources,
    ...(accountSettings.length ? { accountSettings } : {}),
    ...(sourceOrder.length ? { sourceOrder } : {}),
    ...(effort ? { effort } : {}),
    ...(value.autoSwitch === false ? { autoSwitch: false as const } : {}),
    ...(reservePercent !== undefined ? { reservePercent } : {}),
    ...(exceptions.length > 0 ? { exceptions } : {}),
    ...(Object.keys(modelShown).length > 0 ? { modelShown } : {}),
    ...(auto ? { auto: true as const } : {}),
    ...(auto && value.customName === true ? { customName: true as const } : {}),
    ...(auto && value.hidden === true ? { hidden: true as const } : {}),
  };
}

function hour(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 23 ? value : null;
}

function exception(raw: unknown): ModelGroupException | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const when = value.when && typeof value.when === 'object' ? value.when as Record<string, unknown> : null;
  if (when?.type === 'image') return value.use === 'vision' ? { when: { type: 'image' }, use: 'vision' } : null;
  if (when?.type !== 'hours') return null;
  const from = hour(when.from);
  const to = hour(when.to);
  const use = value.use && typeof value.use === 'object' ? value.use as Record<string, unknown> : null;
  const routeId = use?.type === 'route' ? text(use.routeId, MODEL_GROUP_LIMITS.id) : '';
  if (from === null || to === null || from === to || !routeId) return null;
  const days = weekdays(when.days);
  return { when: { type: 'hours', from, to, ...(days ? { days } : {}) }, use: { type: 'route', routeId } };
}

function weekdays(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const days = [...new Set(value.filter((day): day is number => Number.isInteger(day) && day >= 0 && day <= 6))].sort((a, b) => a - b);
  return days.length > 0 && days.length < 7 ? days : undefined;
}

export function modelGroupHoursMatch(when: { from: number; to: number; days?: readonly number[] }, localHour: number, localDay?: number): boolean {
  const afterMidnight = when.from > when.to && localHour < when.to;
  const inHours = when.from < when.to
    ? localHour >= when.from && localHour < when.to
    : localHour >= when.from || afterMidnight;
  if (!inHours || !when.days || when.days.length === 0 || localDay === undefined) return inHours;
  const startDay = afterMidnight ? (localDay + 6) % 7 : localDay;
  return when.days.includes(startDay);
}

function pruneExceptionList(list: readonly ModelGroupException[], selfId: string, routeIds: ReadonlySet<string>): ModelGroupException[] {
  let image = false;
  return list.filter((item) => {
    if (item.when.type === 'image') return !image && (image = true);
    return item.use !== 'vision' && item.use.routeId !== selfId && routeIds.has(item.use.routeId);
  });
}

function pruneExceptions<T extends { id: string; exceptions?: ModelGroupException[] }>(route: T, routeIds: ReadonlySet<string>): T {
  if (!route.exceptions) return route;
  const exceptions = pruneExceptionList(route.exceptions, route.id, routeIds);
  if (exceptions.length > 0) return { ...route, exceptions };
  const rest = { ...route };
  delete rest.exceptions;
  return rest;
}

function uniqueById<T extends { id: string }>(items: readonly T[], max: number): T[] {
  const seen = new Set<string>();
  return items.filter((item) => !seen.has(item.id) && !!seen.add(item.id)).slice(0, max);
}

export function normalizeModelGroupsConfig(raw: unknown): ModelGroupsConfig {
  const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const all = (Array.isArray(value.routes) ? value.routes : []).map(normalizeModelGroupRoute).filter((item): item is ModelGroupRoute => !!item);
  const routes = [
    ...uniqueById(all.filter((route) => !route.parent), MODEL_GROUP_LIMITS.routes),
    ...uniqueById(all.filter((route) => route.parent), MODEL_GROUP_EXPANDED_LIMIT),
  ];
  const routeIds = new Set(routes.map((route) => route.id));
  const sourceRoutes = uniqueById(
    (Array.isArray(value.sourceRoutes) ? value.sourceRoutes : []).map(normalizeSourceRoute).filter((item): item is ModelGroupSourceRoute => !!item),
    MODEL_GROUP_LIMITS.routes * 2,
  );
  const hiddenAuto = [...new Set((Array.isArray(value.hiddenAuto) ? value.hiddenAuto : [])
    .map((id) => text(id, MODEL_GROUP_LIMITS.id)).filter(isAutoModelGroupId))].slice(0, MODEL_GROUP_HIDDEN_AUTO_LIMIT);
  const autoName = Object.fromEntries(Object.entries(value.autoName && typeof value.autoName === 'object' ? value.autoName : {})
    .filter(([id]) => isAutoModelGroupId(id) && id.length <= MODEL_GROUP_LIMITS.id)
    .map(([id, name]) => [id, text(name, MODEL_GROUP_LIMITS.name)] as const)
    .filter(([, name]) => name.length > 0)
    .slice(0, MODEL_GROUP_HIDDEN_AUTO_LIMIT)) as Record<string, string>;
  const autoStrategy = Object.fromEntries(Object.entries(value.autoStrategy && typeof value.autoStrategy === 'object' ? value.autoStrategy : {})
    .filter(([id, strategy]) => isAutoModelGroupId(id) && id.length <= MODEL_GROUP_LIMITS.id && MODEL_GROUP_STRATEGIES.includes(strategy as ModelGroupStrategy))
    .slice(0, MODEL_GROUP_HIDDEN_AUTO_LIMIT)) as Record<string, ModelGroupStrategy>;
  const autoSwitchOff = [...new Set((Array.isArray(value.autoSwitchOff) ? value.autoSwitchOff : [])
    .map((id) => text(id, MODEL_GROUP_LIMITS.id)).filter(isAutoModelGroupId))].slice(0, MODEL_GROUP_HIDDEN_AUTO_LIMIT);
  const autoReservePercent = Object.fromEntries(Object.entries(value.autoReservePercent && typeof value.autoReservePercent === 'object' ? value.autoReservePercent : {})
    .filter(([id]) => isAutoModelGroupId(id) && id.length <= MODEL_GROUP_LIMITS.id)
    .map(([id, percent]) => [id, sanitizeModelGroupReservePercent(percent)] as const)
    .filter((entry): entry is readonly [string, number] => entry[1] !== undefined)
    .slice(0, MODEL_GROUP_HIDDEN_AUTO_LIMIT)) as Record<string, number>;
  const autoEffort = Object.fromEntries(Object.entries(value.autoEffort && typeof value.autoEffort === 'object' ? value.autoEffort : {})
    .filter(([id]) => isAutoModelGroupId(id) && id.length <= MODEL_GROUP_LIMITS.id)
    .map(([id, effort]) => [id, typeof effort === 'string' ? effort.trim() : ''] as const)
    .filter((entry): entry is readonly [string, ModelGroupEffort] => (MODEL_GROUP_EFFORTS as readonly string[]).includes(entry[1]))
    .slice(0, MODEL_GROUP_HIDDEN_AUTO_LIMIT)) as Record<string, ModelGroupEffort>;
  const autoSources = Object.fromEntries(Object.entries(value.autoSources && typeof value.autoSources === 'object' ? value.autoSources : {})
    .filter(([id]) => isAutoModelGroupId(id) && id.length <= MODEL_GROUP_LIMITS.id)
    .map(([id, sources]) => [id, normalizeSources(sources)] as const)
    .filter(([, sources]) => sources.length > 0)
    .slice(0, MODEL_GROUP_HIDDEN_AUTO_LIMIT)) as Record<string, ModelGroupSource[]>;
  const autoExceptions = Object.fromEntries(Object.entries(value.autoExceptions && typeof value.autoExceptions === 'object' ? value.autoExceptions : {})
    .filter(([id]) => isAutoModelGroupId(id) && id.length <= MODEL_GROUP_LIMITS.id)
    .map(([id, list]) => [id, pruneExceptionList(normalizeExceptions(list), id, routeIds)] as const)
    .filter(([, list]) => list.length > 0)
    .slice(0, MODEL_GROUP_HIDDEN_AUTO_LIMIT)) as Record<string, ModelGroupException[]>;
  const autoModelShown = Object.fromEntries(Object.entries(value.autoModelShown && typeof value.autoModelShown === 'object' ? value.autoModelShown : {})
    .filter(([id]) => isAutoModelGroupId(id) && id.length <= MODEL_GROUP_LIMITS.id)
    .map(([id, shown]) => [id, normalizeModelShown(shown)] as const)
    .filter(([, shown]) => Object.keys(shown).length > 0)
    .slice(0, MODEL_GROUP_HIDDEN_AUTO_LIMIT)) as Record<string, Record<string, boolean>>;
  return {
    routes: routes.map((route) => pruneExceptions(route, routeIds)),
    ...(sourceRoutes.length > 0 ? { sourceRoutes: sourceRoutes.map((route) => pruneExceptions(route, routeIds)) } : {}),
    ...(hiddenAuto.length > 0 ? { hiddenAuto } : {}),
    ...(Object.keys(autoName).length > 0 ? { autoName } : {}),
    ...(autoSwitchOff.length > 0 ? { autoSwitchOff } : {}),
    ...(Object.keys(autoReservePercent).length > 0 ? { autoReservePercent } : {}),
    ...(Object.keys(autoEffort).length > 0 ? { autoEffort } : {}),
    ...(Object.keys(autoStrategy).length > 0 ? { autoStrategy } : {}),
    ...(Object.keys(autoSources).length > 0 ? { autoSources } : {}),
    ...(Object.keys(autoExceptions).length > 0 ? { autoExceptions } : {}),
    ...(Object.keys(autoModelShown).length > 0 ? { autoModelShown } : {}),
  };
}

export function findModelGroupRoute(
  config: ModelGroupsConfig,
  selection: ModelGroupSelection | null | undefined,
): ModelGroupRoute | null {
  if (selection?.type !== 'route') return null;
  return config.routes.find((item) => item.id === selection.id) ?? null;
}

export function expandMergedSources(route: ModelGroupRoute, config: Pick<ModelGroupsConfig, 'routes' | 'sourceRoutes'>): ModelGroupRoute {
  if (route.parent || !route.candidates.some((candidate) => candidate.merged)) return route;
  const seen = new Set<string>();
  const localPools = new Set<string>();
  const localAccounts = new Set<string>();
  const out: ModelGroupCandidate[] = [];
  const push = (candidate: ModelGroupCandidate) => {
    const key = modelGroupCandidateKey(candidate);
    if (seen.has(key)) return;
    if (!candidate.agentDeviceId && !candidate.merged) {
      const baseKey = modelGroupCandidateBaseKey(key);
      if (candidate.accountId) {
        if (localPools.has(baseKey)) return;
        localAccounts.add(baseKey);
      } else {
        if (localAccounts.has(baseKey)) return;
        localPools.add(baseKey);
      }
    }
    seen.add(key);
    out.push(candidate);
  };
  for (const candidate of route.candidates) {
    const { merged, ...row } = candidate;
    if (!merged) {
      push(candidate);
      continue;
    }
    const owner = (config.sourceRoutes ?? []).find((item) => item.id === merged.id);
    const child = config.routes.find((item) => item.parent?.id === merged.id && (item.parent.model ?? item.id) === merged.model);
    if (!owner || !child || child.candidates.length === 0) {
      push({ ...candidate, off: true });
      continue;
    }
    const via = {
      key: modelGroupCandidateKey(candidate), sourceRouteId: owner.id, strategy: child.strategy, name: owner.name,
      ...(row.weight !== undefined ? { weight: row.weight } : {}),
      ...(row.tier !== undefined ? { tier: row.tier } : {}),
      ...(child.reservePercent !== undefined ? { reservePercent: child.reservePercent } : {}),
    };
    for (const member of child.candidates) {
      const { merged: _nested, via: _via, effort: _memberEffort, ...plain } = member;
      void _nested;
      void _via;
      void _memberEffort;
      push({
        ...plain,
        ...(row.effort ? { effort: row.effort } : {}),
        ...(row.off || member.off ? { off: true } : {}),
        via,
      });
    }
  }
  return { ...route, candidates: out };
}

export function sanitizeModelGroupSelection(raw: unknown): ModelGroupSelection | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const id = text(value.id, MODEL_GROUP_LIMITS.id);
  if (!id || value.type !== 'route') return null;
  if (value.deviceId === undefined || value.deviceId === null) return { type: 'route', id };
  const deviceId = modelGroupAgentDeviceId(value.deviceId);
  return deviceId ? { type: 'route', id, deviceId } : null;
}

export function sanitizeLocalCustomModelGroupSelection(
  raw: unknown,
): { type: 'route'; id: string } | null {
  const selection = sanitizeModelGroupSelection(raw);
  if (
    !selection ||
    selection.deviceId ||
    isExpandedModelGroupId(selection.id) ||
    isAutoModelGroupId(selection.id)
  ) {
    return null;
  }
  return { type: 'route', id: selection.id };
}

export function sanitizeLocalDraftModelGroupSelection(
  raw: unknown,
): { type: 'route'; id: string } | null {
  const selection = sanitizeModelGroupSelection(raw);
  if (!selection || selection.deviceId || isAutoModelGroupId(selection.id)) {
    return null;
  }
  return { type: 'route', id: selection.id };
}

export function modelGroupSelectionForOwner(selection: ModelGroupSelection): ModelGroupSelection {
  return { type: 'route', id: selection.id };
}

const ROUTE_NOTE_LIMITS = { name: MODEL_GROUP_LIMITS.name, text: 512, effort: MODEL_GROUP_LIMITS.effort } as const;

export function sanitizeModelGroupRouteNote(raw: unknown): ModelGroupRouteNote | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const pluginName = text(value.pluginName, ROUTE_NOTE_LIMITS.name);
  const modelName = text(value.modelName, ROUTE_NOTE_LIMITS.text);
  if (!pluginName || !modelName || (value.outcome !== 'routed' && value.outcome !== 'kept')) return null;
  const effort = text(value.effort, ROUTE_NOTE_LIMITS.effort);
  const reason = text(value.reason, ROUTE_NOTE_LIMITS.text);
  return {
    pluginName,
    outcome: value.outcome,
    modelName,
    ...(effort ? { effort } : {}),
    ...(reason ? { reason } : {}),
    ...(value.outcome === 'kept' ? { why: 'unavailable-route' as const } : {}),
    source: 'model-group',
  };
}
