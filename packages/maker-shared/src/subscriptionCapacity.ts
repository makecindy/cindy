import { codexLimitBucketKey, GENERIC_BUCKET_KEYS, type BucketSnapshotLike } from './codexUsageBuckets.js';

export type SubscriptionCapacityStatus = 'ready' | 'warming';

export interface SubscriptionCapacitySample {
  resetsAtMs: number | null;
  deltaPercent: number;
  usd: number;
  tokens: number;
  cacheReadTokens: number;
  weightedTokens?: number;
  fullUsd: number;
  fullTokens: number;
  fullWeightedTokens?: number;
  turnCount: number;
  observedAtMs: number;
}

export type CodexCapacitySource = 'codex-app-server' | 'openai-web';

export interface SubscriptionCapacityActiveWindow {
  quotaSource?: CodexCapacitySource;
  resetsAtMs: number | null;
  windowMinutes: number;
  baselineUsedPercent: number;
  baselineAtMs: number;
  lastUsedPercent: number;
  lastObservedAtMs: number;
  segmentUsd: number;
  segmentTokens: number;
  segmentCacheReadTokens: number;
  segmentWeightedTokens?: number;
  segmentUnpricedTurns?: number;
  segmentTurns: number;
  windowUsd: number;
  windowTokens: number;
  lastTurnAtMs: number | null;
}

export interface SubscriptionCapacityPoolRecord {
  accountScopeKey: string;
  poolKey: string;
  poolLabel?: string;
  windowMinutes: number;
  percentPrecision?: 'integer';
  planTier?: string;
  planTierUpdatedAtMs?: number;
  active: SubscriptionCapacityActiveWindow | null;
  samples: SubscriptionCapacitySample[];
  updatedAtMs: number;
}

export interface SubscriptionCapacityFile {
  codexAccountFingerprints?: Record<string, string>;
  version: 1;
  pools: Record<string, SubscriptionCapacityPoolRecord>;
}

export interface SubscriptionCapacityEstimate {
  poolKey: string;
  poolLabel?: string;
  windowMinutes: number;
  status: SubscriptionCapacityStatus;
  fullUsd: number | null;
  fullTokens: number | null;
  fullWeightedTokens?: number | null;
  remainingUsd: number | null;
  remainingTokens: number | null;
  remainingWeightedTokens?: number | null;
  remainingPercent: number | null;
  currentWindowUsd: number;
  currentWindowTokens: number;
  cacheReadRatio: number | null;
  sampleCount: number;
  observedDeltaPercent: number;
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
  weightedTokens?: number;
  atMs: number;
}

export interface ObserveCapacityQuotaInput {
  quotaSource?: CodexCapacitySource;
  accountScopeKey: string;
  poolKey: string;
  poolLabel?: string;
  usedPercent: number;
  resetsAtMs: number | null;
  windowMinutes: number;
  atMs: number;
  localTurnInFlight?: boolean;
  percentPrecision?: 'integer' | 'decimal';
  planTier?: string | null;
}

export const CAPACITY_WEEKLY_POOL_KEY = 'weekly';
export const CAPACITY_MONTHLY_POOL_KEY = 'monthly';
export const CAPACITY_FIVE_HOUR_POOL_KEY = '5h';

export function capacityShortPoolKey(basePoolKey?: string | null): string {
  if (!basePoolKey || basePoolKey === CAPACITY_WEEKLY_POOL_KEY || basePoolKey === CAPACITY_MONTHLY_POOL_KEY || basePoolKey === CAPACITY_FIVE_HOUR_POOL_KEY) {
    return CAPACITY_FIVE_HOUR_POOL_KEY;
  }
  return basePoolKey.endsWith(':5h') ? basePoolKey : `${basePoolKey}:5h`;
}

export function isShortCapacityPoolKey(poolKey: string): boolean {
  return poolKey === CAPACITY_FIVE_HOUR_POOL_KEY || poolKey.endsWith(':5h');
}

export function primaryCapacityEstimates(
  estimates: readonly SubscriptionCapacityEstimate[],
): SubscriptionCapacityEstimate[] {
  const nonShort = estimates.filter((entry) => !isShortCapacityPoolKey(entry.poolKey));
  return nonShort.length > 0 ? nonShort : [...estimates];
}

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
export const CAPACITY_SAME_RESET_DROP_TOLERANCE_PERCENT = 2;
export const CAPACITY_MIN_FULL_USD = 0.5;
export const CAPACITY_MAX_FULL_USD = 50_000;
export const CAPACITY_MAX_FULL_TOKENS = 10_000_000_000_000;
export const CAPACITY_REGIME_SHIFT_RATIO = 2;
export const CAPACITY_REGIME_SHIFT_CONFIRM_SAMPLES = 2;
export const CAPACITY_REGIME_SHIFT_MIN_PRIOR_SAMPLES = 2;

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

export function normalizeCapacityPoolSlug(raw: string): string {
  const compact = compactCapacityPoolLabel(raw)
    .toLowerCase()
    .match(/[a-z0-9\u4e00-\u9fff]+/g)?.join('-');
  return compact || 'default';
}

export function capacityGroupPoolKey(groupName: string): string {
  return `pool:${normalizeCapacityPoolSlug(groupName)}`;
}

function namedCapacityPools(windowGroupNames: readonly (string | null | undefined)[]): { pools: Set<string>; allNamed: boolean } {
  const pools = new Set<string>();
  let allNamed = true;
  for (const groupName of windowGroupNames) {
    if (groupName) pools.add(capacityGroupPoolKey(groupName));
    else allNamed = false;
  }
  return { pools, allNamed };
}

export function capacityIsPerQuotaGroup(windowGroupNames: readonly (string | null | undefined)[]): boolean {
  const { pools, allNamed } = namedCapacityPools(windowGroupNames);
  return allNamed && pools.size >= 2;
}

export function capacityIsOnePool(windowGroupNames: readonly (string | null | undefined)[]): boolean {
  return namedCapacityPools(windowGroupNames).pools.size <= 1;
}

export function recordCapacityTurn(
  record: SubscriptionCapacityPoolRecord | undefined,
  input: RecordCapacityTurnInput,
): SubscriptionCapacityPoolRecord | undefined {
  const usd = finitePositive(input.usd);
  const tokens = finitePositive(input.tokens);
  const cacheReadTokens = Math.min(tokens, finitePositive(input.cacheReadTokens));
  const weightedTokens = finitePositive(input.weightedTokens);
  if (usd <= 0 && weightedTokens <= 0) return record;
  if (!record || !record.active) return record;
  if (!Number.isFinite(input.atMs)) return record;

  const active = record.active;
  if (input.atMs <= active.baselineAtMs) return record;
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

function sampleCapacityMetric(sample: SubscriptionCapacitySample, useWeighted: boolean): number | null {
  const value = useWeighted ? sample.fullWeightedTokens : sample.fullUsd;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  if (!useWeighted && (sample.usd <= 0 || value < CAPACITY_MIN_FULL_USD)) return null;
  return value;
}

function hasUpwardRegimeShift(
  prior: readonly SubscriptionCapacitySample[],
  recent: readonly SubscriptionCapacitySample[],
  useWeighted: boolean,
): boolean {
  const priorValues = prior
    .map((sample) => sampleCapacityMetric(sample, useWeighted))
    .filter((value): value is number => value !== null)
    .sort((a, b) => a - b);
  if (priorValues.length < CAPACITY_REGIME_SHIFT_MIN_PRIOR_SAMPLES) return false;
  const recentValues = recent.map((sample) => sampleCapacityMetric(sample, useWeighted));
  if (recentValues.some((value) => value === null)) return false;
  const threshold = percentileSorted(priorValues, 0.75) * CAPACITY_REGIME_SHIFT_RATIO;
  return recentValues.every((value) => value! >= threshold);
}

function applyUpwardRegimeShift(samples: SubscriptionCapacitySample[]): SubscriptionCapacitySample[] {
  if (samples.length < CAPACITY_REGIME_SHIFT_MIN_PRIOR_SAMPLES + CAPACITY_REGIME_SHIFT_CONFIRM_SAMPLES) {
    return samples;
  }
  const splitIndex = samples.length - CAPACITY_REGIME_SHIFT_CONFIRM_SAMPLES;
  const prior = samples.slice(0, splitIndex);
  const recent = samples.slice(splitIndex);
  const priorUsd = prior
    .map((sample) => sampleCapacityMetric(sample, false))
    .filter((value): value is number => value !== null)
    .sort((a, b) => a - b);
  const recentUsd = recent.map((sample) => sampleCapacityMetric(sample, false));
  if (priorUsd.length >= CAPACITY_REGIME_SHIFT_MIN_PRIOR_SAMPLES && recentUsd.every((value) => value !== null)) {
    const threshold = percentileSorted(priorUsd, 0.75) * CAPACITY_REGIME_SHIFT_RATIO;
    return recentUsd.every((value) => value! >= threshold) ? recent : samples;
  }
  return hasUpwardRegimeShift(prior, recent, true) ? recent : samples;
}

function isSpecificClaudeMaxTier(tier: string): boolean {
  return tier === 'max-5x' || tier === 'max-20x';
}

export function reconcileObservedPlanTier(
  previousTier: string | null | undefined,
  incomingTier: string | null | undefined,
): { planTier?: string; changed: boolean } {
  const previous = typeof previousTier === 'string' && previousTier.trim() ? previousTier.trim() : undefined;
  const incoming = typeof incomingTier === 'string' && incomingTier.trim() ? incomingTier.trim() : undefined;
  if (!incoming) return { ...(previous ? { planTier: previous } : {}), changed: false };
  if (!previous) return { planTier: incoming, changed: false };
  if (previous === incoming) return { planTier: previous, changed: false };
  if (previous === 'max' && isSpecificClaudeMaxTier(incoming)) return { planTier: incoming, changed: false };
  if (incoming === 'max' && isSpecificClaudeMaxTier(previous)) return { planTier: previous, changed: false };
  return { planTier: incoming, changed: true };
}

export function capacityRecordFloorAtMs(record: SubscriptionCapacityPoolRecord | undefined): number {
  if (!record) return -Infinity;
  return Math.max(
    record.active?.lastObservedAtMs ?? -Infinity,
    record.active?.lastTurnAtMs ?? -Infinity,
    typeof record.planTierUpdatedAtMs === 'number' && Number.isFinite(record.planTierUpdatedAtMs)
      ? record.planTierUpdatedAtMs
      : -Infinity,
  );
}

export function reconcileCapacityRecordPlanTier(
  record: SubscriptionCapacityPoolRecord,
  incomingTier: string | null | undefined,
  atMs?: number,
): { record: SubscriptionCapacityPoolRecord; changed: boolean; samplesCleared: boolean } {
  const validAtMs = typeof atMs === 'number' && Number.isFinite(atMs) ? atMs : undefined;
  if (validAtMs !== undefined && validAtMs < capacityRecordFloorAtMs(record)) {
    return { record, changed: false, samplesCleared: false };
  }
  const { planTier, changed } = reconcileObservedPlanTier(record.planTier, incomingTier);
  if (changed) {
    const watermark = validAtMs !== undefined
      ? Math.max(
          typeof record.planTierUpdatedAtMs === 'number' && Number.isFinite(record.planTierUpdatedAtMs)
            ? record.planTierUpdatedAtMs
            : -Infinity,
          validAtMs,
        )
      : record.planTierUpdatedAtMs;
    return {
      record: {
        ...record,
        ...(planTier ? { planTier } : {}),
        ...(typeof watermark === 'number' && Number.isFinite(watermark) ? { planTierUpdatedAtMs: watermark } : {}),
        active: null,
        samples: [],
        updatedAtMs: validAtMs !== undefined ? Math.max(record.updatedAtMs, validAtMs) : record.updatedAtMs,
      },
      changed: true,
      samplesCleared: record.samples.length > 0,
    };
  }
  if (planTier !== record.planTier) {
    return {
      record: {
        ...record,
        ...(planTier ? { planTier } : {}),
      },
      changed: true,
      samplesCleared: false,
    };
  }
  return { record, changed: false, samplesCleared: false };
}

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
  const planTierUpdate = reconcileObservedPlanTier(record?.planTier, input.planTier);
  const planTierField = planTierUpdate.planTier ? { planTier: planTierUpdate.planTier } : {};

  if (!Number.isFinite(input.usedPercent) || !Number.isFinite(input.atMs)) {
    return {
      sampleEmitted: false,
      record: record ?? {
        accountScopeKey: input.accountScopeKey,
        poolKey: input.poolKey,
        ...(poolLabel ? { poolLabel } : {}),
        windowMinutes,
        ...planTierField,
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

  if (record && atMs < capacityRecordFloorAtMs(record)) {
    return { sampleEmitted: false, record };
  }

  const planTierUpdatedAtMs = planTierUpdate.changed ? atMs : record?.planTierUpdatedAtMs;
  const planTierUpdatedAtField =
    typeof planTierUpdatedAtMs === 'number' && Number.isFinite(planTierUpdatedAtMs)
      ? { planTierUpdatedAtMs }
      : {};

  const windowLengthChanged =
    record !== undefined &&
    record.windowMinutes > 0 &&
    Math.max(record.windowMinutes, windowMinutes) / Math.min(record.windowMinutes, windowMinutes) > 2;
  const resetHistory = windowLengthChanged || planTierUpdate.changed;
  const prior = record?.active;
  const sourceChanged = !!input.quotaSource && !!prior?.quotaSource && input.quotaSource !== prior.quotaSource;
  if (record && prior && sourceChanged && !resetHistory) {
    const previousEnd = prior.resetsAtMs ?? prior.baselineAtMs + prior.windowMinutes * MINUTE_MS;
    const distinctReset = prior.resetsAtMs !== null && resetsAtMs !== null
      && Math.abs(resetsAtMs - prior.resetsAtMs) > CAPACITY_RESET_TOLERANCE_MS;
    if (atMs < previousEnd && !distinctReset) return { sampleEmitted: false, record };
  }
  const existingSamples = resetHistory ? [] : pruneSamples(record?.samples ?? [], atMs, percentPrecision);

  const freshActive = (): SubscriptionCapacityActiveWindow => ({
    resetsAtMs,
    windowMinutes,
    ...(input.quotaSource && { quotaSource: input.quotaSource }),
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

  if (!record || !record.active || resetHistory || sourceChanged || (input.quotaSource && !record.active.quotaSource)) {
    return {
      sampleEmitted: false,
      record: {
        accountScopeKey: input.accountScopeKey,
        poolKey: input.poolKey,
        ...(poolLabel ? { poolLabel } : {}),
        windowMinutes,
        ...precisionField,
        ...planTierField,
        ...planTierUpdatedAtField,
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
        ...planTierField,
        ...planTierUpdatedAtField,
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
    ...(input.quotaSource && { quotaSource: input.quotaSource }),
    resetsAtMs: nextResetsAtMs,
    windowMinutes,
    lastUsedPercent: Math.max(active.lastUsedPercent, usedPercent),
    lastObservedAtMs: Math.max(active.lastObservedAtMs, atMs),
  };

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
        nextSamples = applyUpwardRegimeShift(pruneSamples([...existingSamples, sample], atMs, percentPrecision));
        sampleEmitted = true;
      }
    }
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
      ...planTierField,
      ...planTierUpdatedAtField,
      active: nextActive,
      samples: nextSamples,
      updatedAtMs: Math.max(record.updatedAtMs, atMs),
    },
  };
}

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
          ...(a.quotaSource === 'openai-web' || a.quotaSource === 'codex-app-server' ? { quotaSource: a.quotaSource } : {}),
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

    const planTier =
      typeof item.planTier === 'string' && item.planTier.trim()
        ? item.planTier.trim().slice(0, 64)
        : undefined;
    const planTierUpdatedAtMs =
      typeof item.planTierUpdatedAtMs === 'number' &&
      Number.isFinite(item.planTierUpdatedAtMs) &&
      item.planTierUpdatedAtMs > 0
        ? item.planTierUpdatedAtMs
        : undefined;

    pools[key] = {
      accountScopeKey: item.accountScopeKey.trim(),
      poolKey: item.poolKey.trim(),
      ...(typeof item.poolLabel === 'string' && item.poolLabel.trim()
        ? { poolLabel: item.poolLabel.trim() }
        : {}),
      windowMinutes,
      ...(item.percentPrecision === 'integer' ? { percentPrecision: 'integer' as const } : {}),
      ...(planTier ? { planTier } : {}),
      ...(planTierUpdatedAtMs !== undefined ? { planTierUpdatedAtMs } : {}),
      active,
      samples: samples.slice(-CAPACITY_MAX_SAMPLES_PER_POOL),
      updatedAtMs,
    };
  }
  const bindings = obj.codexAccountFingerprints;
  const fingerprints = Object.fromEntries(Object.entries(bindings && typeof bindings === 'object' ? bindings : {})
    .filter(([key, value]) => key.startsWith('openai:') && typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)));
  return { version: 1, pools, ...(Object.keys(fingerprints).length > 0 && { codexAccountFingerprints: fingerprints }) };
}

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
  family?: string | null;
  plan?: string | null;
  quotaGroupKey?: string | null;
  primaryWindowMinutes?: number | null;
  estimate?: SubscriptionCapacityEstimate | null;
  shortEstimate?: SubscriptionCapacityEstimate | null;
}

export interface ResolvedMemberCapacity {
  id: string;
  weight: number;
  share: number;
  source: CapacityWeightSource;
  fullUsd: number | null;
  fullTokens: number | null;
  shortFullTokens: number | null;
  shortFullUsd: number | null;
}

const DEFAULT_USD_PER_MILLION_WEIGHTED_TOKENS = 3;

function normalizeFamilyKey(raw: string | null | undefined): string {
  const lower = (raw ?? '').trim().toLowerCase();
  if (!lower) return 'unknown';
  const head = lower.split(':')[0]!;
  if (head === 'anthropic' || /^anthropic-sub-[a-f0-9]{8}$/.test(head) || head.startsWith('claude')) return 'claude';
  if (head === 'openai' || /^openai-sub-[a-f0-9]{8}$/.test(head) || head === 'codex' || head.startsWith('chatgpt')) return 'codex';
  if (head === 'xai' || head === 'grok') return 'grok';
  if (lower === 'zhipu' || lower === 'glm' || lower.includes('zhipu') || lower.includes('zai')) return 'zhipu';
  if (lower === 'kimi' || lower.includes('kimi')) return 'kimi';
  if (lower.includes('antigravity') || lower === 'agy' || /:agy(?:$|[~@:])/.test(lower)) return 'plugin:agy';
  if (head === 'acp-plugin' || head === 'plugin') {
    const engine = lower.slice(head.length + 1).split(/[~@]|:account:/)[0];
    return engine ? `plugin:${engine}` : 'plugin';
  }
  return lower;
}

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

export function normalizeCapacityObservedPlanTier(
  familyRaw: string | null | undefined,
  planRaw: string | null | undefined,
): string | null {
  const family = normalizeFamilyKey(familyRaw);
  const plan = (planRaw ?? '').trim().toLowerCase().replace(/×/g, 'x');
  if (!plan) return null;
  if (family === 'claude' && /\bmax\b/i.test(plan) && !/\b(5|20)x\b|max[_\s-]*(5|20)/i.test(plan)) {
    return 'max';
  }
  const tier = normalizeCapacityPlanTier(family, plan);
  if (tier) return tier.tierKey;
  if (/\bfree\b/i.test(plan)) return 'free';
  return null;
}

export function resolveCapacityObservedPlanTier(
  familyRaw: string | null | undefined,
  candidates: readonly unknown[],
): string | null {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const tier = normalizeCapacityObservedPlanTier(familyRaw, candidate);
    if (tier) return tier;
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
