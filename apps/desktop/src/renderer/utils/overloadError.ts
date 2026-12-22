export type OverloadErrorKind = 'capacity' | 'overloaded';

export const UPSTREAM_OVERLOAD_REASON = 'upstream-overload';

export function parseOverloadError(
  message: string,
  errorStatus?: number,
  reason?: string | null,
): { kind: OverloadErrorKind } | null {
  if (reason === UPSTREAM_OVERLOAD_REASON || reason === 'acp-overloaded') return { kind: 'capacity' };
  if (errorStatus === 529) return { kind: 'overloaded' };
  if (/\bat capacity\b/i.test(message) || /\bcurrently overloaded\b/i.test(message)) {
    return { kind: 'capacity' };
  }
  if (/\boverloaded_error\b|(?<!- free space on that volume: )\b529\b/.test(message)) return { kind: 'overloaded' };
  return null;
}

export function isOverloadErrorMessage(
  message: string,
  errorStatus?: number,
  reason?: string | null,
): boolean {
  return parseOverloadError(message, errorStatus, reason) !== null;
}

const OVERLOAD_RETRY_PROGRESS_RE = /\(auto-retry\s+(\d+)\s*\/\s*(\d+)\)\s*(?:\(HTTP [1-5]\d{2}\)\s*)?$/;

export function parseOverloadRetryProgress(
  message: string,
): { attempt: number; maxAttempts: number } | null {
  const match = OVERLOAD_RETRY_PROGRESS_RE.exec(message);
  if (!match) return null;
  const attempt = Number(match[1]);
  const maxAttempts = Number(match[2]);
  if (
    !Number.isSafeInteger(attempt) ||
    !Number.isSafeInteger(maxAttempts) ||
    attempt < 1 ||
    maxAttempts < attempt
  ) {
    return null;
  }
  return { attempt, maxAttempts };
}

export function matchesOverloadRetryError(message: string, reason: string | null | undefined, original: unknown): boolean {
  if (typeof original !== 'string' || !original.trim() || !isOverloadErrorMessage(message, undefined, reason)) return false;
  const raw = original.trim();
  const withoutRetry = message.replace(OVERLOAD_RETRY_PROGRESS_RE, '').trim();
  return withoutRetry === raw || withoutRetry.replace(/ \(HTTP [1-5]\d{2}\)$/, '').trim() === raw;
}

export const GOAL_OVERLOAD_LAST_REASON = 'model service at capacity';
export const GOAL_NETWORK_OUTAGE_LAST_REASON = 'network unavailable';

export function isGoalCapacityBackoff(
  status: string | null | undefined,
  lastReason: string | null | undefined,
): boolean {
  return status === 'usageLimited' && lastReason === GOAL_OVERLOAD_LAST_REASON;
}

export function isGoalNetworkWaiting(
  status: string | null | undefined,
  lastReason: string | null | undefined,
): boolean {
  return status === 'usageLimited' && lastReason === GOAL_NETWORK_OUTAGE_LAST_REASON;
}
