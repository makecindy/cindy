/**
 * subscriptionCapacity — Local API-equivalent capacity estimator for subscription quota pools.
 *
 * Estimates how much API-equivalent dollar value (canonical USD) and approximate token volume
 * a 100% quota window represents for each local `(account, pool)` pair by pairing locally
 * attributed turns (ΔV, Δtokens) against observed quota drops (Δp) within the same reset window.
 *
 * Anti-pollution design:
 * - External / other-device usage increases Δp without increasing local ΔV, so it can only bias
 *   `fullUsd = ΔV / (Δp / 100)` downward, never upward.
 * - Pure external usage segments (`segmentTurns === 0`) advance the baseline without recording
 *   a zero-dollar sample.
 * - Valid samples are aggregated using the 75th percentile (P75), rejecting externally polluted
 *   low outliers while also dampening single high-side spikes from stale quota reads.
 * - Token capacity is derived from `fullUsd * (localTokens / localUsd)` across valid samples so
 *   dollar and token estimates stay internally consistent with the user's real cache/model mix.
 *
 * Zero React/Electron/Node runtime dependencies. No credentials or PII ever enter this model.
 */

import { codexLimitBucketKey, GENERIC_BUCKET_KEYS, type BucketSnapshotLike } from './codexUsageBuckets.js';

export type SubscriptionCapacityStatus = 'ready' | 'warming';

export interface SubscriptionCapacitySample {
  /** Period reset timestamp (epoch ms) when this sample was recorded, or null if unreported. */
  resetsAtMs: number | null;
  /** Positive percentage-point increase in usedPercent (e.g. 4 means +4% of the window). */
  deltaPercent: number;
  /** Locally observed API-equivalent value in canonical USD across this delta. */
  usd: number;
  /** Total local tokens (input + output + cacheRead + cacheCreate) across this delta. */
  tokens: number;
  /** Local cache-read tokens across this delta. */
  cacheReadTokens: number;
  /** Extrapolated 100%-window API-equivalent USD (`usd / (deltaPercent / 100)`). */
  fullUsd: number;
  /** Extrapolated 100%-window total tokens (`tokens / (deltaPercent / 100)`). */
  fullTokens: number;
  /** Number of local turns contributing to this delta. */
  turnCount: number;
  /** Epoch ms when this sample was finalized. */
  observedAtMs: number;
}

export interface SubscriptionCapacityActiveWindow {
  resetsAtMs: number | null;
  windowMinutes: number;
  /** Starting usedPercent (0..100) for the current unfinalized delta segment. */
  baselineUsedPercent: number;
  baselineAtMs: number;
  /** Most recent usedPercent (0..100) observed in this window. */
  lastUsedPercent: number;
  lastObservedAtMs: number;
  /** Local USD accumulated since `baselineUsedPercent`. */
  segmentUsd: number;
  /** Local total tokens accumulated since `baselineUsedPercent`. */
  segmentTokens: number;
  /** Local cache-read tokens accumulated since `baselineUsedPercent`. */
  segmentCacheReadTokens: number;
  /** Local turns accumulated since `baselineUsedPercent`. */
  segmentTurns: number;
  /** Local USD accumulated across the entire current reset window. */
  windowUsd: number;
  /** Local tokens accumulated across the entire current reset window. */
  windowTokens: number;
  lastTurnAtMs: number | null;
}

export interface SubscriptionCapacityPoolRecord {
  /** Non-PII, non-secret local account key (e.g. `anthropic:default`, `plugin:agy:default`). */
  accountScopeKey: string;
  /** Pool identifier inside the account (e.g. `weekly`, `pool:gemini`, `pool:claude-gpt`). */
  poolKey: string;
  /** Optional concise display label for multi-pool accounts (e.g. `Gemini`, `Claude & GPT`). */
  poolLabel?: string;
  windowMinutes: number;
  active: SubscriptionCapacityActiveWindow | null;
  samples: SubscriptionCapacitySample[];
  updatedAtMs: number;
}

export interface SubscriptionCapacityFile {
  version: 1;
  pools: Record<string, SubscriptionCapacityPoolRecord>;
}

export interface SubscriptionCapacityEstimate {
  poolKey: string;
  poolLabel?: string;
  windowMinutes: number;
  status: SubscriptionCapacityStatus;
  /** Estimated 100%-window API-equivalent value in canonical USD; null while warming. */
  fullUsd: number | null;
  /** Estimated 100%-window approximate tokens; null while warming. */
  fullTokens: number | null;
  /** Estimated remaining value in canonical USD; null while warming or when remaining% is unknown. */
  remainingUsd: number | null;
  /** Estimated remaining approximate tokens; null while warming or when remaining% is unknown. */
  remainingTokens: number | null;
  /** Remaining percentage (0..100) used for remainingUsd/remainingTokens, if known. */
  remainingPercent: number | null;
  /** Local USD spent in the current active window. */
  currentWindowUsd: number;
  /** Local tokens spent in the current active window. */
  currentWindowTokens: number;
  /** Cache-read token share (0..1) across valid samples, or null when unavailable. */
  cacheReadRatio: number | null;
  /** Valid local delta samples contributing to the estimate. */
  sampleCount: number;
  /** Cumulative deltaPercent across valid samples. */
  observedDeltaPercent: number;
  /** Minimum cumulative deltaPercent required before leaving warming state. */
  requiredDeltaPercent: number;
  updatedAtMs: number;
}

export interface RecordCapacityTurnInput {
  accountScopeKey: string;
  poolKey: string;
  poolLabel?: string;
  usd: number;
  tokens: number;
  cacheReadTokens?: number;
  atMs: number;
}

export interface ObserveCapacityQuotaInput {
  accountScopeKey: string;
  poolKey: string;
  poolLabel?: string;
  usedPercent: number;
  resetsAtMs: number | null;
  windowMinutes: number;
  atMs: number;
  /** A local turn for this account is still in flight, so a quota rise may be its in-progress
   * consumption rather than external usage. Hold the baseline instead of discarding the delta. */
  localTurnInFlight?: boolean;
}

export const CAPACITY_WEEKLY_POOL_KEY = 'weekly';
export const CAPACITY_MONTHLY_POOL_KEY = 'monthly';
export const CAPACITY_FIVE_HOUR_POOL_KEY = '5h';

export function capacityPoolKeyForWindow(minutes: number): string {
  if (minutes > 0 && minutes <= 6 * 60) return CAPACITY_FIVE_HOUR_POOL_KEY;
  if (minutes >= 28 * 1440) return CAPACITY_MONTHLY_POOL_KEY;
  return CAPACITY_WEEKLY_POOL_KEY;
}

export function selectCodexCapacityWindow(bucket: BucketSnapshotLike | null | undefined, nowMs: number) {
  if (!bucket || !GENERIC_BUCKET_KEYS.has(codexLimitBucketKey(bucket))) return null;
  const weeklyMinutes = 10_080;
  const choices = (['secondary', 'primary'] as const).flatMap(slot => {
    const window = bucket[slot];
    if (!window || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) return [];
    const minutes = window.windowMinutes;
    const resetsAt = window.resetsAt;
    return [{ slot, usedPercent: window.usedPercent,
      minutes: typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0 ? minutes : 0,
      resetsAtMs: typeof resetsAt === 'number' && Number.isFinite(resetsAt) && resetsAt > 0 ? resetsAt * 1000 : null }];
  });
  const chosen = choices.find(window => window.minutes === weeklyMinutes)
    ?? choices.reduce<(typeof choices)[number] | undefined>(
      (longest, window) => !longest || window.minutes > longest.minutes ? window : longest, undefined,
    );
  if (!chosen || (chosen.resetsAtMs !== null && chosen.resetsAtMs <= nowMs)) return null;
  const { slot, usedPercent, resetsAtMs } = chosen;
  const windowMinutes = chosen.minutes || weeklyMinutes;
  return { slot, usedPercent, resetsAtMs, windowMinutes, poolKey: capacityPoolKeyForWindow(windowMinutes) };
}

export const CAPACITY_MIN_SAMPLE_DELTA_PERCENT = 3;
export const CAPACITY_REQUIRED_DELTA_PERCENT = 10;
export const CAPACITY_MIN_SAMPLES_FOR_READY = 2;
export const CAPACITY_SINGLE_SAMPLE_READY_DELTA_PERCENT = 20;
export const CAPACITY_MAX_SAMPLES_PER_POOL = 24;
export const CAPACITY_SAMPLE_RETENTION_MS = 45 * 86_400_000;
export const CAPACITY_RESET_TOLERANCE_MS = 10 * 60_000;
export const CAPACITY_DROP_RESET_TOLERANCE_PERCENT = 0.5;
export const CAPACITY_MIN_FULL_USD = 0.5;
export const CAPACITY_MAX_FULL_USD = 50_000;
export const CAPACITY_USD_TO_CNY_RATE = 6.7;

const MINUTE_MS = 60_000;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function finitePositive(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function capacityRecordStorageKey(accountScopeKey: string, poolKey: string): string {
  return `${accountScopeKey}|${poolKey}`;
}

/**
 * Strips trailing "models" and normalizes "and" -> "&" so labels match menubar detail groups
 * (e.g. "Gemini Models" -> "Gemini", "Claude and GPT Models" -> "Claude & GPT").
 */
export function compactCapacityPoolLabel(raw: string): string {
  const suffix = 'models';
  const suffixStart = raw.length - suffix.length;
  const prefix = suffixStart > 0 && raw.slice(suffixStart).toLowerCase() === suffix
    && /\s/.test(raw.charAt(suffixStart - 1)) ? raw.slice(0, suffixStart).trim() : '';
  const parts = (prefix || raw.trim()).split(/(\s+)/);
  for (let index = 1; index + 2 < parts.length; index += 2) {
    if (parts[index + 1]?.toLowerCase() !== 'and') continue;
    parts[index] = ' & ';
    parts[index + 1] = '';
    parts[index + 2] = '';
    index += 2;
  }
  return parts.join('');
}

/** Deterministic slug for a multi-pool model group (e.g. "Claude and GPT Models" -> "claude-gpt"). */
export function normalizeCapacityPoolSlug(raw: string): string {
  const compact = compactCapacityPoolLabel(raw)
    .toLowerCase()
    .match(/[a-z0-9\u4e00-\u9fff]+/g)?.join('-');
  return compact || 'default';
}

export function capacityGroupPoolKey(groupName: string): string {
  return `pool:${normalizeCapacityPoolSlug(groupName)}`;
}

/**
 * Attributes a local turn's API-equivalent USD and tokens to an active bracketed quota window.
 * Turns at or before the active baseline are ignored, including those whose asynchronous
 * accounting finishes after that baseline advanced. A closed interval never funds a later one.
 */
export function recordCapacityTurn(
  record: SubscriptionCapacityPoolRecord | undefined,
  input: RecordCapacityTurnInput,
): SubscriptionCapacityPoolRecord | undefined {
  const usd = finitePositive(input.usd);
  const tokens = finitePositive(input.tokens);
  const cacheReadTokens = Math.min(tokens, finitePositive(input.cacheReadTokens));
  // Require positive USD so unpriced $0 turns never inflate segmentTokens and skew fullTokens.
  if (usd <= 0) return record;
  if (!record || !record.active) return record;
  if (!Number.isFinite(input.atMs)) return record;

  const active = record.active;
  if (input.atMs <= active.baselineAtMs) return record;
  // Ignore turns after an already-elapsed reset deadline while waiting for the next quota snapshot.
  if (active.resetsAtMs !== null && input.atMs > active.resetsAtMs + CAPACITY_RESET_TOLERANCE_MS) {
    return record;
  }

  return {
    ...record,
    ...(input.poolLabel && !record.poolLabel ? { poolLabel: input.poolLabel } : {}),
    active: {
      ...active,
      segmentUsd: active.segmentUsd + usd,
      segmentTokens: active.segmentTokens + tokens,
      segmentCacheReadTokens: active.segmentCacheReadTokens + cacheReadTokens,
      segmentTurns: active.segmentTurns + 1,
      windowUsd: active.windowUsd + usd,
      windowTokens: active.windowTokens + tokens,
      lastTurnAtMs: active.lastTurnAtMs === null ? input.atMs : Math.max(active.lastTurnAtMs, input.atMs),
    },
    updatedAtMs: Math.max(record.updatedAtMs, input.atMs),
  };
}

function isSameResetWindow(
  active: SubscriptionCapacityActiveWindow,
  usedPercent: number,
  resetsAtMs: number | null,
  windowMinutes: number,
  atMs: number,
): boolean {
  if (usedPercent < active.baselineUsedPercent - CAPACITY_DROP_RESET_TOLERANCE_PERCENT) {
    return false;
  }
  if (usedPercent < active.lastUsedPercent - CAPACITY_DROP_RESET_TOLERANCE_PERCENT) {
    return false;
  }
  if (active.resetsAtMs !== null && resetsAtMs !== null) {
    return Math.abs(resetsAtMs - active.resetsAtMs) <= CAPACITY_RESET_TOLERANCE_MS;
  }
  const spanMs = Math.max(windowMinutes, active.windowMinutes, 60) * MINUTE_MS;
  return atMs - active.baselineAtMs <= spanMs;
}

function pruneSamples(
  samples: readonly SubscriptionCapacitySample[],
  nowMs: number,
): SubscriptionCapacitySample[] {
  return samples
    .filter(
      (sample) =>
        Number.isFinite(sample.observedAtMs) &&
        nowMs - sample.observedAtMs <= CAPACITY_SAMPLE_RETENTION_MS &&
        Number.isFinite(sample.deltaPercent) &&
        sample.deltaPercent >= CAPACITY_MIN_SAMPLE_DELTA_PERCENT &&
        Number.isFinite(sample.fullUsd) &&
        sample.fullUsd >= CAPACITY_MIN_FULL_USD &&
        sample.fullUsd <= CAPACITY_MAX_FULL_USD &&
        Number.isFinite(sample.usd) &&
        sample.usd > 0,
    )
    .slice(-CAPACITY_MAX_SAMPLES_PER_POOL);
}

/**
 * Feeds a live quota observation into the pool's state machine.
 * Idempotent for repeated identical observations.
 */
export function observeCapacityQuota(
  record: SubscriptionCapacityPoolRecord | undefined,
  input: ObserveCapacityQuotaInput,
): { record: SubscriptionCapacityPoolRecord; sampleEmitted: boolean } {
  const windowMinutes =
    typeof input.windowMinutes === 'number' && Number.isFinite(input.windowMinutes) && input.windowMinutes > 0
      ? input.windowMinutes
      : record?.windowMinutes ?? 10_080;
  const poolLabel = input.poolLabel?.trim() || record?.poolLabel;

  // Reject non-finite percent or timestamp instead of coercing NaN to 0 and triggering a fake reset.
  if (!Number.isFinite(input.usedPercent) || !Number.isFinite(input.atMs)) {
    return {
      sampleEmitted: false,
      record: record ?? {
        accountScopeKey: input.accountScopeKey,
        poolKey: input.poolKey,
        ...(poolLabel ? { poolLabel } : {}),
        windowMinutes,
        active: null,
        samples: [],
        updatedAtMs: 0,
      },
    };
  }

  const usedPercent = clamp(input.usedPercent, 0, 100);
  const resetsAtMs =
    typeof input.resetsAtMs === 'number' && Number.isFinite(input.resetsAtMs) && input.resetsAtMs > 0
      ? input.resetsAtMs
      : null;
  const atMs = input.atMs;

  // Drop lagging snapshots so they neither reset the baseline nor consume later spend.
  if (record?.active && atMs < Math.max(record.active.lastObservedAtMs, record.active.lastTurnAtMs ?? 0)) {
    return { sampleEmitted: false, record };
  }

  // Never mix incompatible window lengths (e.g. 5h vs 7d) inside one pool's sample history.
  const windowLengthChanged =
    record !== undefined &&
    record.windowMinutes > 0 &&
    Math.max(record.windowMinutes, windowMinutes) / Math.min(record.windowMinutes, windowMinutes) > 2;
  const existingSamples = windowLengthChanged ? [] : pruneSamples(record?.samples ?? [], atMs);

  const freshActive = (): SubscriptionCapacityActiveWindow => ({
    resetsAtMs,
    windowMinutes,
    baselineUsedPercent: usedPercent,
    baselineAtMs: atMs,
    lastUsedPercent: usedPercent,
    lastObservedAtMs: atMs,
    segmentUsd: 0,
    segmentTokens: 0,
    segmentCacheReadTokens: 0,
    segmentTurns: 0,
    windowUsd: 0,
    windowTokens: 0,
    lastTurnAtMs: null,
  });

  if (!record || !record.active || windowLengthChanged) {
    return {
      sampleEmitted: false,
      record: {
        accountScopeKey: input.accountScopeKey,
        poolKey: input.poolKey,
        ...(poolLabel ? { poolLabel } : {}),
        windowMinutes,
        active: freshActive(),
        samples: existingSamples,
        updatedAtMs: atMs,
      },
    };
  }

  const active = record.active;
  if (!isSameResetWindow(active, usedPercent, resetsAtMs, windowMinutes, atMs)) {
    return {
      sampleEmitted: false,
      record: {
        accountScopeKey: input.accountScopeKey,
        poolKey: input.poolKey,
        ...(poolLabel ? { poolLabel } : {}),
        windowMinutes,
        active: freshActive(),
        samples: existingSamples,
        updatedAtMs: atMs,
      },
    };
  }

  const nextResetsAtMs = resetsAtMs ?? active.resetsAtMs;
  const deltaPercent = usedPercent - active.baselineUsedPercent;
  let sampleEmitted = false;
  let nextSamples = existingSamples;
  let nextActive: SubscriptionCapacityActiveWindow = {
    ...active,
    resetsAtMs: nextResetsAtMs,
    windowMinutes,
    lastUsedPercent: Math.max(active.lastUsedPercent, usedPercent),
    lastObservedAtMs: Math.max(active.lastObservedAtMs, atMs),
  };

  if (deltaPercent >= CAPACITY_MIN_SAMPLE_DELTA_PERCENT) {
    if (active.segmentTurns > 0 && active.segmentUsd > 0) {
      const fullUsd = active.segmentUsd / (deltaPercent / 100);
      const fullTokens = active.segmentTokens / (deltaPercent / 100);
      if (
        Number.isFinite(fullUsd) &&
        fullUsd >= CAPACITY_MIN_FULL_USD &&
        fullUsd <= CAPACITY_MAX_FULL_USD
      ) {
        const sample: SubscriptionCapacitySample = {
          resetsAtMs: nextResetsAtMs,
          deltaPercent: Number(deltaPercent.toFixed(2)),
          usd: active.segmentUsd,
          tokens: active.segmentTokens,
          cacheReadTokens: active.segmentCacheReadTokens,
          fullUsd,
          fullTokens: Number.isFinite(fullTokens) && fullTokens > 0 ? fullTokens : 0,
          turnCount: active.segmentTurns,
          observedAtMs: atMs,
        };
        nextSamples = pruneSamples([...existingSamples, sample], atMs);
        sampleEmitted = true;
      }
    }
    // Advance the baseline once Δp >= threshold with no local turns, so external usage never sits in
    // the denominator of later local turns. While a local turn is in flight, the rise may be that
    // turn's own consumption: holding the baseline lets the turn's USD pair with the full Δp once it
    // is recorded, instead of pairing the whole turn with the tail left after a premature advance.
    if (!(active.segmentTurns === 0 && input.localTurnInFlight === true)) {
      nextActive = {
        ...nextActive,
        baselineUsedPercent: usedPercent,
        baselineAtMs: atMs,
        segmentUsd: 0,
        segmentTokens: 0,
        segmentCacheReadTokens: 0,
        segmentTurns: 0,
      };
    }
  }

  return {
    sampleEmitted,
    record: {
      accountScopeKey: input.accountScopeKey,
      poolKey: input.poolKey,
      ...(poolLabel ? { poolLabel } : {}),
      windowMinutes,
      active: nextActive,
      samples: nextSamples,
      updatedAtMs: Math.max(record.updatedAtMs, atMs),
    },
  };
}

/** Linear-interpolated percentile over a non-empty sorted ascending array. */
export function percentileSorted(sortedAscending: readonly number[], p: number): number {
  if (sortedAscending.length === 0) return 0;
  if (sortedAscending.length === 1) return sortedAscending[0]!;
  const clampedP = clamp(p, 0, 1);
  const index = clampedP * (sortedAscending.length - 1);
  const lo = Math.floor(index);
  const hi = Math.ceil(index);
  if (lo === hi) return sortedAscending[lo]!;
  const weight = index - lo;
  return sortedAscending[lo]! * (1 - weight) + sortedAscending[hi]! * weight;
}

/**
 * Computes the user-facing capacity estimate from a pool record.
 * Pass the live `remainingPercent` when available so `remainingUsd` tracks the latest quota read.
 */
export function computeCapacityEstimate(
  record: SubscriptionCapacityPoolRecord,
  options: { remainingPercent?: number | null; nowMs?: number } = {},
): SubscriptionCapacityEstimate {
  const nowMs = options.nowMs ?? Date.now();
  const valid = pruneSamples(record.samples, nowMs);
  const sampleCount = valid.length;
  const observedDeltaPercent = valid.reduce((sum, sample) => sum + sample.deltaPercent, 0);
  const isReady =
    observedDeltaPercent >= CAPACITY_REQUIRED_DELTA_PERCENT &&
    (sampleCount >= CAPACITY_MIN_SAMPLES_FOR_READY ||
      observedDeltaPercent >= CAPACITY_SINGLE_SAMPLE_READY_DELTA_PERCENT);

  const liveRemaining =
    typeof options.remainingPercent === 'number' && Number.isFinite(options.remainingPercent)
      ? clamp(options.remainingPercent, 0, 100)
      : record.active
        ? clamp(100 - record.active.lastUsedPercent, 0, 100)
        : null;

  const currentWindowUsd = record.active?.windowUsd ?? 0;
  const currentWindowTokens = record.active?.windowTokens ?? 0;

  if (!isReady) {
    return {
      poolKey: record.poolKey,
      ...(record.poolLabel ? { poolLabel: record.poolLabel } : {}),
      windowMinutes: record.windowMinutes,
      status: 'warming',
      fullUsd: null,
      fullTokens: null,
      remainingUsd: null,
      remainingTokens: null,
      remainingPercent: liveRemaining,
      currentWindowUsd,
      currentWindowTokens,
      cacheReadRatio: null,
      sampleCount,
      observedDeltaPercent: Number(observedDeltaPercent.toFixed(1)),
      requiredDeltaPercent: CAPACITY_REQUIRED_DELTA_PERCENT,
      updatedAtMs: record.updatedAtMs,
    };
  }

  const sortedFullUsd = valid.map((sample) => sample.fullUsd).sort((a, b) => a - b);
  const fullUsd = percentileSorted(sortedFullUsd, 0.75);
  const totalLocalUsd = valid.reduce((sum, sample) => sum + sample.usd, 0);
  const totalLocalTokens = valid.reduce((sum, sample) => sum + sample.tokens, 0);
  const totalLocalCacheRead = valid.reduce((sum, sample) => sum + sample.cacheReadTokens, 0);
  const fullTokens =
    totalLocalUsd > 0 && totalLocalTokens > 0
      ? Math.round(fullUsd * (totalLocalTokens / totalLocalUsd))
      : null;
  const cacheReadRatio =
    totalLocalTokens > 0 ? clamp(totalLocalCacheRead / totalLocalTokens, 0, 1) : null;
  const remainingUsd = liveRemaining !== null ? fullUsd * (liveRemaining / 100) : null;
  const remainingTokens =
    liveRemaining !== null && fullTokens !== null
      ? Math.round(fullTokens * (liveRemaining / 100))
      : null;

  return {
    poolKey: record.poolKey,
    ...(record.poolLabel ? { poolLabel: record.poolLabel } : {}),
    windowMinutes: record.windowMinutes,
    status: 'ready',
    fullUsd,
    fullTokens,
    remainingUsd,
    remainingTokens,
    remainingPercent: liveRemaining,
    currentWindowUsd,
    currentWindowTokens,
    cacheReadRatio,
    sampleCount,
    observedDeltaPercent: Number(observedDeltaPercent.toFixed(1)),
    requiredDeltaPercent: CAPACITY_REQUIRED_DELTA_PERCENT,
    updatedAtMs: record.updatedAtMs,
  };
}

/** Creates a warming placeholder estimate when a local account has live quota windows but no record yet. */
export function createWarmingCapacityEstimate(input: {
  poolKey: string;
  poolLabel?: string;
  windowMinutes: number;
  remainingPercent: number | null;
  updatedAtMs: number;
}): SubscriptionCapacityEstimate {
  return {
    poolKey: input.poolKey,
    ...(input.poolLabel ? { poolLabel: input.poolLabel } : {}),
    windowMinutes: input.windowMinutes,
    status: 'warming',
    fullUsd: null,
    fullTokens: null,
    remainingUsd: null,
    remainingTokens: null,
    remainingPercent:
      typeof input.remainingPercent === 'number' && Number.isFinite(input.remainingPercent)
        ? clamp(input.remainingPercent, 0, 100)
        : null,
    currentWindowUsd: 0,
    currentWindowTokens: 0,
    cacheReadRatio: null,
    sampleCount: 0,
    observedDeltaPercent: 0,
    requiredDeltaPercent: CAPACITY_REQUIRED_DELTA_PERCENT,
    updatedAtMs: input.updatedAtMs,
  };
}

/** Converts canonical USD into display currency (`USD` or `CNY`). */
export function capacityAmountInCurrency(
  usd: number,
  currency: 'USD' | 'CNY',
  usdToCnyRate = CAPACITY_USD_TO_CNY_RATE,
): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  return currency === 'CNY' ? usd * usdToCnyRate : usd;
}

/**
 * Formats an approximate capacity dollar amount with leading `~`, keeping values concise
 * enough for narrow fact cards and hover cards (e.g. `~$220`, `~$4.5`, `~¥1,480`, `~$12.5k`).
 */
export function formatCapacityMoney(
  usd: number,
  currency: 'USD' | 'CNY',
  locale?: string,
  usdToCnyRate = CAPACITY_USD_TO_CNY_RATE,
): string {
  const symbol = currency === 'CNY' ? '¥' : '$';
  const amount = capacityAmountInCurrency(usd, currency, usdToCnyRate);
  if (amount <= 0) return `~${symbol}0`;
  if (amount >= 10_000) {
    const thousands = amount / 1_000;
    const formatted = new Intl.NumberFormat(locale, {
      maximumFractionDigits: thousands >= 100 ? 0 : 1,
    }).format(thousands);
    return `~${symbol}${formatted}k`;
  }
  if (amount >= 10) {
    return `~${symbol}${new Intl.NumberFormat(locale, {
      maximumFractionDigits: 0,
    }).format(Math.round(amount))}`;
  }
  return `~${symbol}${new Intl.NumberFormat(locale, {
    minimumFractionDigits: amount < 1 ? 2 : 1,
    maximumFractionDigits: amount < 1 ? 2 : 1,
  }).format(amount)}`;
}

/** Formats an approximate token total compactly (`42M`, `1.2B`, `850k`, `<1k`). */
export function formatCapacityTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens < 1_000) return '<1k';
  const k = tokens / 1_000;
  if (k < 999.5) {
    return k >= 100 ? `${Math.round(k)}k` : `${Number(k.toFixed(1))}k`;
  }
  const m = tokens / 1_000_000;
  if (m < 999.5) {
    return m >= 100 ? `${Math.round(m)}M` : `${Number(m.toFixed(1))}M`;
  }
  const b = tokens / 1_000_000_000;
  return b >= 100 ? `${Math.round(b)}B` : `${Number(b.toFixed(1))}B`;
}

/** Validates and sanitizes a persisted SubscriptionCapacityFile loaded from disk. */
export function parseSubscriptionCapacityFile(raw: unknown): SubscriptionCapacityFile {
  const empty: SubscriptionCapacityFile = { version: 1, pools: {} };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 || !obj.pools || typeof obj.pools !== 'object' || Array.isArray(obj.pools)) {
    return empty;
  }
  const pools: Record<string, SubscriptionCapacityPoolRecord> = {};
  for (const [key, value] of Object.entries(obj.pools as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const item = value as Record<string, unknown>;
    if (typeof item.accountScopeKey !== 'string' || !item.accountScopeKey.trim()) continue;
    if (typeof item.poolKey !== 'string' || !item.poolKey.trim()) continue;
    const windowMinutes =
      typeof item.windowMinutes === 'number' && Number.isFinite(item.windowMinutes) && item.windowMinutes > 0
        ? item.windowMinutes
        : 10_080;
    const updatedAtMs =
      typeof item.updatedAtMs === 'number' && Number.isFinite(item.updatedAtMs) ? item.updatedAtMs : 0;

    let active: SubscriptionCapacityActiveWindow | null = null;
    if (item.active && typeof item.active === 'object' && !Array.isArray(item.active)) {
      const a = item.active as Record<string, unknown>;
      if (
        typeof a.baselineUsedPercent === 'number' &&
        Number.isFinite(a.baselineUsedPercent) &&
        typeof a.baselineAtMs === 'number' &&
        Number.isFinite(a.baselineAtMs)
      ) {
        active = {
          resetsAtMs:
            typeof a.resetsAtMs === 'number' && Number.isFinite(a.resetsAtMs) && a.resetsAtMs > 0
              ? a.resetsAtMs
              : null,
          windowMinutes:
            typeof a.windowMinutes === 'number' && Number.isFinite(a.windowMinutes) && a.windowMinutes > 0
              ? a.windowMinutes
              : windowMinutes,
          baselineUsedPercent: clamp(a.baselineUsedPercent, 0, 100),
          baselineAtMs: a.baselineAtMs,
          lastUsedPercent: clamp(
            typeof a.lastUsedPercent === 'number' && Number.isFinite(a.lastUsedPercent)
              ? a.lastUsedPercent
              : a.baselineUsedPercent,
            0,
            100,
          ),
          lastObservedAtMs:
            typeof a.lastObservedAtMs === 'number' && Number.isFinite(a.lastObservedAtMs)
              ? a.lastObservedAtMs
              : a.baselineAtMs,
          segmentUsd: finitePositive(a.segmentUsd),
          segmentTokens: finitePositive(a.segmentTokens),
          segmentCacheReadTokens: finitePositive(a.segmentCacheReadTokens),
          segmentTurns:
            typeof a.segmentTurns === 'number' && Number.isSafeInteger(a.segmentTurns) && a.segmentTurns > 0
              ? a.segmentTurns
              : 0,
          windowUsd: finitePositive(a.windowUsd),
          windowTokens: finitePositive(a.windowTokens),
          lastTurnAtMs:
            typeof a.lastTurnAtMs === 'number' && Number.isFinite(a.lastTurnAtMs) ? a.lastTurnAtMs : null,
        };
      }
    }

    const samples: SubscriptionCapacitySample[] = [];
    if (Array.isArray(item.samples)) {
      for (const s of item.samples) {
        if (!s || typeof s !== 'object' || Array.isArray(s)) continue;
        const row = s as Record<string, unknown>;
        if (
          typeof row.deltaPercent === 'number' &&
          Number.isFinite(row.deltaPercent) &&
          row.deltaPercent >= CAPACITY_MIN_SAMPLE_DELTA_PERCENT &&
          typeof row.usd === 'number' &&
          Number.isFinite(row.usd) &&
          row.usd > 0 &&
          typeof row.fullUsd === 'number' &&
          Number.isFinite(row.fullUsd) &&
          row.fullUsd >= CAPACITY_MIN_FULL_USD &&
          row.fullUsd <= CAPACITY_MAX_FULL_USD &&
          typeof row.observedAtMs === 'number' &&
          Number.isFinite(row.observedAtMs)
        ) {
          samples.push({
            resetsAtMs:
              typeof row.resetsAtMs === 'number' && Number.isFinite(row.resetsAtMs) && row.resetsAtMs > 0
                ? row.resetsAtMs
                : null,
            deltaPercent: row.deltaPercent,
            usd: row.usd,
            tokens: finitePositive(row.tokens),
            cacheReadTokens: finitePositive(row.cacheReadTokens),
            fullUsd: row.fullUsd,
            fullTokens: finitePositive(row.fullTokens),
            turnCount:
              typeof row.turnCount === 'number' && Number.isSafeInteger(row.turnCount) && row.turnCount > 0
                ? row.turnCount
                : 1,
            observedAtMs: row.observedAtMs,
          });
        }
      }
    }

    pools[key] = {
      accountScopeKey: item.accountScopeKey.trim(),
      poolKey: item.poolKey.trim(),
      ...(typeof item.poolLabel === 'string' && item.poolLabel.trim()
        ? { poolLabel: item.poolLabel.trim() }
        : {}),
      windowMinutes,
      active,
      samples: samples.slice(-CAPACITY_MAX_SAMPLES_PER_POOL),
      updatedAtMs,
    };
  }
  return { version: 1, pools };
}
