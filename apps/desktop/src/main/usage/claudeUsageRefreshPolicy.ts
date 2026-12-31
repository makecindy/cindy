import type { SystemPresence } from '../sleepAware.js';
import { nextExponentialBackoffMs, type AdaptiveQuotaRefreshTiming } from './adaptiveQuotaRefresh.js';

export type ClaudeUsageFailureKind = 'auth' | 'rate-limited' | 'other';

export const CLAUDE_USAGE_JITTER_RATIO = 1 / 3;
export const CLAUDE_USAGE_RATE_LIMIT_BACKOFF_MS = 60 * 60_000;

const RATE_LIMITED_PATTERN = /\b429\b|\brate_limit_error\b|too many requests/i;
const AUTH_PATTERN =
  /\b40[13]\b|unauthori[sz]ed|\bauthentication_error\b|\bpermission_error\b|\binvalid_grant\b|\baccess_denied\b|token (?:has )?expired|not logged in|\/login\b/i;

export function classifyClaudeUsageFailure(error: unknown): ClaudeUsageFailureKind {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (RATE_LIMITED_PATTERN.test(message)) return 'rate-limited';
  return AUTH_PATTERN.test(message) ? 'auth' : 'other';
}

export function withClaudeUsageJitter(durationMs: number, sample: number): number {
  return durationMs + Math.floor(durationMs * CLAUDE_USAGE_JITTER_RATIO * sample);
}

export function jitterClaudeUsageTiming(
  timing: AdaptiveQuotaRefreshTiming,
  sample: number,
): AdaptiveQuotaRefreshTiming {
  return {
    ...timing,
    activeThrottleMs: withClaudeUsageJitter(timing.activeThrottleMs, sample),
    idleThrottleMs: withClaudeUsageJitter(timing.idleThrottleMs, sample),
  };
}

export function nextClaudeUsageBackoff(input: {
  kind: ClaudeUsageFailureKind;
  backoffMs: number;
  timing: Pick<AdaptiveQuotaRefreshTiming, 'failureBackoffInitialMs' | 'failureBackoffMaxMs'>;
  sample: number;
}): { backoffMs: number; delayMs: number } {
  const backoffMs = nextExponentialBackoffMs(input.backoffMs, input.timing);
  const baseMs = input.kind === 'rate-limited' && backoffMs > 0
    ? Math.max(backoffMs, CLAUDE_USAGE_RATE_LIMIT_BACKOFF_MS)
    : backoffMs;
  return { backoffMs, delayMs: withClaudeUsageJitter(baseMs, input.sample) };
}

export function isClaudeUsageAuthHeld(authFailedSeq: number | undefined, activitySeq: number): boolean {
  return authFailedSeq !== undefined && activitySeq <= authFailedSeq;
}

export function effectiveClaudeUsageBackoffUntil(input: {
  authFailedSeq: number | undefined;
  activitySeq: number;
  backoffUntil: number;
}): number {
  return input.authFailedSeq !== undefined && input.activitySeq > input.authFailedSeq
    ? 0
    : input.backoffUntil;
}

export function isClaudeUsageHeldByPresence(input: {
  presence: SystemPresence;
  background: boolean;
  hasActivity: boolean;
}): boolean {
  if (input.presence === 'asleep') return true;
  return input.presence === 'locked' && input.background && !input.hasActivity;
}
