import { redactSensitiveText } from './errorRedaction.js';

export const DIAGNOSTIC_ERROR_SCOPE = 'diag-error';

export const DIAGNOSTIC_DOMAINS = [
  'agent-engine',
  'agent-net',
  'auth',
  'browser',
  'db',
  'device-link',
  'files',
  'host',
  'im',
  'media',
  'mcp',
  'mobile',
  'model-proxy',
  'nara',
  'orca',
  'plugin',
  'remote-daemon',
  'remote-desktop',
  'remote-ssh',
  'renderer',
  'scheduler',
  'updater',
  'voice',
  'worktree',
] as const;

export type DiagnosticDomain = (typeof DIAGNOSTIC_DOMAINS)[number];

export type DiagnosticSeverity = 'warn' | 'error' | 'fatal';

export type DiagnosticContextValue = string | number | boolean;

export interface DiagnosticErrorInput {
  domain: DiagnosticDomain;
  code: string;
  severity?: DiagnosticSeverity;
  component?: string;
  retryable?: boolean;
  status?: number;
  errorName?: string;
  stackFrames?: readonly string[];
  context?: Readonly<Record<string, unknown>>;
}

export interface SanitizedDiagnosticError {
  v: 1;
  domain: DiagnosticDomain;
  code: string;
  severity: DiagnosticSeverity;
  component?: string;
  retryable?: boolean;
  status?: number;
  errorName?: string;
  stackFrames?: string[];
  context?: Record<string, DiagnosticContextValue>;
}

const VALID_DOMAINS: ReadonlySet<string> = new Set(DIAGNOSTIC_DOMAINS);
const VALID_SEVERITIES: ReadonlySet<string> = new Set<DiagnosticSeverity>(['warn', 'error', 'fatal']);

const MAX_CODE_LEN = 64;
const MAX_COMPONENT_LEN = 64;
const MAX_ERROR_NAME_LEN = 48;
const MAX_STACK_FRAMES = 6;
const MAX_FRAME_LEN = 120;
const MAX_CONTEXT_KEYS = 12;
const MAX_CONTEXT_VALUE_LEN = 64;
const MAX_ABS_NUMBER = 1e12;
const MAX_FORMATTED_CHARS = 1200;

const SAFE_CONTEXT_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,31}$/;
const SENSITIVE_CONTEXT_KEY_RE =
  /(?:prompt|message|body|content|text|transcript|password|passwd|pwd|secret|token|cookie|auth|credential|apikey|api_key|api-key|key|header|path|file|url|uri|email|query|input|output|args|payload|data|stdout|stderr|title|name|user|home|dir|cwd)/i;
const SAFE_CONTEXT_STRING_RE = /^[A-Za-z0-9_.:/@+-]{1,64}$/;
const URL_OR_PATH_RE = /(?:https?:\/\/|wss?:\/\/|file:\/\/|\/Users\/|\/home\/|[A-Za-z]:\\)/i;
const SECRET_TOKEN_RE =
  /(?:^(?:sk-|pk-|rk-|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|xox[baprs]-|AIza|AKIA|eyJ[A-Za-z0-9_-]{8,}|Bearer\b|aigw:)|(?:^|[\s=:;])(?:sk-|pk-|rk-|ghp_|github_pat_|eyJ[A-Za-z0-9_-]{8,}|Bearer\s+))/i;
const CODE_DISALLOWED_RE = /[^A-Za-z0-9_.:-]/g;

const V8_STACK_FRAME_RE = /^\s*at\s+(?:async\s+)?(?:([A-Za-z0-9_$.<>[\]-]+)\s+\()?([^()\r\n]+):(\d+):(\d+)\)?\s*$/;
const JSC_STACK_FRAME_RE = /^\s*(?:([A-Za-z0-9_$.<>[\]-]+)@)?([^@\r\n]+):(\d+):(\d+)\s*$/;
const RECOGNIZED_FRAME_LOC_RE = /^(?:node:|[^\s]+?\.(?:[cm]?[jt]sx?|bundle|wasm|html)(?:[?#][^\s]*)?)$/i;

function sanitizeToken(raw: unknown, maxLen: number, allowed: RegExp): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (URL_OR_PATH_RE.test(trimmed) || SECRET_TOKEN_RE.test(trimmed)) return undefined;
  if (redactSensitiveText(trimmed) !== trimmed) return undefined;
  const normalized = trimmed
    .replace(/\s+/g, '_')
    .replace(allowed, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, maxLen);
  if (!normalized || SECRET_TOKEN_RE.test(normalized)) return undefined;
  return normalized;
}

function sanitizeCode(raw: unknown): string {
  return sanitizeToken(raw, MAX_CODE_LEN, CODE_DISALLOWED_RE) ?? 'UNKNOWN_ERROR';
}

function sanitizeComponent(raw: unknown): string | undefined {
  return sanitizeToken(raw, MAX_COMPONENT_LEN, /[^A-Za-z0-9_.:/-]/g);
}

function sanitizeErrorName(raw: unknown): string | undefined {
  return sanitizeToken(raw, MAX_ERROR_NAME_LEN, /[^A-Za-z0-9_.-]/g);
}

function sanitizeStatus(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) return undefined;
  if (raw < 0 || raw > 999) return undefined;
  return raw;
}

function isSensitiveValue(raw: string): boolean {
  return SECRET_TOKEN_RE.test(raw) || redactSensitiveText(raw) !== raw;
}

function scrubSegment(segment: string): string {
  if (isSensitiveValue(segment)) return 'redacted';
  return segment.replace(/[^A-Za-z0-9_.:@-]/g, '_') || 'unknown';
}

function extractSafeFileName(rawLocation: string): string {
  const withoutQuery = rawLocation.split(/[?#]/, 1)[0] ?? '';
  const cleaned = withoutQuery
    .replace(/^file:\/\//i, '')
    .replace(/^webpack-internal:\/\/\//i, '')
    .replace(/^node:/i, 'node:');
  const segments = cleaned.split(/[/\\]/).filter((segment) => segment.length > 0);
  if (segments.length === 0) return 'unknown';
  const retained =
    segments.length >= 2
      ? [scrubSegment(segments[segments.length - 2]), scrubSegment(segments[segments.length - 1])]
      : [scrubSegment(segments[0])];
  return retained.join('/').slice(0, 64) || 'unknown';
}

function formatSafeFrame(fnName: string | undefined, location: string, line: string, col: string): string {
  const safeFile = extractSafeFileName(location);
  const safeFn =
    fnName && !isSensitiveValue(fnName)
      ? fnName.replace(/[^A-Za-z0-9_$.-]/g, '_').slice(0, 40)
      : '';
  const prefix = safeFn ? `${safeFn}@` : '';
  return `${prefix}${safeFile}:${line}:${col}`.slice(0, MAX_FRAME_LEN);
}

export function sanitizeStackTrace(stack: unknown, maxFrames = MAX_STACK_FRAMES): string[] {
  if (typeof stack !== 'string' || !stack.trim()) return [];
  const cap = Math.max(0, Math.min(maxFrames, MAX_STACK_FRAMES));
  if (cap === 0) return [];
  const frames: string[] = [];
  for (const rawLine of stack.split(/\r?\n/)) {
    if (frames.length >= cap) break;
    const v8 = V8_STACK_FRAME_RE.exec(rawLine);
    if (v8) {
      frames.push(formatSafeFrame(v8[1], v8[2], v8[3], v8[4]));
      continue;
    }
    if (/:\s/.test(rawLine)) continue;
    const jsc = JSC_STACK_FRAME_RE.exec(rawLine);
    if (jsc) {
      const location = jsc[2].trim();
      if (!/\s/.test(location) && RECOGNIZED_FRAME_LOC_RE.test(location)) {
        frames.push(formatSafeFrame(jsc[1], location, jsc[3], jsc[4]));
      }
    }
  }
  return frames;
}

const COMPACT_STACK_FRAME_RE = /^(?:([A-Za-z0-9_$.<>[\]-]+)@)?([A-Za-z0-9_$.@/-]+):(\d+)(?::(\d+))?$/;

function sanitizeStackFrames(raw: readonly string[] | undefined): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const frames: string[] = [];
  for (const item of raw) {
    if (frames.length >= MAX_STACK_FRAMES) break;
    if (typeof item !== 'string') continue;
    const parsed = sanitizeStackTrace(item, 1);
    if (parsed.length > 0) {
      frames.push(parsed[0]);
      continue;
    }
    const trimmed = item.trim();
    if (!trimmed || URL_OR_PATH_RE.test(trimmed)) continue;
    const compact = COMPACT_STACK_FRAME_RE.exec(trimmed);
    if (compact) {
      const safeFile = extractSafeFileName(compact[2]);
      const safeFn =
        compact[1] && !isSensitiveValue(compact[1])
          ? compact[1].replace(/[^A-Za-z0-9_$.-]/g, '_').slice(0, 40)
          : '';
      const prefix = safeFn ? `${safeFn}@` : '';
      const loc = compact[4] ? `${safeFile}:${compact[3]}:${compact[4]}` : `${safeFile}:${compact[3]}`;
      frames.push(`${prefix}${loc}`.slice(0, MAX_FRAME_LEN));
    }
  }
  return frames.length > 0 ? frames : undefined;
}

function sanitizeContext(
  raw: Readonly<Record<string, unknown>> | undefined,
): Record<string, DiagnosticContextValue> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, DiagnosticContextValue> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count >= MAX_CONTEXT_KEYS) break;
    if (!SAFE_CONTEXT_KEY_RE.test(key) || SENSITIVE_CONTEXT_KEY_RE.test(key)) continue;
    if (typeof value === 'boolean') {
      out[key] = value;
      count += 1;
      continue;
    }
    if (typeof value === 'number') {
      if (Number.isFinite(value) && Math.abs(value) <= MAX_ABS_NUMBER) {
        out[key] = value;
        count += 1;
      }
      continue;
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed || trimmed.length > MAX_CONTEXT_VALUE_LEN) continue;
      if (URL_OR_PATH_RE.test(trimmed)) continue;
      if (isSensitiveValue(trimmed)) continue;
      if (!SAFE_CONTEXT_STRING_RE.test(trimmed)) continue;
      out[key] = trimmed;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

export function isDiagnosticDomain(value: unknown): value is DiagnosticDomain {
  return typeof value === 'string' && VALID_DOMAINS.has(value);
}

export function sanitizeDiagnosticError(input: DiagnosticErrorInput): SanitizedDiagnosticError | null {
  if (!input || !isDiagnosticDomain(input.domain)) return null;
  const severity: DiagnosticSeverity =
    input.severity && VALID_SEVERITIES.has(input.severity) ? input.severity : 'error';
  const result: SanitizedDiagnosticError = {
    v: 1,
    domain: input.domain,
    code: sanitizeCode(input.code),
    severity,
  };
  const component = sanitizeComponent(input.component);
  if (component) result.component = component;
  if (typeof input.retryable === 'boolean') result.retryable = input.retryable;
  const status = sanitizeStatus(input.status);
  if (status !== undefined) result.status = status;
  const errorName = sanitizeErrorName(input.errorName);
  if (errorName) result.errorName = errorName;
  const stackFrames = sanitizeStackFrames(input.stackFrames);
  if (stackFrames) result.stackFrames = stackFrames;
  const context = sanitizeContext(input.context);
  if (context) result.context = context;
  return result;
}

export function formatDiagnosticErrorLine(event: SanitizedDiagnosticError): string {
  const full = `${DIAGNOSTIC_ERROR_SCOPE} ${JSON.stringify(event)}`;
  if (full.length <= MAX_FORMATTED_CHARS) return full;
  const trimmed: SanitizedDiagnosticError = {
    v: 1,
    domain: event.domain,
    code: event.code,
    severity: event.severity,
    ...(event.component ? { component: event.component } : {}),
    ...(event.retryable !== undefined ? { retryable: event.retryable } : {}),
    ...(event.status !== undefined ? { status: event.status } : {}),
    ...(event.errorName ? { errorName: event.errorName } : {}),
  };
  return `${DIAGNOSTIC_ERROR_SCOPE} ${JSON.stringify(trimmed)}`.slice(0, MAX_FORMATTED_CHARS);
}

export function classifyUnknownError(
  err: unknown,
  fallbackCode = 'UNHANDLED_ERROR',
): { errorName: string; code: string; status?: number; stackFrames: string[] } {
  const safeFallback = sanitizeCode(fallbackCode);
  if (err instanceof Error) {
    const record = err as Error & { code?: unknown; status?: unknown; statusCode?: unknown };
    const safeCode =
      (typeof record.code === 'string'
        ? sanitizeToken(record.code, MAX_CODE_LEN, CODE_DISALLOWED_RE)
        : undefined) ?? safeFallback;
    const rawStatus =
      typeof record.status === 'number'
        ? record.status
        : typeof record.statusCode === 'number'
          ? record.statusCode
          : undefined;
    return {
      errorName: sanitizeErrorName(err.name) ?? 'Error',
      code: safeCode,
      ...(sanitizeStatus(rawStatus) !== undefined ? { status: sanitizeStatus(rawStatus) } : {}),
      stackFrames: sanitizeStackTrace(err.stack),
    };
  }
  if (err && typeof err === 'object') {
    const record = err as Record<string, unknown>;
    const safeCode =
      (typeof record.code === 'string'
        ? sanitizeToken(record.code, MAX_CODE_LEN, CODE_DISALLOWED_RE)
        : undefined) ?? safeFallback;
    const rawName = typeof record.name === 'string' ? record.name : 'ObjectError';
    const rawStatus =
      typeof record.status === 'number'
        ? record.status
        : typeof record.statusCode === 'number'
          ? record.statusCode
          : undefined;
    return {
      errorName: sanitizeErrorName(rawName) ?? 'ObjectError',
      code: safeCode,
      ...(sanitizeStatus(rawStatus) !== undefined ? { status: sanitizeStatus(rawStatus) } : {}),
      stackFrames: sanitizeStackTrace(record.stack),
    };
  }
  return {
    errorName: typeof err === 'string' ? 'StringError' : 'UnknownError',
    code: safeFallback,
    stackFrames: [],
  };
}
