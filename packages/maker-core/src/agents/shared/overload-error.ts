export const UPSTREAM_OVERLOAD_REASON = 'upstream-overload';

export type OverloadErrorKind = 'capacity' | 'overloaded';

export interface OverloadError {
  kind: OverloadErrorKind;
}

export function parseOverloadError(
  message: string,
  errorStatus?: number,
  codexErrorInfoTag?: string,
): OverloadError | null {
  if (codexErrorInfoTag === 'serverOverloaded') return { kind: 'capacity' };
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
  codexErrorInfoTag?: string,
): boolean {
  return parseOverloadError(message, errorStatus, codexErrorInfoTag) !== null;
}

export const OVERLOAD_RETRY_MAX_ATTEMPTS = 4;

const OVERLOAD_RETRY_BASE_DELAY_MS = 2_000;
const OVERLOAD_RETRY_MAX_DELAY_MS = 30_000;
const OVERLOAD_RETRY_JITTER_RATIO = 0.25;

export function overloadRetryDelayMs(attempt: number, random: () => number = Math.random): number {
  const exponent = Math.max(0, attempt - 1);
  const base = Math.min(
    OVERLOAD_RETRY_BASE_DELAY_MS * 2 ** exponent,
    OVERLOAD_RETRY_MAX_DELAY_MS,
  );
  const factor = 1 + (random() * 2 - 1) * OVERLOAD_RETRY_JITTER_RATIO;
  return Math.min(Math.round(base * factor), OVERLOAD_RETRY_MAX_DELAY_MS);
}

const OVERLOAD_RETRY_PROGRESS_RE = /\(auto-retry\s+(\d+)\s*\/\s*(\d+)\)\s*$/;

export function formatOverloadRetryMessage(
  message: string,
  attempt: number,
  maxAttempts: number,
): string {
  return `${message} (auto-retry ${attempt}/${maxAttempts})`;
}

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
