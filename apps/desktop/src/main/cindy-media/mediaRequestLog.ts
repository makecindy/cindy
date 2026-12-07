import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';

import { base64DecodedByteLength, parseDataUrl } from './dataUrl.js';

const MAX_LOG_STRING_CHARS = 20_000;
const MAX_LOG_DEPTH = 24;
const SENSITIVE_PARAM_NAME =
  /(?:^|[-_.])(authorization|proxy[-_]?authorization|api[-_]?key|access[-_]?key(?:[-_]?id)?|private[-_]?key|key|access[-_]?token|refresh[-_]?token|id[-_]?token|token|secret|password|passwd|sig|signature|ossaccesskeyid|credential|cookie|session)(?:$|[-_.])/i;

function boundedText(value: string): string {
  const redacted = redactSensitiveText(value);
  if (redacted.length <= MAX_LOG_STRING_CHARS) return redacted;
  return `${redacted.slice(0, MAX_LOG_STRING_CHARS)}...[truncated ${redacted.length - MAX_LOG_STRING_CHARS} chars]`;
}

function dataUrlSummary(value: string): string | null {
  const parsed = parseDataUrl(value);
  if (!parsed) return null;
  const bytes = parsed.base64
    ? base64DecodedByteLength(parsed.payload)
    : Buffer.byteLength(parsed.payload, 'utf8');
  return `[data URL mime=${parsed.mimeType} bytes=${bytes}]`;
}

function urlForLog(rawUrl: string, stripFragment: boolean): string {
  try {
    const url = new URL(rawUrl);
    if (url.username) url.username = '[REDACTED]';
    if (url.password) url.password = '[REDACTED]';
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_PARAM_NAME.test(key)) url.searchParams.set(key, '[REDACTED]');
    }
    if (stripFragment) url.hash = '';
    else if (url.hash) url.hash = boundedText(url.hash);
    return url.toString();
  } catch {
    return boundedText(rawUrl);
  }
}

export function mediaRequestUrlForLog(rawUrl: string): string {
  return urlForLog(rawUrl, true);
}

export function mediaRequestParamsForLog(value: unknown): unknown {
  const seen = new WeakSet<object>();

  const visit = (item: unknown, key: string | null, depth: number): unknown => {
    if (key && SENSITIVE_PARAM_NAME.test(key)) return '[REDACTED]';
    if (typeof item === 'string') {
      const dataSummary = dataUrlSummary(item);
      if (dataSummary) return dataSummary;
      if (/^https?:\/\/\S+$/i.test(item)) return urlForLog(item, false);
      return boundedText(item);
    }
    if (
      item === null ||
      typeof item === 'number' ||
      typeof item === 'boolean' ||
      typeof item === 'undefined'
    ) {
      return item;
    }
    if (typeof item === 'bigint') return item.toString();
    if (Buffer.isBuffer(item) || item instanceof Uint8Array) {
      return `[binary bytes=${item.byteLength}]`;
    }
    if (typeof Blob !== 'undefined' && item instanceof Blob) {
      return `[blob mime=${item.type || 'unknown'} bytes=${item.size}]`;
    }
    if (typeof item !== 'object') return boundedText(String(item));
    if (depth >= MAX_LOG_DEPTH) return '[max depth]';
    if (seen.has(item)) return '[circular]';
    seen.add(item);
    if (Array.isArray(item)) {
      const result = item.map((child) => visit(child, null, depth + 1));
      seen.delete(item);
      return result;
    }
    const result: Record<string, unknown> = {};
    for (const [childKey, child] of Object.entries(item as Record<string, unknown>)) {
      result[childKey] = visit(child, childKey, depth + 1);
    }
    seen.delete(item);
    return result;
  };

  return visit(value, null, 0);
}

export function mediaErrorForLog(error: unknown): string {
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string' ? error : `Non-Error thrown (${typeof error})`;
  return redactSensitiveText(message.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, '[REDACTED_URL]')).slice(0, 1_000);
}

const MAX_STACK_FRAMES = 6;
const MAX_STACK_CHARS = 1_500;

export function mediaErrorStackForLog(error: unknown): string | null {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return null;
  const frames = error.stack
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('at '))
    .slice(0, MAX_STACK_FRAMES)
    .map((line) => redactSensitiveText(line.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, '[REDACTED_URL]')));
  if (frames.length === 0) return null;
  return `${error.name}: ${frames.join(' | ')}`.slice(0, MAX_STACK_CHARS);
}
