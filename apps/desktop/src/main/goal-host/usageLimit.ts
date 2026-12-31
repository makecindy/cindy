import { UPSTREAM_OVERLOAD_REASON } from '@cindy/maker-core';
import { ACP_ACTION_REQUIRED_REASON, ACP_POLICY_REFUSAL_REASON, isProviderSafetyRefusalError } from '@cindy/maker-shared/error-redaction';
import {
  extractUsageLimitRecoveryHint,
  isBillingDepletionError,
  isChineseRateLimitMessage,
  isClaudeUsageLimitMessage,
  type UsageLimitRecoveryParseOptions,
} from '../../shared/usageLimitRecovery.js';
import {
  NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS,
  NETWORK_RECOVERY_MAX_WAIT_MS,
  NETWORK_RECOVERY_PROBE_BACKOFF_MS,
  classifyNetworkRecoveryReason,
} from '../maker-ipc/networkRecoveryAutoResume.js';

export function classifyTurnUsageLimit(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const d = data as {
    sdkError?: unknown;
    reason?: unknown;
    message?: unknown;
    errorStatus?: unknown;
    usageLimit?: unknown;
    codexErrorInfo?: unknown;
  };
  const msg = typeof d.message === 'string' ? d.message : '';
  if (
    d.reason === ACP_ACTION_REQUIRED_REASON ||
    d.reason === ACP_POLICY_REFUSAL_REASON ||
    d.codexErrorInfo === 'cyberPolicy' ||
    d.codexErrorInfo === 'misalignmentPolicyViolation' ||
    d.sdkError === 'content_filter' ||
    isProviderSafetyRefusalError(msg, d.reason)
  ) {
    return false;
  }
  if (isBillingDepletionError(data)) return false;
  if (d.sdkError === 'rate_limit') return true;
  if (d.codexErrorInfo === 'usageLimitExceeded' || d.codexErrorInfo === 'rateLimitExceeded') return true;
  if (d.reason === 'acp-usage-limit') return true;
  if (/\[1308\]\s*\[已达到\s*(?:5\s*小时|每周)的使用上限/.test(msg)) return true;
  if (d.usageLimit === true) return true;
  if (d.errorStatus === 429 || d.errorStatus === 529) return true;
  return isClaudeUsageLimitMessage(msg)
    || isChineseRateLimitMessage(msg)
    || /rate.?limit|usage.?limit|quota|too\s*many\s*requests/i.test(msg);
}

export function readStructuredUsageResetAt(data: unknown): number | null {
  if (!data || typeof data !== 'object') return null;
  const v = (data as { usageResetAt?: unknown }).usageResetAt;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

export function readTurnUsageResetAt(
  data: unknown,
  nowMs = Date.now(),
  opts?: UsageLimitRecoveryParseOptions,
): number | null {
  return (
    readStructuredUsageResetAt(data) ??
    extractUsageLimitRecoveryHint(data, nowMs, opts)?.resetAtMs ??
    null
  );
}

export function classifyTurnOverload(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const d = data as { message?: unknown; errorStatus?: unknown; codexErrorInfo?: unknown; reason?: unknown };
  if (d.reason === ACP_ACTION_REQUIRED_REASON || d.reason === ACP_POLICY_REFUSAL_REASON || isBillingDepletionError(data)) return false;
  if (d.codexErrorInfo === 'serverOverloaded') return true;
  if (d.reason === UPSTREAM_OVERLOAD_REASON || d.reason === 'acp-overloaded') return true;
  if (d.errorStatus === 529) return true;
  const msg = typeof d.message === 'string' ? d.message : '';
  return /\bat capacity\b|\boverloaded_error\b|\bcurrently overloaded\b/i.test(msg);
}

export const OVERLOAD_RESUME_DELAY_MS = 60_000;

export const MAX_CONSECUTIVE_OVERLOAD_TURNS = 3;

export const GOAL_RESUME_LAUNCH_RETRY_BACKOFF_MS: readonly number[] = [
  5_000,
  30_000,
  2 * 60_000,
  10 * 60_000,
  30 * 60_000,
];

export const OVERLOAD_LAST_REASON = 'model service at capacity';

export const NETWORK_OUTAGE_LAST_REASON = 'network unavailable';
export const GOAL_NETWORK_RECOVERY_BACKOFF_MS = NETWORK_RECOVERY_PROBE_BACKOFF_MS;
export const GOAL_NETWORK_RECOVERY_MAX_WAIT_MS = NETWORK_RECOVERY_MAX_WAIT_MS;
export const GOAL_NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS = NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS;

export function classifyTurnNetworkOutage(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const d = data as {
    message?: unknown;
    reason?: unknown;
    code?: unknown;
    sdkError?: unknown;
    errorStatus?: unknown;
    codexErrorInfo?: unknown;
    usageLimit?: unknown;
    toolLoop?: unknown;
    outputLimit?: unknown;
  };
  return (
    classifyNetworkRecoveryReason({
      message: typeof d.message === 'string' ? d.message : undefined,
      reason: typeof d.reason === 'string' ? d.reason : undefined,
      code: typeof d.code === 'string' ? d.code : undefined,
      sdkError: typeof d.sdkError === 'string' ? d.sdkError : undefined,
      errorStatus: typeof d.errorStatus === 'number' ? d.errorStatus : undefined,
      codexErrorInfo: typeof d.codexErrorInfo === 'string' ? d.codexErrorInfo : undefined,
      usageLimit: typeof d.usageLimit === 'boolean' ? d.usageLimit : undefined,
      toolLoop: d.toolLoop as never,
      outputLimit: d.outputLimit as never,
    }) !== null
  );
}
