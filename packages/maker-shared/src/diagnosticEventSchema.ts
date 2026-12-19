import { redactSensitiveText } from './errorRedaction.js';

export type StructuredDiagnosticLevel = 'info' | 'warn' | 'error';

export type StructuredDiagnosticCategory =
  | 'runtime-error'
  | 'unhandled-rejection'
  | 'react-error'
  | 'sync-error'
  | 'transport-issue'
  | 'media-error'
  | 'manual-snapshot';

export type StructuredDiagnosticMetaValue = string | number | boolean | null;

export type StructuredDiagnosticMeta = Record<string, StructuredDiagnosticMetaValue>;

export interface StructuredDiagnosticEvent {
  ts: number;
  level: StructuredDiagnosticLevel;
  category: StructuredDiagnosticCategory;
  code?: string;
  message: string;
  stack?: string;
  route?: string;
  peerId?: string;
  meta?: StructuredDiagnosticMeta;
}

export type MediaSizeBucket = '<1MB' | '1-10MB' | '10-50MB' | '50-100MB' | '>100MB';

export const MAX_MEMORY_QUEUE = 100;
export const MAX_PERSISTED_QUEUE = 40;
export const MAX_PERSISTED_BYTES = 24 * 1024;
export const MAX_BATCH_EVENTS = 50;
export const MAX_BATCH_BYTES = 28 * 1024;
export const MAX_MESSAGE_CHARS = 600;
export const MAX_STACK_CHARS = 1800;
export const MAX_CODE_CHARS = 64;
export const MAX_META_KEYS = 12;
export const MAX_META_STRING_CHARS = 160;
export const MAX_ROUTE_CHARS = 120;
export const MAX_PEER_ID_CHARS = 64;
export const DEDUPE_WINDOW_MS = 10_000;
export const ERROR_FLUSH_DEBOUNCE_MS = 2_000;
export const PERIODIC_FLUSH_MS = 30_000;
export const BACKOFF_STEPS_MS: readonly number[] = Object.freeze([15_000, 60_000, 300_000]);
export const MAX_RETRY_AFTER_MS = 60 * 60 * 1000;
export const REPEAT_COUNT_META_KEY = 'repeatCount';
const MAX_DIAGNOSTIC_TS = 8_640_000_000_000_000;

export const STRUCTURED_DIAGNOSTIC_LEVELS: readonly StructuredDiagnosticLevel[] = Object.freeze(['info', 'warn', 'error']);

export const STRUCTURED_DIAGNOSTIC_CATEGORIES: readonly StructuredDiagnosticCategory[] = Object.freeze([
  'runtime-error',
  'unhandled-rejection',
  'react-error',
  'sync-error',
  'transport-issue',
  'media-error',
  'manual-snapshot',
]);

const LEVEL_SET = new Set<string>(STRUCTURED_DIAGNOSTIC_LEVELS);
const CATEGORY_SET = new Set<string>(STRUCTURED_DIAGNOSTIC_CATEGORIES);

export function isStructuredDiagnosticLevel(value: unknown): value is StructuredDiagnosticLevel {
  return typeof value === 'string' && LEVEL_SET.has(value);
}

export function isStructuredDiagnosticCategory(value: unknown): value is StructuredDiagnosticCategory {
  return typeof value === 'string' && CATEGORY_SET.has(value);
}

export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else bytes += 3;
  }
  return bytes;
}

export function truncateDiagnosticText(value: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (value.length <= maxChars) return value;
  let end = Math.max(0, maxChars - 1);
  const last = value.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${value.slice(0, end)}…`;
}

const SENSITIVE_FIELD_NAMES =
  'password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|access[_-]?key[_-]?id|' +
  'secret[_-]?access[_-]?key|refresh[_-]?token|access[_-]?token|id[_-]?token|client[_-]?secret|' +
  'private[_-]?key|credential|credentials|authorization|cookie|session[_-]?key|signature|sig';

const AUTH_HEADER_NAMES = 'authorization|proxy-authorization|cookie|set-cookie|x-api-key';

const AUTH_SCHEMES = 'Bearer|Basic|Digest|Negotiate|NTLM|Token|Bot|ApiKey|AWS4-HMAC-SHA256|AgentNet[A-Za-z]*';

interface DiagnosticRedactRule {
  pattern: RegExp;
  replace: string | ((...args: string[]) => string);
}

function redactDiagnosticPath(match: string): string {
  let suffixStart = match.length;
  while (suffixStart > 0) {
    const char = match[suffixStart - 1];
    if (char !== '"' && char !== "'" && char !== '`' && char !== ')' && char !== ']') break;
    suffixStart--;
  }
  return `<redacted:path>${match.slice(suffixStart)}`;
}

const DIAGNOSTIC_REDACT_RULES: readonly DiagnosticRedactRule[] = [
  {
    pattern: /-----BEGIN[A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END[A-Z ]{0,40}PRIVATE KEY-----|$)/g,
    replace: '<redacted:private-key>',
  },
  {
    pattern: new RegExp(`\\b(${AUTH_HEADER_NAMES})\\s*:\\s*[^\\n]*`, 'gi'),
    replace: (_match, name) => `${name}: <redacted:auth-header>`,
  },
  {
    pattern: new RegExp(`\\b(${AUTH_SCHEMES})\\s+[A-Za-z0-9._~+/=:-]{6,}`, 'g'),
    replace: (_match, scheme) => `${scheme} <redacted:credential>`,
  },
  {
    pattern: /\b(bearer|basic|agentnet[a-z]*)\s+[A-Za-z0-9._~+/=:-]{16,}/gi,
    replace: (_match, scheme) => `${scheme} <redacted:credential>`,
  },
  {
    pattern: /\b([a-z][a-z0-9+.-]{0,20}:\/\/)[^/\s@?#"'<>]{1,256}@/gi,
    replace: (_match, scheme) => `${scheme}<redacted:userinfo>@`,
  },
  {
    pattern: new RegExp(`(\\\\?"[A-Za-z0-9_-]{0,40}(?:${SENSITIVE_FIELD_NAMES})\\\\?"\\s*:\\s*\\\\?")(?:[^"\\\\]|\\\\.)*(\\\\?"|$)`, 'gi'),
    replace: (_match, head, tail) => `${head}<redacted:field>${tail}`,
  },
  {
    pattern: new RegExp(`\\b([\\w-]{0,40}?(?:${SENSITIVE_FIELD_NAMES}))\\s*[:=]\\s*(['"\`])(?:\\\\.|(?!\\2)[^\\n])*\\2?`, 'gi'),
    replace: (_match, name) => `${name}=<redacted:field>`,
  },
  {
    pattern: new RegExp(`\\b([\\w-]{0,40}?(?:${SENSITIVE_FIELD_NAMES}))\\s*[:=]\\s*[^\\s&;,"'}\\]]+`, 'gi'),
    replace: (_match, name) => `${name}=<redacted:field>`,
  },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,
    replace: '<redacted:jwt>',
  },
  {
    pattern: /\b(?:sk|pk|rk)-(?:ant-|proj-|or-)?[A-Za-z0-9][A-Za-z0-9_-]{6,}/g,
    replace: '<redacted:api-key>',
  },
  {
    pattern: /\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}/g,
    replace: '<redacted:api-key>',
  },
  {
    pattern: /\b(?:LTAI[A-Za-z0-9]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[A-Za-z0-9-]{10,})/g,
    replace: '<redacted:api-key>',
  },
  {
    pattern: /\baigw:[^\s"'`,;)\]}]+/gi,
    replace: 'aigw:<redacted:api-key>',
  },
  {
    pattern: /\b([a-z][a-z0-9+.-]{0,20}:\/\/[^\s"'<>?#]*)[?#][^\s"'<>)]*/gi,
    replace: (_match, base) => base,
  },
  {
    pattern: /([?&][A-Za-z0-9_.%[\]-]{1,64}=)[^\s&#"'<>]+/g,
    replace: (_match, head) => `${head}<redacted:query>`,
  },
  {
    pattern: /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}\b/g,
    replace: '<redacted:email>',
  },
  {
    pattern: /(\/(?:Users|home)\/+)(?:\\+[ \t]|[^/\\\r\n:*?"<>|])+/gi,
    replace: (_match, prefix) => `${prefix}<user>`,
  },
  {
    pattern: /\b([A-Za-z]:(?:\\+|\/+)(?:Users|Documents and Settings)(?:\\+|\/+))([^/\\\r\n:*?"<>|),;]+)/gi,
    replace: (_match, prefix) => `${prefix}<user>`,
  },
  {
    pattern: /(\/var\/mobile\/Containers\/Data\/Application\/)[0-9A-Fa-f-]{36}/g,
    replace: (_match, prefix) => `${prefix}<app>`,
  },
];

const DIAGNOSTIC_PATH_REDACT_RULES: readonly DiagnosticRedactRule[] = [
  {
    pattern: /\bfile:\/\/[^\r\n]+/gi,
    replace: redactDiagnosticPath,
  },
  {
    pattern: /(?:\b[A-Za-z]:(?:\\+|\/+)|\\{2,})[^\r\n]+/g,
    replace: redactDiagnosticPath,
  },
  {
    pattern: /(^|[\s("'`=@])(?:~|\.{1,2})?[\\/][^\r\n]+/g,
    replace: (match, prefix) => `${prefix}${redactDiagnosticPath(match)}`,
  },
];

const PRE_REDACTION_SLACK_CHARS = 512;

export function redactDiagnosticText(input: string, maxChars: number): string {
  if (!input) return '';
  const budget = maxChars * 4 + PRE_REDACTION_SLACK_CHARS;
  let text = input;
  if (text.length > budget) {
    text = text.slice(0, budget).replace(/[A-Za-z0-9._~+/=-]{1,512}$/, '');
  }
  for (const rule of DIAGNOSTIC_REDACT_RULES) {
    text = text.replace(new RegExp(rule.pattern.source, rule.pattern.flags), rule.replace as never);
  }
  text = redactSensitiveText(text).replace(/\b(basic)\s+[A-Za-z0-9+/]{2,}={0,2}/gi, '$1 <redacted:credential>');
  for (const rule of DIAGNOSTIC_PATH_REDACT_RULES) {
    text = text.replace(new RegExp(rule.pattern.source, rule.pattern.flags), rule.replace as never);
  }
  return truncateDiagnosticText(text, maxChars);
}

const ROUTE_SEGMENT_RE = /^[A-Za-z0-9_()[\]+.-]{1,40}$/;
const UUID_SEGMENT_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const MAX_ROUTE_SEGMENTS = 12;

function isIdLikeRouteSegment(segment: string): boolean {
  if (UUID_SEGMENT_RE.test(segment)) return true;
  if (/^\d{4,}$/.test(segment)) return true;
  if (/^[0-9a-f]{12,}$/i.test(segment)) return true;
  if (segment.length >= 16 && /\d/.test(segment) && /^[A-Za-z0-9_-]+$/.test(segment)) return true;
  return /^[A-Za-z0-9]{20,}$/.test(segment);
}

export function sanitizeDiagnosticRoute(route: unknown): string | undefined {
  if (typeof route !== 'string') return undefined;
  let path = route.slice(0, MAX_ROUTE_CHARS * 4);
  const cut = path.search(/[?#]/);
  if (cut >= 0) path = path.slice(0, cut);
  path = path.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').trim();
  if (!path) return undefined;
  const leading = path.startsWith('/');
  const segments = path.split('/').filter((segment) => segment.length > 0);
  const folded: string[] = [];
  for (const segment of segments.slice(0, MAX_ROUTE_SEGMENTS)) {
    if (!ROUTE_SEGMENT_RE.test(segment) || isIdLikeRouteSegment(segment)) {
      if (folded[folded.length - 1] !== ':id') folded.push(':id');
    } else {
      folded.push(segment);
    }
  }
  if (segments.length > MAX_ROUTE_SEGMENTS) folded.push('…');
  const joined = `${leading ? '/' : ''}${folded.join('/')}`;
  if (!joined) return undefined;
  return truncateDiagnosticText(joined, MAX_ROUTE_CHARS);
}

export const STRUCTURED_DIAGNOSTIC_META_KEYS: readonly string[] = Object.freeze([
  'service', 'code', 'disposition', 'region', 'action', 'wasOpen', 'repeatCount',
  'status', 'httpStatus', 'attempt', 'retryCount', 'elapsedMs', 'durationMs', 'timeoutMs', 'latencyMs',
  'sizeBucket', 'mimeType', 'mediaType', 'uploadKind', 'kind', 'phase', 'stage', 'transport', 'channel',
  'direction', 'reason', 'errorName', 'component', 'source', 'fatal', 'handled', 'online', 'foreground',
  'appState', 'networkType', 'platform', 'os', 'osMajor', 'osVersion', 'arch', 'deviceModel', 'deviceClass',
  'engine', 'protocolVersion', 'frameType', 'generation', 'connection', 'line', 'column',
]);

const META_KEY_SET = new Set(STRUCTURED_DIAGNOSTIC_META_KEYS);
const NUMERIC_META_KEY_RE = /^[a-z][A-Za-z0-9]{0,31}(?:Count|Errors|Issues|Total|Ms)$/;
const SENSITIVE_META_KEY_RE =
  /password|passwd|secret|token|cookie|credential|key|auth|signature|email|mail|phone|name|path|url|uri|title|user|account/i;

export function isAllowedDiagnosticMetaKey(key: string): boolean {
  return META_KEY_SET.has(key);
}

function isNumericDiagnosticMetaKey(key: string): boolean {
  return NUMERIC_META_KEY_RE.test(key) && !SENSITIVE_META_KEY_RE.test(key);
}

export function sanitizeMeta(meta: unknown, maxKeys: number = MAX_META_KEYS): StructuredDiagnosticMeta | undefined {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined;
  const output: StructuredDiagnosticMeta = {};
  let count = 0;
  for (const [key, value] of Object.entries(meta as Record<string, unknown>)) {
    if (count >= maxKeys) break;
    const listed = isAllowedDiagnosticMetaKey(key);
    if (!listed && !isNumericDiagnosticMetaKey(key)) continue;
    if (value === null || typeof value === 'boolean') {
      output[key] = value;
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) continue;
      output[key] = value;
    } else if (typeof value === 'string' && listed) {
      output[key] = redactDiagnosticText(value, MAX_META_STRING_CHARS);
    } else {
      continue;
    }
    count += 1;
  }
  return count > 0 ? output : undefined;
}

const CODE_RE = /^[A-Z0-9][A-Z0-9_]*(?:[.:][A-Z0-9_]+)*$/;
const PEER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;

export function sanitizeDiagnosticCode(code: unknown): string | undefined {
  if (typeof code !== 'string') return undefined;
  const trimmed = code.trim();
  if (!trimmed || trimmed.length > MAX_CODE_CHARS || !CODE_RE.test(trimmed)) return undefined;
  return trimmed;
}

export function sanitizeDiagnosticPeerId(peerId: unknown): string | undefined {
  if (typeof peerId !== 'string') return undefined;
  const trimmed = peerId.trim();
  if (!trimmed || trimmed.length > MAX_PEER_ID_CHARS || !PEER_ID_RE.test(trimmed)) return undefined;
  if (trimmed.includes('@')) return undefined;
  return trimmed;
}

export interface StructuredDiagnosticEventInput {
  ts?: unknown;
  level?: unknown;
  category?: unknown;
  code?: unknown;
  message?: unknown;
  stack?: unknown;
  route?: unknown;
  peerId?: unknown;
  meta?: unknown;
}

export function sanitizeStructuredDiagnosticEvent(
  input: unknown,
  options: { fallbackTs?: number; maxMetaKeys?: number } = {},
): StructuredDiagnosticEvent | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const raw = input as StructuredDiagnosticEventInput;
  if (!isStructuredDiagnosticLevel(raw.level) || !isStructuredDiagnosticCategory(raw.category)) return null;
  const ts = typeof raw.ts === 'number' && Number.isFinite(raw.ts) && raw.ts >= 0 && raw.ts <= MAX_DIAGNOSTIC_TS
    ? Math.floor(raw.ts)
    : options.fallbackTs;
  if (ts === undefined || !Number.isFinite(ts) || ts < 0 || ts > MAX_DIAGNOSTIC_TS) return null;
  const message = typeof raw.message === 'string' ? redactDiagnosticText(raw.message, MAX_MESSAGE_CHARS) : '';
  const event: StructuredDiagnosticEvent = { ts, level: raw.level, category: raw.category, message };
  const code = sanitizeDiagnosticCode(raw.code);
  if (code) event.code = code;
  if (typeof raw.stack === 'string') {
    const stack = redactDiagnosticText(raw.stack, MAX_STACK_CHARS);
    if (stack) event.stack = stack;
  }
  const route = sanitizeDiagnosticRoute(raw.route);
  if (route) event.route = route;
  const peerId = sanitizeDiagnosticPeerId(raw.peerId);
  if (peerId) event.peerId = peerId;
  const meta = sanitizeMeta(raw.meta, options.maxMetaKeys ?? MAX_META_KEYS);
  if (meta) event.meta = meta;
  return event;
}

const MB = 1024 * 1024;

export function bucketMediaSizeBytes(sizeBytes: number): MediaSizeBucket {
  if (!Number.isFinite(sizeBytes) || sizeBytes < MB) return '<1MB';
  if (sizeBytes < 10 * MB) return '1-10MB';
  if (sizeBytes < 50 * MB) return '10-50MB';
  if (sizeBytes <= 100 * MB) return '50-100MB';
  return '>100MB';
}
