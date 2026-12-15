const MAX_CAUSE_DEPTH = 4;
const MAX_AGGREGATE_ERRORS = 5;
const MAX_SUMMARY_LENGTH = 1024;

const TRANSPORT_ERROR_CODES = [
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
] as const;

type TransportErrorCode = typeof TRANSPORT_ERROR_CODES[number];
export type SafeTransportErrorCode = TransportErrorCode | 'CLIENT_TIMEOUT' | 'ABORTED' | 'UNKNOWN';

const CHROMIUM_TRANSPORT_CODES: ReadonlyMap<string, TransportErrorCode> = new Map([
  ['net::ERR_TIMED_OUT', 'ETIMEDOUT'],
  ['net::ERR_CONNECTION_TIMED_OUT', 'ETIMEDOUT'],
  ['net::ERR_CONNECTION_REFUSED', 'ECONNREFUSED'],
  ['net::ERR_CONNECTION_RESET', 'ECONNRESET'],
  ['net::ERR_CONNECTION_ABORTED', 'ECONNABORTED'],
  ['net::ERR_NAME_NOT_RESOLVED', 'ENOTFOUND'],
  ['net::ERR_CERT_COMMON_NAME_INVALID', 'ERR_TLS_CERT_ALTNAME_INVALID'],
]);

function boundedSingleLine(message: string): string {
  const truncated = message.length > MAX_SUMMARY_LENGTH;
  const text = truncated ? message.slice(0, MAX_SUMMARY_LENGTH - 3) + '...' : message;
  return text.replace(/\r\n|[\r\n\u2028\u2029]/g, ' ');
}

function isSyntaxError(error: unknown): boolean {
  return error instanceof SyntaxError
    || (error !== null && typeof error === 'object' && (error as { name?: unknown }).name === 'SyntaxError');
}

function aggregateErrors(error: unknown): unknown[] {
  if (!(error instanceof AggregateError)) return [];
  const errors: unknown = error.errors;
  return Array.isArray(errors) ? errors : [];
}

function describeSingle(err: unknown): string {
  if (isSyntaxError(err)) return 'SyntaxError';
  if (!(err instanceof Error)) return boundedSingleLine(String(err));
  const { message, name, code, errno } = err as NodeJS.ErrnoException;
  let summary = boundedSingleLine(message);
  for (const value of [code, errno]) {
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const detail = boundedSingleLine(String(value));
    if (detail && !summary.includes(detail)) summary = summary ? `${summary} (${detail})` : detail;
  }
  return summary || boundedSingleLine(name);
}

export function describeErrorChain(err: unknown): string {
  try {
    if (!(err instanceof Error)) return describeSingle(err);
    const parts: string[] = [];
    let current: unknown = err;
    for (let depth = 0; depth <= MAX_CAUSE_DEPTH && current instanceof Error; depth += 1) {
      if (isSyntaxError(current)) {
        parts.push('SyntaxError');
        break;
      }
      let part = describeSingle(current);
      const errors = aggregateErrors(current);
      const count = errors.length;
      if (count > 0) {
        const entries: string[] = [];
        for (let index = 0; index < Math.min(count, MAX_AGGREGATE_ERRORS); index += 1) {
          entries.push(describeSingle(errors[index]));
        }
        if (count > MAX_AGGREGATE_ERRORS) entries.push(`...+${count - MAX_AGGREGATE_ERRORS} more`);
        part += ` [${entries.filter(Boolean).join('; ')}]`;
      }
      parts.push(part);
      if (depth < MAX_CAUSE_DEPTH) current = current.cause;
    }
    return boundedSingleLine(parts.filter(Boolean).join(' <- '));
  } catch {
    return '[error details unavailable]';
  }
}

function findTransportErrorCode(err: unknown, depth: number): TransportErrorCode | undefined {
  if (err === null || typeof err !== 'object') return;
  try {
    const value = err as { code?: unknown; errno?: unknown; cause?: unknown };
    const code = value.code;
    const errno = value.errno;
    const knownCode = TRANSPORT_ERROR_CODES.find(candidate => candidate === code)
      ?? TRANSPORT_ERROR_CODES.find(candidate => candidate === errno)
      ?? (err instanceof Error ? CHROMIUM_TRANSPORT_CODES.get(err.message) : undefined);
    if (knownCode || depth >= MAX_CAUSE_DEPTH) return knownCode;

    const causeCode = findTransportErrorCode(value.cause, depth + 1);
    if (causeCode) return causeCode;
    const errors = aggregateErrors(err);
    const count = Math.min(errors.length, MAX_AGGREGATE_ERRORS);
    for (let index = 0; index < count; index += 1) {
      const entryCode = findTransportErrorCode(errors[index], depth + 1);
      if (entryCode) return entryCode;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function extractSafeTransportErrorCode(
  err: unknown,
  opts?: { timedOut?: boolean; aborted?: boolean },
): SafeTransportErrorCode {
  if (opts?.timedOut) return 'CLIENT_TIMEOUT';
  if (opts?.aborted) return 'ABORTED';
  return findTransportErrorCode(err, 0) ?? 'UNKNOWN';
}
