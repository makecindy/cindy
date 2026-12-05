/**
 * quotaPoolMath — Unified capacity-weighted quota aggregation & recovery forecast engine.
 *
 * Single source of truth shared across Desktop (Smart Routing, Model Selector, Task Chip,
 * Menubar / Tray) and Mobile (Model Picker, Session Menu, Widgets):
 *   1. Single-account dual-layer model (2026-12-05 owner decision 1A):
 *      - `usableNowPercent`: immediately usable percentage constrained by short (5h) AND cycle
 *        (7d/monthly/scoped) windows (`min(cycleRemaining, shortRemaining)`).
 *      - `cycleRemainingPercent`: full-cycle remaining percentage (upper translucent bar layer).
 *      - `lockedByShortPercent`: `max(0, cycleRemaining - usableNow)` — cycle quota temporarily
 *        held behind a 5h rate limit that unlocks automatically at the 5h reset.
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
import { matchCodexBucketForModel } from './codexUsageBuckets.js';
import {
  effectivePluginWindowMinutes,
  selectPluginWindowsForModel,
  type PluginQuotaModelRef,
  type PluginQuotaWindow,
} from './pluginEngineQuota.js';
import {
  CAPACITY_FIVE_HOUR_POOL_KEY,
  capacityGroupPoolKey,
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
/** Only show the tube/bar recovery waterline when the next recovery arrives within 5 hours (owner decision 2026-12-05). */
export const QUOTA_RECOVERY_PREVIEW_WINDOW_MS = 5 * 60 * MINUTE_MS;
/** Staggered cycle resets more than 6 hours apart count as distinct cadence waves. */
export const QUOTA_CADENCE_STAGGER_GAP_MS = 6 * 60 * MINUTE_MS;

/** Whether an upcoming reset/recovery timestamp falls within the 5-hour visual preview horizon. */
export function isImminentRecoveryWindow(atMs: number | null | undefined, nowMs: number): boolean {
  return typeof atMs === 'number' && Number.isFinite(atMs) && atMs > nowMs && atMs - nowMs <= QUOTA_RECOVERY_PREVIEW_WINDOW_MS;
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
 * Derives a stable model-group key from a plugin/share window label so that e.g.
 * `Gemini Models · 5h` pairs with `Gemini Models · weekly` while never pairing
 * `Gemini Models · 5h` with `Claude and GPT models · weekly`.
 */
function deriveWindowGroupKey(label: string | null | undefined): string {
  const raw = label?.trim();
  if (!raw) return '';
  const sep = raw.split(/\s*[·|]\s*/);
  if (sep.length >= 2) {
    return sep[0]!.trim().toLowerCase();
  }
  const lower = raw.toLowerCase();
  if (/^(5h|5-?hour|weekly|week|7d|monthly|month|30d|daily|day|session|limit_)/.test(lower)) {
    return '';
  }
  return lower;
}

export interface ExtractedAccountQuotaState {
  /** Immediately usable remaining % (0..100), constrained by both 5h and cycle windows. */
  usableNowPercent: number;
  /** Full-cycle remaining % (0..100), ignoring temporary 5h throttle. */
  cycleRemainingPercent: number;
  /** Cycle quota % currently locked behind the 5h window (`cycle - usableNow`). */
  lockedByShortPercent: number;
  /** Primary cycle window (7d/monthly, or tightest when no long window exists). */
  mainWindow: QuotaPoolWindow | null;
  /** Short rate-limit window (<=6h), when present alongside a longer cycle window. */
  shortWindow: QuotaPoolWindow | null;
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
}

export type PoolCalibrationCoverage = 'full' | 'partial' | 'none';

export interface WeightedQuotaPoolResult {
  /** Primary unified percentage (0..100): capacity-weighted immediately usable quota (Decision 1A). */
  usableNowPercent: number | null;
  /** Upper dual-layer percentage (0..100): capacity-weighted full-cycle remaining quota. */
  cycleRemainingPercent: number | null;
  /** Percentage points currently held behind 5h windows (`cycle - usableNow`). Non-zero only when `shortThrottled` is true. */
  lockedByShortPercent: number;
  /**
   * True when this pool is genuinely constrained by 5h rate-limits:
   * - Single-account pool (`measuredMemberCount === 1`): its 5h window is tighter than its cycle window.
   * - Multi-account pool (`measuredMemberCount >= 2`): EVERY active account is currently at 0% usable
   *   while at least one account still has cycle quota locked behind 5h (no runnable account left to route to).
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

function extractWindowsFromUsage(
  usage: BalanceAccountUsage,
  nowMs: number,
  model?: PluginQuotaModelRef | null,
): { windows: QuotaPoolWindow[]; pluginGroupName: string | null } {
  const reported = usage.plugin?.windows;
  if (reported?.length) {
    const selected = model
      ? selectPluginWindowsForModel(reported, model, nowMs, { strictModelMatch: false, includeExpired: false })
      : { windows: reported, groupName: null };
    const live = selected.windows
      .filter((w) => finite(w.remainingPercent) && (w.resetsAt === undefined || w.resetsAt > nowMs))
      .map((w): QuotaPoolWindow => {
        const mins = effectivePluginWindowMinutes(w) ?? WEEK_MINUTES;
        return {
          remainingPercent: clampPercent(w.remainingPercent),
          resetsAtMs: finite(w.resetsAt) && w.resetsAt > 0 ? w.resetsAt : null,
          windowMinutes: mins,
          kind: mins <= SHORT_WINDOW_MAX_MINUTES ? 'session' : mins >= 6 * 1440 && mins <= 8 * 1440 ? 'week' : 'custom',
          label: w.label,
          groupKey: deriveWindowGroupKey(w.label),
        };
      });
    return { windows: live, pluginGroupName: selected.groupName ?? null };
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
    return { windows: out, pluginGroupName: null };
  }

  if (usage.codex) {
    const codexModelId = model?.id ? model.id.replace(/^chatgpt\//, '') : undefined;
    const bucket = matchCodexBucketForModel(usage.codex.buckets, codexModelId, nowMs);
    const out: QuotaPoolWindow[] = [];
    for (const slot of [bucket?.primary, bucket?.secondary]) {
      if (!slot || !finite(slot.usedPercent)) continue;
      const resetsAtMs = finite(slot.resetsAt) && slot.resetsAt > 0 ? slot.resetsAt * 1000 : null;
      if (resetsAtMs !== null && resetsAtMs <= nowMs) continue;
      const mins = finite(slot.windowMinutes) && slot.windowMinutes > 0 ? slot.windowMinutes : WEEK_MINUTES;
      out.push({
        remainingPercent: clampPercent(100 - slot.usedPercent),
        resetsAtMs,
        windowMinutes: mins,
        kind: mins <= SHORT_WINDOW_MAX_MINUTES ? 'session' : mins >= 6 * 1440 ? 'week' : 'custom',
      });
    }
    return { windows: out, pluginGroupName: null };
  }

  return { windows: [], pluginGroupName: null };
}

function selectAccountCapacityPair(
  estimates: readonly SubscriptionCapacityEstimate[] | null | undefined,
  pluginGroupName: string | null,
): { primaryEstimate: SubscriptionCapacityEstimate | null; shortEstimate: SubscriptionCapacityEstimate | null } {
  if (!estimates?.length) return { primaryEstimate: null, shortEstimate: null };

  if (pluginGroupName) {
    const groupKey = capacityGroupPoolKey(pluginGroupName);
    const groupShortKey = capacityShortPoolKey(groupKey);
    const primary = estimates.find((e) => e.poolKey === groupKey) ?? null;
    const shortEst = estimates.find((e) => e.poolKey === groupShortKey) ?? null;
    if (primary || shortEst) return { primaryEstimate: primary, shortEstimate: shortEst };
  }

  const primaries = primaryCapacityEstimates(estimates);
  const primaryEstimate =
    primaries.find((e) => e.status === 'ready') ??
    primaries.find((e) => e.poolKey === 'weekly') ??
    primaries[0] ??
    null;
  const targetShortKey = primaryEstimate ? capacityShortPoolKey(primaryEstimate.poolKey) : CAPACITY_FIVE_HOUR_POOL_KEY;
  const shortEstimate =
    estimates.find((e) => e.poolKey === targetShortKey && isShortCapacityPoolKey(e.poolKey)) ??
    estimates.find((e) => isShortCapacityPoolKey(e.poolKey)) ??
    null;
  return { primaryEstimate, shortEstimate };
}

/**
 * Decomposes one account's live windows into unified dual-layer state:
 * `usableNowPercent` (constrained by 5h + cycle) and `cycleRemainingPercent` (long cycle).
 */
export function extractAccountQuotaState(
  input: Pick<QuotaPoolMemberInput, 'usage' | 'windows' | 'remainingPercent' | 'resetsAtMs' | 'windowMinutes' | 'capacity' | 'model'>,
  nowMs: number,
): ExtractedAccountQuotaState | null {
  let rawWindows: QuotaPoolWindow[] = [];
  let pluginGroupName: string | null = null;

  if (input.windows && input.windows.length > 0) {
    rawWindows = input.windows.filter(
      (w) => finite(w.remainingPercent) && (w.resetsAtMs === null || w.resetsAtMs > nowMs),
    );
  } else if (input.usage) {
    const extracted = extractWindowsFromUsage(input.usage, nowMs, input.model);
    rawWindows = extracted.windows;
    pluginGroupName = extracted.pluginGroupName;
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

  const isShort = (w: QuotaPoolWindow): boolean =>
    w.kind === 'session' || (w.windowMinutes > 0 && w.windowMinutes <= SHORT_WINDOW_MAX_MINUTES);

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
    const key = w.groupKey !== undefined && w.groupKey !== null ? w.groupKey : deriveWindowGroupKey(w.label);
    const list = groups.get(key) ?? [];
    list.push(w);
    groups.set(key, list);
  }

  let mainWindow: QuotaPoolWindow | null = null;
  let shortWindow: QuotaPoolWindow | null = null;
  let cycleRemainingPercent = 100;
  let usableNowPercent = 100;

  for (const groupWindows of groups.values()) {
    const gLong = groupWindows.filter((w) => !isShort(w));
    const gShort = groupWindows.filter((w) => isShort(w));
    const gMain = tightest(gLong.length > 0 ? gLong : groupWindows);
    if (!gMain) continue;
    const gShortPaired = gLong.length > 0 ? tightest(gShort) : null;
    const gCycle = clampPercent(gMain.remainingPercent);
    const gUsable = gShortPaired
      ? Math.min(gCycle, clampPercent(gShortPaired.remainingPercent))
      : gCycle;

    if (!mainWindow || gCycle < cycleRemainingPercent) {
      mainWindow = gMain;
      cycleRemainingPercent = gCycle;
    }
    if (gUsable < usableNowPercent || (gUsable === usableNowPercent && gShortPaired && !shortWindow)) {
      usableNowPercent = gUsable;
      shortWindow = gShortPaired;
    }
  }
  if (!mainWindow) return null;

  usableNowPercent = Math.min(cycleRemainingPercent, usableNowPercent);
  const lockedByShortPercent = Math.max(0, cycleRemainingPercent - usableNowPercent);
  const { primaryEstimate, shortEstimate } = selectAccountCapacityPair(input.capacity, pluginGroupName);

  return {
    usableNowPercent,
    cycleRemainingPercent,
    lockedByShortPercent,
    mainWindow,
    shortWindow,
    primaryEstimate,
    shortEstimate,
  };
}

interface RawRecoveryEvent {
  atMs: number;
  kind: 'unlock' | 'refill';
  deltaPercent: number;
  deltaTokens: number | null;
  deltaUsd: number | null;
  memberId: string;
  memberName: string;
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
  }[],
  currentUsablePercent: number,
  nowMs: number,
  allMembersCalibrated: boolean,
  includeShortUnlocks = true,
): QuotaRecoveryForecast {
  const events: RawRecoveryEvent[] = [];

  for (const m of members) {
    // 1. Short-window (5h) unlock: restores the cycle quota currently locked behind 5h throttle.
    //    Only emitted when the pool itself is short-throttled so multi-account pools with healthy
    //    runnable siblings stay on cycle totals without double-counting or alarming on single-account cooldowns.
    if (
      includeShortUnlocks &&
      m.shortWindow &&
      m.shortWindow.resetsAtMs !== null &&
      m.shortWindow.resetsAtMs > nowMs &&
      m.lockedByShortPercent >= 0.5
    ) {
      const deltaPercent = m.share * m.lockedByShortPercent;
      const shortUsedFrac = clampPercent(100 - m.shortWindow.remainingPercent) / 100;
      const lockedFrac = m.lockedByShortPercent / 100;
      const deltaTokens =
        m.shortFullTokens !== null
          ? Math.round(
              Math.min(
                m.shortFullTokens * shortUsedFrac,
                m.fullTokens !== null ? m.fullTokens * (m.cycleRemainingPercent / 100) : m.shortFullTokens,
              ),
            )
          : m.fullTokens !== null
            ? Math.round(m.fullTokens * lockedFrac)
            : null;
      const deltaUsd =
        m.shortFullUsd !== null
          ? Math.min(
              m.shortFullUsd * shortUsedFrac,
              m.fullUsd !== null ? m.fullUsd * (m.cycleRemainingPercent / 100) : m.shortFullUsd,
            )
          : m.fullUsd !== null
            ? m.fullUsd * lockedFrac
            : null;
      events.push({
        atMs: m.shortWindow.resetsAtMs,
        kind: 'unlock',
        deltaPercent,
        deltaTokens,
        deltaUsd,
        memberId: m.id,
        memberName: m.name,
      });
    }

    // 2. Main-window (7d / monthly) refill: restores used cycle quota back to 100%.
    if (
      m.mainWindow &&
      m.mainWindow.resetsAtMs !== null &&
      m.mainWindow.resetsAtMs > nowMs &&
      m.cycleRemainingPercent < 99.5
    ) {
      const usedCycle = 100 - m.cycleRemainingPercent;
      // If 5h window was already reset before or alongside main reset, main reset contributes usedCycle;
      // if no separate 5h reset happened before main reset (e.g. only 5h window exists), mainWindow IS the only reset.
      const deltaPercent = m.share * usedCycle;
      const usedFrac = usedCycle / 100;
      const deltaTokens = m.fullTokens !== null ? Math.round(m.fullTokens * usedFrac) : null;
      const deltaUsd = m.fullUsd !== null ? m.fullUsd * usedFrac : null;
      events.push({
        atMs: m.mainWindow.resetsAtMs,
        kind: 'refill',
        deltaPercent,
        deltaTokens,
        deltaUsd,
        memberId: m.id,
        memberName: m.name,
      });
    }
  }

  events.sort((a, b) => a.atMs - b.atMs);

  // Cluster events within QUOTA_RECOVERY_CLUSTER_MS (30 min).
  const clusters: RawRecoveryEvent[][] = [];
  for (const ev of events) {
    const last = clusters[clusters.length - 1];
    if (last && ev.atMs - last[0]!.atMs <= QUOTA_RECOVERY_CLUSTER_MS) {
      last.push(ev);
    } else {
      clusters.push([ev]);
    }
  }

  let running = clampPercent(currentUsablePercent);
  const waves: QuotaRecoveryWave[] = [];
  for (const cluster of clusters) {
    const rawDelta = cluster.reduce((sum, ev) => sum + ev.deltaPercent, 0);
    const deltaPercent = Math.min(Math.max(0, Math.round(100 - running)), Math.round(rawDelta));
    if (deltaPercent < 1) continue;
    running = Math.min(100, running + deltaPercent);

    const hasUnlock = cluster.some((ev) => ev.kind === 'unlock');
    const hasRefill = cluster.some((ev) => ev.kind === 'refill');
    const kind: QuotaRecoveryWave['kind'] =
      hasUnlock && hasRefill ? 'mixed' : hasUnlock ? 'unlock' : 'refill';

    const allHaveTokens = cluster.every((ev) => ev.deltaTokens !== null);
    const allHaveUsd = cluster.every((ev) => ev.deltaUsd !== null);
    const deltaTokens = allHaveTokens
      ? cluster.reduce((sum, ev) => sum + (ev.deltaTokens ?? 0), 0)
      : null;
    const deltaUsd = allHaveUsd
      ? cluster.reduce((sum, ev) => sum + (ev.deltaUsd ?? 0), 0)
      : null;

    const seenNames = new Set<string>();
    const memberNames: string[] = [];
    for (const ev of cluster) {
      if (ev.memberName && !seenNames.has(ev.memberName)) {
        seenNames.add(ev.memberName);
        memberNames.push(ev.memberName);
      }
    }

    waves.push({
      atMs: cluster[0]!.atMs,
      kind,
      deltaPercent,
      projectedPercent: Math.round(running),
      deltaTokens,
      deltaUsd,
      memberCount: new Set(cluster.map((ev) => ev.memberId)).size,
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
      family: input.family,
      plan: input.plan,
      estimate: state.primaryEstimate,
      shortEstimate: state.shortEstimate,
    })),
  );

  let usableWeighted = 0;
  let cycleWeighted = 0;
  let calibratedWeight = 0;
  let calibratedMemberCount = 0;
  const distinctWeights = new Set<number>();

  const memberDetails = deduped.map(({ input, state }, index) => {
    const resolved = resolvedWeights[index]!;
    usableWeighted += resolved.share * state.usableNowPercent;
    cycleWeighted += resolved.share * state.cycleRemainingPercent;
    distinctWeights.add(Number(resolved.weight.toFixed(2)));

    const isCalibrated =
      resolved.source === 'calibrated' ||
      resolved.source === 'tier-calibrated' ||
      resolved.source === 'tier-scaled';
    if (isCalibrated) {
      calibratedWeight += resolved.share;
      calibratedMemberCount += 1;
    }

    const fullTokens = resolved.fullTokens;
    const remainingTokens =
      fullTokens !== null ? Math.round(fullTokens * (state.cycleRemainingPercent / 100)) : null;
    const usableTokens =
      fullTokens !== null ? Math.round(fullTokens * (state.usableNowPercent / 100)) : null;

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
      fullUsd: resolved.fullUsd,
      fullTokens,
      remainingTokens,
      usableTokens,
      shortFullTokens: resolved.shortFullTokens,
      shortFullUsd: resolved.shortFullUsd,
      mainWindow: state.mainWindow,
      shortWindow: state.shortWindow,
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

  // Multi-account pools only enter 5h-throttled dual-layer mode when NO active account can run
  // right now (every account is at 0% usable while cycle quota remains behind 5h). Single-account
  // pools have no sibling to route to, so any 5h < cycle constraint shows dual-layer immediately.
  const anyRunnable = memberDetails.some((m) => m.usableNowPercent > 0);
  const anyLockedByShort = memberDetails.some((m) => m.lockedByShortPercent > 0);
  const shortThrottled =
    memberDetails.length === 1
      ? anyLockedByShort
      : !anyRunnable && anyLockedByShort;

  const cycleRemainingPercent = roundPercent(cycleWeighted);
  const usableNowPercent = shortThrottled
    ? Math.min(cycleRemainingPercent, roundPercent(usableWeighted))
    : cycleRemainingPercent;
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
    ? memberDetails.reduce((sum, m) => sum + (m.fullUsd ?? 0) * (m.cycleRemainingPercent / 100), 0)
    : null;
  const totalFullTokens = allHaveTokens
    ? memberDetails.reduce((sum, m) => sum + (m.fullTokens ?? 0), 0)
    : null;
  const totalRemainingTokens = allHaveTokens
    ? memberDetails.reduce((sum, m) => sum + (m.remainingTokens ?? 0), 0)
    : null;
  const totalUsableTokens = shortThrottled
    ? (allHaveTokens ? memberDetails.reduce((sum, m) => sum + (m.usableTokens ?? 0), 0) : null)
    : totalRemainingTokens;

  const recovery = computeQuotaRecoveryForecast(
    memberDetails,
    usableNowPercent,
    nowMs,
    calibrationCoverage === 'full',
    shortThrottled,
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
 * Any member window resetting at or before `atMs + QUOTA_RECOVERY_CLUSTER_MS` is treated as
 * restored to 100%, so a tube or bar paired with countdown `atMs` always shows:
 *   - solid fill = immediately usable right now (`usableNowPercent`)
 *   - upper dashed/hatched recovery layer = projected usable level right after `atMs`
 */
export function projectPoolPercentAt(
  pool: Pick<WeightedQuotaPoolResult, 'usableNowPercent' | 'members'>,
  atMs: number,
  nowMs: number,
): number | null {
  if (pool.usableNowPercent === null || pool.members.length === 0) return null;
  if (!Number.isFinite(atMs) || atMs <= nowMs) return pool.usableNowPercent;

  const cutoff = atMs + QUOTA_RECOVERY_CLUSTER_MS;
  let cycleWeighted = 0;
  let usableWeighted = 0;
  let anyRunnable = false;
  let anyLockedByShort = false;

  for (const m of pool.members) {
    const mainResets =
      m.mainWindow !== null &&
      m.mainWindow.resetsAtMs !== null &&
      m.mainWindow.resetsAtMs > nowMs &&
      m.mainWindow.resetsAtMs <= cutoff;
    const shortResets =
      m.shortWindow !== null &&
      m.shortWindow.resetsAtMs !== null &&
      m.shortWindow.resetsAtMs > nowMs &&
      m.shortWindow.resetsAtMs <= cutoff;

    const nextCycle = mainResets ? 100 : m.cycleRemainingPercent;
    const nextShort = m.shortWindow
      ? (shortResets || mainResets ? 100 : m.shortWindow.remainingPercent)
      : nextCycle;
    const nextUsable = Math.min(nextCycle, nextShort);

    cycleWeighted += m.share * nextCycle;
    usableWeighted += m.share * nextUsable;
    if (nextUsable > 0.5) anyRunnable = true;
    if (nextCycle - nextUsable > 0.5) anyLockedByShort = true;
  }

  const nextShortThrottled =
    pool.members.length === 1
      ? anyLockedByShort
      : !anyRunnable && anyLockedByShort;

  const nextCycleRounded = roundPercent(cycleWeighted);
  const nextUsableRounded = nextShortThrottled
    ? Math.min(nextCycleRounded, roundPercent(usableWeighted))
    : nextCycleRounded;
  return Math.max(pool.usableNowPercent, nextUsableRounded);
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
 * Returns the upper recovery waterline percentage (0..100) for a single member bar or segment,
 * honoring the 5-hour recovery preview horizon:
 * - Imminent main-cycle reset (≤ 5h): recovers to 100%.
 * - Active 5h throttle (with short reset ≤ 5h or unspecified): unlocks to `cycleRemainingPercent`.
 * - Otherwise null (distant resets stay clean without a dashed waterline).
 */
export function memberRecoveryTargetPercent(
  member: Pick<WeightedQuotaMemberResult, 'usableNowPercent' | 'cycleRemainingPercent' | 'mainWindow' | 'shortWindow'> | null | undefined,
  nowMs: number,
): number | null {
  if (!member) return null;
  const current = clampPercent(member.usableNowPercent);
  if (
    current < 99 &&
    member.mainWindow &&
    isImminentRecoveryWindow(member.mainWindow.resetsAtMs, nowMs)
  ) {
    return 100;
  }
  const cycle = clampPercent(member.cycleRemainingPercent);
  const shortImminent =
    !member.shortWindow?.resetsAtMs || isImminentRecoveryWindow(member.shortWindow.resetsAtMs, nowMs);
  if (shortImminent && cycle > current + 1) {
    return cycle;
  }
  return null;
}

/**
 * Returns the upper recovery waterline percentage (0..100) for a pool-level bar, honoring the
 * 5-hour recovery preview horizon (matching Mac Menubar `TubeView` and `projectPoolPercentAt`).
 */
export function poolRecoveryTargetPercent(
  pool: Pick<WeightedQuotaPoolResult, 'usableNowPercent' | 'cycleRemainingPercent' | 'shortThrottled' | 'members' | 'recovery'> | null | undefined,
  nowMs: number,
): number | null {
  if (!pool || pool.usableNowPercent === null) return null;
  const current = clampPercent(pool.usableNowPercent);
  const nextWaveAt = pool.recovery.nextWave?.atMs ?? null;
  if (nextWaveAt !== null && isImminentRecoveryWindow(nextWaveAt, nowMs)) {
    const projected = projectPoolPercentAt(pool, nextWaveAt, nowMs);
    if (projected !== null && projected > current + 1) return projected;
  }
  if (pool.shortThrottled && pool.cycleRemainingPercent !== null && pool.cycleRemainingPercent > current + 1) {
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
  items: readonly { key: string; name?: string; remaining: number }[],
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
        byDedupeKey.get(item.key) ??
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
