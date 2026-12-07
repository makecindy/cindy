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
  /** Locally observed API-equivalent value in canonical USD across this delta (0 if unpriced). */
  usd: number;
  /** Total local tokens (input + output + cacheRead + cacheCreate) across this delta. */
  tokens: number;
  /** Local cache-read tokens across this delta. */
  cacheReadTokens: number;
  /** Cache-weighted effective tokens (`input + 5*output + 0.1*cacheRead + 1.25*cacheCreate`). */
  weightedTokens?: number;
  /** Extrapolated 100%-window API-equivalent USD (`usd / (deltaPercent / 100)`), or 0 if unpriced. */
  fullUsd: number;
  /** Extrapolated 100%-window total tokens (`tokens / (deltaPercent / 100)`). */
  fullTokens: number;
  /** Extrapolated 100%-window cache-weighted effective tokens (`weightedTokens / (deltaPercent / 100)`). */
  fullWeightedTokens?: number;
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
  /** Cache-weighted effective tokens accumulated since `baselineUsedPercent`. */
  segmentWeightedTokens?: number;
  /** Turns in the current segment that had no reference USD price (used to avoid biasing fullUsd downward). */
  segmentUnpricedTurns?: number;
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
  /** Set once the pool's quota is reported in whole percents; its samples then need the larger Δp. */
  percentPrecision?: 'integer';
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
  /** Estimated 100%-window API-equivalent value in canonical USD; null while warming or unpriced. */
  fullUsd: number | null;
  /** Estimated 100%-window approximate tokens; null while warming. */
  fullTokens: number | null;
  /** Estimated 100%-window cache-weighted effective tokens; null while warming or unavailable. */
  fullWeightedTokens?: number | null;
  /** Estimated remaining value in canonical USD; null while warming or when remaining% is unknown. */
  remainingUsd: number | null;
  /** Estimated remaining approximate tokens; null while warming or when remaining% is unknown. */
  remainingTokens: number | null;
  /** Estimated remaining cache-weighted effective tokens; null while warming or unknown. */
  remainingWeightedTokens?: number | null;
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
  /** Optional cache-weighted effective tokens (`computeWeightedEffectiveTokens`) for unpriced fallback. */
  weightedTokens?: number;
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
  /** Integer-percent providers (Claude, Codex, coding plans) suffer up to ±33% quantization error
   * at Δp=3%; passing `'integer'` raises the sample threshold to 5% (`CAPACITY_MIN_INTEGER_SAMPLE_DELTA_PERCENT`). */
  percentPrecision?: 'integer' | 'decimal';
}

export const CAPACITY_WEEKLY_POOL_KEY = 'weekly';
export const CAPACITY_MONTHLY_POOL_KEY = 'monthly';
export const CAPACITY_FIVE_HOUR_POOL_KEY = '5h';

/** Returns the paired short-window (5h) pool key for a base pool (`'5h'` or `pool:<slug>:5h`). */
export function capacityShortPoolKey(basePoolKey?: string | null): string {
  if (!basePoolKey || basePoolKey === CAPACITY_WEEKLY_POOL_KEY || basePoolKey === CAPACITY_MONTHLY_POOL_KEY || basePoolKey === CAPACITY_FIVE_HOUR_POOL_KEY) {
    return CAPACITY_FIVE_HOUR_POOL_KEY;
  }
  return basePoolKey.endsWith(':5h') ? basePoolKey : `${basePoolKey}:5h`;
}

/** True when a poolKey tracks a short (<=6h) rate-limit window rather than a primary weekly/monthly cycle. */
export function isShortCapacityPoolKey(poolKey: string): boolean {
  return poolKey === CAPACITY_FIVE_HOUR_POOL_KEY || poolKey.endsWith(':5h');
}

/** Filters an account's capacity estimates down to primary cycle pools (hiding secondary 5h pools when a longer pool exists). */
export function primaryCapacityEstimates(
  estimates: readonly SubscriptionCapacityEstimate[],
): SubscriptionCapacityEstimate[] {
  const nonShort = estimates.filter((entry) => !isShortCapacityPoolKey(entry.poolKey));
  return nonShort.length > 0 ? nonShort : [...estimates];
}

/**
 * Cache-weighted effective tokens (`input + 5*output + 0.1*cacheRead + 1.25*cacheCreate`).
 * Mirrors standard LLM compute billing ratios so capacity calibration stays invariant to
 * cache-hit swings and still works when a brand-new model lacks reference USD pricing.
 */
export function computeWeightedEffectiveTokens(tokens: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreateTokens?: number;
}): number {
  const input = finitePositive(tokens.inputTokens);
  const output = finitePositive(tokens.outputTokens);
  const cacheRead = finitePositive(tokens.cacheReadTokens);
  const cacheCreate = finitePositive(tokens.cacheCreateTokens);
  return input + 5 * output + 0.1 * cacheRead + 1.25 * cacheCreate;
}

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
export const CAPACITY_MIN_INTEGER_SAMPLE_DELTA_PERCENT = 5;
export const CAPACITY_REQUIRED_DELTA_PERCENT = 10;
export const CAPACITY_MIN_SAMPLES_FOR_READY = 2;
export const CAPACITY_SINGLE_SAMPLE_READY_DELTA_PERCENT = 20;
export const CAPACITY_MAX_SAMPLES_PER_POOL = 24;
export const CAPACITY_SAMPLE_RETENTION_MS = 45 * 86_400_000;
export const CAPACITY_RESET_TOLERANCE_MS = 10 * 60_000;
export const CAPACITY_DROP_RESET_TOLERANCE_PERCENT = 0.5;
/** A dip this small while the reported reset time stays put is a stale or differently rounded
 * reading (Claude alternates its integer usage endpoint with decimal SDK headers), not a reset. */
export const CAPACITY_SAME_RESET_DROP_TOLERANCE_PERCENT = 2;
export const CAPACITY_MIN_FULL_USD = 0.5;
export const CAPACITY_MAX_FULL_USD = 50_000;
/** Upper bound accepted for a peer's full-cycle token figures (local estimates stay far below). */
export const CAPACITY_MAX_FULL_TOKENS = 10_000_000_000_000;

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
 * How a plugin account's capacity estimates are keyed follows from the quota groups its live
 * windows name. The estimator and every reader of its estimates ask the two tests below, so an
 * estimate is looked up under the key it was stored under:
 * - every window names a group and together they name several: one estimate per group
 *   (`pool:<group>`), and a reading uses its own group's only;
 * - the windows name one group at most: the account is one pool (`weekly`, `monthly`, `5h`),
 *   whatever its windows are called;
 * - several groups beside windows naming none: one estimate taken off one window. It stands for
 *   the account read as a whole and for no single group.
 *
 * Both take one entry per live window: the group its label names, or nothing when it names none.
 */
function namedCapacityPools(windowGroupNames: readonly (string | null | undefined)[]): { pools: Set<string>; allNamed: boolean } {
  const pools = new Set<string>();
  let allNamed = true;
  for (const groupName of windowGroupNames) {
    if (groupName) pools.add(capacityGroupPoolKey(groupName));
    else allNamed = false;
  }
  return { pools, allNamed };
}

/** Whether the account's capacity is estimated per quota group instead of for the account. */
export function capacityIsPerQuotaGroup(windowGroupNames: readonly (string | null | undefined)[]): boolean {
  const { pools, allNamed } = namedCapacityPools(windowGroupNames);
  return allNamed && pools.size >= 2;
}

/** Whether every reading of the account, also one narrowed to a model, uses the account's one estimate. */
export function capacityIsOnePool(windowGroupNames: readonly (string | null | undefined)[]): boolean {
  return namedCapacityPools(windowGroupNames).pools.size <= 1;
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
  const weightedTokens = finitePositive(input.weightedTokens);
  // Require positive USD or positive cache-weighted effective tokens so empty turns are ignored
  // while unpriced models can still calibrate via weightedTokens without biasing fullUsd.
  if (usd <= 0 && weightedTokens <= 0) return record;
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
      ...(weightedTokens > 0 || (active.segmentWeightedTokens ?? 0) > 0
        ? { segmentWeightedTokens: (active.segmentWeightedTokens ?? 0) + weightedTokens }
        : {}),
      ...(usd <= 0 || (active.segmentUnpricedTurns ?? 0) > 0
        ? { segmentUnpricedTurns: (active.segmentUnpricedTurns ?? 0) + (usd <= 0 ? 1 : 0) }
        : {}),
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
  const sameReportedReset =
    active.resetsAtMs !== null &&
    resetsAtMs !== null &&
    Math.abs(resetsAtMs - active.resetsAtMs) <= CAPACITY_RESET_TOLERANCE_MS;
  const dropTolerance = sameReportedReset
    ? CAPACITY_SAME_RESET_DROP_TOLERANCE_PERCENT
    : CAPACITY_DROP_RESET_TOLERANCE_PERCENT;
  if (usedPercent < active.baselineUsedPercent - dropTolerance) {
    return false;
  }
  if (usedPercent < active.lastUsedPercent - dropTolerance) {
    return false;
  }
  if (active.resetsAtMs !== null && resetsAtMs !== null) {
    return sameReportedReset;
  }
  const spanMs = Math.max(windowMinutes, active.windowMinutes, 60) * MINUTE_MS;
  return atMs - active.baselineAtMs <= spanMs;
}

function minSampleDeltaPercent(percentPrecision: SubscriptionCapacityPoolRecord['percentPrecision']): number {
  return percentPrecision === 'integer'
    ? CAPACITY_MIN_INTEGER_SAMPLE_DELTA_PERCENT
    : CAPACITY_MIN_SAMPLE_DELTA_PERCENT;
}

function isValidSample(sample: SubscriptionCapacitySample, nowMs: number, minDeltaPercent: number): boolean {
  if (
    !Number.isFinite(sample.observedAtMs) ||
    nowMs - sample.observedAtMs > CAPACITY_SAMPLE_RETENTION_MS ||
    !Number.isFinite(sample.deltaPercent) ||
    sample.deltaPercent < minDeltaPercent
  ) {
    return false;
  }
  const hasValidUsd =
    Number.isFinite(sample.usd) &&
    sample.usd > 0 &&
    Number.isFinite(sample.fullUsd) &&
    sample.fullUsd >= CAPACITY_MIN_FULL_USD &&
    sample.fullUsd <= CAPACITY_MAX_FULL_USD;
  const hasValidWeighted =
    typeof sample.fullWeightedTokens === 'number' &&
    Number.isFinite(sample.fullWeightedTokens) &&
    sample.fullWeightedTokens > 0;
  return hasValidUsd || hasValidWeighted;
}

/** Integer-percent pools also drop samples kept from before their 5% threshold (Δp 3–4 carried
 * up to ±33% rounding error and skewed the P75 for accounts that had them). */
function pruneSamples(
  samples: readonly SubscriptionCapacitySample[],
  nowMs: number,
  percentPrecision: SubscriptionCapacityPoolRecord['percentPrecision'],
): SubscriptionCapacitySample[] {
  const minDeltaPercent = minSampleDeltaPercent(percentPrecision);
  return samples
    .filter((sample) => isValidSample(sample, nowMs, minDeltaPercent))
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
  const percentPrecision = input.percentPrecision
    ? input.percentPrecision === 'integer' ? 'integer' : undefined
    : record?.percentPrecision;
  const precisionField = percentPrecision ? { percentPrecision } : {};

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
  const existingSamples = windowLengthChanged ? [] : pruneSamples(record?.samples ?? [], atMs, percentPrecision);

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
        ...precisionField,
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
        ...precisionField,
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

  // While a local turn is in flight the rise may be that turn's own consumption, whether or not
  // earlier turns are still waiting for Δp: hold both the sample and the baseline until it settles,
  // so its USD pairs with the full Δp instead of leaving a tail that overstates the estimate.
  // Pure external usage (segmentTurns === 0) advances the baseline promptly at 3%, while local
  // integer-percent samples wait for 5% to cut quantization noise from ±33% down to ±20%.
  const hasLocalSpend =
    active.segmentTurns > 0 &&
    (active.segmentUsd > 0 || finitePositive(active.segmentWeightedTokens) > 0);
  const minDelta = hasLocalSpend
    ? minSampleDeltaPercent(percentPrecision)
    : CAPACITY_MIN_SAMPLE_DELTA_PERCENT;
  if (deltaPercent >= minDelta && input.localTurnInFlight !== true) {
    const segWeighted = finitePositive(active.segmentWeightedTokens);
    const hasUnpriced = (active.segmentUnpricedTurns ?? 0) > 0;
    if (hasLocalSpend) {
      const cleanUsd = !hasUnpriced && active.segmentUsd > 0;
      const fullUsd = cleanUsd ? active.segmentUsd / (deltaPercent / 100) : 0;
      const validUsd =
        cleanUsd &&
        Number.isFinite(fullUsd) &&
        fullUsd >= CAPACITY_MIN_FULL_USD &&
        fullUsd <= CAPACITY_MAX_FULL_USD;
      const fullWeightedTokens = segWeighted > 0 ? segWeighted / (deltaPercent / 100) : 0;
      const validWeighted = Number.isFinite(fullWeightedTokens) && fullWeightedTokens > 0;
      const fullTokens = active.segmentTokens / (deltaPercent / 100);
      if (validUsd || validWeighted) {
        const sample: SubscriptionCapacitySample = {
          resetsAtMs: nextResetsAtMs,
          deltaPercent: Number(deltaPercent.toFixed(2)),
          usd: validUsd ? active.segmentUsd : 0,
          tokens: active.segmentTokens,
          cacheReadTokens: active.segmentCacheReadTokens,
          ...(validWeighted ? { weightedTokens: segWeighted, fullWeightedTokens } : {}),
          fullUsd: validUsd ? fullUsd : 0,
          fullTokens: Number.isFinite(fullTokens) && fullTokens > 0 ? fullTokens : 0,
          turnCount: active.segmentTurns,
          observedAtMs: atMs,
        };
        nextSamples = pruneSamples([...existingSamples, sample], atMs, percentPrecision);
        sampleEmitted = true;
      }
    }
    // Advance the baseline once Δp >= threshold so external usage never sits in the denominator of
    // later local turns.
    nextActive = {
      ...nextActive,
      baselineUsedPercent: usedPercent,
      baselineAtMs: atMs,
      segmentUsd: 0,
      segmentTokens: 0,
      segmentCacheReadTokens: 0,
      segmentWeightedTokens: 0,
      segmentUnpricedTurns: 0,
      segmentTurns: 0,
    };
  }

  return {
    sampleEmitted,
    record: {
      accountScopeKey: input.accountScopeKey,
      poolKey: input.poolKey,
      ...(poolLabel ? { poolLabel } : {}),
      windowMinutes,
      ...precisionField,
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
  const valid = pruneSamples(record.samples, nowMs, record.percentPrecision);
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

  const pricedSamples = valid.filter((sample) => sample.usd > 0 && sample.fullUsd >= CAPACITY_MIN_FULL_USD);
  const weightedSamples = valid.filter(
    (sample) => typeof sample.fullWeightedTokens === 'number' && Number.isFinite(sample.fullWeightedTokens) && sample.fullWeightedTokens > 0,
  );
  const sortedFullUsd = pricedSamples.map((sample) => sample.fullUsd).sort((a, b) => a - b);
  const fullUsd = sortedFullUsd.length > 0 ? percentileSorted(sortedFullUsd, 0.75) : null;
  const sortedFullWeighted = weightedSamples
    .map((sample) => sample.fullWeightedTokens!)
    .sort((a, b) => a - b);
  const fullWeightedTokens =
    sortedFullWeighted.length > 0 ? Math.round(percentileSorted(sortedFullWeighted, 0.75)) : null;

  const totalPricedUsd = pricedSamples.reduce((sum, sample) => sum + sample.usd, 0);
  const totalPricedTokens = pricedSamples.reduce((sum, sample) => sum + sample.tokens, 0);
  const totalWeighted = weightedSamples.reduce((sum, sample) => sum + finitePositive(sample.weightedTokens), 0);
  const totalWeightedRawTokens = weightedSamples.reduce((sum, sample) => sum + sample.tokens, 0);
  const totalLocalTokens = valid.reduce((sum, sample) => sum + sample.tokens, 0);
  const totalLocalCacheRead = valid.reduce((sum, sample) => sum + sample.cacheReadTokens, 0);

  const fullTokens =
    fullUsd !== null && totalPricedUsd > 0 && totalPricedTokens > 0
      ? Math.round(fullUsd * (totalPricedTokens / totalPricedUsd))
      : fullWeightedTokens !== null && totalWeighted > 0 && totalWeightedRawTokens > 0
        ? Math.round(fullWeightedTokens * (totalWeightedRawTokens / totalWeighted))
        : null;
  const cacheReadRatio =
    totalLocalTokens > 0 ? clamp(totalLocalCacheRead / totalLocalTokens, 0, 1) : null;
  const remainingUsd = liveRemaining !== null && fullUsd !== null ? fullUsd * (liveRemaining / 100) : null;
  const remainingTokens =
    liveRemaining !== null && fullTokens !== null
      ? Math.round(fullTokens * (liveRemaining / 100))
      : null;
  const remainingWeightedTokens =
    liveRemaining !== null && fullWeightedTokens !== null
      ? Math.round(fullWeightedTokens * (liveRemaining / 100))
      : null;

  return {
    poolKey: record.poolKey,
    ...(record.poolLabel ? { poolLabel: record.poolLabel } : {}),
    windowMinutes: record.windowMinutes,
    status: 'ready',
    fullUsd,
    fullTokens,
    ...(fullWeightedTokens !== null ? { fullWeightedTokens } : {}),
    remainingUsd,
    remainingTokens,
    ...(remainingWeightedTokens !== null ? { remainingWeightedTokens } : {}),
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

/**
 * Formats an approximate capacity amount with leading `~`, keeping values concise enough for
 * narrow fact cards and hover cards (e.g. `~$220`, `~$4.5`, `~$12.5k`).
 *
 * Capacity is derived from official USD reference prices of overseas subscriptions, so it is
 * always shown in USD — never converted to the account's settlement currency.
 */
export function formatCapacityMoney(usd: number, locale?: string): string {
  const amount = Number.isFinite(usd) && usd > 0 ? usd : 0;
  if (amount <= 0) return '~$0';
  if (amount >= 10_000) {
    const thousands = amount / 1_000;
    const formatted = new Intl.NumberFormat(locale, {
      maximumFractionDigits: thousands >= 100 ? 0 : 1,
    }).format(thousands);
    return `~$${formatted}k`;
  }
  if (amount >= 10) {
    return `~$${new Intl.NumberFormat(locale, {
      maximumFractionDigits: 0,
    }).format(Math.round(amount))}`;
  }
  return `~$${new Intl.NumberFormat(locale, {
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
          ...(finitePositive(a.segmentWeightedTokens) > 0
            ? { segmentWeightedTokens: finitePositive(a.segmentWeightedTokens) }
            : {}),
          ...(typeof a.segmentUnpricedTurns === 'number' && Number.isSafeInteger(a.segmentUnpricedTurns) && a.segmentUnpricedTurns > 0
            ? { segmentUnpricedTurns: a.segmentUnpricedTurns }
            : {}),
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
        const deltaOk =
          typeof row.deltaPercent === 'number' &&
          Number.isFinite(row.deltaPercent) &&
          row.deltaPercent >= CAPACITY_MIN_SAMPLE_DELTA_PERCENT &&
          typeof row.observedAtMs === 'number' &&
          Number.isFinite(row.observedAtMs);
        if (!deltaOk) continue;
        const usdOk =
          typeof row.usd === 'number' &&
          Number.isFinite(row.usd) &&
          row.usd > 0 &&
          typeof row.fullUsd === 'number' &&
          Number.isFinite(row.fullUsd) &&
          row.fullUsd >= CAPACITY_MIN_FULL_USD &&
          row.fullUsd <= CAPACITY_MAX_FULL_USD;
        const weightedOk =
          typeof row.fullWeightedTokens === 'number' &&
          Number.isFinite(row.fullWeightedTokens) &&
          row.fullWeightedTokens > 0;
        if (usdOk || weightedOk) {
          samples.push({
            resetsAtMs:
              typeof row.resetsAtMs === 'number' && Number.isFinite(row.resetsAtMs) && row.resetsAtMs > 0
                ? row.resetsAtMs
                : null,
            deltaPercent: row.deltaPercent as number,
            usd: usdOk ? (row.usd as number) : 0,
            tokens: finitePositive(row.tokens),
            cacheReadTokens: finitePositive(row.cacheReadTokens),
            ...(weightedOk
              ? {
                  weightedTokens: finitePositive(row.weightedTokens),
                  fullWeightedTokens: row.fullWeightedTokens as number,
                }
              : {}),
            fullUsd: usdOk ? (row.fullUsd as number) : 0,
            fullTokens: finitePositive(row.fullTokens),
            turnCount:
              typeof row.turnCount === 'number' && Number.isSafeInteger(row.turnCount) && row.turnCount > 0
                ? row.turnCount
                : 1,
            observedAtMs: row.observedAtMs as number,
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
      ...(item.percentPrecision === 'integer' ? { percentPrecision: 'integer' as const } : {}),
      active,
      samples: samples.slice(-CAPACITY_MAX_SAMPLES_PER_POOL),
      updatedAtMs,
    };
  }
  return { version: 1, pools };
}

// ── Plan-tier priors & pool capacity weight resolution ───────────────────────

export interface NormalizedCapacityPlanTier {
  family: string;
  tierKey: string;
  multiplier: number;
  defaultWeeklyUsd: number;
}

export type CapacityWeightSource =
  | 'calibrated'
  | 'tier-calibrated'
  | 'tier-scaled'
  | 'plan-prior'
  | 'equal';

export interface CapacityWeightMemberInput {
  id: string;
  /** Normalized family key (e.g. 'claude', 'codex', 'plugin:agy', 'grok', 'zhipu', 'kimi'). */
  family?: string | null;
  /** Human-readable or raw plan label (e.g. 'Max 20x', 'Pro', 'Plus', 'Ultra'). */
  plan?: string | null;
  /** Canonical scoped quota group key, even when this group has no estimate yet. */
  quotaGroupKey?: string | null;
  /** Live primary window duration; null when ambiguous, omitted for estimate-only inputs. */
  primaryWindowMinutes?: number | null;
  /** Primary (weekly/monthly) capacity estimate for this member, if available. */
  estimate?: SubscriptionCapacityEstimate | null;
  /** Optional short-window (5h) capacity estimate for this member, if available. */
  shortEstimate?: SubscriptionCapacityEstimate | null;
}

export interface ResolvedMemberCapacity {
  id: string;
  /** Positive relative capacity weight used for weighted remaining% & recovery math. */
  weight: number;
  /** Normalized share (0..1) of total pool capacity across all members in the group. */
  share: number;
  source: CapacityWeightSource;
  /** Calibrated (or same-tier borrowed) full-cycle USD; null when only prior/equal weight exists. */
  fullUsd: number | null;
  /** Calibrated (or same-tier borrowed) full-cycle tokens; null when uncalibrated. */
  fullTokens: number | null;
  /** Calibrated 5h-window tokens, when available. */
  shortFullTokens: number | null;
  /** Calibrated 5h-window USD, when available. */
  shortFullUsd: number | null;
}

const DEFAULT_USD_PER_MILLION_WEIGHTED_TOKENS = 3;

function normalizeFamilyKey(raw: string | null | undefined): string {
  const lower = (raw ?? '').trim().toLowerCase();
  if (!lower) return 'unknown';
  // Callers pass a family name or a provider id, which may carry an account suffix
  // ("anthropic:account:work"); every surface has to land on the same tier table.
  const head = lower.split(':')[0]!;
  if (head === 'anthropic' || /^anthropic-sub-[a-f0-9]{8}$/.test(head) || head.startsWith('claude')) return 'claude';
  if (head === 'openai' || /^openai-sub-[a-f0-9]{8}$/.test(head) || head === 'codex' || head.startsWith('chatgpt')) return 'codex';
  if (head === 'xai' || head === 'grok') return 'grok';
  if (lower === 'zhipu' || lower === 'glm' || lower.includes('zhipu') || lower.includes('zai')) return 'zhipu';
  if (lower === 'kimi' || lower.includes('kimi')) return 'kimi';
  if (lower.includes('antigravity') || lower === 'agy' || /:agy(?:$|[~@:])/.test(lower)) return 'plugin:agy';
  // A plugin engine arrives as its provider id, `acp-plugin:<plugin>:<engine>`, optionally followed
  // by `~<suffix>` (an account taken out of the engine), `@<host provider>` or an account suffix.
  // All of them are that one engine, and every engine reads the plugin tier table.
  if (head === 'acp-plugin' || head === 'plugin') {
    const engine = lower.slice(head.length + 1).split(/[~@]|:account:/)[0];
    return engine ? `plugin:${engine}` : 'plugin';
  }
  return lower;
}

/**
 * Maps a provider family + plan label to a conservative relative multiplier and weekly USD prior.
 * Used ONLY for relative capacity weighting while local calibration is warming; never displayed
 * as fabricated dollar/token numbers.
 */
export function normalizeCapacityPlanTier(
  familyRaw: string | null | undefined,
  planRaw: string | null | undefined,
): NormalizedCapacityPlanTier | null {
  const family = normalizeFamilyKey(familyRaw);
  const plan = (planRaw ?? '').trim().toLowerCase().replace(/×/g, 'x');
  if (!plan) return null;

  if (family === 'claude') {
    if (/\b20x\b|max[_\s-]*20/i.test(plan)) {
      return { family, tierKey: 'max-20x', multiplier: 20, defaultWeeklyUsd: 1200 };
    }
    if (/\b5x\b|max[_\s-]*5/i.test(plan)) {
      return { family, tierKey: 'max-5x', multiplier: 5, defaultWeeklyUsd: 300 };
    }
    if (/\bmax\b/i.test(plan)) {
      return { family, tierKey: 'max-5x', multiplier: 5, defaultWeeklyUsd: 300 };
    }
    if (/\b(team|enterprise)\b/i.test(plan)) {
      return { family, tierKey: 'team', multiplier: 2, defaultWeeklyUsd: 120 };
    }
    if (/\bpro\b/i.test(plan)) {
      return { family, tierKey: 'pro', multiplier: 1, defaultWeeklyUsd: 60 };
    }
    return null;
  }

  if (family === 'codex') {
    // Since 2026-04 ChatGPT Pro comes in two sizes: the $200 tier (`promax`, 20× Plus) and the
    // $100 tier (`prolite`, 5× Plus). A bare `pro` keeps the earlier prior.
    if (/\bpro[\s_-]*max\b/i.test(plan)) {
      return { family, tierKey: 'pro-max', multiplier: 20, defaultWeeklyUsd: 1200 };
    }
    if (/\bpro[\s_-]*lite\b/i.test(plan)) {
      return { family, tierKey: 'pro-lite', multiplier: 5, defaultWeeklyUsd: 300 };
    }
    if (/\bpro\b/i.test(plan)) {
      return { family, tierKey: 'pro', multiplier: 10, defaultWeeklyUsd: 600 };
    }
    if (/\b(team|enterprise|business|edu)\b/i.test(plan)) {
      return { family, tierKey: 'team', multiplier: 2, defaultWeeklyUsd: 120 };
    }
    if (/\bplus\b/i.test(plan)) {
      return { family, tierKey: 'plus', multiplier: 1, defaultWeeklyUsd: 60 };
    }
    return null;
  }

  if (family === 'plugin' || family.startsWith('plugin:')) {
    if (/\bultra\b/i.test(plan)) {
      return { family, tierKey: 'ultra', multiplier: 2, defaultWeeklyUsd: 1200 };
    }
    if (/\bpro\b/i.test(plan)) {
      return { family, tierKey: 'pro', multiplier: 1, defaultWeeklyUsd: 600 };
    }
    return null;
  }

  if (family === 'zhipu') {
    if (/\bmax\b/i.test(plan)) {
      return { family, tierKey: 'max', multiplier: 4, defaultWeeklyUsd: 240 };
    }
    if (/\bpro\b/i.test(plan)) {
      return { family, tierKey: 'pro', multiplier: 2, defaultWeeklyUsd: 120 };
    }
    if (/\blite\b/i.test(plan)) {
      return { family, tierKey: 'lite', multiplier: 1, defaultWeeklyUsd: 60 };
    }
    return null;
  }

  if (family === 'grok') {
    if (/\bheavy\b/i.test(plan)) {
      return { family, tierKey: 'heavy', multiplier: 10, defaultWeeklyUsd: 600 };
    }
    if (/\b(supergrok|pro|premium)\b/i.test(plan)) {
      return { family, tierKey: 'supergrok', multiplier: 2, defaultWeeklyUsd: 120 };
    }
    return null;
  }

  if (/\b(ultra|heavy)\b/i.test(plan)) {
    return { family, tierKey: 'ultra', multiplier: 4, defaultWeeklyUsd: 240 };
  }
  if (/\bmax\b/i.test(plan)) {
    return { family, tierKey: 'max', multiplier: 4, defaultWeeklyUsd: 240 };
  }
  if (/\bpro\b/i.test(plan)) {
    return { family, tierKey: 'pro', multiplier: 2, defaultWeeklyUsd: 120 };
  }
  if (/\b(plus|lite|basic|starter)\b/i.test(plan)) {
    return { family, tierKey: 'basic', multiplier: 1, defaultWeeklyUsd: 60 };
  }
  return null;
}

export function capacityPlanLabel(family: string | null | undefined, account: {
  planTier?: unknown;
  planType?: unknown;
  planDisplayName?: unknown;
  plan?: unknown;
} | null | undefined): string | null {
  const labels = [account?.planTier, account?.planType, account?.planDisplayName, account?.plan];
  return labels.find((label): label is string =>
    typeof label === 'string' && normalizeCapacityPlanTier(family, label) !== null,
  )?.trim() ?? null;
}

function medianPositive(values: readonly number[]): number | null {
  const sorted = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  return percentileSorted(sorted, 0.5);
}

/**
 * Resolves comparable relative capacity weights across a set of subscription accounts / route
 * members using the 5-level cascade:
 *   1. Own ready calibrated capacity (`fullUsd`, or `fullWeightedTokens` converted cleanly).
 *   2. Calibrated sibling in the same family, quota group, window duration and plan tier.
 *   3. Calibrated sibling in the same family, quota group and duration, scaled by tier multiplier ratio.
 *   4. Static plan-tier weekly USD prior (weights only, no fabricated token display).
 *   5. Unknown tier: median of comparable peers -> overall resolved median -> equal `1` (weights only).
 */
export function resolveMemberCapacityWeights(
  members: readonly CapacityWeightMemberInput[],
): ResolvedMemberCapacity[] {
  if (members.length === 0) return [];

  const parsed = members.map((member) => {
    const family = normalizeFamilyKey(member.family);
    const tier = normalizeCapacityPlanTier(family, member.plan);
    const windowMinutes = member.primaryWindowMinutes === undefined
      ? member.estimate?.windowMinutes ?? null
      : member.primaryWindowMinutes;
    const cohort = JSON.stringify([family, member.quotaGroupKey ?? null, windowMinutes]);
    const est = member.estimate?.status === 'ready' && member.estimate.windowMinutes === windowMinutes
      ? member.estimate : null;
    const shortEst = member.shortEstimate?.status === 'ready' ? member.shortEstimate : null;
    return { member, cohort, tier, est, shortEst };
  });

  // Collect comparable USD-per-weighted-token ratios for unpriced weighted-token estimates.
  const usdPerWeightedByCohort = new Map<string, number[]>();
  for (const row of parsed) {
    const usd = row.est?.fullUsd ?? null;
    const wt = row.est?.fullWeightedTokens ?? null;
    if (usd && usd > 0 && wt && wt > 0) {
      const list = usdPerWeightedByCohort.get(row.cohort) ?? [];
      list.push(usd / wt);
      usdPerWeightedByCohort.set(row.cohort, list);
    }
  }

  // Pass 1: Own calibrated members.
  const direct = parsed.map((row) => {
    if (!row.est) return null;
    const ownUsd = row.est.fullUsd && row.est.fullUsd > 0 ? row.est.fullUsd : null;
    const ownWt = row.est.fullWeightedTokens && row.est.fullWeightedTokens > 0 ? row.est.fullWeightedTokens : null;
    const ownTokens = row.est.fullTokens && row.est.fullTokens > 0 ? row.est.fullTokens : null;
    if (ownUsd !== null) {
      return {
        weight: ownUsd,
        fullUsd: ownUsd,
        fullTokens: ownTokens,
        cohort: row.cohort,
        tier: row.tier,
      };
    }
    if (ownWt !== null) {
      const ratio =
        medianPositive(usdPerWeightedByCohort.get(row.cohort) ?? []) ??
        DEFAULT_USD_PER_MILLION_WEIGHTED_TOKENS / 1_000_000;
      return {
        weight: Math.max(CAPACITY_MIN_FULL_USD, ownWt * ratio),
        fullUsd: null,
        fullTokens: ownTokens,
        cohort: row.cohort,
        tier: row.tier,
      };
    }
    return null;
  });

  // Index calibrated peers by cohort and plan tier, and by cohort across known tiers.
  const byCohortTier = new Map<string, { weights: number[]; usds: number[]; tokens: number[] }>();
  const byCohortWithTier = new Map<string, Array<{ weight: number; fullUsd: number | null; fullTokens: number | null; multiplier: number }>>();
  for (const entry of direct) {
    if (entry?.tier) {
      const key = `${entry.cohort}|${entry.tier.tierKey}`;
      const bucket = byCohortTier.get(key) ?? { weights: [], usds: [], tokens: [] };
      bucket.weights.push(entry.weight);
      if (entry.fullUsd !== null) bucket.usds.push(entry.fullUsd);
      if (entry.fullTokens !== null) bucket.tokens.push(entry.fullTokens);
      byCohortTier.set(key, bucket);

      const peers = byCohortWithTier.get(entry.cohort) ?? [];
      peers.push({
        weight: entry.weight,
        fullUsd: entry.fullUsd,
        fullTokens: entry.fullTokens,
        multiplier: entry.tier.multiplier,
      });
      byCohortWithTier.set(entry.cohort, peers);
    }
  }

  // Pass 2: Resolve every member with calibrated / tier-calibrated / tier-scaled / plan-prior.
  const preliminary = parsed.map((row, index) => {
    const shortFullTokens =
      row.shortEst?.fullTokens && row.shortEst.fullTokens > 0 ? row.shortEst.fullTokens : null;
    const shortFullUsd =
      row.shortEst?.fullUsd && row.shortEst.fullUsd > 0 ? row.shortEst.fullUsd : null;

    const own = direct[index];
    if (own) {
      return {
        id: row.member.id,
        cohort: row.cohort,
        weight: own.weight,
        source: 'calibrated' as CapacityWeightSource,
        fullUsd: own.fullUsd,
        fullTokens: own.fullTokens,
        shortFullTokens,
        shortFullUsd,
      };
    }

    if (row.tier) {
      const sameTier = byCohortTier.get(`${row.cohort}|${row.tier.tierKey}`);
      const borrowedWeight = sameTier ? medianPositive(sameTier.weights) : null;
      if (sameTier && borrowedWeight !== null) {
        return {
          id: row.member.id,
          cohort: row.cohort,
          weight: borrowedWeight,
          source: 'tier-calibrated' as CapacityWeightSource,
          fullUsd: medianPositive(sameTier.usds),
          fullTokens: medianPositive(sameTier.tokens) !== null ? Math.round(medianPositive(sameTier.tokens)!) : null,
          shortFullTokens,
          shortFullUsd,
        };
      }

      const peers = byCohortWithTier.get(row.cohort);
      if (peers && peers.length > 0) {
        const scaledWeights = peers.map((s) => s.weight * (row.tier!.multiplier / s.multiplier));
        const scaledUsds = peers
          .filter((s) => s.fullUsd !== null)
          .map((s) => s.fullUsd! * (row.tier!.multiplier / s.multiplier));
        const scaledTokens = peers
          .filter((s) => s.fullTokens !== null)
          .map((s) => s.fullTokens! * (row.tier!.multiplier / s.multiplier));
        const w = medianPositive(scaledWeights);
        if (w !== null) {
          return {
            id: row.member.id,
            cohort: row.cohort,
            weight: w,
            source: 'tier-scaled' as CapacityWeightSource,
            fullUsd: medianPositive(scaledUsds),
            fullTokens: medianPositive(scaledTokens) !== null ? Math.round(medianPositive(scaledTokens)!) : null,
            shortFullTokens,
            shortFullUsd,
          };
        }
      }

      return {
        id: row.member.id,
        cohort: row.cohort,
        weight: row.tier.defaultWeeklyUsd,
        source: 'plan-prior' as CapacityWeightSource,
        fullUsd: null,
        fullTokens: null,
        shortFullTokens,
        shortFullUsd,
      };
    }

    return {
      id: row.member.id,
      cohort: row.cohort,
      weight: null as number | null,
      source: 'equal' as CapacityWeightSource,
      fullUsd: null,
      fullTokens: null,
      shortFullTokens,
      shortFullUsd,
    };
  });

  // Pass 3: Fill unknown-tier weights using cohort median -> overall median -> 1.
  const knownByCohort = new Map<string, number[]>();
  const allKnownWeights: number[] = [];
  for (const item of preliminary) {
    if (item.weight !== null && item.weight > 0) {
      allKnownWeights.push(item.weight);
      const list = knownByCohort.get(item.cohort) ?? [];
      list.push(item.weight);
      knownByCohort.set(item.cohort, list);
    }
  }
  const overallMedian = medianPositive(allKnownWeights) ?? 1;

  const finalized = preliminary.map((item) => {
    const weight =
      item.weight !== null && item.weight > 0
        ? item.weight
        : (medianPositive(knownByCohort.get(item.cohort) ?? []) ?? overallMedian);
    return { ...item, weight };
  });

  const totalWeight = finalized.reduce((sum, item) => sum + item.weight, 0) || 1;
  return finalized.map((item) => ({
    id: item.id,
    weight: item.weight,
    share: item.weight / totalWeight,
    source: item.source,
    fullUsd: item.fullUsd,
    fullTokens: item.fullTokens,
    shortFullTokens: item.shortFullTokens,
    shortFullUsd: item.shortFullUsd,
  }));
}

const MAX_REMOTE_CAPACITY_ESTIMATES = 32;

function finiteNonNegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Validates and bounds an untrusted `account.capacity` payload arriving over device-link or IPC.
 * Malformed entries are dropped individually; returns `undefined` if nothing valid remains.
 */
export function sanitizeSubscriptionCapacityEstimates(
  raw: unknown,
): SubscriptionCapacityEstimate[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: SubscriptionCapacityEstimate[] = [];
  for (const item of raw.slice(0, MAX_REMOTE_CAPACITY_ESTIMATES)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const poolKey = typeof rec.poolKey === 'string' ? rec.poolKey.trim().slice(0, 128) : '';
    const status = rec.status === 'ready' || rec.status === 'warming' ? rec.status : null;
    const windowMinutes = finiteNonNegative(rec.windowMinutes);
    if (!poolKey || !status || windowMinutes === null || windowMinutes <= 0) continue;
    const poolLabel =
      typeof rec.poolLabel === 'string' && rec.poolLabel.trim()
        ? rec.poolLabel.trim().slice(0, 128)
        : undefined;
    const remainingPercent = finiteNonNegative(rec.remainingPercent);
    const cacheReadRatio = finiteNonNegative(rec.cacheReadRatio);
    const fullUsd = finiteNonNegative(rec.fullUsd);
    const fullTokens = finiteNonNegative(rec.fullTokens);
    const fullWeightedTokens = finiteNonNegative(rec.fullWeightedTokens);
    const remainingWeightedTokens = finiteNonNegative(rec.remainingWeightedTokens);
    // A full-cycle figure is the account's weight in a pool: one beyond what a local estimate can
    // reach would take over the pool's number, so such an entry is dropped like a malformed one.
    if (
      (fullUsd ?? 0) > CAPACITY_MAX_FULL_USD ||
      (fullTokens ?? 0) > CAPACITY_MAX_FULL_TOKENS ||
      (fullWeightedTokens ?? 0) > CAPACITY_MAX_FULL_TOKENS
    ) {
      continue;
    }
    out.push({
      poolKey,
      ...(poolLabel ? { poolLabel } : {}),
      windowMinutes,
      status,
      fullUsd,
      fullTokens,
      ...(fullWeightedTokens !== null ? { fullWeightedTokens } : {}),
      remainingUsd: finiteNonNegative(rec.remainingUsd),
      remainingTokens: finiteNonNegative(rec.remainingTokens),
      ...(remainingWeightedTokens !== null ? { remainingWeightedTokens } : {}),
      remainingPercent: remainingPercent !== null ? Math.min(100, remainingPercent) : null,
      currentWindowUsd: finiteNonNegative(rec.currentWindowUsd) ?? 0,
      currentWindowTokens: finiteNonNegative(rec.currentWindowTokens) ?? 0,
      cacheReadRatio: cacheReadRatio !== null ? Math.min(1, cacheReadRatio) : null,
      sampleCount: Math.min(CAPACITY_MAX_SAMPLES_PER_POOL, Math.floor(finiteNonNegative(rec.sampleCount) ?? 0)),
      observedDeltaPercent: finiteNonNegative(rec.observedDeltaPercent) ?? 0,
      requiredDeltaPercent: finiteNonNegative(rec.requiredDeltaPercent) ?? CAPACITY_REQUIRED_DELTA_PERCENT,
      updatedAtMs: finiteNonNegative(rec.updatedAtMs) ?? 0,
    });
  }
  return out.length > 0 ? out : undefined;
}
