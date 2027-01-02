import type { AgentKind } from '@cindy/model-providers';
import type { PROVIDER_QUOTA_REF } from '../../shared/providerAccountUsage.js';
import { isClaudeQuotaShare } from '../../shared/providerShareInsights.js';
import { usageEngineKey } from '../../shared/usagePluginEngine.js';

import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import { codexScopedQuotaGroupKey, matchCodexBucketForModel } from '@cindy/maker-shared/codex-usage-buckets';
import { scopedLabelAppliesToModel } from '@cindy/maker-shared/mixed-balance';
import {
  parsePluginQuotaWindowLabel,
  pluginQuotaWindowKind,
  selectPluginWindowsForModel,
  type PluginQuotaModelRef,
  type PluginQuotaWindow,
} from '@cindy/maker-shared/plugin-engine-quota';
import { ANTIGRAVITY_LOGO, MENUBAR_ROUTE_LOGO } from './logos.js';
import { antigravityGeminiModels, buildMenubarRouting, quotaOverview, type MenubarAlertTube, type MenubarRouteInput, type MenubarRouteModelRef } from './routing.js';
import { sameReportedSubscriptionIdentity, unifiedSubscriptionAccountKeys } from './subscriptionIdentity.js';
import {
  compareQuotaReadingPriority,
  earliestExpiringPerAccountDeterministic,
  orderQuotaPoolMembers,
  quotaPoolReadingPriority,
} from './quotaPoolSelection.js';
import {
  QUOTA_CRIT_REMAINING_PERCENT,
  QUOTA_WARN_REMAINING_PERCENT,
  quotaLevelFromRemaining,
  resetTimeLevel,
  willLeaveQuotaUnused,
  type QuotaLevel,
} from '@cindy/maker-shared/quota-level';
import {
  capacityGroupPoolKey,
  capacityIsOnePool,
  capacityIsPerQuotaGroup,
  formatCapacityMoney,
  formatCapacityTokens,
  isShortCapacityPoolKey,
  primaryCapacityEstimates,
  type SubscriptionCapacityEstimate,
} from '@cindy/maker-shared/subscription-capacity';
import {
  computeWeightedQuotaPool,
  isShortQuotaWindow,
  isSinglePluginQuotaPool,
  quotaLevelAfterResets,
  quotaWindowGroupKey,
  summarizePoolExpiring,
  type QuotaPoolMemberInput,
} from '@cindy/maker-shared/quota-pool-math';
import {
  type MenubarColor,
  type MenubarDetail,
  type MenubarDetailAction,
  type MenubarDetailGroup,
  type MenubarExpiringItem,
  type MenubarFact,
  type MenubarGate,
  type MenubarLevel,
  type MenubarManageRow,
  type MenubarModelUsage,
  type MenubarPlanCapacity,
  type MenubarQuotaAlert,
  type MenubarQuotaVerdict,
  type MenubarRouting,
  type MenubarSettings,
  type MenubarSourceCell,
  type MenubarSourceGroup,
  type MenubarStatusTextMode,
  type MenubarStrings,
  type MenubarTask,
  type MenubarUsage,
  type MenubarUsageBreakdown,
  type MenubarUsageLens,
  type MenubarUsageScope,
  type MenubarUsageScopeData,
  type MenubarUsageSlice,
  type MenubarUsageWindow,
  type MenubarView,
} from '../../shared/menubarQuota.js';

export type MenubarHarness = 'claude-code' | 'codex' | 'pi' | 'acp';
export type MenubarFamily = 'claude' | 'codex' | 'grok' | 'kimi' | 'opencode-go' | 'command-code' | 'stepfun-plan' | 'mimo-token-plan' | 'copilot' | 'qianfan-personal' | 'bailian-personal' | 'bailian-coding' | 'zhipu' | 'plugin' | 'shared';

export function isDisplayOnlyQuota(family: MenubarFamily): boolean {
  return family === 'qianfan-personal' || family === 'bailian-personal' || family === 'bailian-coding';
}

export interface MenubarWindowInput {
  kind: 'session' | 'week' | 'scoped' | 'period' | 'custom';
  label?: string | null;
  displayLabel?: string | null;
  models?: readonly string[];
  claudeScopeId?: string;
  usedPercent: number;
  resetsAtMs: number | null;
  expiresAtMs?: number;
  bucketRef?: string;
  allowance?: { remaining: number; total: number; unit: 'credits' | 'tokens' };
  windowMinutes: number;
}

export interface MenubarCodexBucketInput {
  limitName?: string | null;
  updatedAtMs?: number | null;
  windows?: MenubarWindowInput[];
}

export interface MenubarCurrencyBalance {
  currency: string;
  amount: number;
}

export interface CodexCreditReading {
  remaining: number | null;
  unlimited: boolean;
}

export interface MenubarSubscriptionInput {
  kind: 'subscription';
  id: string;
  providerId: string;
  family: MenubarFamily;
  routingAgent?: AgentKind;
  [PROVIDER_QUOTA_REF]?: string;
  logoSvg: string;
  brand: string;
  label?: string | null;
  providerName?: string | null;
  sharedAccounts?: { windows: MenubarWindowInput[]; capacityPlan?: string }[];
  shared?: { label: string; note: string; ownerName?: string; highestWeekly?: boolean };
  account: string | null;
  plan: string | null;
  capacityPlan?: string | null;
  windows: MenubarWindowInput[];
  windowsTruncated?: true;
  codexBuckets?: Readonly<Record<string, MenubarCodexBucketInput>>;
  limitResetAtMs?: number | null;
  balances?: readonly MenubarCurrencyBalance[];
  quotaFacts?: {
    unlimited?: boolean;
    balances?: readonly { currency: string; remaining: number | null; total: number | null; resetsAt: number | null }[];
    windowMinutes?: number;
  };
  credits: number | null;
  creditsUnlimited: boolean;
  prepaidUsd: number | null;
  updatedAtMs: number | null;
  accountKeys?: readonly string[];
  pooled?: boolean;
  consuming?: boolean;
  focusModels?: readonly PluginQuotaModelRef[];
  device?: MenubarRemoteDevice | null;
  resetCredits?: MenubarResetCredits | null;
  capacity?: readonly SubscriptionCapacityEstimate[];
  lastSeenAtMs?: number | null;
}

export interface MenubarRemoteDevice {
  id: string;
  name: string;
}

export type QuotaRoutingPoolAccountStatus = 'ready' | 'limited' | 'signed-out' | 'unavailable';

export interface QuotaRoutingPoolAccount {
  id: string;
  paused: boolean;
  status: QuotaRoutingPoolAccountStatus;
  windows: MenubarWindowInput[];
  codexBuckets?: MenubarSubscriptionInput['codexBuckets'];
  codexCredits?: CodexCreditReading;
  limitResetAtMs?: number | null;
  updatedAtMs?: number | null;
  balances?: readonly MenubarCurrencyBalance[];
  coolingScopes?: Record<string, number>;
  routingModelIds?: string[];
  payAsYouGo?: boolean;
}

export interface QuotaRoutingPoolSummary {
  deviceId?: string;
  providerId: string;
  accounts: QuotaRoutingPoolAccount[];
}

export interface QuotaRoutingSnapshot {
  subscriptions: MenubarSubscriptionInput[];
  pools: QuotaRoutingPoolSummary[];
}

export interface MenubarResetCredits {
  count: number;
  earliestExpiryMs: number | null;
}

export interface MenubarBalanceInput {
  kind: 'balance';
  id: string;
  logoSvg: string;
  available: number;
  fullAmount: number | null;
  burnPerDay: number | null;
  observedAtMs: number | null;
  currency: 'USD' | 'CNY';
  quota: MenubarQuotaPeriod | null;
  pools?: MenubarWalletPools | null;
  promoExpiry?: { amount: number; expiresAtMs: number } | null;
  consuming?: boolean;
}

export interface MenubarWalletPools {
  plan: number;
  purchased: number;
  promotional: number;
}

export interface MenubarQuotaPeriod {
  resetsAtMs: number | null;
  todaySpend: number | null;
  dailyLimitEnabled?: boolean;
}

export interface MenubarPaygInput {
  kind: 'payg';
  id: string;
  providerId: string;
  logoSvg: string;
  name: string;
  billing: 'api' | 'subscription';
  consuming?: boolean;
}

export type MenubarSourceInput = MenubarSubscriptionInput | MenubarBalanceInput | MenubarPaygInput;

export interface MenubarTaskInput {
  sessionId: string;
  title: string;
  harness: MenubarHarness;
  logoSvg?: string;
  engineName?: string;
  model: string;
  tokensToday: number;
  valueToday: number;
  contextPercent: number | null;
  running: boolean;
  startedAtMs: number | null;
  lastActiveAtMs: number;
  providerId?: string | null;
  routeModel?: string | null;
  routeAgentKind?: string | null;
}

export interface MenubarUsageDeviceInput {
  name: string;
  isSelf: boolean;
  syncedAtMs: number | null;
}

export interface MenubarUsageScopeInput {
  monthAmounts?: { recorded: number; estimated: number };
  currency?: 'USD' | 'CNY';
  daily: MenubarUsageScopeData['daily'];
  models: MenubarUsageScopeData['models'];
  devices: MenubarUsageDeviceInput[];
  modelSeries?: MenubarModelSeries;
  breakdowns?: Record<MenubarUsageLens, Record<MenubarUsageWindow, MenubarUsageBreakdownInput>>;
}

export type MenubarUsageSliceInput = Omit<MenubarUsageSlice, 'name'> & { name?: string };

export interface MenubarUsageBreakdownInput {
  slices: MenubarUsageSliceInput[];
  tokens: number[][];
}

export interface MenubarModelSeries {
  models: { name: string; harness: MenubarHarness | 'auxiliary' }[];
  otherModelTokens?: { name: string; tokens: number }[];
  daily: number[][];
  tokens: number[][];
}

export interface MenubarUsageInput {
  days: string[];
  scopes: Record<MenubarUsageScope, MenubarUsageScopeInput>;
}

export type MenubarTranslate = (key: string, vars?: Record<string, string | number>) => string;

export interface MenubarBuildInput {
  nowMs: number;
  locale: string;
  moneySymbol: string;
  settings: MenubarSettings;
  sources: MenubarSourceInput[];
  routes?: readonly MenubarRouteInput[];
  routing?: QuotaRoutingSnapshot;
  tasks: MenubarTaskInput[];
  usage: MenubarUsageInput;
  updatedAtMs: number | null;
  harnessLogos: Record<MenubarHarness, string>;
  uiStrings: MenubarStrings;
  t: MenubarTranslate;
  gate?: MenubarGate;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const SOON_MS = 12 * HOUR_MS;
const RESTORE_GROUP_MS = 6 * HOUR_MS;
const RESTORE_HORIZON_MS = 7 * DAY_MS;
const MIN_PACE_ELAPSED = 0.03;
const ROOMY_CELL_LIMIT = 4;
const POOL_ACCOUNT_LIMIT = 6;
const POOL_MIN_MEMBERS = 3;
const POOL_LISTED_LOW = 2;
export const DAILY_SOFT_LIMIT_FACTOR = 4.5;
const FAMILY_ORDER: Record<MenubarFamily, number> = { claude: 0, codex: 1, grok: 2, kimi: 3, 'opencode-go': 4, 'command-code': 5, 'stepfun-plan': 5, 'mimo-token-plan': 5, copilot: 5, 'qianfan-personal': 5, 'bailian-personal': 5, 'bailian-coding': 5, zhipu: 5, plugin: 6, shared: 7 };
const FAMILY_COLORS: Record<MenubarFamily, MenubarColor[]> = {
  claude: ['claude', 'claude2', 'claude3'],
  codex: ['codex', 'codex2'],
  grok: ['fill', 'fill2', 'fill3'],
  kimi: ['fill', 'fill2', 'fill3'],
  'opencode-go': ['fill', 'fill2', 'fill3'],
  'command-code': ['fill', 'fill2', 'fill3'],
  'stepfun-plan': ['fill', 'fill2', 'fill3'],
  'mimo-token-plan': ['fill', 'fill2', 'fill3'],
  copilot: ['fill'],
  'qianfan-personal': ['fill'],
  'bailian-personal': ['fill'],
  'bailian-coding': ['fill'],
  zhipu: ['fill', 'fill2', 'fill3'],
  plugin: ['fill', 'fill2', 'fill3'],
  shared: ['fill', 'fill2', 'fill3'],
};
const HARNESS_ORDER: MenubarHarness[] = ['claude-code', 'codex', 'pi'];

interface WindowState {
  window: MenubarWindowInput;
  remaining: number;
  leftMs: number;
  elapsed: number;
  expected: number;
  pace: number | null;
  etaMs: number | null;
}

interface SubscriptionState {
  windows: WindowState[];
  counted: WindowState[];
  limit: WindowState | null;
  remaining: number | null;
  cycleLimit: WindowState | null;
  cycleRemaining: number | null;
  sharedPool?: {
    members: QuotaPoolMemberInput[];
    expiringPercent: number | null;
    nextFill?: number;
  };
}

function isShortWindowBlocked({ limit, cycleLimit }: Pick<SubscriptionState, 'limit' | 'cycleLimit'>): boolean {
  return limit != null
    && limit.remaining <= 0
    && (cycleLimit ? Math.round(cycleLimit.remaining) : 0) > 0
    && isShortQuotaWindow(limit.window);
}

function windowState(window: MenubarWindowInput, nowMs: number): WindowState {
  const span = Math.max(1, window.windowMinutes) * 60_000;
  const leftMs = window.resetsAtMs === null ? span : Math.max(0, window.resetsAtMs - nowMs);
  const elapsed = Math.min(1, Math.max(0, 1 - leftMs / span));
  const used = clamp(window.usedPercent, 0, 100);
  const remaining = 100 - used;
  const state: WindowState = {
    window,
    remaining,
    leftMs,
    elapsed,
    expected: elapsed * 100,
    pace: null,
    etaMs: null,
  };
  if (window.windowMinutes > 0 && elapsed >= MIN_PACE_ELAPSED && remaining > 0) {
    state.pace = used - state.expected;
    if (used > 0) {
      const etaMs = remaining / (used / (elapsed * span));
      if (etaMs < leftMs) state.etaMs = etaMs;
    }
  }
  return state;
}

function pickTightestWindow(candidates: readonly WindowState[]): WindowState | null {
  return candidates.reduce<WindowState | null>((tightest, state) => {
    if (!tightest) return state;
    if (state.remaining !== tightest.remaining) {
      return state.remaining < tightest.remaining ? state : tightest;
    }
    if (state.remaining <= 0) {
      return (state.window.resetsAtMs ?? Infinity) > (tightest.window.resetsAtMs ?? Infinity)
        ? state
        : tightest;
    }
    return tightest;
  }, null);
}

function resolveWindowGroupLimits(states: readonly WindowState[]): {
  cycleLimit: WindowState | null;
  limit: WindowState | null;
} {
  const isCycle = (state: WindowState): boolean => !isShortQuotaWindow(state.window);
  const groupCycles = states.filter(isCycle);
  const cycleLimit = pickTightestWindow(groupCycles.length > 0 ? groupCycles : states);
  const shortLimit = groupCycles.length > 0 ? pickTightestWindow(states.filter((state) => !isCycle(state))) : null;
  if (cycleLimit && cycleLimit.remaining <= 0) {
    const spent = pickTightestWindow(states.filter((state) => state.remaining <= 0));
    return { cycleLimit, limit: spent ?? cycleLimit };
  }
  const shortBlocked = shortLimit !== null
    && shortLimit.remaining <= 0
    && cycleLimit !== null
    && Math.round(cycleLimit.remaining) > 0;
  return { cycleLimit, limit: shortBlocked ? shortLimit : cycleLimit };
}

function subscriptionState(
  source: MenubarSubscriptionInput,
  nowMs: number,
  options?: { skipPluginFocus?: boolean },
): SubscriptionState {
  const windows = source.windows.filter((window) => isLiveQuotaWindow(window, nowMs)).map((window) => windowState(window, nowMs));
  const limits = windows.filter((state) => state.window.kind !== 'scoped');
  const focused = options?.skipPluginFocus ? limits : focusedPluginLimits(source, limits, nowMs);
  const isCycle = (state: WindowState): boolean => !isShortQuotaWindow(state.window);
  const poolGroups = groupPoolWindows(source.family, focused);
  let cycleLimit: WindowState | null = null;
  let limit: WindowState | null = null;
  let limitCycleBlocked = false;
  const prefersLimit = (
    candidate: WindowState,
    current: WindowState | null,
    candidateCycleBlocked: boolean,
    currentCycleBlocked: boolean,
  ): boolean => {
    if (!current) return true;
    if (candidate.remaining !== current.remaining) return candidate.remaining < current.remaining;
    if (candidate.remaining <= 0) {
      if (candidateCycleBlocked !== currentCycleBlocked) return candidateCycleBlocked;
      return (candidate.window.resetsAtMs ?? Infinity) > (current.window.resetsAtMs ?? Infinity);
    }
    return candidate.leftMs < current.leftMs;
  };
  if (poolGroups) {
    for (const group of poolGroups) {
      const { cycleLimit: gCycle, limit: gLimit } = resolveWindowGroupLimits(group.entries.map((entry) => entry.state));
      if (gCycle && prefersLimit(gCycle, cycleLimit, isCycle(gCycle), cycleLimit ? isCycle(cycleLimit) : false)) {
        cycleLimit = gCycle;
      }
      const gCycleBlocked = gLimit !== null && !isShortWindowBlocked({ limit: gLimit, cycleLimit: gCycle });
      if (gLimit && prefersLimit(gLimit, limit, gCycleBlocked, limitCycleBlocked)) {
        limit = gLimit;
        limitCycleBlocked = gCycleBlocked;
      }
    }
  } else {
    const resolved = resolveWindowGroupLimits(focused);
    cycleLimit = resolved.cycleLimit;
    limit = resolved.limit;
  }
  return {
    windows,
    counted: focused,
    limit,
    remaining: limit ? limit.remaining : null,
    cycleLimit,
    cycleRemaining: cycleLimit ? cycleLimit.remaining : null,
  };
}

function selectPluginLimitsForModels(
  limits: WindowState[],
  models: readonly PluginQuotaModelRef[],
  nowMs: number,
  options: { requireAllModels: boolean; knownMultiPool?: boolean },
): WindowState[] {
  const stateOf = new Map<PluginQuotaWindow, WindowState>();
  const rows = limits.map((state) => {
    const { window } = state;
    const row: PluginQuotaWindow = {
      label: window.displayLabel ?? window.label ?? '',
      remainingPercent: state.remaining,
      ...(window.resetsAtMs !== null ? { resetsAt: window.resetsAtMs } : {}),
      ...(window.windowMinutes > 0 ? { windowMinutes: window.windowMinutes } : {}),
      ...(window.models !== undefined ? { models: window.models } : {}),
    };
    stateOf.set(row, state);
    return row;
  });
  const picked = new Set<WindowState>();
  for (const model of models) {
    const selected = selectPluginWindowsForModel(rows, model, nowMs, {
      strictModelMatch: true,
      includeExpired: false,
      ...(options.knownMultiPool ? { knownMultiPool: true } : {}),
    });
    if (options.requireAllModels && !selected.matchedModel) return [];
    for (const row of selected.windows) {
      const state = stateOf.get(row);
      if (state) picked.add(state);
    }
  }
  return picked.size > 0 ? limits.filter((state) => picked.has(state)) : [];
}

function focusedPluginLimits(source: MenubarSubscriptionInput, limits: WindowState[], nowMs: number): WindowState[] {
  if (limits.length < 2) return limits;
  const geminiModels = antigravityGeminiModels(source);
  if (geminiModels) {
    const gemini = selectPluginLimitsForModels(
      limits,
      geminiModels.map((model) => ({ id: model.id, displayName: model.name })),
      nowMs,
      { requireAllModels: false, knownMultiPool: true },
    );
    return gemini.length > 0 ? gemini : limits;
  }
  if (source.family !== 'plugin' || !source.focusModels?.length) return limits;
  const focused = selectPluginLimitsForModels(limits, source.focusModels, nowMs, { requireAllModels: true });
  return focused.length > 0 ? focused : limits;
}

function usesPluginQuotaPools(source: Pick<MenubarSubscriptionInput, 'family' | 'providerId' | 'brand'>): boolean {
  return source.family === 'plugin' || (source.family === 'shared' && isAntigravityProviderId(source.providerId, source.brand));
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function levelOf(remaining: number): MenubarLevel {
  const level = quotaLevelFromRemaining(remaining);
  return level === 'crit' ? 'error' : level;
}

function panelLevel(level: QuotaLevel): MenubarLevel {
  return level === 'crit' ? 'error' : level;
}

function balanceLevel(source: MenubarBalanceInput): MenubarLevel {
  if (!(source.available > 0)) return 'error';
  return source.fullAmount && source.fullAmount > 0 ? levelOf((source.available / source.fullAmount) * 100) : 'normal';
}

function levelColor(level: MenubarLevel): MenubarColor | null {
  if (level === 'error') return 'error';
  if (level === 'warn') return 'warn';
  return null;
}

interface GroupedWindowEntry {
  periodRaw: string;
  state: WindowState;
}

interface WindowPoolGroup {
  id: string;
  name: string;
  entries: GroupedWindowEntry[];
}

function splitCustomWindowLabel(label: string | null | undefined): { groupName: string; periodRaw: string } | null {
  const trimmed = label?.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^(.+?)\s+[·•|]\s+(.+)$/);
  if (!match) return null;
  const groupName = match[1]!.trim();
  const periodRaw = match[2]!.trim();
  if (!groupName || !periodRaw) return null;
  return { groupName, periodRaw };
}

function compactPoolLabel(raw: string): string {
  const withoutSuffix = raw.replace(/\s+models$/i, '').trim() || raw.trim();
  return withoutSuffix.replace(/\s+and\s+/gi, ' & ');
}

function periodSortRank(periodRaw: string, window: MenubarWindowInput): number {
  if (window.kind === 'week') return 0;
  if (window.kind === 'session') return 1;
  const lower = periodRaw.trim().toLowerCase();
  if (/^(weekly|week|7d|周限|本周|每周|週限|本週|每週)$/.test(lower)) return 0;
  if (/^\d+\s*(?:h(?:ours?)?|小时|小時|时|時)$/.test(lower)) return 1;
  if (window.windowMinutes >= 7 * 24 * 60) return 0;
  if (window.windowMinutes > 0 && window.windowMinutes < 24 * 60) return 1;
  return 2;
}

function isAntigravityDetailSource(source: Pick<MenubarSubscriptionInput, 'family' | 'providerId' | 'brand'>): boolean {
  return (source.family === 'plugin' || source.family === 'shared')
    && isAntigravityProviderId(source.providerId, source.brand);
}

function antigravityDisplayPeriodKind(periodRaw: string, window: MenubarWindowInput): 'short' | 'week' | null {
  if (window.kind === 'session') return 'short';
  if (window.kind === 'week') return 'week';
  if (window.kind !== 'custom') return null;
  const kind = pluginQuotaWindowKind({ label: periodRaw, windowMinutes: window.windowMinutes });
  return kind === 'session' ? 'short' : kind === 'week' ? 'week' : null;
}

function detailWindowPeriodRaw(window: MenubarWindowInput): string {
  const raw = window.displayLabel ?? window.label ?? '';
  return splitCustomWindowLabel(raw)?.periodRaw ?? raw;
}

function orderAntigravityShortFirst<T>(
  source: Pick<MenubarSubscriptionInput, 'family' | 'providerId' | 'brand'>,
  items: readonly T[],
  periodKindOf: (item: T) => 'short' | 'week' | null,
): readonly T[] {
  if (items.length < 2 || !isAntigravityDetailSource(source)) return items;
  const slots: number[] = [];
  const shortItems: T[] = [];
  const weekItems: T[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const kind = periodKindOf(items[index]!);
    if (kind === 'short') {
      slots.push(index);
      shortItems.push(items[index]!);
    } else if (kind === 'week') {
      slots.push(index);
      weekItems.push(items[index]!);
    }
  }
  if (shortItems.length === 0 || weekItems.length === 0) return items;
  const reordered = [...items];
  const sorted = [...shortItems, ...weekItems];
  for (let index = 0; index < slots.length; index += 1) {
    reordered[slots[index]!] = sorted[index]!;
  }
  return reordered;
}

function quotaWindowScope(window: MenubarWindowInput) {
  return { label: window.displayLabel ?? window.label, models: window.models };
}

function isLiveQuotaWindow(window: MenubarWindowInput, nowMs: number): boolean {
  const deadline = window.resetsAtMs ?? window.expiresAtMs;
  return Number.isFinite(window.usedPercent) && (deadline === undefined || deadline > nowMs);
}

function groupPoolWindows(family: MenubarFamily, windows: WindowState[]): WindowPoolGroup[] | null {
  if (windows.length < 2) return null;
  const groups = new Map<string, WindowPoolGroup>();
  for (const state of windows) {
    const pluginLabeled = family === 'plugin' || state.window.kind === 'custom' || Boolean(state.window.displayLabel?.trim());
    if (!pluginLabeled) return null;
    const parts = splitCustomWindowLabel(state.window.displayLabel ?? state.window.label);
    if (!parts) return null;
    const id = parts.groupName.toLowerCase();
    let group = groups.get(id);
    if (!group) {
      group = { id, name: compactPoolLabel(parts.groupName), entries: [] };
      groups.set(id, group);
    }
    group.entries.push({ periodRaw: parts.periodRaw, state });
  }
  if (groups.size < 2) return null;
  return [...groups.values()].map((group) => ({
    ...group,
    entries: [...group.entries].sort(
      (a, b) => periodSortRank(a.periodRaw, a.state.window) - periodSortRank(b.periodRaw, b.state.window),
    ),
  }));
}

export function orderSources<T extends { id: string; kind: string }>(
  sources: readonly T[],
  settings: MenubarSettings,
): { ordered: T[]; isHidden: (source: T) => boolean } {
  const rank = new Map(settings.order.map((id, index) => [id, index]));
  const naturalRank = (source: T): number => (source.kind === 'balance' ? 0 : source.kind === 'subscription' ? 1 : 2);
  const ordered = sources
    .map((source, index) => ({ source, index }))
    .sort((a, b) => {
      const ra = rank.get(a.source.id);
      const rb = rank.get(b.source.id);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return naturalRank(a.source) - naturalRank(b.source) || a.index - b.index;
    })
    .map(({ source }) => source);
  const hidden = new Set(settings.hidden);
  const shown = new Set(settings.shown);
  const isHidden = (source: T): boolean =>
    hidden.has(source.id) || (source.kind === 'payg' && !shown.has(source.id));
  return { ordered, isHidden };
}

function routingConnectionId(source: Pick<MenubarSubscriptionInput, 'device' | 'providerId'>): string {
  return source.device ? ['remote', source.device.id, source.providerId].join(':') : ['local', source.providerId].join(':');
}

class Builder {
  private readonly states = new Map<string, SubscriptionState>();
  private readonly timeFormat: Intl.DateTimeFormat;
  private readonly weekdayFormat: Intl.DateTimeFormat;
  private readonly dateFormat: Intl.DateTimeFormat;
  private readonly visible: MenubarSourceInput[];
  private readonly ordered: MenubarSourceInput[];
  private readonly routingSources: MenubarSubscriptionInput[];
  private readonly accountIdentityKeys: ReadonlyMap<MenubarSubscriptionInput, string>;
  private readonly hiddenLocalAccounts: MenubarSubscriptionInput[];
  private readonly localEngineCardIds = new Map<string, string>();
  private readonly isHidden: (source: MenubarSourceInput) => boolean;

  constructor(private readonly input: MenubarBuildInput) {
    this.timeFormat = new Intl.DateTimeFormat(input.locale, { hour: '2-digit', minute: '2-digit' });
    this.weekdayFormat = new Intl.DateTimeFormat(input.locale, { weekday: 'short' });
    this.dateFormat = new Intl.DateTimeFormat(input.locale, { month: 'short', day: 'numeric' });
    const { ordered, isHidden } = orderSources(input.sources, input.settings);
    this.ordered = ordered;
    this.isHidden = isHidden;
    const hiddenIds = new Set(input.settings.hidden);
    this.hiddenLocalAccounts = ordered.filter((source): source is MenubarSubscriptionInput =>
      source.kind === 'subscription' && hiddenIds.has(source.id) && !source.device && !source.shared);
    const shownIds = new Set(ordered.map((source) => source.id));
    const routingSeen = new Set<string>();
    const routingSources = (input.routing?.subscriptions ?? [])
      .filter((source): source is MenubarSubscriptionInput =>
        source.kind === 'subscription' && source.lastSeenAtMs == null
        && (source.windows.length > 0 || (source.balances?.length ?? 0) > 0)
        && (!!source.device || !!source.routingAgent))
      .sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
      .map((source) => {
        if (source.device || !source.routingAgent) return source;
        const id = ['local-plan', source.id, source.routingAgent].join(':');
        this.localEngineCardIds.set(id, source.id);
        return { ...source, id };
      })
      .filter((source) => {
        if (this.localEngineCardIds.has(source.id)) {
          if (routingSeen.has(source.id)) return false;
          routingSeen.add(source.id);
          return true;
        }
        if (shownIds.has(source.id) || routingSeen.has(source.id)) return false;
        routingSeen.add(source.id);
        return true;
      });
    const primaryAgents = new Map<string, AgentKind>();
    for (const source of ordered) {
      if (source.kind === 'subscription' && source.routingAgent) {
        primaryAgents.set(routingConnectionId(source), source.routingAgent);
      }
    }
    const primarySources: MenubarSubscriptionInput[] = [];
    const otherSources: MenubarSubscriptionInput[] = [];
    for (const source of routingSources) {
      const primary = source.routingAgent && primaryAgents.get(routingConnectionId(source)) === source.routingAgent;
      (primary ? primarySources : otherSources).push(source);
    }
    this.routingSources = [...primarySources, ...otherSources];
    this.accountIdentityKeys = unifiedSubscriptionAccountKeys([
      ...ordered,
      ...this.routingSources,
    ].filter((source): source is MenubarSubscriptionInput => source.kind === 'subscription'));
    const visible = ordered.filter((source) => !this.isHidden(source));
    this.visible = visible.length > 0 ? visible : ordered;
    for (const source of input.sources) {
      if (source.kind === 'subscription') this.states.set(source.id, this.sharedPoolState(source) ?? subscriptionState(source, input.nowMs));
    }
  }

  private get t(): MenubarTranslate {
    return this.input.t;
  }

  private expiryLabel(atMs: number): string {
    const date = new Intl.DateTimeFormat(this.input.locale, {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    }).format(atMs);
    return this.t('cell.expiresAt', { date });
  }

  private state(source: MenubarSubscriptionInput): SubscriptionState {
    return this.states.get(source.id) ?? subscriptionState(source, this.input.nowMs);
  }

  private money(value: number, symbol = this.input.moneySymbol): string {
    if (value >= 10_000) return `${symbol}${(value / 1000).toFixed(1)}k`;
    if (value >= 100) return `${symbol}${Math.round(value).toLocaleString('en-US')}`;
    return `${symbol}${value.toFixed(2)}`;
  }

  private balanceMoney(value: number, currency: 'USD' | 'CNY'): string {
    return this.money(value, currency === 'CNY' ? '¥' : '$');
  }

  private exactMoney(value: number, currency: 'USD' | 'CNY'): string {
    const amount = value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return `${currency === 'CNY' ? '¥' : '$'}${amount}`;
  }

  private currencyMoney(value: number, currency: string, exact = false): string {
    if (currency === 'USD' || currency === 'CNY') {
      return exact ? this.exactMoney(value, currency) : this.balanceMoney(value, currency);
    }
    try {
      return new Intl.NumberFormat(this.input.locale, {
        style: 'currency',
        currency,
        ...(exact
          ? { minimumFractionDigits: 2, maximumFractionDigits: 2 }
          : { maximumFractionDigits: value >= 100 ? 0 : 2 }),
      }).format(value);
    } catch {
      return `${currency} ${value.toFixed(2)}`;
    }
  }

  private validBalances(source: MenubarSubscriptionInput): MenubarCurrencyBalance[] {
    return (source.balances ?? []).filter((row) => typeof row.currency === 'string' && Number.isFinite(row.amount));
  }

  private primaryBalance(source: MenubarSubscriptionInput): MenubarCurrencyBalance | null {
    return this.validBalances(source)[0] ?? null;
  }

  private tokens(value: number): string {
    const safe = Math.max(0, Number.isFinite(value) ? value : 0);
    if (safe >= 999_500_000) return `${(safe / 1e9).toFixed(1)}B`;
    if (safe >= 99_950_000) return `${Math.round(safe / 1e6)}M`;
    if (safe >= 999_500) return `${(safe / 1e6).toFixed(1)}M`;
    if (safe >= 99_950) return `${Math.round(safe / 1e3)}K`;
    if (safe >= 999.5) return `${(safe / 1e3).toFixed(1)}K`;
    return String(Math.round(safe));
  }

  private grouped(value: number): string {
    return Math.round(value).toLocaleString('en-US');
  }

  private compact(value: number): string {
    return new Intl.NumberFormat(this.input.locale, {
      notation: 'compact',
      maximumFractionDigits: 1,
    }).format(value);
  }

  private dayOffset(ms: number): number {
    const day = new Date(ms);
    const now = new Date(this.input.nowMs);
    const startOfDay = (date: Date): number =>
      new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
    return Math.round((startOfDay(day) - startOfDay(now)) / DAY_MS);
  }

  private at(ms: number): string {
    const time = this.timeFormat.format(ms);
    const offset = this.dayOffset(ms);
    if (offset === 0) return this.t('time.today', { time });
    if (offset === 1) return this.t('time.tomorrow', { time });
    if (offset > 1 && offset < 7) return this.t('time.weekday', { day: this.weekdayFormat.format(ms), time });
    return this.t('time.date', { date: this.dateFormat.format(ms), time });
  }

  private shortDuration(ms: number): string {
    const minutes = Math.max(1, Math.floor(ms / 60_000));
    const d = Math.floor(minutes / 1440);
    const h = Math.floor((minutes % 1440) / 60);
    const m = minutes % 60;
    if (d) return h ? this.t('durationShort.daysHours', { d, h }) : this.t('durationShort.days', { d });
    if (h) return m ? this.t('durationShort.hoursMinutes', { h, m }) : this.t('durationShort.hours', { h });
    return this.t('durationShort.minutes', { m });
  }

  private duration(ms: number): string {
    const seconds = Math.max(0, ms / 1000);
    const d = Math.floor(seconds / 86_400);
    const h = Math.floor((seconds % 86_400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    if (d) return h ? this.t('duration.daysHours', { d, h }) : this.t('duration.days', { count: d, d });
    if (h) return m ? this.t('duration.hoursMinutes', { h, m }) : this.t('duration.hours', { count: h, h });
    return this.t('duration.minutes', { count: Math.max(1, m), m: Math.max(1, m) });
  }

  private ago(ms: number): string {
    const minutes = Math.max(1, Math.round((this.input.nowMs - ms) / 60_000));
    if (minutes < 60) return this.t('time.minutesAgo', { count: minutes, n: minutes });
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return this.t('time.hoursAgo', { count: hours, n: hours });
    const days = Math.floor(hours / 24);
    return this.t('time.daysAgo', { count: days, n: days });
  }

  private windowLabel(window: MenubarWindowInput): string {
    const pluginLabel = window.displayLabel?.trim();
    if (pluginLabel) return pluginLabel;
    if (window.kind === 'custom') return window.label?.trim() || this.t('window.week');
    if (window.kind === 'period') {
      return this.t(
        window.label === 'limit_month_code'
          ? 'window.kimiMonthCode'
          : window.label === 'plan_cycle'
            ? 'window.planCycle'
            : 'window.kimiMonthTotal',
      );
    }
    if (window.kind === 'session') return this.t('window.session', { hours: Math.round(window.windowMinutes / 60) });
    if (window.kind === 'scoped') return this.t('window.scoped', { model: window.label ?? '' });
    return this.t('window.week');
  }

  private handle(source: MenubarSubscriptionInput): string | null {
    if (!source.account) return null;
    const [local] = source.account.split('@');
    if (!local) return null;
    if (!this.input.settings.privacy) return local;
    return `${local[0]}•••${local.length > 1 ? local[local.length - 1] : ''}`;
  }

  private email(source: MenubarSubscriptionInput): string {
    if (!source.account) return '';
    if (!this.input.settings.privacy) return source.account;
    const domain = source.account.split('@')[1];
    return domain ? `${this.handle(source)}@${domain}` : this.handle(source) ?? '';
  }

  private sharedIdentity(source: MenubarSubscriptionInput): { label: string; ownerName?: string } | null {
    if (!source.shared) return null;
    return this.input.settings.privacy ? { label: source.brand } : source.shared;
  }

  private maskCustomText(raw: string): string | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (!this.input.settings.privacy || !trimmed.includes('@')) return trimmed;
    const [local, domain] = trimmed.split('@');
    if (!local) return trimmed;
    const masked = `${local[0]}•••${local.length > 1 ? local[local.length - 1] : ''}`;
    return domain ? `${masked}@${domain}` : masked;
  }

  private customLabel(source: MenubarSubscriptionInput): string | null {
    return source.label ? this.maskCustomText(source.label) : null;
  }

  private customProviderName(source: MenubarSubscriptionInput): string | null {
    return source.providerName ? this.maskCustomText(source.providerName) : null;
  }

  private baseName(source: MenubarSourceInput): string {
    if (source.kind === 'subscription') {
      const shared = this.sharedIdentity(source)?.label;
      if (shared) return shared;
      const name = this.customLabel(source) ?? this.handle(source) ?? source.brand;
      if (!source.device) return name;
      const suffix = ` · ${source.device.name}`;
      return name.endsWith(suffix) ? name : `${name}${suffix}`;
    }
    if (source.kind === 'balance') return this.t('balance.short');
    return this.sourceTitle(source);
  }

  private pooledIdentityFamily(source: MenubarSubscriptionInput): string {
    if (source.family !== 'plugin') return source.family;
    if (isAntigravityProviderId(source.providerId, source.brand)) return 'plugin:antigravity';
    return `plugin:${source.providerId.replace(/~[a-z0-9]{8}$/, '')}`;
  }

  private who(source: MenubarSourceInput): string {
    const name = this.baseName(source);
    if (source.kind !== 'subscription' || !source.pooled || source.shared) return name;
    const familyKey = this.pooledIdentityFamily(source);
    const peers = this.input.sources.filter((candidate): candidate is MenubarSubscriptionInput =>
      candidate.kind === 'subscription' && !!candidate.pooled && !candidate.shared
      && this.pooledIdentityFamily(candidate) === familyKey && this.baseName(candidate) === name);
    if (peers.length < 2) return name;
    const plan = source.plan?.trim() || '';
    const samePlan = peers.filter(candidate => (candidate.plan?.trim() || '') === plan);
    const ordinal = samePlan.length > 1
      ? String(samePlan.map(candidate => candidate.id).sort().indexOf(source.id) + 1)
      : '';
    const qualifier = [plan, ordinal].filter(Boolean).join(' ');
    return qualifier ? `${qualifier} · ${name}` : name;
  }

  private sourceTitle(source: MenubarSourceInput): string {
    if (source.kind === 'subscription') return this.who(source);
    if (source.kind === 'balance') return this.t(source.quota ? 'balance.quotaName' : 'balance.name');
    return this.maskCustomText(source.name) ?? source.name;
  }

  private visibleSubscriptions(): MenubarSubscriptionInput[] {
    return this.visible.filter((source): source is MenubarSubscriptionInput => source.kind === 'subscription');
  }

  private actionableSubscriptions(): MenubarSubscriptionInput[] {
    return this.visibleSubscriptions().filter(source => !isDisplayOnlyQuota(source.family));
  }

  private remaining(source: MenubarSubscriptionInput): number | null {
    return this.state(source).remaining;
  }

  private usableRemaining(source: MenubarSubscriptionInput): number | null {
    return source.lastSeenAtMs ? null : this.remaining(source);
  }

  private cycleRemaining(source: MenubarSubscriptionInput): number | null {
    if (source.lastSeenAtMs) return null;
    const state = this.state(source);
    return state.cycleRemaining ?? state.remaining;
  }

  private balanceBacked(source: MenubarSourceInput): boolean {
    if (source.kind !== 'subscription' || source.lastSeenAtMs) return false;
    const remaining = this.remaining(source);
    return remaining !== null && remaining <= 0 && (this.primaryBalance(source)?.amount ?? 0) > 0;
  }

  private recommended(): MenubarSourceInput | null {
    const subscriptions = this.actionableSubscriptions()
      .filter((source) => (this.usableRemaining(source) ?? 0) > 0)
      .sort(
        (a, b) =>
          (this.remaining(b) ?? 0) - (this.remaining(a) ?? 0)
          || FAMILY_ORDER[a.family] - FAMILY_ORDER[b.family],
      );
    if (subscriptions[0]) return subscriptions[0];
    const wallet = this.visible.find((source) => source.kind === 'balance' && source.available > 0);
    if (wallet) return wallet;
    return this.actionableSubscriptions().find((source) => !source.lastSeenAtMs && (this.primaryBalance(source)?.amount ?? 0) > 0) ?? null;
  }

  private tightest(): MenubarSubscriptionInput | null {
    return (
      this.actionableSubscriptions()
        .filter((source) => (this.usableRemaining(source) ?? 0) > 0)
        .sort((a, b) => (this.remaining(a) ?? 0) - (this.remaining(b) ?? 0))[0] ?? null
    );
  }

  private restores(usableOnly = false): { atMs: number; sources: MenubarSubscriptionInput[] }[] {
    const events: { atMs: number; source: MenubarSubscriptionInput }[] = [];
    for (const source of this.actionableSubscriptions()) {
      const { limit, remaining } = this.state(source);
      const atMs = limit?.window.resetsAtMs ?? null;
      if (remaining === null || remaining > QUOTA_WARN_REMAINING_PERCENT || atMs === null) continue;
      if (atMs - this.input.nowMs > RESTORE_HORIZON_MS) continue;
      if (usableOnly && (source.lastSeenAtMs || atMs <= this.input.nowMs)) continue;
      events.push({ atMs, source });
    }
    events.sort((a, b) => a.atMs - b.atMs);
    const groups: { atMs: number; sources: MenubarSubscriptionInput[] }[] = [];
    for (const event of events) {
      const last = groups[groups.length - 1];
      if (last && event.atMs - last.atMs < RESTORE_GROUP_MS && last.sources[0]?.family === event.source.family) {
        if (!last.sources.includes(event.source)) last.sources.push(event.source);
      } else {
        groups.push({ atMs: event.atMs, sources: [event.source] });
      }
    }
    return groups;
  }

  private unusable(): 'none' | 'unread' | 'empty' {
    const measured =
      this.visible.some((source) => source.kind === 'balance')
      || this.actionableSubscriptions().some((source) => this.usableRemaining(source) !== null || (!source.lastSeenAtMs && this.primaryBalance(source) !== null));
    if (measured) return 'none';
    return this.actionableSubscriptions().length > 0 ? 'unread' : 'empty';
  }

  private headline(usableOnly = false): { primary: string; secondary: string | null; alert: boolean } {
    const recommended = this.recommended();
    const groups = this.restores(usableOnly);
    const soon = this.actionableSubscriptions()
      .filter((source) => !source.lastSeenAtMs)
      .map((source) => ({ source, eta: this.state(source).limit?.etaMs ?? null }))
      .filter((entry): entry is { source: MenubarSubscriptionInput; eta: number } => entry.eta !== null && entry.eta < SOON_MS)
      .sort((a, b) => a.eta - b.eta)[0];
    const big = groups.find((group) => group.sources.length > 1) ?? groups[0];
    const parts: string[] = [];
    if (big) {
      const first = big.sources[0]!;
      const name = big.sources.length > 1 ? first.brand : this.who(first);
      parts.push(this.t('headline.restore', { name, duration: this.duration(big.atMs - this.input.nowMs) }));
    }
    if (soon && !big?.sources.includes(soon.source)) parts.push(this.t('headline.soon', { name: this.who(soon.source) }));
    const sentence = (items: string[]): string | null =>
      items.length ? this.t('headline.sentence', { text: items.join(this.t('headline.joiner')) }) : null;
    const shortWindowBlocked = this.actionableSubscriptions().some((source) =>
      source.lastSeenAtMs == null && isShortWindowBlocked(this.state(source)));
    if (!recommended) {
      const state = this.unusable();
      if (state === 'empty') {
        const display = this.visibleSubscriptions().find(source => isDisplayOnlyQuota(source.family));
        if (display) return { primary: display.brand, secondary: null, alert: false };
      }
      if (state !== 'none') {
        return state === 'unread'
          ? { primary: this.t('headline.unread'), secondary: null, alert: false }
          : { primary: this.t('headline.empty'), secondary: this.t('headline.emptyHint'), alert: false };
      }
      if (shortWindowBlocked) {
        return { primary: sentence(parts.slice(0, 1)) ?? this.t('headline.waitReset'), secondary: null, alert: false };
      }
      return {
        primary: this.t('headline.none'),
        secondary: sentence(parts.length ? [parts[0]!] : [this.t('headline.waitReset')]),
        alert: true,
      };
    }
    if (recommended.kind === 'balance') {
      const primary = this.t(recommended.quota ? 'headline.quota' : 'headline.balance');
      if (shortWindowBlocked) return { primary, secondary: sentence(parts), alert: false };
      const hasUsedSubscriptions = this.visibleSubscriptions().some((source) => this.usableRemaining(source) !== null);
      return {
        primary,
        secondary: hasUsedSubscriptions ? sentence([this.t('headline.subscriptionsUsed'), ...parts]) : null,
        alert: hasUsedSubscriptions,
      };
    }
    return {
      primary: this.t('headline.recommend', { name: this.who(recommended) }),
      secondary: sentence(parts),
      alert: parts.length > 0,
    };
  }

  private windowsFor(source: MenubarSubscriptionInput, models: readonly MenubarRouteModelRef[]): MenubarWindowInput[] {
    if (usesPluginQuotaPools(source)) {
      const rows = new Map<PluginQuotaWindow, MenubarWindowInput>(source.windows.map((window) => [{
        label: window.displayLabel ?? window.label ?? '',
        remainingPercent: 100 - window.usedPercent,
        ...(window.resetsAtMs !== null ? { resetsAt: window.resetsAtMs } : {}),
        windowMinutes: window.windowMinutes,
        ...(window.models !== undefined ? { models: window.models } : {}),
      }, window]));
      const kept = new Set<MenubarWindowInput>();
      for (const model of models) {
        const picked = selectPluginWindowsForModel([...rows.keys()], { id: model.id, displayName: model.name }, this.input.nowMs, {
          strictModelMatch: true,
          includeExpired: false,
          knownMultiPool: isAntigravityProviderId(source.providerId, source.brand),
        });
        for (const row of picked.windows) kept.add(rows.get(row)!);
      }
      return source.windows.filter((window) => kept.has(window));
    }
    const buckets = source.family === 'codex' ? source.codexBuckets : undefined;
    const windows = buckets
      ? [...new Set(models.flatMap((model) =>
          matchCodexBucketForModel(buckets, model.id.replace(/^chatgpt\//, ''), this.input.nowMs)?.windows ?? source.windows))]
      : source.windows;
    return windows.filter((window) =>
      (window.resetsAtMs === null || window.resetsAtMs > this.input.nowMs)
      && (window.kind !== 'scoped' || models.some((model) => scopedLabelAppliesToModel(window.label, { id: model.id, displayName: model.name }))));
  }

  private narrowedState(source: MenubarSubscriptionInput, models: readonly MenubarRouteModelRef[]): {
    limit: WindowState | null;
    cycleLimit: WindowState | null;
    counted: WindowState[];
    windows: MenubarWindowInput[];
  } {
    if (models.length === 0) return { limit: null, cycleLimit: null, counted: [], windows: [] };
    const windows = this.windowsFor(source, models);
    const state = subscriptionState({ ...source, focusModels: undefined, windows }, this.input.nowMs, { skipPluginFocus: true });
    const scoped = state.windows.filter((item) => item.window.kind === 'scoped');
    const pick = (candidates: WindowState[]): WindowState | null => {
      if (candidates.length === 0) return null;
      return [...candidates].sort((a, b) => {
        if (a.remaining !== b.remaining) return a.remaining - b.remaining;
        if (a.remaining <= 0) {
          const aReset = a.window.resetsAtMs ?? Infinity;
          const bReset = b.window.resetsAtMs ?? Infinity;
          if (aReset !== bReset) return aReset > bReset ? -1 : 1;
          return 0;
        }
        return a.leftMs - b.leftMs;
      })[0]!;
    };
    const cycleLimit = pick([...(state.cycleLimit ? [state.cycleLimit] : []), ...scoped]);
    let limit: WindowState | null;
    if (cycleLimit && cycleLimit.remaining <= 0) {
      const spent = [
        ...(state.limit && state.limit.remaining <= 0 ? [state.limit] : []),
        cycleLimit,
        ...scoped.filter((item) => item.remaining <= 0),
      ];
      limit = pickTightestWindow(spent) ?? cycleLimit;
    } else if (
      state.limit
      && isShortQuotaWindow(state.limit.window)
      && state.limit.remaining <= 0
      && cycleLimit !== null
      && Math.round(cycleLimit.remaining) > 0
    ) {
      limit = state.limit;
    } else {
      limit = cycleLimit ?? state.limit;
    }
    return { limit, cycleLimit, counted: [...state.counted, ...scoped], windows };
  }

  private capacityFamily(source: MenubarSubscriptionInput): string {
    return source.family === 'plugin' || source.family === 'shared' ? source.providerId || source.family : source.family;
  }

  private poolMemberOf(
    source: MenubarSubscriptionInput,
    models?: readonly MenubarRouteModelRef[],
    state = models === undefined ? this.state(source) : this.narrowedState(source, models),
  ): QuotaPoolMemberInput | undefined {
    if (source.lastSeenAtMs != null) return undefined;
    const liveWindows = state.counted.map((item) => item.window).filter(
      (w) => w.resetsAtMs === null || w.resetsAtMs > this.input.nowMs,
    );
    if (liveWindows.length === 0) return undefined;
    const accountKey = this.accountIdentityKeys.get(source) ?? source.accountKeys?.[0] ?? source.id;
    const separateBuckets = Object.entries(source.codexBuckets ?? {}).filter(([, bucket]) =>
      bucket.windows?.some((window) => liveWindows.includes(window)),
    ).map(([key]) => key);
    const quotaGroupKey = codexScopedQuotaGroupKey(separateBuckets);
    const hasPluginPools = usesPluginQuotaPools(source);
    const pluginGroups = hasPluginPools
      ? [...new Set(liveWindows.map((window) => quotaWindowGroupKey(quotaWindowScope(window))).filter(Boolean))]
      : [];
    const capacityGroupOf = (window: MenubarWindowInput | undefined): string | null =>
      parsePluginQuotaWindowLabel(window?.displayLabel ?? window?.label ?? '').groupName;
    const accountWindows = hasPluginPools
      ? source.windows.filter((window) => isLiveQuotaWindow(window, this.input.nowMs))
      : [];
    const accountGroups = accountWindows.map(capacityGroupOf);
    const onePluginPool = hasPluginPools && isSinglePluginQuotaPool(accountWindows.map(quotaWindowScope));
    const capacityGroups = capacityIsOnePool(accountGroups) ? [] : [...new Set(liveWindows.map(capacityGroupOf).filter(Boolean))];
    const capacityGroupName = capacityGroups.length === 1 ? capacityGroups[0]
      : capacityGroups.length > 1 && capacityIsPerQuotaGroup(accountGroups) ? capacityGroupOf(state.cycleLimit?.window) : null;
    const queriedModels = new Set(
      (models ?? []).map((item) => item.id?.trim().toLowerCase()).filter((id): id is string => Boolean(id)),
    );
    return {
      id: source.id,
      dedupeKey: quotaGroupKey ? JSON.stringify([accountKey, quotaGroupKey])
        : pluginGroups.length > 0 ? JSON.stringify([accountKey, 'plugin', pluginGroups.sort()]) : accountKey,
      name: this.who(source),
      family: this.capacityFamily(source),
      plan: source.capacityPlan ?? source.plan,
      windows: liveWindows.map((w) => {
        const narrowedModels = w.models?.length && queriedModels.size > 0
          ? w.models.filter((id) => queriedModels.has(id.trim().toLowerCase()))
          : w.models;
        const forwardedModels = narrowedModels && narrowedModels.length > 0 ? narrowedModels : w.models;
        return {
          remainingPercent: clamp(100 - w.usedPercent, 0, 100),
          resetsAtMs: w.resetsAtMs,
          windowMinutes: w.windowMinutes,
          kind: w.kind,
          label: w.displayLabel ?? w.label,
          groupKey: onePluginPool || (models !== undefined && pluginGroups.length === 1)
            ? '' : quotaWindowGroupKey(quotaWindowScope(w)),
          ...(forwardedModels ? { models: forwardedModels } : {}),
        };
      }),
      multiPoolAggregation: 'tightest',
      capacity: source.capacity ?? null,
      capacityGroupName,
      quotaGroupKey,
      hasCreditsBackup: source.creditsUnlimited || (source.credits ?? 0) > 0 || (source.prepaidUsd ?? 0) > 0,
    };
  }

  private sharedPoolState(source: MenubarSubscriptionInput, models?: readonly MenubarRouteModelRef[]): SubscriptionState | undefined {
    if (!source.sharedAccounts || source.lastSeenAtMs != null) return undefined;
    const now = this.input.nowMs;
    const members = source.sharedAccounts.flatMap(({ windows, capacityPlan }, index) => {
      if (!windows.some(w => w.kind === 'week' && isLiveQuotaWindow(w, now))) return [];
      const account = { ...source, id: JSON.stringify([source.id, index]), windows, capacityPlan, sharedAccounts: undefined };
      const member = this.poolMemberOf(account, models);
      return member ? [member] : [];
    });
    const pool = computeWeightedQuotaPool(orderQuotaPoolMembers(members, now, () => source), now);
    const { usableNowPercent, cycleRemainingPercent, shortThrottled, recovery } = pool;
    if (usableNowPercent === null || cycleRemainingPercent === null) {
      return { windows: [], counted: [], limit: null, remaining: null, cycleLimit: null, cycleRemaining: null,
        sharedPool: { members: [], expiringPercent: null } };
    }
    const cycles = pool.members.flatMap(member => member.mainWindow?.resetsAtMs != null
      ? [{ member, window: member.mainWindow, at: member.mainWindow.resetsAtMs }] : []);
    const expiring = cycles.flatMap(({ member, window, at }) => {
      const remaining = member.cycleRemainingPercent;
      return remaining > 0 && resetTimeLevel(at - now, true) !== 'normal' && willLeaveQuotaUnused({
        usedPercent: 100 - remaining, windowMs: window.windowMinutes * 60_000, leftMs: at - now,
      }) ? [{ key: member.id, remaining, at }] : [];
    });
    const nextRecoveryAt = !shortThrottled && recovery.nextWave && recovery.nextWave.atMs > now ? recovery.nextWave.atMs : null;
    const cycleResets = (expiring.length ? expiring : cycles).map(cycle => cycle.at);
    const cycleResetAt = (expiring.length ? null : nextRecoveryAt) ?? (cycleResets.length ? Math.min(...cycleResets) : null);
    const cycleLimit = windowState({ kind: 'week', usedPercent: 100 - cycleRemainingPercent,
      resetsAtMs: cycleResetAt, windowMinutes: 10_080 }, now);
    const limit = shortThrottled ? windowState({ kind: 'session', usedPercent: 100 - usableNowPercent,
      resetsAtMs: recovery.nextWave?.atMs ?? null, windowMinutes: 300 }, now) : cycleLimit;
    const windows = shortThrottled ? [limit, cycleLimit] : [cycleLimit];
    for (const item of windows) { item.pace = null; item.etaMs = null; }
    return {
      windows, counted: windows, limit, remaining: usableNowPercent, cycleLimit, cycleRemaining: cycleRemainingPercent,
      sharedPool: { members, expiringPercent: summarizePoolExpiring(expiring, pool)?.poolPercent ?? null,
        ...(shortThrottled && recovery.nextWave ? { nextFill: recovery.nextWave.projectedPercent / 100 } : {}) },
    };
  }

  private cycleExpiringOf(
    source: MenubarSubscriptionInput,
    cycleLimit: WindowState | null,
  ): { remaining: number; resetsAtMs: number; level: Exclude<MenubarLevel, 'normal'> } | undefined {
    if (source.shared || source.lastSeenAtMs != null || !cycleLimit) return undefined;
    if (cycleLimit.window.resetsAtMs === null || cycleLimit.window.resetsAtMs <= this.input.nowMs) return undefined;
    const unused = willLeaveQuotaUnused({
      usedPercent: 100 - cycleLimit.remaining,
      windowMs: cycleLimit.window.windowMinutes * 60_000,
      leftMs: cycleLimit.leftMs,
    });
    const level = unused ? panelLevel(resetTimeLevel(cycleLimit.leftMs, true)) : 'normal';
    if (level === 'normal') return undefined;
    return {
      remaining: Math.round(cycleLimit.remaining),
      resetsAtMs: cycleLimit.window.resetsAtMs,
      level,
    };
  }

  private routedReading(source: MenubarSourceInput, models: readonly MenubarRouteModelRef[] | undefined, roomy: boolean): {
    cell: MenubarSourceCell;
    remaining: number | null;
    backed: boolean;
    shortWindowBlocked?: boolean;
    poolMember?: QuotaPoolMemberInput;
    sharedPoolMembers?: QuotaPoolMemberInput[];
    cycleExpiring?: { remaining: number; resetsAtMs: number; level: Exclude<MenubarLevel, 'normal'> };
    detailGroupId?: string;
  } {
    if (source.kind !== 'subscription') return { cell: this.withLow(this.cell(source, false, roomy), source), remaining: null, backed: false };
    const narrowed = models === undefined ? undefined : this.sharedPoolState(source, models) ?? this.narrowedState(source, models);
    const state = narrowed ?? this.state(source);
    const cell = this.withLow(this.cell(source, false, roomy, narrowed), source, state);
    const poolMember = this.poolMemberOf(source, models, state);
    const sharedPoolMembers = 'sharedPool' in state ? state.sharedPool?.members : undefined;
    const remaining = state.limit?.remaining ?? null;
    const cycleExpiring = remaining !== null && remaining > 0 ? this.cycleExpiringOf(source, state.cycleLimit) : undefined;
    const detailGroupId = models?.length
      ? this.poolForWindow(source, (state.limit ?? state.cycleLimit)?.window)?.id
      : undefined;
    return {
      cell,
      remaining: source.lastSeenAtMs ? null : narrowed === undefined ? this.remaining(source) : narrowed.limit?.remaining ?? null,
      backed: this.keptWorking(cell, source),
      shortWindowBlocked: isShortWindowBlocked(state),
      ...(poolMember ? { poolMember } : {}),
      ...(sharedPoolMembers ? { sharedPoolMembers } : {}),
      ...(cycleExpiring && remaining !== null ? { cycleExpiring } : {}),
      ...(detailGroupId ? { detailGroupId } : {}),
    };
  }

  private claudeWindowFills(
    source: MenubarSubscriptionInput,
    state: Pick<SubscriptionState, 'counted' | 'sharedPool'>,
  ): { shortFill: number; weekFill: number } | null {
    const claude = source.family === 'claude' || (source.family === 'shared' && isClaudeQuotaShare(source.providerId));
    if (!claude || source.sharedAccounts || state.sharedPool) return null;
    const short = state.counted.find((item) => item.window.kind === 'session');
    const week = state.counted.find((item) => item.window.kind === 'week');
    if (!short || !week) return null;
    return {
      shortFill: clamp(short.remaining / 100, 0, 1),
      weekFill: clamp(week.remaining / 100, 0, 1),
    };
  }

  private recoveryFillAt(
    counted: readonly WindowState[],
    limit: WindowState | null,
    cycleLimit: WindowState | null,
    resetsAtMs: number | null,
  ): number | undefined {
    if (!isShortWindowBlocked({ limit, cycleLimit })) return undefined;
    const remaining = limit!.remaining;
    if (resetsAtMs !== null && resetsAtMs > this.input.nowMs) {
      const projected = quotaLevelAfterResets(
        counted.map((item) => ({
          remainingPercent: item.remaining,
          resetsAtMs: item.window.resetsAtMs,
          cycle: !isShortQuotaWindow(item.window),
        })),
        resetsAtMs,
        this.input.nowMs,
      ).usable;
      return projected > remaining + 0.5 ? clamp(projected / 100, 0, 1) : undefined;
    }
    const cycleRemaining = cycleLimit?.remaining ?? 0;
    return cycleRemaining > remaining + 0.5 ? clamp(cycleRemaining / 100, 0, 1) : undefined;
  }

  private providerLabel(source: MenubarSourceInput): string | null {
    if (source.kind !== 'subscription' || source.shared) return null;
    const base = this.customProviderName(source) ?? this.customLabel(source) ?? source.brand;
    if (!source.device) return base;
    const suffix = ` · ${source.device.name}`;
    return base.endsWith(suffix) ? base : `${base}${suffix}`;
  }

  private poolForWindow(
    source: MenubarSubscriptionInput,
    window: MenubarWindowInput | undefined,
  ): { id: string; name: string } | undefined {
    if (!window) return undefined;
    const pools = groupPoolWindows(source.family, this.state(source).windows);
    if (!pools) return undefined;
    const targetRaw = window.displayLabel ?? window.label ?? '';
    const matched = pools.find((pool) =>
      pool.entries.some((entry) =>
        entry.state.window === window
        || (targetRaw
          && (entry.state.window.displayLabel ?? entry.state.window.label ?? '') === targetRaw
          && entry.state.window.windowMinutes === window.windowMinutes)));
    return matched ? { id: matched.id, name: matched.name } : undefined;
  }

  private expiringMeta(source: MenubarSourceInput, models?: readonly MenubarRouteModelRef[]): {
    title: string;
    subtitle?: string;
    detailGroupId?: string;
  } {
    if (source.kind !== 'subscription') return { title: this.sourceTitle(source) };
    const account = this.who(source);
    const provider = this.customProviderName(source) ?? source.brand;
    const title = account.toLowerCase().includes(provider.toLowerCase()) || account.toLowerCase() === source.brand.toLowerCase()
      ? account
      : `${provider} · ${account}`;
    const state = this.state(source);
    const narrowed = models === undefined ? null : this.narrowedState(source, models);
    const governing = narrowed ? (narrowed.cycleLimit ?? narrowed.limit) : (state.cycleLimit ?? state.limit);
    const matched = this.poolForWindow(source, governing?.window);
    const detailGroupId = matched?.id;
    let subtitle = matched?.name;
    if (!subtitle && governing?.window.kind === 'scoped' && governing.window.label?.trim()) {
      subtitle = governing.window.label.trim();
    }
    if (!subtitle && source.plan?.trim()) {
      subtitle = source.plan.trim();
    }
    return {
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(detailGroupId ? { detailGroupId } : {}),
    };
  }

  private routeHidden(source: MenubarSourceInput): boolean {
    if (source.kind !== 'subscription' || !source.device) return false;
    if (source.routingAgent && this.input.settings.hidden.includes(routingConnectionId(source))) return true;
    if (this.input.settings.hidden.includes(source.id)) return true;
    return this.hiddenLocalAccounts.some((hidden) => sameReportedSubscriptionIdentity(source, hidden));
  }

  private localEngineVisible(source: MenubarSubscriptionInput): boolean {
    const cardId = this.localEngineCardIds.get(source.id);
    if (!cardId) return false;
    const card = this.ordered.find((item) => item.id === cardId);
    return card ? this.visible.includes(card) : !this.input.settings.hidden.includes(cardId);
  }

  private routing(flat: { primary: string; secondary: string | null; alert: boolean }): MenubarRouting | undefined {
    const routes = this.input.routes ?? [];
    if (this.input.gate) return undefined;
    const roomy = this.visible.length <= ROOMY_CELL_LIMIT;
    return buildMenubarRouting(routes, {
      nowMs: this.input.nowMs,
      t: this.t,
      settings: this.input.settings,
      visible: this.visible,
      routable: [...this.ordered, ...this.routingSources].filter(source => {
        if (source.kind === 'subscription' && source.family === 'qianfan-personal') return false;
        if (source.kind === 'subscription' && this.routeHidden(source)) return false;
        if (source.kind === 'subscription' && this.localEngineCardIds.has(source.id)) return this.localEngineVisible(source);
        return this.visible.includes(source)
          || (this.routingSources.includes(source as MenubarSubscriptionInput) && !this.isHidden(source))
          || (source.kind === 'payg' && !this.input.settings.hidden.includes(source.id));
      }),
      read: (source, models) => this.routedReading(source, models, roomy),
      shortDuration: (ms) => this.shortDuration(ms),
      displayName: (name) => this.maskCustomText(name) ?? name,
      providerName: (source) => this.providerLabel(source),
      expiringMeta: (source, models) => this.expiringMeta(source, models),
      flat,
      quotaAlert: (tubes) => this.quotaAlert(tubes),
      routeLogo: MENUBAR_ROUTE_LOGO,
    });
  }

  private quotaAlert(tubes: readonly MenubarAlertTube[]): MenubarQuotaAlert | undefined {
    const live = tubes.filter(({ cell, source }) =>
      cell.fill !== null && !cell.stale && !(source?.kind === 'subscription' && isDisplayOnlyQuota(source.family)));
    if (live.length === 0) return undefined;
    const empty = ({ cell, shortWindowBlocked }: MenubarAlertTube) => cell.low === true && cell.fill === 0 && !shortWindowBlocked;
    const sentence = (items: readonly string[]) => this.t('headline.sentence', { text: items.join(this.t('headline.joiner')) });
    const resetsAt = ({ cell }: MenubarAlertTube) =>
      typeof cell.resetsAtMs === 'number' && cell.resetsAtMs > this.input.nowMs ? cell.resetsAtMs : null;
    const restore = (tube: MenubarAlertTube, atMs: number) =>
      this.t('headline.restore', { name: tube.title, duration: this.duration(atMs - this.input.nowMs) });
    if (live.every(empty)) {
      const next = live
        .map((tube) => ({ tube, atMs: resetsAt(tube) }))
        .filter((entry): entry is { tube: MenubarAlertTube; atMs: number } => entry.atMs !== null)
        .sort((a, b) => a.atMs - b.atMs)[0];
      return {
        level: 'error',
        badge: this.t('alert.none'),
        detail: sentence([next ? restore(next.tube, next.atMs) : this.t('headline.waitReset')]),
      };
    }
    const subscriptions = live.filter(({ cell }) => cell.kind === 'subscription');
    const left = live.filter((tube) => !empty(tube));
    if (subscriptions.length > 0 && subscriptions.every(empty) && left.every(({ cell }) => cell.kind === 'balance')) {
      const wallet = left[0]?.source;
      return {
        level: 'error',
        badge: this.t('headline.subscriptionsUsed'),
        detail: this.t(wallet?.kind === 'balance' && wallet.quota ? 'headline.quota' : 'headline.balance'),
      };
    }
    return undefined;
  }

  private keptWorking(cell: MenubarSourceCell, source: MenubarSourceInput): boolean {
    return cell.fill !== null && !cell.stale && (cell.reserve || this.balanceBacked(source));
  }

  private withLow(cell: MenubarSourceCell, source: MenubarSourceInput, state?: Pick<SubscriptionState, 'limit' | 'cycleLimit'>): MenubarSourceCell {
    if (cell.fill !== null && cell.level !== 'normal' && !cell.stale && !this.keptWorking(cell, source)
      && !(state && isShortWindowBlocked(state))) cell.low = true;
    return cell;
  }

  private quotaVerdict(cells: readonly MenubarSourceCell[]): MenubarQuotaVerdict {
    const displayOnly = new Set(this.visibleSubscriptions().filter((source) => isDisplayOnlyQuota(source.family)).map((source) => source.id));
    const measured = cells.filter((cell) => cell.fill !== null && !displayOnly.has(cell.id));
    const count = measured.length > 1 ? this.t('verdict.count', { n: measured.length }) : null;
    const reachable = measured.filter((cell) => !cell.stale);
    const onCredits = reachable.some((cell) => cell.reserve) || this.visible.some((source) => this.balanceBacked(source));
    const recommended = this.recommended();
    const reserveIds = new Set(reachable.filter((cell) => cell.reserve).map((cell) => cell.id));
    const throttled = this.actionableSubscriptions().flatMap((source) => {
      if (source.lastSeenAtMs != null || reserveIds.has(source.id) || this.balanceBacked(source)) return [];
      const state = this.state(source);
      return isShortWindowBlocked(state) ? [{ source, resetsAtMs: state.limit?.window.resetsAtMs ?? null }] : [];
    });
    if (!recommended && !onCredits && throttled.length === 0) {
      const state = this.unusable();
      if (state === 'unread') return { text: this.t('verdict.unread'), level: 'normal', detail: null, count: null };
      if (state === 'empty' && displayOnly.size > 0) return { text: this.headline().primary, level: 'normal', detail: null, count };
      if (state === 'empty') return { text: this.t('verdict.empty'), level: 'normal', detail: this.t('headline.emptyHint'), count: null };
      return { text: this.t('verdict.none'), level: 'error', detail: this.headline(true).secondary, count };
    }
    const subscriptionsMeasured = this.actionableSubscriptions().some((source) => this.usableRemaining(source) !== null);
    if (recommended?.kind === 'balance' && subscriptionsMeasured && !onCredits && throttled.length === 0) {
      return {
        text: this.t('headline.subscriptionsUsed'),
        level: 'error',
        detail: this.t(recommended.quota ? 'headline.quota' : 'headline.balance'),
        count,
      };
    }
    const low = measured.filter((cell) => cell.low);
    if (low.length > 0) {
      const only = low.length === 1 ? low[0]! : null;
      const used = low.every((cell) => cell.fill === 0);
      const backAtMs = only && used && typeof only.resetsAtMs === 'number' && only.resetsAtMs > this.input.nowMs ? only.resetsAtMs : null;
      return {
        text: !only
          ? this.t(used ? 'verdict.usedMany' : 'verdict.low', { n: low.length })
          : backAtMs !== null
            ? this.t('headline.restore', { name: only.name, duration: this.duration(backAtMs - this.input.nowMs) })
            : this.t(used ? 'verdict.usedOne' : 'headline.soon', { name: only.name }),
        level: low.some((cell) => cell.level === 'error') ? 'error' : 'warn',
        detail: null,
        count,
      };
    }
    if (throttled.length > 0) {
      const next = throttled
        .filter((entry): entry is { source: MenubarSubscriptionInput; resetsAtMs: number } =>
          entry.resetsAtMs !== null && entry.resetsAtMs > this.input.nowMs)
        .sort((left, right) => left.resetsAtMs - right.resetsAtMs)[0];
      const recovery = next
        ? this.t('headline.restore', { name: this.who(next.source), duration: this.duration(next.resetsAtMs - this.input.nowMs) })
        : this.t('headline.waitReset');
      return recommended?.kind === 'balance'
        ? { text: this.t(recommended.quota ? 'headline.quota' : 'headline.balance'), level: 'normal', detail: recovery, count }
        : { text: recovery, level: 'normal', detail: null, count };
    }
    const n = reachable.length;
    const text = n === 1
      ? this.t('verdict.fineOne', { name: reachable[0]!.name })
      : n === 2
        ? this.t('verdict.fineBoth')
        : this.t('verdict.fineAll', { n });
    return { text, level: 'normal', detail: null, count: null };
  }

  private pool(cells: MenubarSourceCell[]): MenubarSourceGroup[] {
    const byId = new Map(cells.map((cell) => [cell.id, cell]));
    const measured = cells.filter((cell) => cell.fill !== null);
    if (measured.length <= POOL_ACCOUNT_LIMIT) return [];
    const pools = new Map<string, { source: MenubarSubscriptionInput; members: MenubarSourceCell[] }>();
    for (const source of this.visibleSubscriptions()) {
      const cell = byId.get(source.id);
      if (!cell || cell.fill === null || cell.stale) continue;
      const id = `pool:${source.family}:${source.brand}`;
      const entry = pools.get(id) ?? { source, members: [] };
      entry.members.push(cell);
      pools.set(id, entry);
    }
    const groups: MenubarSourceGroup[] = [];
    for (const [id, { source, members }] of pools) {
      if (members.length < POOL_MIN_MEMBERS) continue;
      for (const cell of members) cell.groupId = id;
      const low = members.filter((cell) => cell.low);
      let summary: MenubarSourceGroup['summary'] = null;
      if (low.length > POOL_LISTED_LOW) {
        const resets = low
          .map((cell) => cell.resetsAtMs ?? null)
          .filter((at): at is number => at !== null && at > this.input.nowMs);
        const used = low.every((cell) => cell.fill === 0);
        const text = low.length === members.length
          ? this.t(used ? 'pool.usedAll' : 'pool.lowAll')
          : this.t(used ? 'pool.used' : 'pool.low', { n: low.length });
        summary = {
          text: resets.length ? `${text} · ${this.t('pool.nextReset')}` : text,
          when: resets.length ? this.shortDuration(Math.min(...resets) - this.input.nowMs) : '',
          level: low.some((cell) => cell.level === 'error') ? 'error' : 'warn',
        };
      }
      const percent = Math.round(members.reduce((sum, cell) => sum + (cell.fill ?? 0), 0) / members.length * 1e8) / 1e6;
      const recoveries = percent === 0
        ? members.flatMap(({ cycleFill, resetsAtMs, fill }) =>
            cycleFill != null && resetsAtMs != null ? [{ resetsAtMs, gain: cycleFill - (fill ?? 0) }] : [])
        : [];
      const nextReset = Math.min(...recoveries.map(({ resetsAtMs }) => resetsAtMs));
      const gain = recoveries.reduce((sum, recovery) => sum + (recovery.resetsAtMs === nextReset ? recovery.gain : 0), 0);
      groups.push({
        id,
        logoSvg: source.logoSvg,
        name: source.brand,
        fill: percent / 100,
        ...(gain > 0 ? { cycleFill: clamp(percent / 100 + gain / members.length, 0, 1) } : {}),
        level: levelOf(percent),
        summary,
        accessibilityLabel: `${source.brand} · ${this.t('verdict.count', { n: members.length })}`,
      });
    }
    return groups;
  }

  private cells(): MenubarSourceCell[] {
    const recommended = this.recommended();
    const roomy = this.visible.length <= ROOMY_CELL_LIMIT;
    return this.visible.map((source) => this.withLow(this.cell(source, source === recommended, roomy), source,
      source.kind === 'subscription' ? this.state(source) : undefined));
  }

  private balanceWhen(source: MenubarBalanceInput, days: number | null, roomy: boolean): string {
    const resetsAtMs = source.quota?.resetsAtMs ?? null;
    if (resetsAtMs !== null) {
      return this.shortDuration(resetsAtMs - this.input.nowMs);
    }
    return days === null ? '' : this.t(roomy ? 'cell.lastsDays' : 'cell.lastsDaysShort', { n: days });
  }

  private cell(
    source: MenubarSourceInput,
    emphasized: boolean,
    roomy: boolean,
    modelOverride?: Pick<SubscriptionState, 'limit' | 'cycleLimit' | 'counted' | 'sharedPool'>,
  ): MenubarSourceCell {
    const base = { id: source.id, kind: source.kind, logoSvg: source.logoSvg, emphasized, active: source.consuming === true && !(source.kind === 'subscription' && isDisplayOnlyQuota(source.family)) };
    if (source.kind === 'payg') {
      const label = this.t(source.billing === 'api' ? 'cell.payg' : 'cell.plan');
      const name = this.sourceTitle(source);
      return {
        ...base,
        emphasized: false,
        name,
        value: null,
        valueUnit: null,
        valueLabel: label,
        level: 'normal',
        fill: null,
        reserve: false,
        when: this.t(source.billing === 'api' ? 'cell.noBalance' : 'cell.unknown'),
        whenLevel: 'normal',
        accessibilityLabel: this.t(source.billing === 'api' ? 'a11y.payg' : 'a11y.plan', { name }),
      };
    }
    if (source.kind === 'balance') {
      const days = source.burnPerDay && source.burnPerDay > 0 ? Math.floor(source.available / source.burnPerDay) : null;
      const fill = source.fullAmount && source.fullAmount > 0 ? clamp(source.available / source.fullAmount, 0, 1) : source.available > 0 ? 1 : 0;
      const amount = this.balanceMoney(source.available, source.currency);
      return {
        ...base,
        name: this.t('balance.short'),
        value: amount,
        valueUnit: null,
        valueLabel: null,
        level: balanceLevel(source),
        fill,
        reserve: false,
        when: this.balanceWhen(source, days, roomy),
        whenLevel: 'normal',
        resetsAtMs: source.quota?.resetsAtMs ?? null,
        accessibilityLabel: source.quota
          ? this.t('a11y.quota', { amount })
          : days === null
            ? this.t('a11y.balance', { amount })
            : this.t('a11y.balanceDays', { amount, n: days }),
      };
    }
    const state = this.state(source);
    const limit = modelOverride === undefined ? state.limit : modelOverride.limit;
    const name = this.who(source);
    if (!limit) {
      const balance = modelOverride === undefined ? this.primaryBalance(source) : null;
      if (balance) {
        const seenAtMs = source.lastSeenAtMs ?? null;
        const formatted = this.currencyMoney(balance.amount, balance.currency);
        const level: MenubarLevel = balance.amount > 0 ? 'normal' : 'error';
        const labelName = source.brand === name ? name : `${source.brand} ${name}`;
        return {
          ...base,
          emphasized,
          name,
          value: formatted,
          valueUnit: null,
          valueLabel: null,
          level,
          fill: balance.amount > 0 ? 1 : 0,
          reserve: false,
          when: seenAtMs !== null ? this.ago(seenAtMs) : '',
          whenLevel: 'normal',
          resetsAtMs: null,
          ...(seenAtMs !== null ? { stale: true } : {}),
          accessibilityLabel: `${labelName} ${formatted}`,
        };
      }
      return {
        ...base,
        emphasized: false,
        name,
        value: null,
        valueUnit: null,
        valueLabel: '—',
        level: 'normal',
        fill: null,
        reserve: false,
        when: this.t(modelOverride !== undefined ? 'routing.unreadable' : 'cell.noData'),
        whenLevel: 'normal',
        accessibilityLabel: this.t('a11y.noData', { name: `${source.brand} ${name}`.trim() }),
      };
    }
    const remaining = limit.remaining;
    const level = levelOf(remaining);
    const reserve = remaining <= 0 && (source.creditsUnlimited || (source.credits ?? 0) > 0);
    const creditValue = source.creditsUnlimited ? '∞' : new Intl.NumberFormat(this.input.locale, {
      notation: 'compact', maximumSignificantDigits: 3,
    }).format(source.credits ?? 0);
    const cycleLimit = modelOverride === undefined ? (state.cycleLimit ?? limit) : (modelOverride.cycleLimit ?? limit);
    const fallbackCycleResetMs = limit.remaining <= 0 ? null : cycleLimit.window.resetsAtMs;
    const seenAtMs = source.lastSeenAtMs ?? null;
    let when = '';
    if (seenAtMs !== null) {
      when = this.ago(seenAtMs);
    } else if (limit.window.resetsAtMs !== null) {
      when = this.shortDuration(limit.window.resetsAtMs - this.input.nowMs);
    } else if (limit.window.expiresAtMs !== undefined) {
      when = this.expiryLabel(limit.window.expiresAtMs);
    } else if (fallbackCycleResetMs !== null) {
      when = this.shortDuration(fallbackCycleResetMs - this.input.nowMs);
    }
    const sharedPool = (modelOverride ?? state).sharedPool;
    const unusedAtReset = sharedPool ? !isShortWindowBlocked(modelOverride ?? state) && sharedPool.expiringPercent !== null
      : limit === cycleLimit && seenAtMs === null && cycleLimit.window.resetsAtMs !== null
      && willLeaveQuotaUnused({ usedPercent: 100 - cycleLimit.remaining, windowMs: cycleLimit.window.windowMinutes * 60_000, leftMs: cycleLimit.leftMs });
    const whenLevel = unusedAtReset ? panelLevel(resetTimeLevel(cycleLimit.leftMs, true)) : 'normal';
    const isExpiring = !source.shared && unusedAtReset && whenLevel !== 'normal'
      && cycleLimit.window.resetsAtMs !== null && cycleLimit.window.resetsAtMs > this.input.nowMs;
    const expiryOnly = limit.window.resetsAtMs === null && limit.window.expiresAtMs !== undefined;
    const resetsAtMs = seenAtMs !== null || expiryOnly ? null : (limit.window.resetsAtMs ?? fallbackCycleResetMs);
    const recoveryResetMs = seenAtMs !== null || expiryOnly ? null : (limit.window.resetsAtMs ?? cycleLimit.window.resetsAtMs);
    const cycleFill = sharedPool ? sharedPool.nextFill : reserve ? undefined : this.recoveryFillAt((modelOverride ?? state).counted, limit, cycleLimit, recoveryResetMs);
    const twoWindows = this.claudeWindowFills(source, modelOverride ?? state);
    return {
      ...base,
      name,
      value: reserve ? creditValue : String(Math.round(remaining)),
      valueUnit: reserve ? this.t('cell.credits') : '%',
      valueLabel: null,
      level,
      fill: clamp(remaining / 100, 0, 1),
      ...(cycleFill !== undefined ? { cycleFill } : {}),
      ...(twoWindows ?? {}),
      reserve,
      when,
      whenLevel,
      resetsAtMs,
      ...(unusedAtReset ? { unusedAtReset: true } : {}),
      ...(sharedPool ? { accountCount: sharedPool.members.length } : {}),
      ...(unusedAtReset && sharedPool?.expiringPercent ? { expiringPercent: sharedPool.expiringPercent } : {}),
      ...(isExpiring ? { expiringPercent: Math.round(remaining) } : {}),
      ...(seenAtMs !== null ? { stale: true } : {}),
      accessibilityLabel: reserve
        ? `${this.t('a11y.reserve', { name: `${source.brand} ${name}` })} · ${source.creditsUnlimited ? this.t('fact.unlimited') : source.credits?.toLocaleString(this.input.locale, { maximumSignificantDigits: 21 })} ${this.t('cell.credits')}`
        : this.t('a11y.remaining', { name: source.brand === name ? name : `${source.brand} ${name}`, n: Math.round(remaining) }),
    };
  }

  private details(): Record<string, MenubarDetail> {
    const details: Record<string, MenubarDetail> = {};
    for (const source of [...this.ordered, ...this.routingSources]) {
      if (!Object.prototype.hasOwnProperty.call(details, source.id)) details[source.id] = this.detail(source);
    }
    return details;
  }

  private detail(source: MenubarSourceInput): MenubarDetail {
    if (source.kind === 'balance') return this.balanceDetail(source);
    if (source.kind === 'payg') return this.paygDetail(source);
    return this.subscriptionDetail(source);
  }

  private balanceDetail(source: MenubarBalanceInput): MenubarDetail {
    const fraction = source.fullAmount && source.fullAmount > 0 ? clamp(source.available / source.fullAmount, 0, 1) : source.available > 0 ? 1 : 0;
    const burn = source.burnPerDay && source.burnPerDay > 0 ? source.burnPerDay : null;
    const days = burn ? source.available / burn : null;
    const quota = source.quota;
    const resetsAtMs = quota?.resetsAtMs ?? null;
    const updated = source.observedAtMs ? this.t('fact.updatedAgo', { ago: this.ago(source.observedAtMs) }) : '';
    const dailyUse: MenubarFact = {
      label: this.t('fact.dailyUse'),
      value: burn ? this.t('fact.about', { value: this.balanceMoney(burn, source.currency) }) : this.t('fact.estimating'),
      sub: burn ? this.t('fact.last7Days') : this.t('fact.estimatingSub'),
    };
    const runsOutAtMs = days !== null ? this.input.nowMs + days * DAY_MS : null;
    const runsOut: MenubarFact = {
      label: this.t('fact.runsOut'),
      value: runsOutAtMs !== null ? this.t('fact.aroundDate', { date: this.dateFormat.format(runsOutAtMs) }) : '—',
      sub: runsOutAtMs !== null ? this.t('fact.atThisPace') : this.t('fact.estimatingSub'),
    };
    const facts: MenubarFact[] = [];
    if (quota) {
      facts.push(
        { label: this.t('fact.quotaLeft'), value: this.exactMoney(source.available, source.currency), sub: updated },
        {
          label: this.t('fact.quotaTotal'),
          value: source.fullAmount !== null ? this.exactMoney(source.fullAmount, source.currency) : '—',
          sub: resetsAtMs !== null
            ? this.t('fact.timeLeft', { duration: this.duration(resetsAtMs - this.input.nowMs) })
            : this.t('fact.cindyModels'),
        },
      );
      if (quota.dailyLimitEnabled !== false && quota.todaySpend !== null) {
        const suggested = source.fullAmount ? (source.fullAmount / 30) * DAILY_SOFT_LIMIT_FACTOR : null;
        facts.push({
          label: this.t('fact.todaySpent'),
          value: this.exactMoney(quota.todaySpend, source.currency),
          sub: suggested ? this.t('fact.dailySuggested', { value: this.balanceMoney(suggested, source.currency) }) : '',
        });
      }
      facts.push(dailyUse);
      if (runsOutAtMs !== null && (resetsAtMs === null || runsOutAtMs < resetsAtMs)) facts.push(runsOut);
    } else {
      facts.push({ label: this.t('fact.balance'), value: this.exactMoney(source.available, source.currency), sub: updated }, dailyUse, runsOut);
      const pools = source.pools ?? null;
      const promo = source.promoExpiry ?? null;
      const poolFacts: MenubarFact[] = [];
      if (pools && pools.plan > 0) {
        poolFacts.push({ label: this.t('fact.poolPlan'), value: this.exactMoney(pools.plan, source.currency), sub: this.t('fact.poolPlanSub') });
      }
      if (pools && pools.purchased > 0) {
        poolFacts.push({ label: this.t('fact.poolPurchased'), value: this.exactMoney(pools.purchased, source.currency), sub: this.t('fact.poolPurchasedSub') });
      }
      if ((pools && pools.promotional > 0) || promo) {
        poolFacts.push({
          label: this.t('fact.poolPromo'),
          value: pools ? this.exactMoney(pools.promotional, source.currency) : '—',
          sub: !promo
            ? this.t('fact.poolPromoSub')
            : pools && promo.amount < pools.promotional - 0.005
              ? this.t('fact.promoExpires', {
                  value: this.balanceMoney(promo.amount, source.currency),
                  date: this.dateFormat.format(promo.expiresAtMs),
                })
              : this.t('fact.promoExpiresAll', { date: this.dateFormat.format(promo.expiresAtMs) }),
        });
      }
      facts.push(...poolFacts);
      if (facts.length % 2 === 1) facts.push({ label: this.t('fact.usedFor'), value: this.t('fact.cindyModels'), sub: this.t('fact.chargedPerUse') });
    }
    const lasts = days !== null
      ? this.t('say.balanceLasts', { count: Math.floor(days), n: Math.floor(days) })
      : this.t('say.balanceEstimating');
    return {
      id: source.id,
      logoSvg: source.logoSvg,
      title: this.t(quota ? 'balance.quotaName' : 'balance.name'),
      plan: '',
      rings: [{ fraction, color: 'ink' }],
      bigValue: this.balanceMoney(source.available, source.currency),
      bigUnit: null,
      bigColor: null,
      bigCompact: true,
      bigCaption: this.t(quota ? 'detail.quotaCaption' : 'detail.balanceCaption'),
      legend: [],
      sayPrimary: !quota
        ? this.t('say.balance')
        : resetsAtMs !== null
          ? this.t('say.quotaResets', { at: this.at(resetsAtMs) })
          : this.t('say.quota'),
      saySecondary: lasts,
      facts,
      actionLabel: this.t(quota ? 'action.manage' : 'action.topUp'),
      action: { kind: quota ? 'open-settings' : 'open-billing' },
    };
  }

  private paygDetail(source: MenubarPaygInput): MenubarDetail {
    const api = source.billing === 'api';
    const hidden = this.isHidden(source);
    const name = this.sourceTitle(source);
    return {
      id: source.id,
      logoSvg: source.logoSvg,
      title: name,
      plan: api ? this.t('detail.apiKey') : this.t('detail.subscription'),
      rings: [{ fraction: 0, color: 'ink3' }],
      bigValue: '—',
      bigUnit: null,
      bigColor: null,
      bigCompact: false,
      bigCaption: this.t(api ? 'detail.noBalance' : 'detail.unknownRemaining'),
      legend: [],
      sayPrimary: this.t(api ? 'say.payg' : 'say.plan', { name }),
      saySecondary: this.t(api ? 'say.paygSub' : 'say.planSub'),
      facts: [
        { label: this.t('fact.billing'), value: this.t(api ? 'fact.perUse' : 'fact.subscription'), sub: this.t('fact.connected') },
        { label: this.t('fact.balance'), value: '—', sub: this.t(api ? 'fact.notProvided' : 'fact.notReadable') },
        { label: this.t('fact.inMenu'), value: this.t(hidden ? 'fact.hidden' : 'fact.shown'), sub: this.t('fact.editHint') },
        { label: this.t('fact.usage'), value: this.t('fact.counted'), sub: this.t('fact.countedSub') },
      ],
      actionLabel: this.t('action.manage'),
      action: { kind: 'open-settings' },
    };
  }

  private subscriptionDetail(source: MenubarSubscriptionInput): MenubarDetail {
    const state = this.state(source);
    const sharedLabel = this.sharedIdentity(source)?.label;
    const custom = this.customLabel(source);
    const providerName = this.customProviderName(source);
    const title = sharedLabel && sharedLabel !== source.brand
      ? `${sharedLabel} · ${source.brand}`
      : source.device && !source.shared
        ? this.who(source)
        : (custom ?? providerName ?? source.brand);
    const limit = state.limit;
    const handle = this.handle(source);
    const resets = source.resetCredits?.count ?? 0;
    let actionLabel = isDisplayOnlyQuota(source.family)
      ? this.t('action.manage')
      : source.device || source.shared
      ? this.t('action.openApp')
      : this.t('action.newTask', {
          name: source.pooled ? (providerName ?? source.brand) : (custom ?? handle ?? source.brand),
        });
    let action: MenubarDetailAction = isDisplayOnlyQuota(source.family)
      ? { kind: 'open-settings' }
      : source.device || source.shared
      ? { kind: 'open-app' }
      : { kind: 'new-task', providerId: source.providerId };
    if (!limit) {
      const balances = this.validBalances(source);
      if (balances.length > 0) {
        const primary = balances[0]!;
        const updated = source.updatedAtMs ? this.t('fact.updatedAgo', { ago: this.ago(source.updatedAtMs) }) : '';
        const balanceFacts: MenubarFact[] = balances.map((row, index) => ({
          label: this.t('fact.balance'),
          value: this.currencyMoney(row.amount, row.currency, true),
          sub: index === 0 ? updated : row.currency,
        }));
        return {
          id: source.id,
          logoSvg: source.logoSvg,
          title,
          plan: source.plan ?? '',
          rings: [{ fraction: primary.amount > 0 ? 1 : 0, color: primary.amount > 0 ? 'ink' : 'error' }],
          bigValue: this.currencyMoney(primary.amount, primary.currency),
          bigUnit: null,
          bigColor: null,
          bigCompact: true,
          bigCaption: this.t('detail.balanceCaption'),
          legend: [],
          sayPrimary: this.t('say.balance'),
          saySecondary: null,
          facts: [...balanceFacts, ...this.accountFacts(source)],
          actionLabel,
          action,
        };
      }
      return {
        id: source.id,
        logoSvg: source.logoSvg,
        title,
        plan: source.plan ?? '',
        rings: [{ fraction: 0, color: 'ink3' }],
        bigValue: '—',
        bigUnit: null,
        bigColor: null,
        bigCompact: false,
        bigCaption: this.t('detail.noData'),
        legend: [],
        sayPrimary: this.t('say.noData'),
        saySecondary: this.t('say.noDataSub'),
        facts: this.accountFacts(source),
        actionLabel,
        action,
      };
    }
    const colors = FAMILY_COLORS[source.family];
    const poolGroups = groupPoolWindows(source.family, state.windows);
    if (poolGroups) {
      return this.groupedSubscriptionDetail(source, title, poolGroups, colors, resets, actionLabel, action);
    }
    const detailWindows = orderAntigravityShortFirst(
      source,
      state.windows,
      (entry) => antigravityDisplayPeriodKind(detailWindowPeriodRaw(entry.window), entry.window),
    );
    const remaining = limit.remaining;
    const level = levelOf(remaining);
    const multi = detailWindows.length > 1;
    const ringColor = levelColor(level) ?? colors[0]!;
    const rings = multi
      ? detailWindows.map((window, index) => ({
          fraction: clamp(window.remaining / 100, 0, 1),
          color: colors[index % colors.length]!,
        }))
      : [{ fraction: clamp(remaining / 100, 0, 1), color: ringColor }];
    const limits = state.windows.filter((window) => window.window.kind !== 'scoped');
    const displayLimits = detailWindows.filter((window) => window.window.kind !== 'scoped');
    const refreshList = displayLimits
      .filter((window) => window.window.resetsAtMs !== null)
      .map((window) => this.t('say.windowRefresh', { window: this.windowLabel(window.window), at: this.at(window.window.resetsAtMs!) }))
      .join(this.t('headline.joiner'));
    const credits = source.credits ?? 0;
    const cycle = state.cycleLimit;
    const say = this.subscriptionSay(
      source, limit, this.windowLabel(limit.window), refreshList, resets,
      this.detailSpare(source, cycle, cycle ? this.windowLabel(cycle.window) : ''),
    );
    if (say.useResetAction) {
      actionLabel = this.t('action.useReset');
      action = { kind: 'open-settings' };
    }
    const facts: MenubarFact[] = [];
    for (const window of displayLimits) {
      if (window.window.resetsAtMs === null && window.window.expiresAtMs !== undefined) {
        facts.push({
          label: this.windowLabel(window.window),
          value: this.expiryLabel(window.window.expiresAtMs),
          sub: this.t('fact.timeLeft', { duration: this.duration(window.window.expiresAtMs - this.input.nowMs) }),
        });
      }
      if (window.window.resetsAtMs === null) continue;
      facts.push({
        label: window.remaining <= 0 ? this.t('fact.resetsFull') : this.t('fact.windowResets', { window: this.windowLabel(window.window) }),
        value: this.at(window.window.resetsAtMs),
        sub: this.t('fact.timeLeft', { duration: this.duration(window.leftMs) }),
      });
    }
    for (const window of detailWindows.filter((entry) => entry.window.kind === 'scoped')) {
      facts.push({
        label: this.windowLabel(window.window),
        value: this.t('fact.remainingPercent', { n: Math.round(window.remaining) }),
        sub: this.t('fact.perModel'),
      });
    }
    if (limit.pace !== null) {
      facts.push({
        label: this.t('fact.pace'),
        value:
          Math.abs(limit.pace) < 3
            ? this.t('fact.paceNormal')
            : limit.pace > 0
              ? this.t('fact.paceAhead', { n: Math.round(limit.pace) })
              : this.t('fact.paceReserve', { n: Math.round(-limit.pace) }),
        sub: this.t('fact.paceSub', { n: Math.round(100 - limit.expected) }),
      });
    } else if (remaining <= 0) {
      facts.push({ label: this.t('fact.pace'), value: this.t('fact.paceUsedUp'), sub: this.t('fact.paceWaiting') });
    }
    if (source.family === 'codex') {
      facts.push({
        label: this.t('fact.extraCredits'),
        value: source.creditsUnlimited ? this.t('fact.unlimited') : this.grouped(credits),
        sub: source.creditsUnlimited || credits > 0 ? this.t('fact.creditsUsedAfter') : this.t('fact.noCredits'),
      });
    }
    const allowance = source.family === 'stepfun-plan' ? undefined : limit.window.allowance;
    const format = new Intl.NumberFormat(this.input.locale, { maximumFractionDigits: 2 });
    const allowanceCaption = allowance
      ? this.t(allowance.unit === 'credits' ? 'detail.allowanceCredits' : 'detail.allowanceTokens', {
          remaining: format.format(allowance.remaining), total: format.format(allowance.total),
        })
      : null;
    if (allowanceCaption) facts.push({ label: this.t('detail.quotaCaption'), value: allowanceCaption, sub: '' });
    const recoveryFact = this.recoveryFact(source, limits);
    if (recoveryFact) facts.push(recoveryFact);
    for (const fact of this.ungroupedCapacityFacts(source)) facts.push(fact);
    facts.push(...this.subscriptionExtraFacts(source, resets), ...this.accountFacts(source));
    return {
      id: source.id,
      logoSvg: source.logoSvg,
      title,
      plan: source.plan ?? '',
      rings,
      bigValue: String(Math.round(remaining)),
      bigUnit: '%',
      bigColor: null,
      bigCompact: multi,
      bigCaption: allowanceCaption ?? this.t('detail.windowLeft', { window: this.windowLabel(limit.window) }),
      legend: multi
        ? detailWindows.map((window, index) => ({
            label: `${this.windowLabel(window.window)} ${Math.round(window.remaining)}%`,
            color: rings[index]?.color ?? colors[index % colors.length]!,
          }))
        : [],
      sayPrimary: say.primary,
      saySecondary: source.shared?.note ?? say.secondary,
      ...(say.expiringPercent !== undefined ? { expiringPercent: say.expiringPercent } : {}),
      facts,
      actionLabel,
      action,
    };
  }

  private subscriptionSay(
    source: MenubarSubscriptionInput,
    limit: WindowState,
    limitLabel: string,
    refreshList: string,
    resets: number,
    spare?: { label: string; remaining: number; leftMs: number },
  ): { primary: string; secondary: string | null; useResetAction: boolean; expiringPercent?: number } {
    const remaining = limit.remaining;
    const resetAt = limit.window.resetsAtMs !== null ? this.at(limit.window.resetsAtMs) : null;
    const credits = source.credits ?? 0;
    const creditsLabel = source.creditsUnlimited ? this.t('fact.unlimited') : this.grouped(credits);
    if (remaining <= 0) {
      const primary = this.t('say.usedUp', { window: limitLabel });
      if (source.creditsUnlimited || credits > 0) {
        return {
          primary,
          secondary: resetAt
            ? this.t('say.usedUpWithCredits', { at: resetAt, credits: creditsLabel })
            : this.t('say.creditsOnly', { credits: creditsLabel }),
          useResetAction: false,
        };
      }
      if (resets > 0 && !source.device) {
        return {
          primary,
          secondary: this.t('say.usedUpWithResets', { count: resets, n: resets }),
          useResetAction: true,
        };
      }
      return { primary, secondary: resetAt ? this.t('say.resetsAt', { at: resetAt }) : null, useResetAction: false };
    }
    const secondary = refreshList ? this.t('headline.sentence', { text: refreshList }) : null;
    if (spare) {
      return {
        primary: this.t('say.useFreely', { window: spare.label, n: spare.remaining, duration: this.duration(spare.leftMs) }),
        secondary: null,
        useResetAction: false,
        expiringPercent: spare.remaining,
      };
    }
    if (limit.etaMs !== null) {
      return {
        primary: this.t('say.emptyIn', { duration: this.duration(limit.etaMs) }),
        secondary: this.t('say.beforeReset', { duration: this.duration(limit.leftMs - limit.etaMs) }),
        useResetAction: false,
      };
    }
    if (remaining >= 99.5) return { primary: this.t('say.full'), secondary, useResetAction: false };
    if (limit.pace !== null && limit.pace < -3) return { primary: this.t('say.relaxed'), secondary, useResetAction: false };
    return { primary: this.t('say.onPace'), secondary, useResetAction: false };
  }

  private detailSpare(
    source: MenubarSubscriptionInput,
    cycle: WindowState | null,
    label: string,
  ): { label: string; remaining: number; leftMs: number } | undefined {
    const expiring = cycle ? this.cycleExpiringOf(source, cycle) : undefined;
    return cycle && expiring ? { label, remaining: expiring.remaining, leftMs: cycle.leftMs } : undefined;
  }

  private subscriptionExtraFacts(source: MenubarSubscriptionInput, resets: number): MenubarFact[] {
    const facts: MenubarFact[] = [];
    if (resets > 0) {
      const expiry = source.resetCredits?.earliestExpiryMs ?? null;
      facts.push({
        label: this.t('fact.resetCredits'),
        value: this.t('fact.resetCount', { count: resets, n: resets }),
        sub: expiry !== null
          ? this.t('fact.resetExpires', { date: this.dateFormat.format(expiry) })
          : this.t('fact.resetAtLimit'),
      });
    }
    if (source.prepaidUsd !== null) {
      facts.push({ label: this.t('fact.prepaid'), value: `$${source.prepaidUsd.toFixed(2)}`, sub: this.t('fact.xaiAccount') });
    }
    for (const row of this.validBalances(source)) {
      facts.push({
        label: this.t('fact.balance'),
        value: this.currencyMoney(row.amount, row.currency, true),
        sub: source.brand,
      });
    }
    return facts;
  }

  private periodLabel(periodRaw: string): string {
    const trimmed = periodRaw.trim();
    if (/^(weekly|week|7d|周限|本周|每周|週限|本週|每週)$/i.test(trimmed)) return this.t('window.week');
    const hours = trimmed.match(/^(\d+)\s*(?:h(?:ours?)?|小时|小時|时|時)$/i);
    if (hours) return this.t('window.session', { hours: Number(hours[1]) });
    return trimmed;
  }

  private groupedFootnote(source: MenubarSubscriptionInput): string | undefined {
    const updated = source.updatedAtMs ? this.t('fact.updatedAgo', { ago: this.ago(source.updatedAtMs) }) : '';
    const shared = this.sharedIdentity(source);
    const parts: string[] = [];
    if (shared) {
      parts.push(shared.ownerName ? this.t('shared.from', { name: shared.ownerName }) : shared.label);
    } else if (source.device) {
      parts.push(this.t('fact.fromDevice', { name: source.device.name }));
    } else if (source.account) {
      parts.push(this.email(source));
    }
    if (updated) parts.push(updated);
    return parts.length > 0 ? parts.join(' · ') : undefined;
  }

  private groupedSubscriptionDetail(
    source: MenubarSubscriptionInput,
    title: string,
    poolGroups: WindowPoolGroup[],
    colors: MenubarColor[],
    resets: number,
    actionLabel: string,
    action: MenubarDetailAction,
  ): MenubarDetail {
    const extraFacts = this.subscriptionExtraFacts(source, resets);
    const builtGroups = poolGroups.map((group) => {
      const entries = group.entries;
      const displayEntries = orderAntigravityShortFirst(
        source,
        entries,
        (entry) => antigravityDisplayPeriodKind(entry.periodRaw, entry.state.window),
      );
      const resolved = resolveWindowGroupLimits(entries.map((entry) => entry.state));
      const groupCycle = entries.find((entry) => entry.state === resolved.cycleLimit) ?? entries[0]!;
      const groupLimit = entries.find((entry) => entry.state === resolved.limit) ?? groupCycle;
      const remaining = groupLimit.state.remaining;
      const level = levelOf(remaining);
      const multi = displayEntries.length > 1;
      const rings = displayEntries.map((entry, index) => ({
        fraction: clamp(entry.state.remaining / 100, 0, 1),
        color: levelColor(levelOf(entry.state.remaining)) ?? colors[index % colors.length]!,
      }));
      const limitPeriod = this.periodLabel(groupLimit.periodRaw);
      const refreshList = displayEntries
        .filter((entry) => entry.state.window.resetsAtMs !== null)
        .map((entry) => this.t('say.windowRefresh', {
          window: this.periodLabel(entry.periodRaw),
          at: this.at(entry.state.window.resetsAtMs!),
        }))
        .join(this.t('headline.joiner'));
      const say = this.subscriptionSay(
        source, groupLimit.state, limitPeriod, refreshList, resets,
        this.detailSpare(source, groupCycle.state, this.periodLabel(groupCycle.periodRaw)),
      );
      const facts: MenubarFact[] = [];
      for (const entry of displayEntries) {
        const shortPeriod = this.periodLabel(entry.periodRaw);
        if (entry.state.window.resetsAtMs !== null) {
          facts.push({
            label: entry.state.remaining <= 0
              ? this.t('fact.resetsFull')
              : this.t('fact.windowResets', { window: shortPeriod }),
            value: this.at(entry.state.window.resetsAtMs),
            sub: this.t('fact.timeLeft', { duration: this.duration(entry.state.leftMs) }),
          });
        } else if (entry.state.remaining >= 99.5) {
          facts.push({
            label: this.t('fact.windowResets', { window: shortPeriod }),
            value: this.t('fact.full'),
            sub: this.t('fact.notStarted'),
          });
        }
      }
      const groupCapacity = this.groupCapacityEstimate(source, group.name);
      if (groupCapacity) facts.push(this.capacityFact(groupCapacity));
      const groupRecovery = this.recoveryFact(source, entries.map((entry) => entry.state), capacityGroupPoolKey(group.id));
      if (groupRecovery) facts.push(groupRecovery);
      facts.push(...extraFacts);
      const built: MenubarDetailGroup = {
        id: group.id,
        label: group.name,
        value: `${Math.round(remaining)}%`,
        level,
        rings,
        bigValue: String(Math.round(remaining)),
        bigUnit: '%',
        bigColor: levelColor(level),
        bigCompact: multi,
        bigCaption: this.t('detail.windowLeft', { window: limitPeriod }),
        legend: multi
          ? displayEntries.map((entry, index) => ({
              label: `${this.periodLabel(entry.periodRaw)} ${Math.round(entry.state.remaining)}%`,
              color: rings[index]!.color,
            }))
          : [],
        sayPrimary: say.primary,
        saySecondary: source.shared?.note ?? say.secondary,
        ...(say.expiringPercent !== undefined ? { expiringPercent: say.expiringPercent } : {}),
        facts,
      };
      return { built, remaining, useResetAction: say.useResetAction };
    });

    const groups = builtGroups.map((item) => item.built);
    const state = this.state(source);
    const governing = state.limit?.window ?? state.cycleLimit?.window;
    const governingIndex = governing
      ? poolGroups.findIndex((group) => group.entries.some((entry) => entry.state.window === governing))
      : -1;
    const preferredItem = governingIndex >= 0
      ? builtGroups[governingIndex]!
      : isAntigravityProviderId(source.providerId, source.brand)
        ? builtGroups.find((item) => /\bgemini\b/i.test(item.built.id) || /\bgemini\b/i.test(item.built.label)) ?? null
        : null;
    const defaultItem = preferredItem ?? builtGroups.reduce((tightest, item) =>
      item.remaining < tightest.remaining ? item : tightest,
    );
    const selected = defaultItem.built;
    const useReset = defaultItem.useResetAction;
    const footnote = this.groupedFootnote(source);
    return {
      id: source.id,
      logoSvg: source.logoSvg,
      title,
      plan: source.plan ?? '',
      rings: selected.rings,
      bigValue: selected.bigValue,
      bigUnit: selected.bigUnit,
      bigColor: selected.bigColor,
      bigCompact: selected.bigCompact,
      bigCaption: selected.bigCaption,
      legend: selected.legend,
      sayPrimary: selected.sayPrimary,
      saySecondary: selected.saySecondary,
      ...(selected.expiringPercent !== undefined ? { expiringPercent: selected.expiringPercent } : {}),
      facts: selected.facts,
      groups,
      defaultGroupId: selected.id,
      ...(footnote ? { footnote } : {}),
      actionLabel: useReset ? this.t('action.useReset') : actionLabel,
      action: useReset ? { kind: 'open-settings' } : action,
    };
  }

  private accountFacts(source: MenubarSubscriptionInput): MenubarFact[] {
    const updated = source.updatedAtMs ? this.t('fact.updatedAgo', { ago: this.ago(source.updatedAtMs) }) : '';
    const facts: MenubarFact[] = [];
    const shared = this.sharedIdentity(source);
    if (shared) facts.push({ label: shared.ownerName
      ? this.t('shared.from', { name: shared.ownerName }) : shared.label, value: updated, sub: '' });
    if (source.device) facts.push({ label: this.t('fact.device'), value: source.device.name, sub: this.t('fact.deviceSub') });
    if (source.account) facts.push({ label: this.t('fact.account'), value: this.email(source), sub: updated });
    else if (source.device) facts[0] = { ...facts[0]!, sub: updated || this.t('fact.deviceSub') };
    return facts;
  }

  private tasks(): { summary: string; tasks: MenubarTask[] } {
    const sorted = [...this.input.tasks].sort((a, b) => b.tokensToday - a.tokensToday || b.valueToday - a.valueToday);
    const running = sorted.filter((task) => task.running).length;
    const count = sorted.length;
    const base = this.t('tasks.today', { count, n: count });
    const summary = running ? this.t('tasks.withRunning', { base, count: running, n: running }) : base;
    return {
      summary: count ? summary : '',
      tasks: sorted.map((task) => {
        const metaParts = [task.harness === 'acp' ? this.harnessName(task.harness, task.engineName) : '', task.model];
        if (task.contextPercent !== null) metaParts.push(this.t('tasks.context', { n: Math.round(task.contextPercent) }));
        return {
          sessionId: task.sessionId,
          title: this.input.settings.privacy ? this.t('tasks.private', { harness: this.harnessName(task.harness, task.engineName) }) : task.title,
          harness: task.harness,
          logoSvg: task.logoSvg ?? (isAntigravityProviderId(task.providerId) ? ANTIGRAVITY_LOGO : this.input.harnessLogos[task.harness]),
          value: task.valueToday,
          tokens: task.tokensToday,
          running: task.running,
          startedAtMs: task.running ? task.startedAtMs ?? task.lastActiveAtMs : null,
          idleStatus: this.ago(task.lastActiveAtMs),
          meta: metaParts.filter(Boolean).join(' · '),
        };
      }),
    };
  }

  private harnessName(harness: MenubarHarness, engineName?: string): string {
    if (harness === 'acp') {
      return engineName || this.t('harness.acp');
    }
    return this.t(`harness.${harness}`);
  }

  private ungroupedCapacityFacts(source: MenubarSubscriptionInput): MenubarFact[] {
    if (source.shared || !source.capacity?.length) return [];
    const primaryList = primaryCapacityEstimates(source.capacity);
    if (primaryList.length >= 2) {
      return primaryList.map((estimate) => this.capacityFact(estimate, estimate.poolLabel));
    }
    const primary = primaryList.find((item) => item.poolKey === 'weekly') ?? primaryList[0];
    return primary ? [this.capacityFact(primary)] : [];
  }

  private recoveryFact(
    source: MenubarSubscriptionInput,
    windows: readonly WindowState[],
    quotaGroupKey?: string,
  ): MenubarFact | null {
    if (windows.length === 0) return null;
    const sharedMembers = source.sharedAccounts && !quotaGroupKey
      ? this.state(source).sharedPool?.members : undefined;
    const onePluginPool = usesPluginQuotaPools(source) && isSinglePluginQuotaPool(windows
      .filter(({ window }) => isLiveQuotaWindow(window, this.input.nowMs))
      .map(({ window }) => quotaWindowScope(window)));
    const pool = computeWeightedQuotaPool(
      sharedMembers && sharedMembers.length > 0 ? sharedMembers : [{
        id: source.id,
        dedupeKey: source.id,
        name: source.brand,
        family: this.capacityFamily(source),
        plan: source.capacityPlan ?? source.plan,
        windows: windows.map((entry) => ({
          remainingPercent: entry.remaining,
          resetsAtMs: entry.window.resetsAtMs,
          windowMinutes: entry.window.windowMinutes,
          kind: entry.window.kind,
          label: entry.window.displayLabel ?? entry.window.label,
          groupKey: onePluginPool ? '' : quotaWindowGroupKey(quotaWindowScope(entry.window)),
          ...(entry.window.models ? { models: entry.window.models } : {}),
        })),
        multiPoolAggregation: 'tightest',
        capacity: source.shared ? null : source.capacity ?? null,
        quotaGroupKey,
      }],
      this.input.nowMs,
    );
    const wave = pool.recovery.nextWave;
    if (!wave || wave.deltaPercent < 5) return null;
    const usable = pool.usableNowPercent ?? 100;
    const locked = pool.lockedByShortPercent ?? 0;
    if (locked < 5 && usable > 50) return null;
    const duration = this.duration(Math.max(0, wave.atMs - this.input.nowMs));
    const value = this.t(
      wave.kind === 'unlock' ? 'fact.nextRecoveryUnlock' : 'fact.nextRecoveryRefill',
      { percent: wave.deltaPercent },
    );
    const sub =
      wave.deltaTokens !== null
        ? this.t('fact.nextRecoverySub', {
            duration,
            tokens: formatCapacityTokens(wave.deltaTokens),
          })
        : this.t('fact.nextRecoverySubPlain', { duration });
    return {
      label: this.t('fact.nextRecovery'),
      value,
      sub,
    };
  }

  private groupCapacityEstimate(source: MenubarSubscriptionInput, groupName: string): SubscriptionCapacityEstimate | null {
    if (source.shared || !source.capacity?.length) return null;
    const expectedKey = capacityGroupPoolKey(groupName);
    const lowerName = groupName.trim().toLowerCase();
    return (
      source.capacity.find((item) => item.poolKey === expectedKey) ??
      source.capacity.find((item) => !isShortCapacityPoolKey(item.poolKey) && item.poolLabel?.trim().toLowerCase() === lowerName) ??
      null
    );
  }

  private capacityFactLabelKey(windowMinutes: number): string {
    if (windowMinutes >= 28 * 1440) return 'fact.monthlyCapacity';
    if (windowMinutes >= 6 * 1440 && windowMinutes <= 8 * 1440) return 'fact.weeklyCapacity';
    return 'fact.windowCapacity';
  }

  private capacityFact(estimate: SubscriptionCapacityEstimate, poolPrefix?: string): MenubarFact {
    const baseLabel = this.t(this.capacityFactLabelKey(estimate.windowMinutes));
    const label = poolPrefix?.trim() ? `${poolPrefix.trim()} · ${baseLabel}` : baseLabel;
    if (estimate.status === 'ready' && estimate.fullUsd !== null) {
      const fullText = formatCapacityMoney(estimate.fullUsd, this.input.locale);
      const remainingText =
        estimate.remainingUsd !== null
          ? formatCapacityMoney(estimate.remainingUsd, this.input.locale)
          : null;
      const tokensText =
        estimate.fullTokens !== null ? formatCapacityTokens(estimate.fullTokens) : null;
      const sub =
        remainingText && tokensText
          ? this.t('fact.capacitySub', { remaining: remainingText, tokens: tokensText })
          : tokensText
            ? this.t('fact.capacityTokensOnly', { tokens: tokensText })
            : remainingText
              ? this.t('fact.capacityLeftOnly', { remaining: remainingText })
              : this.t('fact.capacityLocalOnly');
      const detail =
        estimate.cacheReadRatio !== null
          ? this.t('fact.capacityDetailCache', {
              samples: estimate.sampleCount,
              delta: Math.round(estimate.observedDeltaPercent),
              cache: Math.round(estimate.cacheReadRatio * 100),
            })
          : this.t('fact.capacityDetail', {
              samples: estimate.sampleCount,
              delta: Math.round(estimate.observedDeltaPercent),
            });
      return { label, value: fullText, sub, detail };
    }
    if (estimate.status === 'ready' && estimate.fullTokens !== null) {
      return {
        label,
        value: this.t('fact.capacityTokensOnly', { tokens: formatCapacityTokens(estimate.fullTokens) }),
        sub: this.t('fact.capacityLocalOnly'),
      };
    }
    const current = Math.round(estimate.observedDeltaPercent);
    return {
      label,
      value: this.t('fact.estimating'),
      sub:
        current > 0
          ? this.t('fact.capacityWarmingProgress', { current, target: estimate.requiredDeltaPercent })
          : this.t('fact.capacityWarmingEmpty'),
      detail: this.t('fact.capacityWarmingDetail', { target: estimate.requiredDeltaPercent }),
    };
  }

  private planCapacities(): MenubarPlanCapacity[] {
    const localSubs = this.visible.filter(
      (source): source is MenubarSubscriptionInput =>
        source.kind === 'subscription' && !source.device && !source.shared && !!source.capacity?.length,
    );
    const titleFor = (source: MenubarSubscriptionInput): string =>
      this.customLabel(source) ?? this.customProviderName(source) ?? source.brand;
    const titleCounts = new Map<string, number>();
    for (const source of localSubs) {
      const title = titleFor(source);
      titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
    }
    const rows: Array<{ row: MenubarPlanCapacity; observedDelta: number }> = [];
    for (const source of localSubs) {
      const primaryList = primaryCapacityEstimates(source.capacity!);
      const multi = primaryList.length >= 2;
      const baseTitle = titleFor(source);
      const duplicateTitle = (titleCounts.get(baseTitle) ?? 0) > 1;
      const accountHandle = duplicateTitle ? this.handle(source) : null;
      const color = FAMILY_COLORS[source.family][0] ?? 'fill';
      for (const est of primaryList) {
        const name = multi && est.poolLabel ? `${baseTitle} · ${est.poolLabel}` : baseTitle;
        const subtitleParts = [
          source.plan?.trim() || null,
          accountHandle,
          !multi && !source.plan?.trim() ? (est.poolLabel?.trim() || null) : null,
        ].filter((part): part is string => Boolean(part));
        const subtitle = subtitleParts.join(' · ');
        const remainingPct = est.remainingPercent ?? this.remaining(source) ?? 0;
        const remainingFraction = clamp(remainingPct / 100, 0, 1);
        if (est.status === 'ready' && est.fullUsd !== null) {
          const fullValue = Math.max(0, est.fullUsd);
          const remainingValue =
            est.remainingUsd !== null
              ? Math.max(0, est.remainingUsd)
              : fullValue * remainingFraction;
          const remainingText = formatCapacityMoney(
            est.remainingUsd ?? est.fullUsd * remainingFraction,
            this.input.locale,
          );
          const tokensText = est.fullTokens !== null ? formatCapacityTokens(est.fullTokens) : null;
          const meta = tokensText
            ? this.t('plans.meta', {
                remaining: remainingText,
                tokens: tokensText,
                percent: Math.round(remainingPct),
              })
            : this.t('plans.metaNoTokens', {
                remaining: remainingText,
                percent: Math.round(remainingPct),
              });
          rows.push({
            observedDelta: est.observedDeltaPercent,
            row: {
              id: `${source.id}:${est.poolKey}`,
              sourceId: source.id,
              name,
              subtitle,
              logoSvg: source.logoSvg,
              color,
              ready: true,
              fullValue,
              remainingValue,
              valueLabel: formatCapacityMoney(est.fullUsd, this.input.locale),
              meta,
              remainingFraction,
            },
          });
        } else if (est.status === 'ready' && est.fullTokens !== null) {
          rows.push({
            observedDelta: est.observedDeltaPercent,
            row: {
              id: `${source.id}:${est.poolKey}`,
              sourceId: source.id,
              name,
              subtitle,
              logoSvg: source.logoSvg,
              color,
              ready: true,
              fullValue: 0,
              remainingValue: 0,
              valueLabel: this.t('fact.capacityTokensOnly', { tokens: formatCapacityTokens(est.fullTokens) }),
              meta: `${Math.round(remainingPct)}%`,
              remainingFraction,
            },
          });
        } else {
          const current = Math.round(est.observedDeltaPercent);
          rows.push({
            observedDelta: est.observedDeltaPercent,
            row: {
              id: `${source.id}:${est.poolKey}`,
              sourceId: source.id,
              name,
              subtitle,
              logoSvg: source.logoSvg,
              color,
              ready: false,
              fullValue: 0,
              remainingValue: 0,
              valueLabel: this.t('fact.estimating'),
              meta:
                current > 0
                  ? this.t('fact.capacityWarmingProgress', { current, target: est.requiredDeltaPercent })
                  : this.t('fact.capacityWarmingEmpty'),
              remainingFraction,
            },
          });
        }
      }
    }
    rows.sort((a, b) => {
      if (a.row.ready !== b.row.ready) return a.row.ready ? -1 : 1;
      if (a.row.ready && b.row.ready) return b.row.fullValue - a.row.fullValue;
      return b.observedDelta - a.observedDelta;
    });
    return rows.map((entry) => entry.row);
  }

  private usage(): MenubarUsage {
    const scopes = {} as Record<MenubarUsageScope, MenubarUsageScopeData>;
    const tokenUnit = this.input.uiStrings.tokenUnit || 'tokens';
    const dailyAverage = this.input.uiStrings.dailyAverage || 'Daily avg';
    for (const scope of ['local', 'all'] as const) {
      const data = this.input.usage.scopes[scope];
      const amount = (value: number | undefined) => value === undefined ? '—'
        : this.exactMoney(value, data.currency ?? (this.input.moneySymbol === '¥' ? 'CNY' : 'USD'));
      const monthDays = data.daily.slice(-30);
      const monthTokens = monthDays.reduce((sum, day) => sum + day.tokens.reduce((a, b) => a + b, 0), 0);
      const summary = [`${this.tokens(monthTokens)} ${tokenUnit}`];
      if (data.monthAmounts && data.monthAmounts.recorded > 0) {
        summary.push(this.t('usage.recordedSpend', { amount: amount(data.monthAmounts.recorded) }));
      } else if (monthTokens > 0) {
        summary.push(`${dailyAverage} ${this.tokens(monthTokens / Math.max(1, monthDays.length))} ${tokenUnit}`);
      }
      scopes[scope] = {
        daily: data.daily, models: data.models, note: '', ...this.usageDevicesNote(scope, data.devices),
        ...(data.breakdowns ? { breakdowns: this.usageBreakdowns(data.breakdowns) } : {}),
        monthSummary: summary,
        monthLine: summary.join(' · '),
      };
    }
    const plans = this.planCapacities();
    return {
      days: this.input.usage.days,
      scopes,
      ...(plans.length > 0 ? { plans } : {}),
    };
  }

  private usageBreakdowns(input: NonNullable<MenubarUsageScopeInput['breakdowns']>): NonNullable<MenubarUsageScopeData['breakdowns']> {
    const name = (id: string): string => {
      if (id === 'other') return this.t('ui.other');
      if (id === 'auxiliary') return this.input.uiStrings['harness.auxiliary'] || this.t('ui.other');
      if (id === 'claude-code' || id === 'codex' || id === 'pi') return this.harnessName(id);
      return this.harnessName('acp');
    };
    const map = (windows: Record<MenubarUsageWindow, MenubarUsageBreakdownInput>) => Object.fromEntries(
      Object.entries(windows).map(([window, breakdown]) => [window, {
        slices: breakdown.slices.map((slice) => ({ ...slice, name: slice.name || name(slice.id) })),
        tokens: breakdown.tokens,
      }]),
    ) as Record<MenubarUsageWindow, MenubarUsageBreakdown>;
    return { models: map(input.models), engines: map(input.engines) };
  }

  private usageDevicesNote(scope: MenubarUsageScope, devices: MenubarUsageDeviceInput[]): { devicesNote?: string } {
    if (scope !== 'all' || devices.length <= 1) return {};
    const list = devices
      .map((device) =>
        device.isSelf
          ? this.t('usage.deviceSelf', { name: device.name })
          : device.syncedAtMs
            ? this.t('usage.deviceSynced', { name: device.name, date: this.dateFormat.format(device.syncedAtMs) })
            : this.t('usage.deviceNotSynced', { name: device.name }),
      )
      .join(this.t('usage.deviceJoiner'));
    return { devicesNote: this.t('usage.allDevices', { list }) };
  }

  private manage(): MenubarManageRow[] {
    return this.ordered.map((source) => ({
      id: source.id,
      logoSvg: source.logoSvg,
      title: this.sourceTitle(source),
      subtitle: this.manageSubtitle(source),
      value: this.manageValue(source),
      hidden: this.isHidden(source),
    }));
  }

  private manageSubtitle(source: MenubarSourceInput): string {
    if (source.kind === 'balance') return this.t(source.quota ? 'manage.quota' : 'manage.balance');
    if (source.kind === 'payg') return this.t(source.billing === 'api' ? 'manage.payg' : 'manage.plan');
    const plan = source.plan ? ` · ${source.plan}` : '';
    const windows = source.windows
      .filter((window) => window.kind !== 'scoped')
      .map((window) => this.windowLabel(window))
      .join(' + ');
    const subtitle = source.family === 'codex'
      ? `Codex${plan}`
      : !windows && this.primaryBalance(source)
        ? this.t('manage.balance')
        : this.t('manage.subscription', { plan: source.plan ?? source.brand, windows: windows || '—' });
    return source.device ? this.t('manage.onDevice', { name: source.device.name, subtitle }) : subtitle;
  }

  private manageValue(source: MenubarSourceInput): string {
    if (source.kind === 'balance') return this.balanceMoney(source.available, source.currency);
    if (source.kind === 'payg') return '—';
    const remaining = this.remaining(source);
    if (remaining === null) {
      const balance = this.primaryBalance(source);
      return balance ? this.currencyMoney(balance.amount, balance.currency) : '—';
    }
    if (remaining <= 0 && (source.creditsUnlimited || (source.credits ?? 0) > 0)) return this.t('cell.credits');
    return `${Math.round(remaining)}%`;
  }

  private taskMoneySymbol(): string {
    const currency = this.input.usage.scopes.local.currency;
    return currency ? (currency === 'CNY' ? '¥' : '$') : this.input.moneySymbol;
  }

  private lowestQuota(routing: MenubarRouting | undefined): string | null {
    const nodes = quotaOverview(routing).selected?.nodes;
    if (nodes) {
      const actionable = new Set(this.actionableSubscriptions().map(source => source.id));
      const values = nodes.flatMap(({ cell, detailId }) =>
        cell.kind === 'subscription' && !cell.stale && (!detailId || actionable.has(detailId))
          && (cell.valueUnit === '%' || cell.reserve) ? [cell.reserve ? 0 : cell.fill!] : []);
      const available = values.filter(value => value > 0);
      return available.length ? `${Math.round(Math.min(...available) * 100)}%` : values.length ? '0%' : null;
    }
    const tightest = this.tightest();
    if (tightest) return `${Math.round(this.remaining(tightest) ?? 0)}%`;
    return this.actionableSubscriptions().some(source => this.usableRemaining(source) !== null) ? '0%' : null;
  }

  private statusTexts(routing: MenubarRouting | undefined): Record<MenubarStatusTextMode, string | null> {
    const scope = this.input.usage.scopes[this.input.settings.scope];
    const today = scope.daily[scope.daily.length - 1];
    const running = this.input.tasks.filter((task) => task.running);
    return {
      icon: null,
      lowest: this.lowestQuota(routing),
      today: today ? this.tokens(today.tokens.reduce((sum, value) => sum + value, 0)) : null,
      task: running.length ? this.tokens(running.reduce((sum, task) => sum + task.tokensToday, 0)) : null,
    };
  }

  private flatExpiring(sources: readonly MenubarSourceCell[]): {
    headlineExpiringPercent: number;
    headlineExpiringBadge: string;
    headlineExpiringDetail: string;
    expiringItems: MenubarExpiringItem[];
  } | null {
    const byId = new Map(this.visible.map((source) => [source.id, source]));
    const ownPoolMembers: QuotaPoolMemberInput[] = [];
    const ownPoolMemberById = new Map<string, QuotaPoolMemberInput>();
    for (const source of this.visible) {
      if (source.kind !== 'subscription' || source.shared) continue;
      const member = this.poolMemberOf(source);
      if (!member) continue;
      ownPoolMembers.push(member);
      ownPoolMemberById.set(source.id, member);
    }
    const memberKeyById = new Map(ownPoolMembers.map((member) => [member.id, member.dedupeKey]));
    const items = sources.flatMap((cell) => {
      const source = byId.get(cell.id);
      if (source?.kind === 'subscription' && source.shared) return [];
      if (cell.stale) return [];
      const state = source?.kind === 'subscription' ? this.state(source) : null;
      if (state && !(state.remaining !== null && state.remaining > 0)) return [];
      const cycleExpiring = source?.kind === 'subscription' && state ? this.cycleExpiringOf(source, state.cycleLimit) : undefined;
      const remaining = cycleExpiring?.remaining
        ?? (cell.unusedAtReset === true && cell.whenLevel !== 'normal' && typeof cell.expiringPercent === 'number'
          ? cell.expiringPercent
          : null);
      const resetsAtMs = cycleExpiring?.resetsAtMs
        ?? (typeof cell.resetsAtMs === 'number' ? cell.resetsAtMs : null);
      if (remaining === null || resetsAtMs === null || resetsAtMs <= this.input.nowMs) return [];
      const meta = source ? this.expiringMeta(source) : { title: cell.name };
      const key = memberKeyById.get(cell.id) ?? cell.id;
      const { cycleFill: _droppedCycleFill, ...baseCell } = cell;
      const itemCell: MenubarSourceCell = {
        ...baseCell,
        id: `exp:${cell.id}`,
        emphasized: false,
        when: this.shortDuration(resetsAtMs - this.input.nowMs),
        whenLevel: cycleExpiring?.level ?? cell.whenLevel,
        resetsAtMs,
        unusedAtReset: true,
        expiringPercent: remaining,
      };
      return [{
        key,
        name: cell.name,
        remaining,
        resetsAt: resetsAtMs,
        priority: quotaPoolReadingPriority(
          ownPoolMemberById.get(cell.id) ?? { id: cell.id, name: cell.id },
          source?.kind === 'subscription' ? source : undefined,
          this.input.nowMs,
        ),
        item: {
          id: cell.id,
          cell: itemCell,
          title: meta.title || cell.name,
          ...(meta.subtitle ? { subtitle: meta.subtitle } : {}),
          detailId: cell.id,
          ...(meta.detailGroupId ? { detailGroupId: meta.detailGroupId } : {}),
          resetsAtMs,
        },
      }];
    });
    const unique = earliestExpiringPerAccountDeterministic(items)
      .sort((a, b) => a.resetsAt - b.resetsAt || b.remaining - a.remaining
        || compareQuotaReadingPriority(a.priority, b.priority));
    if (unique.length === 0) return null;
    const ownPool = ownPoolMembers.length > 0
      ? computeWeightedQuotaPool(orderQuotaPoolMembers(
        ownPoolMembers,
        this.input.nowMs,
        (member) => {
          const memberSource = byId.get(member.id);
          return memberSource?.kind === 'subscription' ? memberSource : undefined;
        },
      ), this.input.nowMs)
      : null;
    const summary = summarizePoolExpiring(unique, ownPool);
    if (!summary) return null;
    const count = unique.length;
    return {
      headlineExpiringPercent: summary.poolPercent,
      headlineExpiringBadge: this.t('routing.expiringBadge', { count, n: count }),
      headlineExpiringDetail: this.t('headline.sentence', { text: this.t('routing.expiring', { count, n: count }) }),
      expiringItems: unique.map((entry) => entry.item),
    };
  }

  build(): MenubarView {
    const headline = this.headline();
    const tasks = this.tasks();
    const routing = this.routing(headline);
    const sources = this.cells();
    const expiring = this.flatExpiring(sources);
    const byId = new Map(this.visible.map((source) => [source.id, source]));
    const quotaAlert = this.input.gate ? undefined : this.quotaAlert(sources.map((cell) => {
      const source = byId.get(cell.id);
      return {
        cell,
        title: source ? this.expiringMeta(source).title : cell.name,
        ...(source ? { source } : {}),
        shortWindowBlocked: source?.kind === 'subscription' && isShortWindowBlocked(this.state(source)),
      };
    }));
    const allModels = routing && allModelsDiffer(routing, sources);
    if (routing && allModels) {
      routing.allModels = { label: this.t('routing.scopeAll') };
      if (this.input.settings.routingScope === 'all') routing.defaultScope = 'all';
    }
    const sourceGroups = allModels ? this.pool(sources) : [];
    return {
      locale: this.input.locale,
      moneySymbol: this.input.moneySymbol,
      taskMoneySymbol: this.taskMoneySymbol(),
      strings: this.input.uiStrings,
      statusTextByMode: this.input.gate ? { icon: null, lowest: null, today: null, task: null } : this.statusTexts(routing),
      updatedAtMs: this.input.updatedAtMs,
      headlinePrimary: headline.primary,
      headlineSecondary: headline.secondary,
      headlineAlert: headline.alert,
      providersLabel: this.t('routing.scopeMerged'),
      expiringLabel: this.t('routing.expiringShort'),
      ...(expiring ?? {}),
      ...(quotaAlert ? { quotaAlert } : {}),
      sources,
      ...(allModels ? { quotaVerdict: this.quotaVerdict(sources) } : {}),
      ...(sourceGroups.length ? { sourceGroups } : {}),
      ...(routing ? { routing } : {}),
      details: this.details(),
      taskSummary: tasks.summary,
      tasks: tasks.tasks,
      usage: this.usage(),
      manage: this.manage(),
      settings: this.input.settings,
      ...(this.input.gate ? { gate: this.input.gate } : {}),
    };
  }

  lowOnEverything(): boolean {
    const counted = this.visible.filter((source) => source.kind !== 'payg');
    if (counted.length === 0) return false;
    let known = 0;
    for (const source of counted) {
      if (source.kind === 'balance') {
        known += 1;
        const days = source.burnPerDay && source.burnPerDay > 0 ? source.available / source.burnPerDay : null;
        if (source.available > 0 && (days === null || days > 1)) return false;
        continue;
      }
      if (source.kind !== 'subscription' || isDisplayOnlyQuota(source.family)) continue;
      const remaining = this.cycleRemaining(source);
      if (remaining === null) {
        if (!source.lastSeenAtMs) {
          const balance = this.primaryBalance(source);
          if (balance) {
            known += 1;
            if (balance.amount > 0) return false;
          }
        }
        continue;
      }
      known += 1;
      if (remaining > QUOTA_CRIT_REMAINING_PERCENT) return false;
    }
    return known > 0;
  }
}

export function allModelsDiffer(routing: MenubarRouting, sources: readonly MenubarSourceCell[]): boolean {
  const providers = routing.scopes.find((scope) => scope.id !== 'routes');
  if (!providers || providers.nodeIds.length !== sources.length) return true;
  const flat = new Map(sources.map((cell) => [cell.id, cell]));
  const seen = new Set<string>();
  for (const id of providers.nodeIds) {
    const node = routing.nodes[id];
    if (!node || node.childIds.length > 0 || !node.detailId || seen.has(node.detailId)) return true;
    seen.add(node.detailId);
    const cell = flat.get(node.detailId);
    if (!cell) return true;
    const routed = node.cell;
    if (cell.value !== routed.value || cell.valueUnit !== routed.valueUnit || cell.valueLabel !== routed.valueLabel
      || cell.fill !== routed.fill || cell.level !== routed.level || cell.reserve !== routed.reserve
      || (cell.cycleFill ?? null) !== (routed.cycleFill ?? null)
      || (cell.shortFill ?? null) !== (routed.shortFill ?? null) || (cell.weekFill ?? null) !== (routed.weekFill ?? null)
      || (cell.resetsAtMs ?? null) !== (routed.resetsAtMs ?? null)
      || cell.when !== routed.when || cell.whenLevel !== routed.whenLevel) return true;
  }
  return false;
}

export function buildMenubarView(input: MenubarBuildInput): MenubarView {
  return new Builder(input).build();
}

export function isLowOnEverything(input: MenubarBuildInput): boolean {
  return new Builder(input).lowOnEverything();
}

export interface MenubarModelUsageInput extends MenubarModelUsage {
  modelKey?: string;
  providerId?: string;
}

export function topModels(rows: readonly MenubarModelUsageInput[], limit = 8): MenubarModelUsage[] {
  const merged = new Map<string, MenubarModelUsage>();
  for (const row of rows) {
    const key = JSON.stringify([usageEngineKey(row.harness, row.providerId), row.modelKey ?? row.name]);
    const existing = merged.get(key);
    if (existing) {
      existing.money += row.money;
      existing.tokens += row.tokens;
    } else {
      const { modelKey: _modelKey, providerId: _providerId, ...display } = row;
      merged.set(key, display);
    }
  }
  const used = [...merged.values()].filter((row) => row.money > 0 || row.tokens > 0);
  const byTokens = [...used].sort((a, b) => b.tokens - a.tokens || b.money - a.money).slice(0, limit);
  const byMoney = [...used].sort((a, b) => b.money - a.money || b.tokens - a.tokens).slice(0, limit);
  return [...byTokens, ...byMoney.filter((row) => !byTokens.includes(row))];
}

export { HARNESS_ORDER as MENUBAR_HARNESS_ORDER };
