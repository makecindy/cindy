import { matchesDeterministicUsageExhaustionText } from '@cindy/maker-shared/error-redaction';

import {
  codexErrorInfoTag,
  type CodexErrorInfo,
} from './app-server/protocol.js';

export const TERMINAL_RATE_LIMIT_RETRY_MAX_ATTEMPTS = 2;
export const TERMINAL_RATE_LIMIT_RETRY_REASON = 'terminal-rate-limit-retry';

const TERMINAL_RATE_LIMIT_RETRY_BASE_DELAY_MS = 15_000;
const TERMINAL_RATE_LIMIT_RETRY_MAX_DELAY_MS = 30_000;
const TERMINAL_RATE_LIMIT_RETRY_JITTER_RATIO = 0.25;
const TERMINAL_RATE_LIMIT_RETRY_PROGRESS_RE =
  /\(rate-limit-retry\s+(\d+)\s*\/\s*(\d+)\)\s*$/;

const RETRY_LIMIT_EXHAUSTED_PATTERN =
  /\b(?:exceeded\s+(?:the\s+)?retry\s+limit|retry\s+limit\s+exceeded|too\s+many\s+failed\s+attempts)\b/i;

export function parseTerminalRateLimitRetryProgress(
  message: string,
  reason?: string | null,
): { attempt: number; maxAttempts: number } | null {
  if (reason !== TERMINAL_RATE_LIMIT_RETRY_REASON) return null;
  const match = TERMINAL_RATE_LIMIT_RETRY_PROGRESS_RE.exec(message);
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

function responseTooManyFailedAttemptsStatus(
  info: CodexErrorInfo | null | undefined,
): number | undefined {
  if (!info || typeof info !== 'object' || Array.isArray(info)) return undefined;
  if (!('responseTooManyFailedAttempts' in info)) return undefined;
  const detail = info.responseTooManyFailedAttempts;
  return typeof detail?.httpStatusCode === 'number'
    ? detail.httpStatusCode
    : undefined;
}

export function isTerminalRateLimitRetryExhaustion(
  message: string,
  errorStatus: number | undefined,
  info: CodexErrorInfo | null | undefined,
): boolean {
  const tag = codexErrorInfoTag(info);
  if (tag === 'usageLimitExceeded' || tag === 'sessionBudgetExceeded') return false;
  if (matchesDeterministicUsageExhaustionText(message)) {
    return false;
  }
  const status =
    responseTooManyFailedAttemptsStatus(info) ??
    errorStatus ??
    (tag === 'rateLimitExceeded' ? 429 : undefined);
  if (status !== 429) return false;
  return (
    tag === 'responseTooManyFailedAttempts' ||
    RETRY_LIMIT_EXHAUSTED_PATTERN.test(message)
  );
}

export function terminalRateLimitRetryDelayMs(
  attempt: number,
  random: () => number = Math.random,
): number {
  const exponent = Math.max(0, attempt - 1);
  const base = Math.min(
    TERMINAL_RATE_LIMIT_RETRY_BASE_DELAY_MS * 2 ** exponent,
    TERMINAL_RATE_LIMIT_RETRY_MAX_DELAY_MS,
  );
  const factor =
    1 + (random() * 2 - 1) * TERMINAL_RATE_LIMIT_RETRY_JITTER_RATIO;
  return Math.min(
    Math.round(base * factor),
    TERMINAL_RATE_LIMIT_RETRY_MAX_DELAY_MS,
  );
}

export function formatTerminalRateLimitRetryMessage(
  message: string,
  attempt: number,
  maxAttempts: number,
): string {
  return `${message} (rate-limit-retry ${attempt}/${maxAttempts})`;
}
