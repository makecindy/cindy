import {
  ACP_ACTION_REQUIRED_REASON,
  ACP_POLICY_REFUSAL_REASON,
  hasExplicitPaymentRequiredText,
  isAccountUsageLimitReachedText,
  isProviderSafetyRefusalError,
  readProviderAccountLimitCode,
  REQUEST_BUDGET_EXCEEDED_REASON,
} from '@cindy/maker-shared/error-redaction';
import { parseChineseTimeOfDayResetAt } from '@cindy/maker-shared/usage-limit-reset';
import { pluginEngineKeyFromProviderId } from './pluginEngines.js';

export function readAcpUsageLimitAttribution(data: unknown): { providerId?: string; usageResetAt?: number } {
  const detail = asRecord(data);
  if (detail?.reason !== 'acp-usage-limit') return {};
  const { providerId, usageResetAt } = detail;
  return {
    ...(typeof providerId === 'string' && pluginEngineKeyFromProviderId(providerId) ? { providerId } : {}),
    ...(typeof usageResetAt === 'number' && Number.isSafeInteger(usageResetAt) && usageResetAt > 0 ? { usageResetAt } : {}),
  };
}

export const PROVIDER_QUOTA_REASONS: ReadonlySet<string> = new Set(['provider_quota_limit', REQUEST_BUDGET_EXCEEDED_REASON]);

export interface UsageLimitRecoveryHint {
  resetAtMs: number | null;
  isAccountUsageLimit?: boolean;
  planType?: string;
}

type UnknownRecord = Record<string, unknown>;

const ABSOLUTE_RESET_KEYS = new Set([
  'resetat',
  'resetatms',
  'reset_at',
  'resetsat',
  'resets_at',
  'usageresetat',
  'usageresetatms',
  'usage_reset_at',
]);

const RETRY_AFTER_MS_KEYS = new Set(['retryafterms', 'retry_after_ms']);
const RETRY_AFTER_SECONDS_KEYS = new Set([
  'retryafter',
  'retryafterseconds',
  'retry_after',
  'retry_after_seconds',
]);
const PLAN_TYPE_KEYS = new Set(['plantype', 'plan_type']);
const EXPLICIT_ACCOUNT_USAGE_LIMIT_PATTERN = /\busage_limit_reached\b|\busageLimitExceeded\b|\[SUBSCRIPTION_ACCOUNT_LIMITED\]/;
const CHINESE_RATE_LIMIT_PATTERN = /(?:触发?限流|请求(?:过于|太)?频繁|访问(?:过于)?频繁|频率(?:限制|过高)|请求(?:次数)?(?:过多|频繁))/;

export function isChineseRateLimitMessage(message: string): boolean {
  return CHINESE_RATE_LIMIT_PATTERN.test(message);
}

export function isClaudeUsageLimitMessage(message: string): boolean {
  return /\byou(?:'|’)ve\s+hit\s+your\s+(?:(?:session|weekly|5[- ]hour)\s+)?limit\b/i.test(message);
}

function asRecord(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null;
}

function collectRecords(root: UnknownRecord): UnknownRecord[] {
  const records: UnknownRecord[] = [];
  const queue: Array<{ record: UnknownRecord; depth: number }> = [{ record: root, depth: 0 }];
  const seen = new Set<UnknownRecord>();
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || seen.has(current.record)) continue;
    seen.add(current.record);
    records.push(current.record);
    if (current.depth >= 2) continue;
    for (const value of Object.values(current.record)) {
      const nested = asRecord(value);
      if (nested) queue.push({ record: nested, depth: current.depth + 1 });
    }
  }
  return records;
}

function collectText(records: readonly UnknownRecord[]): string {
  const parts: string[] = [];
  for (const record of records) {
    for (const value of Object.values(record)) {
      if (typeof value === 'string') parts.push(value);
    }
  }
  return parts.join('\n');
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function normalizeAbsoluteTimestamp(value: unknown, nowMs: number): number | null {
  const numeric = finiteNumber(value);
  if (numeric !== null) {
    const timestamp = numeric >= 100_000_000_000 ? numeric : numeric * 1000;
    return timestamp > nowMs ? timestamp : null;
  }
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > nowMs ? parsed : null;
}

function parseStructuredResetAt(records: readonly UnknownRecord[], nowMs: number): number | null {
  for (const record of records) {
    for (const [rawKey, value] of Object.entries(record)) {
      const key = rawKey.toLowerCase();
      if (ABSOLUTE_RESET_KEYS.has(key)) {
        const parsed = normalizeAbsoluteTimestamp(value, nowMs);
        if (parsed !== null) return parsed;
      }
      if (RETRY_AFTER_MS_KEYS.has(key)) {
        const delay = finiteNumber(value);
        if (delay !== null && delay > 0) return nowMs + delay;
      }
      if (RETRY_AFTER_SECONDS_KEYS.has(key)) {
        const delay = finiteNumber(value);
        if (delay !== null && delay > 0) return nowMs + delay * 1000;
      }
    }
  }
  return null;
}

const REPORTED_PROVIDER_STATUS_PREFIX =
  /^\s*(?:HTTP\s+([45]\d{2})\b|([45]\d{2})\s*:|[^:{}\r\n]{1,128}? API error \(([45]\d{2})\):)/i;

export function hasReported429StatusPrefix(prefix: string, complete = false): boolean {
  const match = REPORTED_PROVIDER_STATUS_PREFIX.exec(prefix);
  return match !== null && Number(match[1] ?? match[2] ?? match[3]) === 429
    && (!complete || /^\s*:?\s*$/.test(prefix.slice(match[0].length)));
}

export function readProviderInsufficientQuotaResetAt(
  message: string | undefined,
  errorStatus: number | undefined,
  nowMs: number,
): number | null {
  if (errorStatus !== undefined && errorStatus !== 429) return null;
  const text = message ?? '';
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace < 0 || lastBrace <= firstBrace) return null;
  if (errorStatus === undefined && !hasReported429StatusPrefix(text.slice(0, firstBrace))) return null;
  const body = text.slice(firstBrace, lastBrace + 1);
  let response: unknown;
  try {
    response = JSON.parse(body);
  } catch {
    return null;
  }
  const root = asRecord(response);
  if (!root || readProviderAccountLimitCode(429, body) !== 'insufficient_quota') return null;
  return parseStructuredResetAt(collectRecords(root), nowMs);
}

function normalizePlanType(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return normalized && normalized.length <= 64 ? normalized : null;
}

function parsePlanType(records: readonly UnknownRecord[], text: string): string | null {
  for (const record of records) {
    for (const [rawKey, value] of Object.entries(record)) {
      if (!PLAN_TYPE_KEYS.has(rawKey.toLowerCase())) continue;
      const normalized = normalizePlanType(value);
      if (normalized) return normalized;
    }
  }

  const textMatch = text.match(/["']?plan[_-]?type["']?\s*[:=]\s*["']?([a-z0-9_-]+)["']?/i);
  return normalizePlanType(textMatch?.[1]);
}

function parseRelativeResetAt(text: string, nowMs: number): number | null {
  const relative = text.match(
    /(?:resets?|retry(?:\s+after)?|try\s+again)\s+(?:in\s+)?(?:~\s*|about\s+)?((?:\d+(?:\.\d+)?\s*(?:milliseconds?|msecs?|ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])\s*)+)/i,
  );
  if (!relative) return null;
  let delayMs = 0;
  for (const part of relative[1].matchAll(
    /(\d+(?:\.\d+)?)\s*(milliseconds?|msecs?|ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/gi,
  )) {
    const unit = part[2].toLowerCase();
    let multiplier = 1000;
    if (unit.startsWith('ms') || unit.startsWith('milli')) multiplier = 1;
    else if (unit.startsWith('d')) multiplier = 86_400_000;
    else if (unit.startsWith('h')) multiplier = 3_600_000;
    else if (unit.startsWith('m')) multiplier = 60_000;
    delayMs += Number(part[1]) * multiplier;
  }
  delayMs = Math.round(delayMs);
  return delayMs > 0 ? nowMs + delayMs : null;
}

function partsInTimeZone(timestamp: number, timeZone: string): Record<string, number> | null {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      hourCycle: 'h23',
    });
    const parts: Record<string, number> = {};
    for (const part of formatter.formatToParts(new Date(timestamp))) {
      if (
        part.type !== 'year' &&
        part.type !== 'month' &&
        part.type !== 'day' &&
        part.type !== 'hour' &&
        part.type !== 'minute' &&
        part.type !== 'second'
      ) {
        continue;
      }
      const value = Number(part.value);
      if (!Number.isFinite(value)) continue;
      parts[part.type] = part.type === 'hour' && value === 24 ? 0 : value;
    }
    return parts;
  } catch {
    return null;
  }
}

function zonedDateTimeToMs(
  input: { year: number; month: number; day: number; hour: number; minute: number },
  timeZone: string,
): number | null {
  const targetAsUtc = Date.UTC(input.year, input.month - 1, input.day, input.hour, input.minute, 0);
  let guess = targetAsUtc;
  for (let i = 0; i < 3; i += 1) {
    const actual = partsInTimeZone(guess, timeZone);
    if (!actual) return null;
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second,
    );
    guess += targetAsUtc - actualAsUtc;
  }
  const verified = partsInTimeZone(guess, timeZone);
  if (
    !verified ||
    verified.year !== input.year ||
    verified.month !== input.month ||
    verified.day !== input.day ||
    verified.hour !== input.hour ||
    verified.minute !== input.minute
  ) {
    return null;
  }
  return guess;
}

const MONTH_INDEX: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

export interface UsageLimitRecoveryParseOptions {
  localTimeZoneTrusted?: boolean;
}

function parseTimeOfDayResetAt(
  text: string,
  nowMs: number,
  opts?: UsageLimitRecoveryParseOptions,
): number | null {
  const match = text.match(
    /\b(?:resets?(?:\s+at)?|try\s+again\s+at)\s+(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,\s*(\d{4})\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b(?:\s*\(([^)]+)\))?/i,
  );
  if (!match) return null;
  let hour = Number(match[4]);
  const minute = Number(match[5] ?? 0);
  if (hour < 1 || hour > 12 || minute > 59) return null;
  const meridiem = match[6].toLowerCase();
  if (hour === 12) hour = 0;
  if (meridiem === 'pm') hour += 12;
  const explicitTimeZone = match[7]?.trim();
  if (!explicitTimeZone && opts?.localTimeZoneTrusted === false) return null;
  const timeZone =
    explicitTimeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

  if (match[1]) {
    const month = MONTH_INDEX[match[1].toLowerCase()];
    const day = Number(match[2]);
    const year = Number(match[3]);
    if (!month || day < 1 || day > 31) return null;
    const candidate = zonedDateTimeToMs({ year, month, day, hour, minute }, timeZone);
    return candidate !== null && candidate > nowMs ? candidate : null;
  }

  const current = partsInTimeZone(nowMs, timeZone);
  if (!current) return null;
  if (match[5] !== undefined && hour === current.hour && minute === current.minute) return nowMs;

  for (let dayOffset = 0; dayOffset <= 1; dayOffset += 1) {
    const date = new Date(Date.UTC(current.year, current.month - 1, current.day + dayOffset));
    const candidate = zonedDateTimeToMs(
      {
        year: date.getUTCFullYear(),
        month: date.getUTCMonth() + 1,
        day: date.getUTCDate(),
        hour,
        minute,
      },
      timeZone,
    );
    if (candidate !== null && candidate > nowMs) return candidate;
  }
  return null;
}

function parseTextResetAt(
  text: string,
  nowMs: number,
  opts?: UsageLimitRecoveryParseOptions,
): number | null {
  const isoMatches = text.match(
    /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})\b/g,
  );
  for (const value of isoMatches ?? []) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > nowMs) return parsed;
  }

  const labeledEpoch = text.match(/(?:reset(?:s|_at|At)?|retry[_\s-]*after)\D{0,12}(\d{10,13})\b/i);
  if (labeledEpoch) {
    const parsed = normalizeAbsoluteTimestamp(labeledEpoch[1], nowMs);
    if (parsed !== null) return parsed;
  }

  return parseRelativeResetAt(text, nowMs)
    ?? parseTimeOfDayResetAt(text, nowMs, opts)
    ?? parseChineseTimeOfDayResetAt(text, nowMs);
}

const BILLING_DEPLETION_PATTERN =
  /\b(?:insufficient_quota|billing_error|credit(?:s| balance)?\s+(?:depleted|exhausted|too low))\b/i;
const GROK_BILLING_DEPLETION_PATTERN = /\byou have run out of credits or need a Grok subscription\b/i;

export function isGrokBillingRejection(data: unknown): boolean {
  const root = asRecord(data);
  if (!root) return false;
  const status = finiteNumber(root.errorStatus ?? root.status);
  if (status !== null && status !== 403) return false;
  const records = collectRecords(root);
  const text = collectText(records);
  if (status === null && /\bHTTP(?:\/\d(?:\.\d)?)?\s+(?!403\b)\d{3}\b/i.test(text)) return false;
  const now = Date.now();
  return GROK_BILLING_DEPLETION_PATTERN.test(text) &&
    parseStructuredResetAt(records, now) === null && parseTextResetAt(text, now) === null;
}

function readTurnAccountLimitCode(root: UnknownRecord, status: number | undefined, message: string) {
  const error = asRecord(root.error);
  return readProviderAccountLimitCode(status, error ? JSON.stringify({ error: {
    type: typeof error.type === 'string' ? error.type : undefined,
    code: typeof error.code === 'string' ? error.code : undefined,
  } }) : message);
}

function hasGatewayBudgetReceipt(root: UnknownRecord, status: number | undefined, message: string): boolean {
  return status === 429 && (root.reason === REQUEST_BUDGET_EXCEEDED_REASON
    || /(?:^| · )Quota exceeded: this request exceeds the available budget\.$/.test(message));
}

export function isGatewayBudgetRejection(data: unknown): boolean {
  const root = asRecord(data);
  if (!root) return false;
  const message = typeof root.message === 'string' ? root.message : '';
  const leadingStatus = /^\s*(?:HTTP\s*)?([45]\d{2})\s*:/i.exec(message)?.[1];
  const status = finiteNumber(root.errorStatus ?? root.status) ?? (leadingStatus ? Number(leadingStatus) : undefined);
  if (status !== undefined && status !== 429) return false;
  const code = readTurnAccountLimitCode(root, status, message);
  return code === 'budget_exceeded' || (status === 429 && code === 'insufficient_balance_error')
    || hasGatewayBudgetReceipt(root, status, message);
}

export function isBillingDepletionError(data: unknown): boolean {
  const root = asRecord(data);
  if (!root) return false;
  const text = collectText(collectRecords(root));
  const status = finiteNumber(root.errorStatus ?? root.status) ?? undefined;
  const message = typeof root.message === 'string' ? root.message : text;
  const code = readTurnAccountLimitCode(root, status, message);
  if (code) return code !== 'rate_limit_exceeded';
  if (hasGatewayBudgetReceipt(root, status, message)) return true;
  if (root.sdkError === 'billing_error') return true;
  if (hasExplicitPaymentRequiredText(text)) return true;
  if ((status === undefined || status === 403 || status === 429) && GROK_BILLING_DEPLETION_PATTERN.test(text)) return true;
  if (status !== undefined && status !== 429) return false;
  return BILLING_DEPLETION_PATTERN.test(text);
}

export function isProviderSpendLimitError(data: unknown): boolean {
  return asRecord(data)?.reason === REQUEST_BUDGET_EXCEEDED_REASON || isBillingDepletionError(data);
}

export function extractUsageLimitRecoveryHint(
  data: unknown,
  nowMs = Date.now(),
  opts?: UsageLimitRecoveryParseOptions,
): UsageLimitRecoveryHint | null {
  const root = asRecord(data);
  if (!root) return null;
  const records = collectRecords(root);
  const text = collectText(records);

  const sdkError = typeof root.sdkError === 'string' ? root.sdkError : '';
  const codexErrorInfo = typeof root.codexErrorInfo === 'string' ? root.codexErrorInfo : '';
  const reason = typeof root.reason === 'string' ? root.reason : '';
  const status = finiteNumber(root.errorStatus ?? root.status);

  const hasSafetyRefusal =
    isProviderSafetyRefusalError(text, root.reason) ||
    records.some((record) =>
      Object.values(record).some(
        (value) => typeof value === 'string' && isProviderSafetyRefusalError(value, root.reason),
      ),
    );
  if (
    reason === ACP_ACTION_REQUIRED_REASON ||
    reason === ACP_POLICY_REFUSAL_REASON ||
    codexErrorInfo === 'cyberPolicy' ||
    codexErrorInfo === 'misalignmentPolicyViolation' ||
    sdkError === 'content_filter' ||
    hasSafetyRefusal ||
    isBillingDepletionError(root) ||
    codexErrorInfo === 'serverOverloaded' ||
    reason === 'acp-overloaded' ||
    status === 529 ||
    /\b(?:at capacity|overloaded_error|currently overloaded)\b/i.test(text)
  ) {
    return null;
  }

  const isAccountUsageLimit =
    reason === 'acp-usage-limit' || EXPLICIT_ACCOUNT_USAGE_LIMIT_PATTERN.test(text);
  const isUsageLimit =
    sdkError === 'rate_limit' ||
    codexErrorInfo === 'usageLimitExceeded' ||
    codexErrorInfo === 'rateLimitExceeded' ||
    isAccountUsageLimit ||
    root.usageLimit === true ||
    status === 429 ||
    isClaudeUsageLimitMessage(text) ||
    isAccountUsageLimitReachedText(text) ||
    /\b(?:rate.?limit|usage.?limit|too\s+many\s+requests|quota\s+(?:exceeded|exhausted|reached))\b/i.test(
      text,
    ) ||
    isChineseRateLimitMessage(text);
  if (!isUsageLimit) return null;

  const planType = parsePlanType(records, text);
  return {
    resetAtMs: parseStructuredResetAt(records, nowMs) ?? parseTextResetAt(text, nowMs, opts),
    ...(isAccountUsageLimit ? { isAccountUsageLimit: true } : {}),
    ...(planType ? { planType } : {}),
  };
}
