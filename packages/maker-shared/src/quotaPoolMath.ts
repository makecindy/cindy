/**
 * quotaPoolMath — Unified capacity-weighted quota aggregation & recovery forecast engine.
 *
 * Single source of truth shared across Desktop (Smart Routing, Model Selector, Task Chip,
 * Menubar / Tray) and Mobile (Model Picker, Session Menu, Widgets):
 *   1. Single-account dual-layer model (2026-12-06 owner decision):
 *      - `cycleRemainingPercent`: full-cycle remaining percentage (displayed directly while healthy).
 *      - `usableNowPercent`: equals `cycleRemainingPercent` while any short (5h) window still has
 *        remaining quota (>0%), and drops to `0` only when a paired short window is exhausted (0%)
 *        while cycle quota remains (`lockedByShortPercent = cycleRemaining`).
 *      - `lockedByShortPercent`: `max(0, cycleRemaining - usableNow)` — cycle quota held behind
 *        an exhausted (0%) 5h rate limit that unlocks automatically at the 5h reset.
 *   2. Capacity-weighted pool aggregation (2026-12-05 owner decision 2A):
 *      - Flattens and deduplicates accounts by verified identity (`dedupeKey`) before aggregating.
 *      - Weights each account by its comparable API-equivalent capacity (`fullUsd`, falling back to
 *        cache-weighted effective tokens, same-tier sibling borrowing, family ratio scaling, or
 *        static plan-tier priors via `resolveMemberCapacityWeights`).
 *      - Never mixes PAYG / API-key members into the subscription percentage denominator.
 *   3. Unified recovery forecast (`computeQuotaRecoveryForecast`):
 *      - Clusters upcoming 5h unlocks and 7d/monthly refills within 30 minutes into actionable
 *        recovery waves (`atMs`, `+deltaPercent`, `projectedPercent`, `deltaTokens`).
 *      - Derives human-friendly cadence metrics (5h cadence + staggered multi-account cycle pace).
 *
 * Pure math, zero React/Electron/Node runtime dependencies.
 */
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
/** Events within 30 minutes are merged into one user-facing recovery wave. */
export const QUOTA_RECOVERY_CLUSTER_MS = 30 * MINUTE_MS;
/** Horizon (5 hours) for surfacing the text "Next recovery" block in cards/settings when a pool is healthy. */
export const QUOTA_RECOVERY_PREVIEW_WINDOW_MS = 5 * 60 * MINUTE_MS;
/** Staggered cycle resets more than 6 hours apart count as distinct cadence waves. */
export const QUOTA_CADENCE_STAGGER_GAP_MS = 6 * 60 * MINUTE_MS;

/** Whether an upcoming reset/recovery timestamp falls within the 5-hour visual preview horizon. */
export function isImminentRecoveryWindow(atMs: number | null | undefined, nowMs: number): boolean {
  return typeof atMs === 'number' && Number.isFinite(atMs) && atMs > nowMs && atMs - nowMs <= QUOTA_RECOVERY_PREVIEW_WINDOW_MS;
}

/**
 * A rate-limit window (5h and the like) as opposed to a quota cycle: marked as a session window,
 * or at most six hours long. Every surface uses this one test.
 */
export function isShortQuotaWindow(window: { kind?: string | null; windowMinutes: number }): boolean {
  return window.kind === 'session' || (window.windowMinutes > 0 && window.windowMinutes <= SHORT_WINDOW_MAX_MINUTES);
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const clampPercent = (value: number): number => Math.max(0, Math.min(100, value));
const roundPercent = (value: number): number => Math.round(clampPercent(value));

export interface QuotaPoolWindow {
  /** Remaining percentage (0..100). */
  remainingPercent: number;
  /** Epoch ms when this window resets, or null if unknown. */
  resetsAtMs: number | null;
  /** Window duration in minutes (e.g. 300 for 5h, 10080 for 7d). */
  windowMinutes: number;
  /** Optional window role hint (`session` = 5h, `week` = 7d, `scoped` = model-scoped, `period` = monthly). */
  kind?: 'session' | 'week' | 'scoped' | 'period' | 'custom';
  /** Optional human/plugin label used to pair short & cycle windows belonging to the same model group. */
  label?: string | null;
  /** Explicit model-group key; windows in different groups never pair as short/cycle of each other. */
  groupKey?: string | null;
}

/**
 * The quota group of a window. Windows of one group pair as "5h on top of its cycle"; windows of
 * different groups never do, so `Gemini · 5h` pairs with `Gemini · weekly` and never with
 * `Claude and GPT models · weekly`.
 *
 * The models a window declares decide its group; without them, the group its label names
 * ("Group · period"). A bare label with no models ("rolling", "weekly", "5 小时") belongs to the
 * account-wide group: guessing from a word list turned every unknown or localized period into a
 * group of its own, so its 5h window was read as a standalone cycle instead of the throttle on
 * the account's weekly quota.
 */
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
): string | null {
  const buckets = usage?.codex?.buckets;
  if (buckets && model?.id) {
    const entry = matchCodexBucketEntryForModel(buckets, model.id.replace(/^chatgpt\//, ''), nowMs);
    if (entry) return codexScopedQuotaGroupKey([entry[0]]);
  }
  const windows = usage?.plugin?.windows;
  if (!windows?.length) return null;
  const selected = model ? selectPluginWindowsForModel(windows, model, nowMs, { includeExpired: false }).windows : windows;
  const groups = [...new Set(selected.map(quotaWindowGroupKey).filter(Boolean))];
  return groups.length > 0 ? JSON.stringify(['plugin', groups.sort()]) : null;
}

/** One limit of an account as the projection reads it. */
export interface QuotaLevelWindow {
  remainingPercent: number;
  resetsAtMs: number | null;
  /** Counts toward the full-cycle level; false for a 5h window sitting on top of a cycle. */
  cycle: boolean;
}

export interface ExtractedAccountQuotaState {
  /** Displayed remaining % (0..100): cycle while healthy, 0% when a paired short window is exhausted (<=0%). */
  usableNowPercent: number;
  /** Full-cycle remaining % (0..100), ignoring temporary 5h exhaustion. */
  cycleRemainingPercent: number;
  /** Cycle quota % currently locked behind an exhausted 5h window (`cycle - usableNow`). */
  lockedByShortPercent: number;
  /** Primary cycle window (7d/monthly, or tightest when no long window exists). */
  mainWindow: QuotaPoolWindow | null;
  /** Short rate-limit window (<=6h), when present alongside a longer cycle window. */
  shortWindow: QuotaPoolWindow | null;
  /** Every live limit of the account, so a second cycle window keeps capping a projected level. */
  levelWindows: QuotaLevelWindow[];
  canReadCapacityAmounts: boolean;
  /** Canonical capacity key for a scoped quota group; null for the whole account. */
  quotaGroupKey: string | null;
  /** Matched primary capacity estimate for this account (and model pool, if applicable). */
  primaryEstimate: SubscriptionCapacityEstimate | null;
  /** Matched 5h capacity estimate for this account (and model pool, if applicable). */
  shortEstimate: SubscriptionCapacityEstimate | null;
}

export interface QuotaPoolMemberInput {
  id: string;
  /** Verified account/workspace identity key for cross-device / cross-route deduplication. */
  dedupeKey?: string | null;
  name: string;
  /** Normalized provider family (`claude`, `codex`, `plugin:agy`, `grok`, `zhipu`, `kimi`, ...). */
  family?: string | null;
  /** Plan tier label (`Max 20x`, `Pro`, `Plus`, `Ultra`, ...). */
  plan?: string | null;
  /** Account usage snapshot (Claude / Codex / Plugin), when available. */
  usage?: BalanceAccountUsage | null;
  /** Pre-extracted live quota windows (alternative to `usage`, e.g. Menubar or Share windows). */
  windows?: readonly QuotaPoolWindow[] | null;
  /** Bare remaining percentage fallback when neither `usage` nor `windows` is available. */
  remainingPercent?: number | null;
  /** Optional reset timestamp (epoch ms) paired with `remainingPercent` fallback. */
  resetsAtMs?: number | null;
  /** Optional window duration (minutes) paired with `remainingPercent` fallback. */
  windowMinutes?: number | null;
  /** Local or synced capacity estimates for this account. */
  capacity?: readonly SubscriptionCapacityEstimate[] | null;
  /**
   * With `windows`: the quota group whose estimate this member reads. Leave empty for an account
   * that is one pool (`capacityIsOnePool`), whatever its windows are called. With `usage` it is
   * worked out from the usage itself.
   */
  capacityGroupName?: string | null;
  /** Canonical capacity identity when the caller supplies pre-extracted windows. */
  quotaGroupKey?: string | null;
  /** Model filter when evaluating a model-scoped route or model row. */
  model?: PluginQuotaModelRef | null;
  /** Paused or disabled in route -> excluded from pool totals and recovery forecast. */
  off?: boolean;
  /** Pay-as-you-go / API-key member -> excluded from subscription % denominator. */
  payAsYouGo?: boolean;
  /** Account has credits or prepaid balance that keeps it running past 0%. */
  hasCreditsBackup?: boolean;
}

export interface QuotaRecoveryWave {
  /** Epoch ms when this recovery wave begins. */
  atMs: number;
  /** `'unlock'` = 5h window unlocking cycle quota; `'refill'` = cycle window refilling; `'mixed'` = both. */
  kind: 'unlock' | 'refill' | 'mixed';
  /** Percentage points added to pool `usableNowPercent` (rounded integer, >= 1). */
  deltaPercent: number;
  /** Projected pool `usableNowPercent` immediately after this wave (0..100). */
  projectedPercent: number;
  /** Calibrated approximate tokens restored in this wave, or null when uncalibrated. */
  deltaTokens: number | null;
  /** Calibrated approximate USD restored in this wave, or null when uncalibrated. */
  deltaUsd: number | null;
  /** Number of distinct accounts contributing to this wave. */
  memberCount: number;
  /** Display names of the accounts recovering in this wave. */
  memberNames: string[];
}

export interface QuotaRecoveryCadence {
  /** Short-window refresh interval in minutes (e.g. 300 for 5h), if any member has a short window. */
  shortIntervalMinutes: number | null;
  /** Calibrated short-window token capacity across members with 5h windows, if known. */
  shortTypicalTokens: number | null;
  /** Dominant main cycle window length in minutes (e.g. 10080 for 7d). */
  mainWindowMinutes: number | null;
  /** Distinct staggered reset waves (>6h apart) per main cycle across the pool. */
  staggeredWavesPerCycle: number;
  /** Average interval (ms) between main-cycle recovery waves (`mainCycleMs / staggeredWavesPerCycle`). */
  averageWaveIntervalMs: number | null;
  /** Average % of pool capacity restored per staggered cycle wave. */
  typicalWavePercent: number | null;
  /** Total calibrated tokens per full main cycle across the pool (null unless all members calibrated). */
  cycleTotalTokens: number | null;
  /** Active measured subscription account count. */
  memberCount: number;
}

export interface QuotaRecoveryForecast {
  /** Chronological upcoming recovery waves (clustered within 30 minutes). */
  waves: QuotaRecoveryWave[];
  /** Earliest meaningful wave (`deltaPercent >= 1`), or null if nothing to recover. */
  nextWave: QuotaRecoveryWave | null;
  /** Periodic replenishment cadence summary ("每隔多久能恢复多少"). */
  cadence: QuotaRecoveryCadence;
}

export interface WeightedQuotaMemberResult {
  id: string;
  /** Deduplication identity key (`accountKey` when verified, else `id`), used to match expiring items cleanly. */
  dedupeKey: string;
  name: string;
  usableNowPercent: number;
  cycleRemainingPercent: number;
  lockedByShortPercent: number;
  /** Capacity share of this member inside the pool (0..100 integer). */
  sharePercent: number;
  /** Exact normalized capacity share (0..1). */
  share: number;
  weightSource: CapacityWeightSource;
  fullUsd: number | null;
  fullTokens: number | null;
  remainingTokens: number | null;
  usableTokens: number | null;
  mainWindow: QuotaPoolWindow | null;
  shortWindow: QuotaPoolWindow | null;
  /** Every live limit of the account; absent on hand-built members, which fall back to main + short. */
  levelWindows?: readonly QuotaLevelWindow[];
}

export type PoolCalibrationCoverage = 'full' | 'partial' | 'none';

export interface WeightedQuotaPoolResult {
  /** Primary unified percentage (0..100): capacity-weighted cycle quota while runnable, 0% when all members are 5h-blocked. */
  usableNowPercent: number | null;
  /** Upper dual-layer percentage (0..100): capacity-weighted full-cycle remaining quota. */
  cycleRemainingPercent: number | null;
  /** Percentage points currently held behind 5h windows (`cycle - usableNow`). Non-zero only when `shortThrottled` is true. */
  lockedByShortPercent: number;
  /**
   * True when every active account in this pool (single- or multi-account) is genuinely blocked
   * at 0% by an exhausted short (<=6h) window while cycle quota remains (`> 0%`).
   */
  shortThrottled: boolean;
  /** True when member weights are non-uniform (calibrated or plan-tier prior). */
  hasWeightedCapacity: boolean;
  /** How much of the active pool weight is backed by real/sibling calibration. */
  calibrationCoverage: PoolCalibrationCoverage;
  /** Count of active measured subscription accounts (after deduplication). */
  measuredMemberCount: number;
  /** Count of calibrated/tier-calibrated active members. */
  calibratedMemberCount: number;
  /** Total full-cycle USD when `calibrationCoverage === 'full'`, else null. */
  totalFullUsd: number | null;
  /** Total cycle-remaining USD when `calibrationCoverage === 'full'`, else null. */
  totalRemainingUsd: number | null;
  /** Total full-cycle tokens when `calibrationCoverage === 'full'`, else null. */
  totalFullTokens: number | null;
  /** Total cycle-remaining tokens when `calibrationCoverage === 'full'`, else null. */
  totalRemainingTokens: number | null;
  /** Total immediately-usable tokens when `calibrationCoverage === 'full'`, else null. */
  totalUsableTokens: number | null;
  /** True if any enabled member is PAYG or backed by credits/prepaid balance. */
  hasBackup: boolean;
  /** Per-member breakdown with capacity shares. */
  members: WeightedQuotaMemberResult[];
  /** Unified upcoming recovery waves and periodic cadence. */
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
): { windows: QuotaPoolWindow[]; pluginGroupName: string | null; capacityPerGroup: boolean; quotaGroupKey?: string | null; canReadCapacityAmounts?: boolean } {
  const reported = usage.plugin?.windows;
  if (reported?.length) {
    const isLive = (w: PluginQuotaWindow): boolean =>
      finite(w.remainingPercent) && (w.resetsAt === undefined || w.resetsAt > nowMs);
    const selected = model
      ? selectPluginWindowsForModel(reported, model, nowMs, { strictModelMatch: false, includeExpired: false })
      : { windows: reported, groupName: null };
    // Read over every live window of the account, as the estimator does, not only the selected ones.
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
          // The windows picked for one model all limit that model: one group.
          groupKey: model || accountScopeKnown ? '' : quotaWindowGroupKey(w),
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

/**
 * The estimates behind one reading. With a group name, that group's own (`pool:<group>`), never
 * another group's; without one, the account's. Callers pass no group name for an account that is
 * one pool (`capacityIsOnePool`).
 */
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

/**
 * Decomposes one account's live windows into unified dual-layer state:
 * `usableNowPercent` (cycle while healthy, 0% only when a paired short window is exhausted at <=0%)
 * and `cycleRemainingPercent` (long cycle).
 */
export function extractAccountQuotaState(
  input: Pick<QuotaPoolMemberInput, 'usage' | 'windows' | 'remainingPercent' | 'resetsAtMs' | 'windowMinutes' | 'capacity' | 'capacityGroupName' | 'quotaGroupKey' | 'model'>,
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
    const extracted = extractWindowsFromUsage(input.usage, nowMs, input.model);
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

  const tightest = (list: readonly QuotaPoolWindow[]): QuotaPoolWindow | null =>
    list.reduce<QuotaPoolWindow | null>(
      (best, win) => (!best || win.remainingPercent < best.remainingPercent ? win : best),
      null,
    );

  // Pair short (<=6h) and long cycle windows strictly within the same quota group so an
  // unrelated model group's standalone short window (e.g. Claude 60m alongside Gemini weekly)
  // is treated as its own primary cycle rather than a 5h throttle on the other group.
  const groups = new Map<string, QuotaPoolWindow[]>();
  for (const w of rawWindows) {
    const key = w.groupKey !== undefined && w.groupKey !== null ? w.groupKey : quotaWindowGroupKey(w);
    const list = groups.get(key) ?? [];
    list.push(w);
    groups.set(key, list);
  }

  let mainWindow: QuotaPoolWindow | null = null;
  let shortWindow: QuotaPoolWindow | null = null;
  let cycleRemainingPercent = 100;
  let usableNowPercent = 100;
  const levelWindows: QuotaLevelWindow[] = [];

  for (const groupWindows of groups.values()) {
    const gLong = groupWindows.filter((w) => !isShort(w));
    const gShort = groupWindows.filter((w) => isShort(w));
    const gMain = tightest(gLong.length > 0 ? gLong : groupWindows);
    if (!gMain) continue;
    for (const w of groupWindows) {
      levelWindows.push({
        remainingPercent: clampPercent(w.remainingPercent),
        resetsAtMs: w.resetsAtMs,
        cycle: gLong.length === 0 || !isShort(w),
      });
    }
    const gShortPaired = gLong.length > 0 ? tightest(gShort) : null;
    const gCycle = clampPercent(gMain.remainingPercent);
    const gShortBlocked = gShortPaired !== null
      && gShortPaired.remainingPercent <= 0
      && roundPercent(gCycle) > 0;
    const gUsable = gShortBlocked ? 0 : gCycle;

    if (!mainWindow || gCycle < cycleRemainingPercent) {
      mainWindow = gMain;
      cycleRemainingPercent = gCycle;
    }
    if (
      gUsable < usableNowPercent
      || (gUsable === usableNowPercent && gShortBlocked && (!shortWindow || shortWindow.remainingPercent > 0))
      || (gUsable === usableNowPercent && gShortPaired && !shortWindow)
    ) {
      usableNowPercent = gUsable;
      shortWindow = gShortPaired;
    }
  }
  if (!mainWindow) return null;

  usableNowPercent = Math.min(cycleRemainingPercent, usableNowPercent);
  const lockedByShortPercent = Math.max(0, cycleRemainingPercent - usableNowPercent);
  // An account estimated per group and read as a whole: the group whose cycle governs the reading,
  // not whichever group happens to be calibrated first.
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
    canReadCapacityAmounts: (capacityAmountsAllowed ?? (groups.size === 1))
      && rawWindows.every((window) => window.kind !== 'scoped')
      && hasUniqueCapacityWindows,
    quotaGroupKey,
    primaryEstimate,
    shortEstimate: !shortWindow || shortEstimate?.windowMinutes === shortWindow.windowMinutes ? shortEstimate : null,
  };
}

/** The part of a member the projection reads. */
type LevelMember = Pick<
  WeightedQuotaMemberResult,
  'usableNowPercent' | 'cycleRemainingPercent' | 'mainWindow' | 'shortWindow' | 'levelWindows'
>;
type ProjectableMember = LevelMember & { share: number };

interface MemberLevel {
  /** Full-cycle remaining % at that moment. */
  cycle: number;
  /** Immediately usable % at that moment. */
  usable: number;
}

const resetsWithin = (window: { resetsAtMs: number | null } | null, nowMs: number, cutoffMs: number): boolean =>
  window !== null && window.resetsAtMs !== null && window.resetsAtMs > nowMs && window.resetsAtMs <= cutoffMs;

/** A member's limits; hand-built members carry only their main and short windows. */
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

/**
 * The levels of one account right after `atMs`: every window that resets by then (plus the
 * 30-minute cluster) is full again, and every other window keeps capping at what it has left. So
 * a cycle reset does not clear the 5h window, and a weekly reset does not lift a monthly limit.
 */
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

/** The percentage a pool displays for the given member levels (throttle rule of `computeWeightedQuotaPool`). */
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

/**
 * The percentage the pool displays right after `atMs`, counted up from `usableNowPercent`. Both
 * ends of the difference use the same display rounding, and a pool whose windows have all reset
 * lands on exactly 100.
 */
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

/**
 * Computes chronological upcoming recovery waves (30-min clustered) and periodic cadence
 * ("下一阶段会恢复多少、每隔多久能恢复多少") for a weighted pool (or single account).
 */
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
  // Every upcoming reset is a moment the displayed level may change.
  const resets: Array<{ atMs: number; kind: 'unlock' | 'refill'; index: number }> = [];
  members.forEach((member, index) => {
    for (const window of levelWindowsOf(member)) {
      if (window.resetsAtMs !== null && window.resetsAtMs > nowMs) {
        resets.push({ atMs: window.resetsAtMs, kind: window.cycle ? 'refill' : 'unlock', index });
      }
    }
  });
  resets.sort((a, b) => a.atMs - b.atMs);

  // Cluster resets within QUOTA_RECOVERY_CLUSTER_MS (30 min) of the first one.
  const clusters: Array<typeof resets> = [];
  for (const reset of resets) {
    const last = clusters[clusters.length - 1];
    if (last && reset.atMs - last[0]!.atMs <= QUOTA_RECOVERY_CLUSTER_MS) {
      last.push(reset);
    } else {
      clusters.push([reset]);
    }
  }

  // A wave is the difference between two projections of the same pool (`projectedPoolPercent`,
  // which `projectPoolPercentAt` also returns), so the rows, the hatched level drawn next to the
  // countdown and the final 100% cannot disagree. A 5h unlock therefore only counts where it
  // changes what the pool displays: not in a multi-account pool that still has a runnable account.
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

  // Cadence summary ("每隔多久能恢复多少").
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
    // Dominant main cycle length (weighted by capacity share).
    const byMinutes = new Map<number, number>();
    for (const m of longMembers) {
      const mins = m.mainWindow!.windowMinutes;
      byMinutes.set(mins, (byMinutes.get(mins) ?? 0) + m.share);
    }
    mainWindowMinutes = [...byMinutes.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  } else if (members.length > 0 && members[0]!.mainWindow) {
    mainWindowMinutes = members[0]!.mainWindow.windowMinutes;
  }

  // Count distinct staggered reset waves (>6h apart) among main-cycle members.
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

/**
 * Evaluates a pool, merged provider (`auto:*`), or custom smart route into one unified,
 * capacity-weighted quota view with dual-layer (usable vs cycle) percentages and recovery forecast.
 */
export function computeWeightedQuotaPool(
  rawMembers: readonly QuotaPoolMemberInput[],
  nowMs: number,
): WeightedQuotaPoolResult {
  const hasBackup = rawMembers.some((m) => !m.off && (m.payAsYouGo || m.hasCreditsBackup));

  // Deduplicate active subscription members by verified dedupeKey (first active occurrence wins,
  // or prefer the one with richer calibration/windows).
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

  // Normalize integer sharePercent so multi-member shares sum cleanly to 100%.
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

/**
 * Projects the pool's displayed usable remaining percentage (0..100) immediately after `atMs`,
 * applying the same capacity shares and multi-account `shortThrottled` rule as `computeWeightedQuotaPool`.
 *
 * Any member window resetting at or before `atMs + QUOTA_RECOVERY_CLUSTER_MS` is full again
 * (`memberLevelAtCutoff`), so a tube or bar paired with countdown `atMs` always shows:
 *   - solid fill = immediately usable right now (`usableNowPercent`)
 *   - upper dashed/hatched recovery layer = projected usable level right after `atMs`
 * and that level equals `projectedPercent` of the recovery wave starting at `atMs`.
 */
export function projectPoolPercentAt(
  pool: Pick<WeightedQuotaPoolResult, 'usableNowPercent' | 'members'>,
  atMs: number,
  nowMs: number,
): number | null {
  if (pool.usableNowPercent === null || pool.members.length === 0) return null;
  if (!Number.isFinite(atMs) || atMs <= nowMs) return pool.usableNowPercent;
  return Math.max(pool.usableNowPercent, projectedPoolPercent(pool.members, pool.usableNowPercent, atMs, nowMs));
}

/**
 * Whether a card or settings summary should surface the "Next recovery" block.
 * Shown on demand only — when the pool is 5h-throttled, running low (≤30%), or has a recovery
 * wave arriving within the 5-hour horizon — so healthy pools with distant resets stay uncluttered.
 */
export function shouldShowRecoveryPreview(
  pool: Pick<WeightedQuotaPoolResult, 'shortThrottled' | 'usableNowPercent' | 'recovery'> | null | undefined,
  nowMs: number,
): boolean {
  if (!pool || pool.recovery.waves.length === 0) return false;
  if (pool.shortThrottled) return true;
  if (pool.usableNowPercent !== null && pool.usableNowPercent <= 30) return true;
  return isImminentRecoveryWindow(pool.recovery.nextWave?.atMs, nowMs);
}

/**
 * Returns the upper recovery waterline percentage (0..100) for a single member bar or segment.
 * Shown only when the member is truly blocked by a short (5h) window at 0% while cycle quota
 * remains: projects the usable level after all exhausted short windows reset, or falls back to the
 * cycle level when no exhausted short window has a reset time. Healthy members and non-throttled cycle
 * resets return null (no dashed waterline).
 */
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

/**
 * Returns the upper recovery waterline percentage (0..100) for a pool-level bar.
 * Shown only when the pool is truly blocked by short (5h) rate limits (`shortThrottled` at 0%
 * while cycle quota remains), matching Mac Menubar `TubeView` and `projectPoolPercentAt`.
 */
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
  /** Total expiring quota as a % of full pool capacity (`Σ share_i * remaining_i`), 0..100. */
  poolPercent: number;
  /** Calibrated approximate tokens about to expire unused across expiring items, or null if incomplete. */
  tokens: number | null;
  /** Distinct expiring item count. */
  count: number;
  /** Per-item contribution to pool total (`item.key` -> rounded % of full pool). */
  itemPoolPercent: ReadonlyMap<string, number>;
}

/**
 * Converts per-account expiring-unused quotas into the unified full-pool percentage scale
 * (`Σ share_i * remaining_i`, matching `usableNowPercent` and recovery `deltaPercent`).
 *
 * When a `WeightedQuotaPoolResult` is provided, each expiring account is weighted by its
 * real capacity share so a tiny Pro account expiring at 80% reads as e.g. 4% of the pool
 * rather than overshadowing a Max 20x account expiring at 50% (48% of the pool), and multiple
 * expiring accounts add up instead of averaging flat. Falls back to unweighted average only
 * when no pool breakdown is available.
 */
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
