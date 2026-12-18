import { PROVIDER_GROUP_USAGE_MAX_AGE_MS } from '../provider-group/usage.js';

export interface AdaptiveQuotaRefreshTiming {
  activeThrottleMs: number;
  idleThrottleMs: number;
  resetMinIntervalMs: number;
  failureBackoffInitialMs: number;
  failureBackoffMaxMs: number;
}

export const ADAPTIVE_QUOTA_TIERS = {
  subscriptionWeb: {
    activeThrottleMs: 5 * 60_000,
    idleThrottleMs: 30 * 60_000,
    resetMinIntervalMs: 5 * 60_000,
    failureBackoffInitialMs: 5 * 60_000,
    failureBackoffMaxMs: 30 * 60_000,
  },
  xaiSubscription: {
    activeThrottleMs: 3 * 60_000,
    idleThrottleMs: 25 * 60_000,
    resetMinIntervalMs: 3 * 60_000,
    failureBackoffInitialMs: 5 * 60_000,
    failureBackoffMaxMs: 30 * 60_000,
  },
  claudeCli: {
    activeThrottleMs: 3 * 60_000,
    idleThrottleMs: 30 * 60_000,
    resetMinIntervalMs: 3 * 60_000,
    failureBackoffInitialMs: 5 * 60_000,
    failureBackoffMaxMs: 30 * 60_000,
  },
  openAiSubscription: {
    activeThrottleMs: 3 * 60_000,
    idleThrottleMs: PROVIDER_GROUP_USAGE_MAX_AGE_MS,
    resetMinIntervalMs: 3 * 60_000,
    failureBackoffInitialMs: 5 * 60_000,
    failureBackoffMaxMs: 30 * 60_000,
  },
  pluginHarness: {
    activeThrottleMs: 3 * 60_000,
    idleThrottleMs: 30 * 60_000,
    resetMinIntervalMs: 3 * 60_000,
    failureBackoffInitialMs: 5 * 60_000,
    failureBackoffMaxMs: 30 * 60_000,
  },
  officialProviderApi: {
    activeThrottleMs: 2 * 60_000,
    idleThrottleMs: 30 * 60_000,
    resetMinIntervalMs: 15_000,
    failureBackoffInitialMs: 5 * 60_000,
    failureBackoffMaxMs: 30 * 60_000,
  },
} as const satisfies Record<string, AdaptiveQuotaRefreshTiming>;

export interface AdaptiveQuotaRefreshInput {
  now: number;
  lastRefreshAt: number;
  hasActivitySinceRefresh: boolean;
  resetsAtMs?: readonly (number | null | undefined)[];
  backoffUntil?: number;
  timing: Pick<AdaptiveQuotaRefreshTiming, 'activeThrottleMs' | 'idleThrottleMs' | 'resetMinIntervalMs'>;
  treatAsActive?: boolean;
}

const CLOCK_BACKWARD_TOLERANCE_MS = 60_000;
export const MANUAL_QUOTA_REFRESH_COOLDOWN_MS = 15_000;

export function shouldAllowManualQuotaRefresh(input: {
  now: number;
  lastAttemptAt: number;
  cooldownMs?: number;
}): boolean {
  const { now, lastAttemptAt } = input;
  const cooldownMs = input.cooldownMs ?? MANUAL_QUOTA_REFRESH_COOLDOWN_MS;
  if (!Number.isFinite(lastAttemptAt) || lastAttemptAt <= 0) return true;
  if (lastAttemptAt > now + CLOCK_BACKWARD_TOLERANCE_MS) return true;
  return now - lastAttemptAt >= cooldownMs;
}

export function adaptiveQuotaRefreshDeadline(input: AdaptiveQuotaRefreshInput): number {
  const { now, lastRefreshAt, timing } = input;
  if (input.backoffUntil !== undefined && input.backoffUntil > 0) return Math.max(input.backoffUntil, now);
  if (!Number.isFinite(lastRefreshAt) || lastRefreshAt <= 0) return now;
  if (lastRefreshAt > now + CLOCK_BACKWARD_TOLERANCE_MS) return now;
  const age = Math.max(0, now - lastRefreshAt);
  if (input.resetsAtMs && age >= timing.resetMinIntervalMs) {
    for (const resetAt of input.resetsAtMs) {
      if (typeof resetAt === 'number' && Number.isFinite(resetAt) && resetAt > lastRefreshAt && resetAt <= now) {
        return now;
      }
    }
  }
  const ttl = input.hasActivitySinceRefresh || input.treatAsActive === true
    ? timing.activeThrottleMs
    : timing.idleThrottleMs;
  return lastRefreshAt + ttl;
}

export function shouldRefreshAdaptiveQuota(input: AdaptiveQuotaRefreshInput): boolean {
  return input.now >= adaptiveQuotaRefreshDeadline(input);
}

export function nextExponentialBackoffMs(
  currentBackoffMs: number,
  timing: Pick<AdaptiveQuotaRefreshTiming, 'failureBackoffInitialMs' | 'failureBackoffMaxMs'>,
): number {
  if (timing.failureBackoffInitialMs <= 0 || timing.failureBackoffMaxMs <= 0) return 0;
  return currentBackoffMs > 0
    ? Math.min(currentBackoffMs * 2, timing.failureBackoffMaxMs)
    : Math.min(timing.failureBackoffInitialMs, timing.failureBackoffMaxMs);
}

export function epochSecondsToMs(seconds: number | null | undefined): number | null {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
    ? seconds * 1000
    : null;
}
