import { isAntigravityProviderId } from './branding.js';
import { codexScopedQuotaGroupKey, matchCodexBucketEntryForModel, type BucketSnapshotLike } from './codexUsageBuckets.js';
import {
  effectivePluginWindowMinutes,
  parsePluginQuotaWindowLabel,
  selectPluginWindowsForModel,
  type PluginQuotaModelRef,
  type PluginQuotaWindow,
} from './pluginEngineQuota.js';
import {
  CAPACITY_FIVE_HOUR_POOL_KEY,
  capacityGroupPoolKey,
  capacityIsOnePool,
  capacityIsPerQuotaGroup,
  capacityShortPoolKey,
  isShortCapacityPoolKey,
  primaryCapacityEstimates,
  resolveMemberCapacityWeights,
  type CapacityWeightSource,
  type SubscriptionCapacityEstimate,
} from './subscriptionCapacity.js';
import { matchScopedWindowForModel, type ClaudeScopedUsageWindow } from './subscriptionUsage.js';
import type { BalanceAccountUsage } from './mixedBalance.js';

const MINUTE_MS = 60_000;
const SHORT_WINDOW_MAX_MINUTES = 6 * 60;
const WEEK_MINUTES = 10_080;
export const QUOTA_RECOVERY_CLUSTER_MS = 30 * MINUTE_MS;
export const QUOTA_RECOVERY_PREVIEW_WINDOW_MS = 5 * 60 * MINUTE_MS;
export const QUOTA_CADENCE_STAGGER_GAP_MS = 6 * 60 * MINUTE_MS;

export function isImminentRecoveryWindow(atMs: number | null | undefined, nowMs: number): boolean {
  return typeof atMs === 'number' && Number.isFinite(atMs) && atMs > nowMs && atMs - nowMs <= QUOTA_RECOVERY_PREVIEW_WINDOW_MS;
}

export function isShortQuotaWindow(window: { kind?: string | null; windowMinutes: number }): boolean {
  return window.kind === 'session' || (window.windowMinutes > 0 && window.windowMinutes <= SHORT_WINDOW_MAX_MINUTES);
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const clampPercent = (value: number): number => Math.max(0, Math.min(100, value));
const roundPercent = (value: number): number => Math.round(clampPercent(value));

export interface QuotaPoolWindow {
  remainingPercent: number;
  resetsAtMs: number | null;
  windowMinutes: number;
  kind?: 'session' | 'week' | 'scoped' | 'period' | 'custom';
  label?: string | null;
  groupKey?: string | null;
  models?: readonly string[] | null;
}

export interface QuotaWindowGroupCandidate {
  remainingPercent: number;
  resetsAtMs?: number | null;
  windowMinutes?: number | null;
  kind?: string | null;
  label?: string | null;
  groupKey?: string | null;
  models?: readonly string[] | null;
}

export type MultiPoolAggregation = 'highest' | 'tightest';

export interface SelectedQuotaWindowPool<T extends QuotaWindowGroupCandidate> {
  windows: T[];
  allPools: Array<{ windows: T[]; hasLong: boolean }>;
  mainWindow: T;
  shortWindow: T | null;
  hasLong: boolean;
  cycleRemainingPercent: number;
  usableNowPercent: number;
  shortBlocked: boolean;
}

function normalizedModelSet(models: readonly string[] | null | undefined): Set<string> {
  const out = new Set<string>();
  for (const model of models ?? []) {
    const trimmed = model.trim().toLowerCase();
    if (trimmed) out.add(trimmed);
  }
  return out;
}

function labelGroupNameOf(label: string | null | undefined): string {
  return quotaWindowGroupKey({ label });
}

function resolveIndependentQuotaWindowPools<T extends QuotaWindowGroupCandidate>(
  windows: readonly T[],
  keyOf: (window: T) => string,
): T[][] {
  const byKey = new Map<string, T[]>();
  for (const window of windows) {
    const key = keyOf(window);
    const list = byKey.get(key) ?? [];
    list.push(window);
    byKey.set(key, list);
  }
  const shared = byKey.get('') ?? [];
  const named = [...byKey.entries()].filter(([key]) => key !== '');
  if (named.length <= 1) return [[...windows]];

  const allModels = new Set<string>();
  const modelScopedWindows: Array<{ window: T; models: Set<string>; label: string }> = [];
  const labelOnlyByLabel = new Map<string, T[]>();
  const customOnlyPools: T[][] = [];

  for (const [key, list] of named) {
    const customBucket: T[] = [];
    for (const window of list) {
      const wModels = normalizedModelSet(window.models);
      const wLabel = labelGroupNameOf(window.label);
      if (wModels.size > 0) {
        for (const model of wModels) allModels.add(model);
        modelScopedWindows.push({ window, models: wModels, label: wLabel });
      } else if (wLabel && (window.groupKey === undefined || window.groupKey === null || window.groupKey === '' || window.groupKey === wLabel)) {
        const labelBucket = labelOnlyByLabel.get(wLabel) ?? [];
        labelBucket.push(window);
        labelOnlyByLabel.set(wLabel, labelBucket);
      } else {
        customBucket.push(window);
      }
    }
    if (customBucket.length > 0 && key) {
      customOnlyPools.push([...shared, ...customBucket]);
    }
  }

  const pools: T[][] = [...customOnlyPools];
  const coveredLabels = new Set<string>();

  for (const model of allModels) {
    const matched: T[] = [];
    const matchedLabels = new Set<string>();
    for (const item of modelScopedWindows) {
      if (item.models.has(model)) {
        matched.push(item.window);
        if (item.label) matchedLabels.add(item.label);
      }
    }
    for (const label of matchedLabels) {
      coveredLabels.add(label);
      const labelWindows = labelOnlyByLabel.get(label);
      if (labelWindows) matched.push(...labelWindows);
    }
    if (matched.length > 0) {
      pools.push([...shared, ...matched]);
    }
  }

  for (const [label, labelWindows] of labelOnlyByLabel) {
    if (!coveredLabels.has(label)) {
      pools.push([...shared, ...labelWindows]);
    }
  }

  return pools.length > 0 ? pools : [[...windows]];
}

function tightestWindowOf<T extends { remainingPercent: number; resetsAtMs?: number | null }>(list: readonly T[]): T | null {
  return list.reduce<T | null>((best, win) => {
    if (!best) return win;
    if (win.remainingPercent !== best.remainingPercent) {
      return win.remainingPercent < best.remainingPercent ? win : best;
    }
    const winReset = resetMsOrInfinity(win);
    const bestReset = resetMsOrInfinity(best);
    if (win.remainingPercent <= 0) return winReset > bestReset ? win : best;
    return winReset < bestReset ? win : best;
  }, null);
}

function resetMsOrInfinity(window: { resetsAtMs?: number | null } | null): number {
  return window && finite(window.resetsAtMs) && window.resetsAtMs > 0
    ? window.resetsAtMs
    : Number.POSITIVE_INFINITY;
}

function isHigherQuotaPool<T extends QuotaWindowGroupCandidate>(
  candidate: SelectedQuotaWindowPool<T>,
  current: SelectedQuotaWindowPool<T>,
): boolean {
  if (candidate.usableNowPercent !== current.usableNowPercent) {
    return candidate.usableNowPercent > current.usableNowPercent;
  }
  if (candidate.cycleRemainingPercent !== current.cycleRemainingPercent) {
    return candidate.cycleRemainingPercent > current.cycleRemainingPercent;
  }
  if (candidate.usableNowPercent <= 0) {
    const candidateRecovery = candidate.shortBlocked
      ? resetMsOrInfinity(candidate.shortWindow)
      : resetMsOrInfinity(candidate.mainWindow);
    const currentRecovery = current.shortBlocked
      ? resetMsOrInfinity(current.shortWindow)
      : resetMsOrInfinity(current.mainWindow);
    if (candidateRecovery !== currentRecovery) return candidateRecovery < currentRecovery;
    return resetMsOrInfinity(candidate.mainWindow) < resetMsOrInfinity(current.mainWindow);
  }
  const candidateShort = candidate.shortWindow ? clampPercent(candidate.shortWindow.remainingPercent) : 100;
  const currentShort = current.shortWindow ? clampPercent(current.shortWindow.remainingPercent) : 100;
  if (candidateShort !== currentShort) return candidateShort > currentShort;
  return resetMsOrInfinity(candidate.mainWindow) < resetMsOrInfinity(current.mainWindow);
}

export function selectBestQuotaWindowPool<T extends QuotaWindowGroupCandidate>(
  windows: readonly T[],
  isShort: (window: T) => boolean,
  keyOf: (window: T) => string,
  aggregation: MultiPoolAggregation = 'highest',
): SelectedQuotaWindowPool<T> | null {
  if (windows.length === 0) return null;
  const pools = resolveIndependentQuotaWindowPools(windows, keyOf);
  const allPools: Array<{ windows: T[]; hasLong: boolean }> = [];
  const evaluated: SelectedQuotaWindowPool<T>[] = [];
  for (const poolWindows of pools) {
    const gLong = poolWindows.filter((window) => !isShort(window));
    const gShort = poolWindows.filter((window) => isShort(window));
    const mainWindow = tightestWindowOf(gLong.length > 0 ? gLong : poolWindows);
    if (!mainWindow) continue;
    allPools.push({ windows: poolWindows, hasLong: gLong.length > 0 });
    const shortWindow = gLong.length > 0 ? tightestWindowOf(gShort) : null;
    const cycleRemainingPercent = clampPercent(mainWindow.remainingPercent);
    const shortExhausted = shortWindow !== null && shortWindow.remainingPercent <= 0;
    const shortBlocked = shortExhausted && roundPercent(cycleRemainingPercent) > 0;
    const usableNowPercent = shortExhausted ? 0 : cycleRemainingPercent;
    evaluated.push({
      windows: poolWindows,
      allPools,
      mainWindow,
      shortWindow,
      hasLong: gLong.length > 0,
      cycleRemainingPercent,
      usableNowPercent,
      shortBlocked,
    });
  }
  if (evaluated.length === 0) return null;
  if (aggregation === 'tightest') {
    let bestUsable = evaluated[0]!;
    let bestCycle = evaluated[0]!;
    for (let index = 1; index < evaluated.length; index += 1) {
      const candidate = evaluated[index]!;
      if (
        candidate.usableNowPercent < bestUsable.usableNowPercent
        || (candidate.usableNowPercent === bestUsable.usableNowPercent
          && candidate.cycleRemainingPercent < bestUsable.cycleRemainingPercent)
      ) {
        bestUsable = candidate;
      }
      if (tightestWindowOf([bestCycle.mainWindow, candidate.mainWindow]) === candidate.mainWindow) {
        bestCycle = candidate;
      }
    }
    const shortWindow = tightestWindowOf(evaluated.flatMap((entry) => (entry.shortWindow ? [entry.shortWindow] : [])));
    const cycleRemainingPercent = bestCycle.cycleRemainingPercent;
    const usableNowPercent = Math.min(cycleRemainingPercent, bestUsable.usableNowPercent);
    const shortBlocked = shortWindow !== null
      && shortWindow.remainingPercent <= 0
      && roundPercent(cycleRemainingPercent) > 0;
    return {
      windows: bestUsable.windows,
      allPools,
      mainWindow: bestCycle.mainWindow,
      shortWindow,
      hasLong: bestCycle.hasLong,
      cycleRemainingPercent,
      usableNowPercent,
      shortBlocked,
    };
  }
  const longEvaluated = evaluated.filter((entry) => entry.hasLong);
  const candidates = longEvaluated.length > 0 ? longEvaluated : evaluated;
  let best = candidates[0]!;
  for (let index = 1; index < candidates.length; index += 1) {
    const candidate = candidates[index]!;
    if (isHigherQuotaPool(candidate, best)) best = candidate;
  }
  return best;
}

export function quotaWindowGroupKey(window: { label?: string | null; models?: readonly string[] | null }): string {
  if (window.models && window.models.length > 0) return `models:${[...window.models].sort().join('\u0000')}`;
  const label = window.label ?? '';
  const separatorIndex = label.search(/[·|]/);
  return separatorIndex < 0 ? '' : label.slice(0, separatorIndex).trim().toLowerCase();
}

function hasSingleQuotaGroup(keys: readonly string[]): boolean {
  return new Set(keys.filter(Boolean)).size <= 1;
}

function hasSinglePluginModelScope(windows: readonly { models?: readonly string[] | null }[]): boolean {
  return hasSingleQuotaGroup(windows.map(({ models }) => quotaWindowGroupKey({ models })));
}

export function isSinglePluginQuotaPool(windows: readonly { label?: string | null; models?: readonly string[] | null }[]): boolean {
  const namedGroups = windows.map(({ label }) => parsePluginQuotaWindowLabel(label ?? '').groupName);
  return capacityIsOnePool(namedGroups) && hasSinglePluginModelScope(windows)
    && hasSingleQuotaGroup(windows.map((window, index) => {
      const name = namedGroups[index];
      return name ? capacityGroupPoolKey(name) : quotaWindowGroupKey(window);
    }));
}

export function quotaUsageBucketKey(
  usage: BalanceAccountUsage | null | undefined,
  model: PluginQuotaModelRef | null | undefined,
  nowMs: number,
  options?: { strictModelMatch?: boolean; knownMultiPool?: boolean },
): string | null {
  const buckets = usage?.codex?.buckets;
  if (buckets && model?.id) {
    const entry = matchCodexBucketEntryForModel(buckets, model.id.replace(/^chatgpt\//, ''), nowMs);
    if (entry) return codexScopedQuotaGroupKey([entry[0]]);
  }
  const windows = usage?.plugin?.windows;
  if (!windows?.length) return null;
  const selected = model
    ? selectPluginWindowsForModel(windows, model, nowMs, {
        includeExpired: false,
        ...(options?.strictModelMatch ? { strictModelMatch: true } : {}),
        ...(options?.knownMultiPool ? { knownMultiPool: true } : {}),
      }).windows
    : windows;
  const groups = [...new Set(selected.map(quotaWindowGroupKey).filter(Boolean))];
  return groups.length > 0 ? JSON.stringify(['plugin', groups.sort()]) : null;
}

export interface QuotaLevelWindow {
  remainingPercent: number;
  resetsAtMs: number | null;
  cycle: boolean;
}

export interface ExtractedAccountQuotaState {
  usableNowPercent: number;
  cycleRemainingPercent: number;
  lockedByShortPercent: number;
  mainWindow: QuotaPoolWindow | null;
  shortWindow: QuotaPoolWindow | null;
  levelWindows: QuotaLevelWindow[];
  canReadCapacityAmounts: boolean;
  quotaGroupKey: string | null;
  primaryEstimate: SubscriptionCapacityEstimate | null;
  shortEstimate: SubscriptionCapacityEstimate | null;
}

export interface QuotaPoolMemberInput {
  id: string;
  dedupeKey?: string | null;
  name: string;
  family?: string | null;
  plan?: string | null;
  usage?: BalanceAccountUsage | null;
  windows?: readonly QuotaPoolWindow[] | null;
  remainingPercent?: number | null;
  resetsAtMs?: number | null;
  windowMinutes?: number | null;
  capacity?: readonly SubscriptionCapacityEstimate[] | null;
  capacityGroupName?: string | null;
  quotaGroupKey?: string | null;
  model?: PluginQuotaModelRef | null;
  multiPoolAggregation?: MultiPoolAggregation;
  off?: boolean;
  payAsYouGo?: boolean;
  hasCreditsBackup?: boolean;
}

export interface QuotaRecoveryWave {
  atMs: number;
  kind: 'unlock' | 'refill' | 'mixed';
  deltaPercent: number;
  projectedPercent: number;
  deltaTokens: number | null;
  deltaUsd: number | null;
  memberCount: number;
  memberNames: string[];
}

export interface QuotaRecoveryCadence {
  shortIntervalMinutes: number | null;
  shortTypicalTokens: number | null;
  mainWindowMinutes: number | null;
  staggeredWavesPerCycle: number;
  averageWaveIntervalMs: number | null;
  typicalWavePercent: number | null;
  cycleTotalTokens: number | null;
  memberCount: number;
}

export interface QuotaRecoveryForecast {
  waves: QuotaRecoveryWave[];
  nextWave: QuotaRecoveryWave | null;
  cadence: QuotaRecoveryCadence;
}

export interface WeightedQuotaMemberResult {
  id: string;
  dedupeKey: string;
  name: string;
  usableNowPercent: number;
  cycleRemainingPercent: number;
  lockedByShortPercent: number;
  sharePercent: number;
  share: number;
  weightSource: CapacityWeightSource;
  fullUsd: number | null;
  fullTokens: number | null;
  remainingTokens: number | null;
  usableTokens: number | null;
  mainWindow: QuotaPoolWindow | null;
  shortWindow: QuotaPoolWindow | null;
  levelWindows?: readonly QuotaLevelWindow[];
}

export type PoolCalibrationCoverage = 'full' | 'partial' | 'none';

export interface WeightedQuotaPoolResult {
  usableNowPercent: number | null;
  cycleRemainingPercent: number | null;
  lockedByShortPercent: number;
  shortThrottled: boolean;
  hasWeightedCapacity: boolean;
  calibrationCoverage: PoolCalibrationCoverage;
  measuredMemberCount: number;
  calibratedMemberCount: number;
  totalFullUsd: number | null;
  totalRemainingUsd: number | null;
  totalFullTokens: number | null;
  totalRemainingTokens: number | null;
  totalUsableTokens: number | null;
  hasBackup: boolean;
  members: WeightedQuotaMemberResult[];
  recovery: QuotaRecoveryForecast;
}

function matchClaudeScoped(
  claude: NonNullable<BalanceAccountUsage['claude']>,
  model?: PluginQuotaModelRef | null,
): Array<{ utilization: number; resetsAtMs: number | null }> {
  const scoped = Array.isArray(claude.scoped) ? claude.scoped : [];
  if (!model) {
    return scoped.flatMap((w) =>
      w && finite(w.utilization)
        ? [{ utilization: w.utilization, resetsAtMs: finite(w.resetsAt) && w.resetsAt > 0 ? w.resetsAt * 1000 : null }]
        : [],
    );
  }
  const normalized: ClaudeScopedUsageWindow[] = [];
  for (const w of scoped) {
    if (!w || !finite(w.utilization)) continue;
    const displayName = typeof w.modelDisplayName === 'string' ? w.modelDisplayName.trim() : '';
    const modelId = typeof w.modelId === 'string' ? w.modelId.trim() : null;
    if (!displayName && !modelId) continue;
    normalized.push({ utilization: w.utilization, resetsAt: w.resetsAt ?? null, modelDisplayName: displayName, modelId });
  }
  const matched =
    matchScopedWindowForModel(normalized, model.id) ??
    (model.displayName ? matchScopedWindowForModel(normalized, model.displayName) : null);
  return matched
    ? [{ utilization: matched.utilization, resetsAtMs: finite(matched.resetsAt) && matched.resetsAt > 0 ? matched.resetsAt * 1000 : null }]
    : [];
}

export function quotaPoolWindowsFromCodexBucket(bucket: BucketSnapshotLike | null | undefined, nowMs: number): QuotaPoolWindow[] {
  const windows: QuotaPoolWindow[] = [];
  for (const slot of [bucket?.primary, bucket?.secondary]) {
    if (!slot || !finite(slot.usedPercent)) continue;
    const resetsAtMs = finite(slot.resetsAt) && slot.resetsAt > 0 ? slot.resetsAt * 1000 : null;
    if (resetsAtMs !== null && resetsAtMs <= nowMs) continue;
    const mins = finite(slot.windowMinutes) && slot.windowMinutes > 0 ? slot.windowMinutes : WEEK_MINUTES;
    windows.push({
      remainingPercent: clampPercent(100 - slot.usedPercent),
      resetsAtMs,
      windowMinutes: mins,
      kind: mins <= SHORT_WINDOW_MAX_MINUTES ? 'session' : mins >= 6 * 1440 ? 'week' : 'custom',
    });
  }
  return windows;
}

function extractWindowsFromUsage(
  usage: BalanceAccountUsage,
  nowMs: number,
  model?: PluginQuotaModelRef | null,
  knownMultiPool = false,
): { windows: QuotaPoolWindow[]; pluginGroupName: string | null; capacityPerGroup: boolean; quotaGroupKey?: string | null; canReadCapacityAmounts?: boolean } {
  const reported = usage.plugin?.windows;
  if (reported?.length) {
    const isLive = (w: PluginQuotaWindow): boolean =>
      finite(w.remainingPercent) && (w.resetsAt === undefined || w.resetsAt > nowMs);
    const selected = model
      ? selectPluginWindowsForModel(reported, model, nowMs, {
          strictModelMatch: knownMultiPool,
          includeExpired: false,
          ...(knownMultiPool ? { knownMultiPool: true } : {}),
        })
      : { windows: reported, groupName: null };
    const accountWindows = reported.filter(isLive);
    const capacityGroups = accountWindows.map((w) => parsePluginQuotaWindowLabel(w.label).groupName);
    const onePool = capacityIsOnePool(capacityGroups);
    const accountScopeKnown = isSinglePluginQuotaPool(accountWindows);
    const capacityPerGroup = capacityIsPerQuotaGroup(capacityGroups);
    const capacityGroupName = onePool ? null : selected.groupName ?? null;
    const selectedLive = selected.windows.filter(isLive);
    const selectedPoolKey = capacityGroupName ? capacityGroupPoolKey(capacityGroupName) : null;
    const inSelectedCapacityGroup = (window: PluginQuotaWindow): boolean => {
      const name = parsePluginQuotaWindowLabel(window.label).groupName;
      return name !== null && capacityGroupPoolKey(name) === selectedPoolKey;
    };
    const canReadCapacityAmounts = accountScopeKnown || (capacityPerGroup && selectedPoolKey !== null
      && selectedLive.every(inSelectedCapacityGroup)
      && hasSinglePluginModelScope(accountWindows.filter(inSelectedCapacityGroup)));
    const live = selectedLive
      .map((w): QuotaPoolWindow => {
        const mins = effectivePluginWindowMinutes(w) ?? WEEK_MINUTES;
        return {
          remainingPercent: clampPercent(w.remainingPercent),
          resetsAtMs: finite(w.resetsAt) && w.resetsAt > 0 ? w.resetsAt : null,
          windowMinutes: mins,
          kind: mins <= SHORT_WINDOW_MAX_MINUTES ? 'session' : mins >= 6 * 1440 && mins <= 8 * 1440 ? 'week' : 'custom',
          label: w.label,
          groupKey: model || accountScopeKnown ? '' : quotaWindowGroupKey(w),
          ...(w.models ? { models: w.models } : {}),
        };
      });
    return {
      windows: live,
      pluginGroupName: capacityGroupName,
      capacityPerGroup,
      canReadCapacityAmounts,
    };
  }

  if (usage.claude) {
    const out: QuotaPoolWindow[] = [];
    const add = (used: number | null | undefined, resetsAtSec: number | null | undefined, windowMinutes: number, kind: QuotaPoolWindow['kind']) => {
      if (!finite(used)) return;
      const resetsAtMs = finite(resetsAtSec) && resetsAtSec > 0 ? resetsAtSec * 1000 : null;
      if (resetsAtMs !== null && resetsAtMs <= nowMs) return;
      out.push({ remainingPercent: clampPercent(100 - used), resetsAtMs, windowMinutes, kind });
    };
    add(usage.claude.fiveHour?.utilization, usage.claude.fiveHour?.resetsAt, 300, 'session');
    add(usage.claude.sevenDay?.utilization, usage.claude.sevenDay?.resetsAt, WEEK_MINUTES, 'week');
    for (const sc of matchClaudeScoped(usage.claude, model)) {
      if (sc.resetsAtMs !== null && sc.resetsAtMs <= nowMs) continue;
      out.push({ remainingPercent: clampPercent(100 - sc.utilization), resetsAtMs: sc.resetsAtMs, windowMinutes: WEEK_MINUTES, kind: 'scoped' });
    }
    return { windows: out, pluginGroupName: null, capacityPerGroup: false };
  }

  if (usage.codex) {
    const codexModelId = model?.id ? model.id.replace(/^chatgpt\//, '') : undefined;
    const entry = matchCodexBucketEntryForModel(usage.codex.buckets, codexModelId, nowMs);
    return {
      windows: quotaPoolWindowsFromCodexBucket(entry?.[1], nowMs),
      pluginGroupName: null,
      capacityPerGroup: false,
      quotaGroupKey: entry ? codexScopedQuotaGroupKey([entry[0]]) : null,
    };
  }

  return { windows: [], pluginGroupName: null, capacityPerGroup: false };
}

function selectAccountCapacityPair(
  estimates: readonly SubscriptionCapacityEstimate[] | null | undefined,
  quotaGroupKey: string | null,
): { primaryEstimate: SubscriptionCapacityEstimate | null; shortEstimate: SubscriptionCapacityEstimate | null } {
  if (!estimates?.length) return { primaryEstimate: null, shortEstimate: null };

  if (quotaGroupKey) {
    const groupShortKey = capacityShortPoolKey(quotaGroupKey);
    const primary = estimates.find((e) => e.poolKey === quotaGroupKey) ?? null;
    const shortEst = estimates.find((e) => e.poolKey === groupShortKey) ?? null;
    return { primaryEstimate: primary, shortEstimate: shortEst };
  }

  const accountEstimates = estimates.filter((e) => !e.poolKey.startsWith('pool:'));
  const primaries = primaryCapacityEstimates(accountEstimates);
  const primaryEstimate =
    primaries.find((e) => e.status === 'ready') ??
    primaries.find((e) => e.poolKey === 'weekly') ??
    primaries[0] ??
    null;
  const targetShortKey = primaryEstimate ? capacityShortPoolKey(primaryEstimate.poolKey) : CAPACITY_FIVE_HOUR_POOL_KEY;
  const shortEstimate =
    accountEstimates.find((e) => e.poolKey === targetShortKey && isShortCapacityPoolKey(e.poolKey)) ??
    accountEstimates.find((e) => isShortCapacityPoolKey(e.poolKey)) ??
    null;
  return { primaryEstimate, shortEstimate };
}

function quotaWindowCapacityGroupKey(window: QuotaPoolWindow | null): string | null {
  const groupName = window?.label ? parsePluginQuotaWindowLabel(window.label).groupName : null;
  return groupName ? capacityGroupPoolKey(groupName) : null;
}

export function extractAccountQuotaState(
  input: Pick<QuotaPoolMemberInput, 'family' | 'usage' | 'windows' | 'remainingPercent' | 'resetsAtMs' | 'windowMinutes' | 'capacity' | 'capacityGroupName' | 'quotaGroupKey' | 'model' | 'multiPoolAggregation'>,
  nowMs: number,
): ExtractedAccountQuotaState | null {
  let rawWindows: QuotaPoolWindow[] = [];
  let pluginGroupName = input.capacityGroupName ?? null;
  let scopedQuotaGroupKey = input.quotaGroupKey ?? null;
  let capacityPerGroup = false;
  let capacityAmountsAllowed: boolean | undefined;

  if (input.windows && input.windows.length > 0) {
    rawWindows = input.windows.filter(
      (w) => finite(w.remainingPercent) && (w.resetsAtMs === null || w.resetsAtMs > nowMs),
    );
  } else if (input.usage) {
    const extracted = extractWindowsFromUsage(input.usage, nowMs, input.model, isAntigravityProviderId(input.family));
    rawWindows = extracted.windows;
    pluginGroupName = extracted.pluginGroupName;
    scopedQuotaGroupKey = extracted.quotaGroupKey ?? null;
    capacityPerGroup = extracted.capacityPerGroup;
    capacityAmountsAllowed = extracted.canReadCapacityAmounts;
  } else if (finite(input.remainingPercent)) {
    const resetsAtMs = finite(input.resetsAtMs) && input.resetsAtMs > 0 ? input.resetsAtMs : null;
    if (resetsAtMs !== null && resetsAtMs <= nowMs) return null;
    const mins = finite(input.windowMinutes) && input.windowMinutes > 0 ? input.windowMinutes : WEEK_MINUTES;
    rawWindows = [{
      remainingPercent: clampPercent(input.remainingPercent),
      resetsAtMs,
      windowMinutes: mins,
      kind: mins <= SHORT_WINDOW_MAX_MINUTES ? 'session' : 'week',
    }];
  }

  if (rawWindows.length === 0) return null;

  const isShort = isShortQuotaWindow;
  const keyOf = (w: QuotaPoolWindow): string =>
    (w.groupKey !== undefined && w.groupKey !== null ? w.groupKey : quotaWindowGroupKey(w));
  const rawGroupKeys = new Set(rawWindows.map(keyOf));
  const aggregation: MultiPoolAggregation = input.multiPoolAggregation ?? 'highest';
  const selected = selectBestQuotaWindowPool(rawWindows, isShort, keyOf, aggregation);
  if (!selected) return null;

  const { mainWindow, shortWindow, cycleRemainingPercent, usableNowPercent } = selected;
  const levelWindows: QuotaLevelWindow[] = aggregation === 'tightest'
    ? selected.allPools.flatMap((pool) => pool.windows.map((w) => ({
        remainingPercent: clampPercent(w.remainingPercent),
        resetsAtMs: w.resetsAtMs,
        cycle: !pool.hasLong || !isShort(w),
      })))
    : selected.windows.map((w) => ({
        remainingPercent: clampPercent(w.remainingPercent),
        resetsAtMs: w.resetsAtMs,
        cycle: !selected.hasLong || !isShort(w),
      }));
  const lockedByShortPercent = Math.max(0, cycleRemainingPercent - usableNowPercent);
  if (capacityPerGroup && !pluginGroupName && mainWindow.label) {
    pluginGroupName = parsePluginQuotaWindowLabel(mainWindow.label).groupName;
  }
  const quotaGroupKey = scopedQuotaGroupKey ?? (pluginGroupName ? capacityGroupPoolKey(pluginGroupName) : null);
  const { primaryEstimate, shortEstimate } = selectAccountCapacityPair(input.capacity, quotaGroupKey);
  const hasUniqueCapacityWindows = levelWindows.length <= 2
    && levelWindows.filter((window) => window.cycle).length === 1;

  return {
    usableNowPercent,
    cycleRemainingPercent,
    lockedByShortPercent,
    mainWindow,
    shortWindow,
    levelWindows,
    canReadCapacityAmounts: (capacityAmountsAllowed ?? (rawGroupKeys.size === 1))
      && rawWindows.every((window) => window.kind !== 'scoped')
      && hasUniqueCapacityWindows,
    quotaGroupKey,
    primaryEstimate,
    shortEstimate: !shortWindow || shortEstimate?.windowMinutes === shortWindow.windowMinutes ? shortEstimate : null,
  };
}

type LevelMember = Pick<
  WeightedQuotaMemberResult,
  'usableNowPercent' | 'cycleRemainingPercent' | 'mainWindow' | 'shortWindow' | 'levelWindows'
>;
type ProjectableMember = LevelMember & { share: number };

interface MemberLevel {
  cycle: number;
  usable: number;
}

const resetsWithin = (window: { resetsAtMs: number | null } | null, nowMs: number, cutoffMs: number): boolean =>
  window !== null && window.resetsAtMs !== null && window.resetsAtMs > nowMs && window.resetsAtMs <= cutoffMs;

function levelWindowsOf(member: LevelMember): readonly QuotaLevelWindow[] {
  if (member.levelWindows) return member.levelWindows;
  const windows: QuotaLevelWindow[] = [];
  if (member.mainWindow) {
    windows.push({ remainingPercent: member.mainWindow.remainingPercent, resetsAtMs: member.mainWindow.resetsAtMs, cycle: true });
  }
  if (member.shortWindow) {
    windows.push({ remainingPercent: member.shortWindow.remainingPercent, resetsAtMs: member.shortWindow.resetsAtMs, cycle: false });
  }
  return windows;
}

function quotaLimitsAt(windows: readonly QuotaLevelWindow[], nowMs: number, cutoff: number): { cycle: number; short: number | null } {
  let cycle = 100;
  let short: number | null = null;
  for (const window of windows) {
    const percent = resetsWithin(window, nowMs, cutoff) ? 100 : clampPercent(window.remainingPercent);
    if (window.cycle) cycle = Math.min(cycle, percent);
    else short = short === null ? percent : Math.min(short, percent);
  }
  return { cycle, short };
}

function quotaQuantityAt(
  limits: ReturnType<typeof quotaLimitsAt>,
  full: number | null,
  shortFull: number | null,
  useShortCapacity = true,
): number | null {
  const cycleQuantity = full === null ? null : full * (limits.cycle / 100);
  if (!useShortCapacity || limits.short === null) return cycleQuantity;
  if (limits.cycle <= 0 || limits.short <= 0) return 0;
  if (cycleQuantity === null || shortFull === null) return null;
  return Math.min(cycleQuantity, shortFull * (limits.short / 100));
}

function quotaLevelAtCutoff(windows: readonly QuotaLevelWindow[], cutoff: number, nowMs: number): MemberLevel {
  const { cycle, short } = quotaLimitsAt(windows, nowMs, cutoff);
  const shortBlocked = short !== null && short <= 0 && roundPercent(cycle) > 0;
  return { cycle, usable: shortBlocked ? 0 : cycle };
}

export function quotaLevelAfterResets(
  windows: readonly QuotaLevelWindow[],
  atMs: number,
  nowMs: number,
): MemberLevel {
  return quotaLevelAtCutoff(windows, atMs + QUOTA_RECOVERY_CLUSTER_MS, nowMs);
}

function memberLevelAtCutoff(member: LevelMember, cutoff: number, nowMs: number): MemberLevel {
  const windows = levelWindowsOf(member);
  if (!member.levelWindows?.length && !windows.some((window) => resetsWithin(window, nowMs, cutoff))) {
    return { cycle: member.cycleRemainingPercent, usable: member.usableNowPercent };
  }
  return quotaLevelAtCutoff(windows, cutoff, nowMs);
}

function poolLevelOf(
  members: readonly ProjectableMember[],
  levels: readonly MemberLevel[],
) {
  let cycleWeighted = 0;
  let usableWeighted = 0;
  let anyRunnable = false;
  let anyLockedByShort = false;
  members.forEach((member, index) => {
    const level = levels[index]!;
    cycleWeighted += member.share * level.cycle;
    usableWeighted += member.share * level.usable;
    if (roundPercent(level.usable) > 0) anyRunnable = true;
    if (roundPercent(level.cycle - level.usable) > 0) anyLockedByShort = true;
  });
  const throttled = !anyRunnable && anyLockedByShort;
  const cycle = roundPercent(cycleWeighted);
  return {
    cycle,
    percent: throttled ? Math.min(cycle, roundPercent(usableWeighted)) : cycle,
    throttled,
    useShortCapacity: members.length === 1 || throttled,
  };
}

function projectedPercentFromLevels(usableNowPercent: number, base: number, next: number): number {
  if (next >= 100) return 100;
  return clampPercent(usableNowPercent + Math.max(0, next - base));
}

function projectedPoolPercent(
  members: readonly ProjectableMember[],
  usableNowPercent: number,
  atMs: number,
  nowMs: number,
): number {
  const base = poolLevelOf(members, members.map((member) => memberLevelAtCutoff(member, nowMs, nowMs))).percent;
  const cutoff = atMs + QUOTA_RECOVERY_CLUSTER_MS;
  const next = poolLevelOf(members, members.map((member) => memberLevelAtCutoff(member, cutoff, nowMs))).percent;
  return projectedPercentFromLevels(usableNowPercent, base, next);
}

export function computeQuotaRecoveryForecast(
  members: readonly {
    id: string;
    name: string;
    share: number;
    usableNowPercent: number;
    cycleRemainingPercent: number;
    lockedByShortPercent: number;
    fullUsd: number | null;
    fullTokens: number | null;
    shortFullTokens: number | null;
    shortFullUsd: number | null;
    mainWindow: QuotaPoolWindow | null;
    shortWindow: QuotaPoolWindow | null;
    levelWindows?: readonly QuotaLevelWindow[];
  }[],
  currentUsablePercent: number,
  nowMs: number,
  allMembersCalibrated: boolean,
): QuotaRecoveryForecast {
  const resets: Array<{ atMs: number; kind: 'unlock' | 'refill'; index: number }> = [];
  members.forEach((member, index) => {
    for (const window of levelWindowsOf(member)) {
      if (window.resetsAtMs !== null && window.resetsAtMs > nowMs) {
        resets.push({ atMs: window.resetsAtMs, kind: window.cycle ? 'refill' : 'unlock', index });
      }
    }
  });
  resets.sort((a, b) => a.atMs - b.atMs);

  const clusters: Array<typeof resets> = [];
  for (const reset of resets) {
    const last = clusters[clusters.length - 1];
    if (last && reset.atMs - last[0]!.atMs <= QUOTA_RECOVERY_CLUSTER_MS) {
      last.push(reset);
    } else {
      clusters.push([reset]);
    }
  }

  const displayed = (level: MemberLevel, isThrottled: boolean): number =>
    isThrottled ? level.usable : level.cycle;
  let running = clampPercent(currentUsablePercent);
  let levels = members.map((member) => memberLevelAtCutoff(member, nowMs, nowMs));
  let poolLevel = poolLevelOf(members, levels);
  const basePercent = poolLevel.percent;
  let cutoff = nowMs;
  const waves: QuotaRecoveryWave[] = [];
  for (const cluster of clusters) {
    const atMs = cluster[0]!.atMs;
    const previousLevels = levels;
    const previousPoolLevel = poolLevel;
    const previousCutoff = cutoff;
    cutoff = atMs + QUOTA_RECOVERY_CLUSTER_MS;
    levels = members.map((member) => memberLevelAtCutoff(member, cutoff, nowMs));
    poolLevel = poolLevelOf(members, levels);
    const projected = Math.max(running, projectedPercentFromLevels(currentUsablePercent, basePercent, poolLevel.percent));
    const deltaPercent = Math.round(projected - running);
    if (deltaPercent < 1) continue;
    running = projected;

    let hasUnlock = false;
    let hasRefill = false;
    let contributors = 0;
    let deltaTokens: number | null = allMembersCalibrated ? 0 : null;
    let deltaUsd: number | null = allMembersCalibrated ? 0 : null;
    const memberIds = new Set<string>();
    const memberNames: string[] = [];
    members.forEach((member, index) => {
      const level = levels[index]!;
      const previousLevel = previousLevels[index]!;
      const gain = displayed(level, poolLevel.throttled) - displayed(previousLevel, previousPoolLevel.throttled);
      const windows = levelWindowsOf(member);
      const beforeLimits = windows.length > 0 ? quotaLimitsAt(windows, nowMs, previousCutoff) : { cycle: previousLevel.cycle, short: null };
      const afterLimits = windows.length > 0 ? quotaLimitsAt(windows, nowMs, cutoff) : { cycle: level.cycle, short: null };
      const quantityDelta = (full: number | null, shortFull: number | null, round: boolean): number | null => {
        if (full === null) return null;
        const before = quotaQuantityAt(beforeLimits, full, shortFull, previousPoolLevel.useShortCapacity);
        const after = quotaQuantityAt(afterLimits, full, shortFull, poolLevel.useShortCapacity);
        if (before === null || after === null) return null;
        return Math.max(0, round ? Math.round(after) - Math.round(before) : after - before);
      };
      const tokens = quantityDelta(member.fullTokens, member.shortFullTokens, true);
      const usd = quantityDelta(member.fullUsd, member.shortFullUsd, false);
      deltaTokens = deltaTokens === null || tokens === null ? null : deltaTokens + tokens;
      deltaUsd = deltaUsd === null || usd === null ? null : deltaUsd + usd;
      if (gain <= 0.5) return;
      contributors += 1;
      const own = cluster.filter((reset) => reset.index === index);
      const refilled = own.some((reset) => reset.kind === 'refill');
      const unlocked = !refilled && own.some((reset) => reset.kind === 'unlock');
      if (refilled) hasRefill = true;
      if (unlocked) hasUnlock = true;
      if (own.length > 0 && !memberIds.has(member.id)) {
        memberIds.add(member.id);
        if (member.name && !memberNames.includes(member.name)) memberNames.push(member.name);
      }

    });

    waves.push({
      atMs,
      kind: hasUnlock && hasRefill ? 'mixed' : hasUnlock ? 'unlock' : 'refill',
      deltaPercent,
      projectedPercent: Math.round(running),
      deltaTokens: contributors > 0 ? deltaTokens : null,
      deltaUsd: contributors > 0 ? deltaUsd : null,
      memberCount: memberIds.size,
      memberNames,
    });
  }

  const shortMembers = members.filter((m) => m.shortWindow !== null);
  const shortIntervalMinutes =
    shortMembers.length > 0
      ? Math.min(...shortMembers.map((m) => m.shortWindow!.windowMinutes || 300))
      : null;
  const shortTypicalTokens =
    shortMembers.length > 0 && shortMembers.every((m) => m.shortFullTokens !== null)
      ? shortMembers.reduce((sum, m) => sum + (m.shortFullTokens ?? 0), 0)
      : null;

  const longMembers = members.filter(
    (m) => m.mainWindow !== null && m.mainWindow.windowMinutes > SHORT_WINDOW_MAX_MINUTES,
  );
  let mainWindowMinutes: number | null = null;
  if (longMembers.length > 0) {
    const byMinutes = new Map<number, number>();
    for (const m of longMembers) {
      const mins = m.mainWindow!.windowMinutes;
      byMinutes.set(mins, (byMinutes.get(mins) ?? 0) + m.share);
    }
    mainWindowMinutes = [...byMinutes.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  } else if (members.length > 0 && members[0]!.mainWindow) {
    mainWindowMinutes = members[0]!.mainWindow.windowMinutes;
  }

  const mainResetTimes = longMembers
    .map((m) => m.mainWindow?.resetsAtMs)
    .filter((ms): ms is number => typeof ms === 'number' && Number.isFinite(ms) && ms > nowMs)
    .sort((a, b) => a - b);

  let staggeredWavesPerCycle = longMembers.length > 0 ? 1 : 0;
  if (mainResetTimes.length >= 2) {
    staggeredWavesPerCycle = 1;
    let anchor = mainResetTimes[0]!;
    for (let i = 1; i < mainResetTimes.length; i += 1) {
      if (mainResetTimes[i]! - anchor > QUOTA_CADENCE_STAGGER_GAP_MS) {
        staggeredWavesPerCycle += 1;
        anchor = mainResetTimes[i]!;
      }
    }
  }

  const averageWaveIntervalMs =
    mainWindowMinutes !== null && staggeredWavesPerCycle > 0
      ? Math.round((mainWindowMinutes * MINUTE_MS) / staggeredWavesPerCycle)
      : null;
  const typicalWavePercent =
    staggeredWavesPerCycle > 0 ? Math.round(100 / staggeredWavesPerCycle) : null;
  const cycleTotalTokens =
    allMembersCalibrated && members.every((m) => m.fullTokens !== null)
      ? members.reduce((sum, m) => sum + (m.fullTokens ?? 0), 0)
      : null;

  return {
    waves,
    nextWave: waves[0] ?? null,
    cadence: {
      shortIntervalMinutes,
      shortTypicalTokens,
      mainWindowMinutes,
      staggeredWavesPerCycle,
      averageWaveIntervalMs,
      typicalWavePercent,
      cycleTotalTokens,
      memberCount: members.length,
    },
  };
}

export function computeWeightedQuotaPool(
  rawMembers: readonly QuotaPoolMemberInput[],
  nowMs: number,
): WeightedQuotaPoolResult {
  const hasBackup = rawMembers.some((m) => !m.off && (m.payAsYouGo || m.hasCreditsBackup));

  const deduped: Array<{ input: QuotaPoolMemberInput; state: ExtractedAccountQuotaState }> = [];
  const byDedupeKey = new Map<string, number>();

  for (const input of rawMembers) {
    if (input.off || input.payAsYouGo) continue;
    const state = extractAccountQuotaState(input, nowMs);
    if (!state) continue;

    const key = input.dedupeKey?.trim() || null;
    if (key) {
      const existingIdx = byDedupeKey.get(key);
      if (existingIdx !== undefined) {
        const existing = deduped[existingIdx]!;
        const existingReady = existing.state.primaryEstimate?.status === 'ready';
        const nextReady = state.primaryEstimate?.status === 'ready';
        if (!existingReady && nextReady) {
          deduped[existingIdx] = { input, state };
        }
        continue;
      }
      byDedupeKey.set(key, deduped.length);
    }
    deduped.push({ input, state });
  }

  if (deduped.length === 0) {
    return {
      usableNowPercent: null,
      cycleRemainingPercent: null,
      lockedByShortPercent: 0,
      shortThrottled: false,
      hasWeightedCapacity: false,
      calibrationCoverage: 'none',
      measuredMemberCount: 0,
      calibratedMemberCount: 0,
      totalFullUsd: null,
      totalRemainingUsd: null,
      totalFullTokens: null,
      totalRemainingTokens: null,
      totalUsableTokens: null,
      hasBackup,
      members: [],
      recovery: {
        waves: [],
        nextWave: null,
        cadence: {
          shortIntervalMinutes: null,
          shortTypicalTokens: null,
          mainWindowMinutes: null,
          staggeredWavesPerCycle: 0,
          averageWaveIntervalMs: null,
          typicalWavePercent: null,
          cycleTotalTokens: null,
          memberCount: 0,
        },
      },
    };
  }

  const resolvedWeights = resolveMemberCapacityWeights(
    deduped.map(({ input, state }) => ({
      id: input.id,
      family: input.usage?.claude ? 'claude' : input.usage?.codex ? 'codex' : input.family,
      plan: input.plan,
      quotaGroupKey: state.quotaGroupKey,
      planGroupKey: quotaWindowCapacityGroupKey(state.mainWindow),
      primaryWindowMinutes: state.mainWindow?.windowMinutes ?? null,
      estimate: state.primaryEstimate,
      shortEstimate: state.shortEstimate,
    })),
  );

  let calibratedWeight = 0;
  let calibratedMemberCount = 0;
  const distinctWeights = new Set<number>();

  const memberDetails = deduped.map(({ input, state }, index) => {
    const resolved = resolvedWeights[index]!;
    distinctWeights.add(Number(resolved.weight.toFixed(2)));

    const isCalibrated =
      resolved.source === 'calibrated' ||
      resolved.source === 'tier-calibrated' ||
      resolved.source === 'tier-scaled';
    if (isCalibrated) {
      calibratedWeight += resolved.share;
      calibratedMemberCount += 1;
    }

    const fullTokens = state.canReadCapacityAmounts ? resolved.fullTokens : null;
    const shortFullTokens = state.canReadCapacityAmounts ? resolved.shortFullTokens : null;
    const remainingTokens =
      fullTokens !== null ? Math.round(fullTokens * (state.cycleRemainingPercent / 100)) : null;
    const usableQuantity = state.canReadCapacityAmounts
      ? quotaQuantityAt(quotaLimitsAt(state.levelWindows, nowMs, nowMs), fullTokens, shortFullTokens)
      : null;
    const usableTokens = usableQuantity === null ? null : Math.round(usableQuantity);

    return {
      id: input.id,
      dedupeKey: input.dedupeKey?.trim() || input.id,
      name: input.name,
      usableNowPercent: roundPercent(state.usableNowPercent),
      cycleRemainingPercent: roundPercent(state.cycleRemainingPercent),
      lockedByShortPercent: roundPercent(state.lockedByShortPercent),
      sharePercent: Math.round(resolved.share * 100),
      share: resolved.share,
      weightSource: resolved.source,
      fullUsd: state.canReadCapacityAmounts ? resolved.fullUsd : null,
      fullTokens,
      remainingTokens,
      usableTokens,
      shortFullTokens,
      shortFullUsd: state.canReadCapacityAmounts ? resolved.shortFullUsd : null,
      mainWindow: state.mainWindow,
      shortWindow: state.shortWindow,
      levelWindows: state.levelWindows,
    };
  });

  if (memberDetails.length >= 2) {
    const sumShare = memberDetails.reduce((sum, m) => sum + m.sharePercent, 0);
    if (sumShare !== 100) {
      let maxIdx = 0;
      for (let i = 1; i < memberDetails.length; i += 1) {
        if (memberDetails[i]!.share > memberDetails[maxIdx]!.share) maxIdx = i;
      }
      memberDetails[maxIdx]!.sharePercent = Math.max(0, memberDetails[maxIdx]!.sharePercent + (100 - sumShare));
    }
  } else if (memberDetails.length === 1) {
    memberDetails[0]!.sharePercent = 100;
  }

  const levels = memberDetails.map((member) => memberLevelAtCutoff(member, nowMs, nowMs));
  const { cycle: cycleRemainingPercent, percent: usableNowPercent, throttled: shortThrottled, useShortCapacity } =
    poolLevelOf(memberDetails, levels);
  const lockedByShortPercent = shortThrottled
    ? Math.max(0, cycleRemainingPercent - usableNowPercent)
    : 0;
  const hasWeightedCapacity =
    memberDetails.length >= 2 &&
    (distinctWeights.size > 1 || memberDetails.some((m) => m.weightSource !== 'equal'));

  const calibrationCoverage: PoolCalibrationCoverage =
    calibratedMemberCount === memberDetails.length && calibratedWeight >= 0.99
      ? 'full'
      : calibratedMemberCount > 0
        ? 'partial'
        : 'none';

  const allHaveUsd = calibrationCoverage === 'full' && memberDetails.every((m) => m.fullUsd !== null);
  const allHaveTokens = calibrationCoverage === 'full' && memberDetails.every((m) => m.fullTokens !== null);

  const totalFullUsd = allHaveUsd
    ? memberDetails.reduce((sum, m) => sum + (m.fullUsd ?? 0), 0)
    : null;
  const totalRemainingUsd = allHaveUsd
    ? memberDetails.reduce((sum, m, index) => sum + (m.fullUsd ?? 0) * (levels[index]!.cycle / 100), 0)
    : null;
  const totalFullTokens = allHaveTokens
    ? memberDetails.reduce((sum, m) => sum + (m.fullTokens ?? 0), 0)
    : null;
  const totalRemainingTokens = allHaveTokens
    ? memberDetails.reduce((sum, m) => sum + (m.remainingTokens ?? 0), 0)
    : null;
  const totalUsableTokens = useShortCapacity
    ? (allHaveTokens && memberDetails.every((m) => m.usableTokens !== null)
      ? memberDetails.reduce((sum, m) => sum + (m.usableTokens ?? 0), 0) : null)
    : totalRemainingTokens;

  const recovery = computeQuotaRecoveryForecast(
    memberDetails,
    usableNowPercent,
    nowMs,
    calibrationCoverage === 'full',
  );

  return {
    usableNowPercent,
    cycleRemainingPercent,
    lockedByShortPercent,
    shortThrottled,
    hasWeightedCapacity,
    calibrationCoverage,
    measuredMemberCount: memberDetails.length,
    calibratedMemberCount,
    totalFullUsd,
    totalRemainingUsd,
    totalFullTokens,
    totalRemainingTokens,
    totalUsableTokens,
    hasBackup,
    members: memberDetails.map(({ shortFullTokens: _st, shortFullUsd: _su, ...rest }) => rest),
    recovery,
  };
}

export function projectPoolPercentAt(
  pool: Pick<WeightedQuotaPoolResult, 'usableNowPercent' | 'members'>,
  atMs: number,
  nowMs: number,
): number | null {
  if (pool.usableNowPercent === null || pool.members.length === 0) return null;
  if (!Number.isFinite(atMs) || atMs <= nowMs) return pool.usableNowPercent;
  return Math.max(pool.usableNowPercent, projectedPoolPercent(pool.members, pool.usableNowPercent, atMs, nowMs));
}

export function shouldShowRecoveryPreview(
  pool: Pick<WeightedQuotaPoolResult, 'shortThrottled' | 'usableNowPercent' | 'recovery'> | null | undefined,
  nowMs: number,
): boolean {
  if (!pool || pool.recovery.waves.length === 0) return false;
  if (pool.shortThrottled) return true;
  if (pool.usableNowPercent !== null && pool.usableNowPercent <= 30) return true;
  return isImminentRecoveryWindow(pool.recovery.nextWave?.atMs, nowMs);
}

export function memberRecoveryTargetPercent(
  member: LevelMember | null | undefined,
  nowMs: number,
): number | null {
  if (!member) return null;
  const current = clampPercent(member.usableNowPercent);
  const cycle = clampPercent(member.cycleRemainingPercent);
  if (roundPercent(current) > 0 || roundPercent(cycle) <= 0) return null;
  const exhausted = levelWindowsOf(member).filter((window) => !window.cycle && window.remainingPercent <= 0);
  if (exhausted.length === 0) return null;
  const futureResets = exhausted.flatMap(({ resetsAtMs }) => resetsAtMs !== null && resetsAtMs > nowMs ? [resetsAtMs] : []);
  if (futureResets.length > 0) {
    const next = clampPercent(memberLevelAtCutoff(member, Math.max(...futureResets) + QUOTA_RECOVERY_CLUSTER_MS, nowMs).usable);
    return next > current + 1 ? next : null;
  }
  return cycle > current + 1 ? cycle : null;
}

export function poolRecoveryTargetPercent(
  pool: Pick<WeightedQuotaPoolResult, 'usableNowPercent' | 'cycleRemainingPercent' | 'shortThrottled' | 'members' | 'recovery'> | null | undefined,
  nowMs: number,
): number | null {
  if (!pool || !pool.shortThrottled || pool.usableNowPercent === null) return null;
  const current = clampPercent(pool.usableNowPercent);
  if (roundPercent(current) > 0) return null;
  const nextWaveAt = pool.recovery.nextWave?.atMs ?? null;
  if (nextWaveAt !== null && nextWaveAt > nowMs) {
    const projected = projectPoolPercentAt(pool, nextWaveAt, nowMs);
    if (projected !== null && projected > current + 1) return projected;
  }
  if (pool.cycleRemainingPercent !== null && pool.cycleRemainingPercent > current + 1) {
    return clampPercent(pool.cycleRemainingPercent);
  }
  return null;
}

export interface PoolExpiringSummary {
  poolPercent: number;
  tokens: number | null;
  count: number;
  itemPoolPercent: ReadonlyMap<string, number>;
}

export function summarizePoolExpiring(
  items: readonly { key: string; poolKey?: string; name?: string; remaining: number }[],
  pool?: WeightedQuotaPoolResult | null,
): PoolExpiringSummary | null {
  if (items.length === 0) return null;
  const itemPoolPercent = new Map<string, number>();

  if (pool && pool.members.length > 0) {
    const byDedupeKey = new Map<string, WeightedQuotaMemberResult>();
    const byId = new Map<string, WeightedQuotaMemberResult>();
    const byName = new Map<string, WeightedQuotaMemberResult>();
    for (const member of pool.members) {
      byDedupeKey.set(member.dedupeKey, member);
      byId.set(member.id, member);
      if (member.name) byName.set(member.name, member);
    }
    const fallbackShare = 1 / Math.max(pool.measuredMemberCount, items.length, 1);

    let sumPercent = 0;
    let sumTokens = 0;
    let allHaveTokens = true;

    for (const item of items) {
      const rem = clampPercent(item.remaining);
      const matched =
        byDedupeKey.get(item.poolKey ?? item.key) ??
        byId.get(item.key) ??
        (item.name ? byName.get(item.name) : undefined);
      const share = matched ? matched.share : fallbackShare;
      const contrib = share * rem;
      sumPercent += contrib;
      itemPoolPercent.set(item.key, Math.round(contrib));

      if (matched && matched.fullTokens !== null) {
        sumTokens += Math.round(matched.fullTokens * (rem / 100));
      } else {
        allHaveTokens = false;
      }
    }

    const rawPercent = sumPercent > 0 ? Math.max(1, Math.round(sumPercent)) : 0;
    const cap =
      pool.cycleRemainingPercent !== null
        ? Math.max(rawPercent > 0 ? 1 : 0, pool.cycleRemainingPercent)
        : 100;
    return {
      poolPercent: Math.min(100, cap, rawPercent),
      tokens: allHaveTokens ? sumTokens : null,
      count: items.length,
      itemPoolPercent,
    };
  }

  const avg = Math.round(items.reduce((sum, item) => sum + clampPercent(item.remaining), 0) / items.length);
  for (const item of items) {
    itemPoolPercent.set(item.key, Math.round(clampPercent(item.remaining) / items.length));
  }
  return {
    poolPercent: clampPercent(avg),
    tokens: null,
    count: items.length,
    itemPoolPercent,
  };
}
