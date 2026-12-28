import { ATTACH_OSS_SCHEME, LEGACY_ATTACH_OSS_SCHEME } from '../../shared/attachmentOssRef';
import { DEEP_LINK_SCHEMES } from '../../shared/deepLinkSchemes';
import type {
  RendererStructuredDiagnosticInput,
  StructuredDiagnosticMetaInput,
} from '../../shared/logUpload';

export const RENDERER_DIAGNOSTIC_MESSAGE_CHARS = 300;
export const RENDERER_DIAGNOSTIC_LOCAL_WINDOW_MS = 10_000;
export const RENDERER_DIAGNOSTIC_LOCAL_LIMIT = 10;
export const CSP_DIAGNOSTIC_REPEAT_MS = 60_000;

const IGNORED_MESSAGES = [/^ResizeObserver loop/i, /^Script error\.?$/i];
const CSP_DIRECTIVE_RE = /^[a-z][a-z-]{0,39}$/;
const CSP_DISPOSITIONS = new Set(['enforce', 'report']);
const CSP_SCHEME_PREFIX_RE = /^([a-z][a-z0-9+.-]+):/;
const CSP_BARE_SCHEME_RE = /^[a-z][a-z0-9+.-]+$/;
const CSP_NON_SCHEME_TOKENS = new Set([
  'trusted-types-policy',
  'trusted-types-sink',
  'self',
  'none',
  'unknown',
]);

export type CspBlockedUriReason =
  | 'file'
  | 'http'
  | 'https'
  | 'ws'
  | 'wss'
  | 'data'
  | 'blob'
  | 'about'
  | 'filesystem'
  | 'xdt_audio'
  | 'cindy_ghost'
  | 'cindy_deeplink'
  | 'cindy_mcp_app'
  | 'cindy_desktop_capture'
  | 'app_media_scheme'
  | 'attachment_transfer'
  | 'inline'
  | 'eval'
  | 'other_scheme'
  | 'unknown';

const CSP_BLOCKED_URI_REASON_BY_SCHEME = new Map<string, CspBlockedUriReason>([
  ['file', 'file'],
  ['http', 'http'],
  ['https', 'https'],
  ['ws', 'ws'],
  ['wss', 'wss'],
  ['data', 'data'],
  ['blob', 'blob'],
  ['about', 'about'],
  ['filesystem', 'filesystem'],
  ['xdt-audio', 'xdt_audio'],
  ['cindy-ghost', 'cindy_ghost'],
  ...DEEP_LINK_SCHEMES.map((scheme): [string, CspBlockedUriReason] => [
    scheme.toLowerCase(),
    'cindy_deeplink',
  ]),
  ['cindy-mcp-app', 'cindy_mcp_app'],
  ['cindy-desktop-capture', 'cindy_desktop_capture'],
  ['xdt-image', 'app_media_scheme'],
  ['xdt-file', 'app_media_scheme'],
  ['xdt-video', 'app_media_scheme'],
  ['xdt-model', 'app_media_scheme'],
  ['cindy-media', 'app_media_scheme'],
  ['cindy-remote-media', 'app_media_scheme'],
  [ATTACH_OSS_SCHEME, 'attachment_transfer'],
  [LEGACY_ATTACH_OSS_SCHEME, 'attachment_transfer'],
  ['cindy-peer-attach', 'attachment_transfer'],
]);

export function classifyCspBlockedUri(blockedURI: unknown): CspBlockedUriReason {
  if (typeof blockedURI !== 'string') return 'unknown';
  const raw = blockedURI.trim().toLowerCase();
  if (!raw) return 'unknown';
  if (raw === 'inline') return 'inline';
  if (raw === 'eval' || raw === 'wasm-eval') return 'eval';
  if (CSP_NON_SCHEME_TOKENS.has(raw)) return 'unknown';
  const prefixed = CSP_SCHEME_PREFIX_RE.exec(raw);
  if (prefixed) {
    return CSP_BLOCKED_URI_REASON_BY_SCHEME.get(prefixed[1]!) ?? 'other_scheme';
  }
  if (CSP_BARE_SCHEME_RE.test(raw)) {
    return CSP_BLOCKED_URI_REASON_BY_SCHEME.get(raw) ?? 'other_scheme';
  }
  return 'unknown';
}

export interface ErrorSummary {
  message: string;
  stack?: string;
  errorName?: string;
}

export function summarizeError(error: unknown): ErrorSummary {
  if (error instanceof Error) {
    return {
      message: error.message.slice(0, RENDERER_DIAGNOSTIC_MESSAGE_CHARS),
      ...(error.stack ? { stack: error.stack } : {}),
      ...(/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(error.name) ? { errorName: error.name } : {}),
    };
  }
  if (typeof error === 'string') return { message: error.slice(0, RENDERER_DIAGNOSTIC_MESSAGE_CHARS) };
  return { message: 'non-error rejection' };
}

export function currentDiagnosticRoute(target: Pick<Window, 'location'> = window): string {
  const hash = target.location.hash.replace(/^#/, '');
  return hash || target.location.pathname || '/';
}

export function crashDiagnosticInput(
  code: string,
  error: { message: string; stack?: string },
  meta: StructuredDiagnosticMetaInput = {},
): RendererStructuredDiagnosticInput {
  const summary = summarizeError(Object.assign(new Error(error.message), { stack: error.stack }));
  return {
    level: 'error',
    category: 'react-error',
    code,
    message: summary.message,
    ...(error.stack ? { stack: error.stack } : {}),
    route: currentDiagnosticRoute(),
    meta,
  };
}

let localWindowStartedAt = 0;
let localWindowCount = 0;

function withinLocalBudget(now: number): boolean {
  if (now - localWindowStartedAt >= RENDERER_DIAGNOSTIC_LOCAL_WINDOW_MS || now < localWindowStartedAt) {
    localWindowStartedAt = now;
    localWindowCount = 0;
  }
  if (localWindowCount >= RENDERER_DIAGNOSTIC_LOCAL_LIMIT) return false;
  localWindowCount += 1;
  return true;
}

export function reportRendererDiagnostic(input: RendererStructuredDiagnosticInput, now: number = Date.now()): void {
  const record = typeof window === 'undefined' ? undefined : window.electronAPI?.recordStructuredDiagnostic;
  if (typeof record !== 'function') return;
  if (!withinLocalBudget(now)) return;
  try {
    void Promise.resolve(record({ route: currentDiagnosticRoute(), ...input })).catch(() => undefined);
  } catch {
    return;
  }
}

function isIgnoredMessage(message: string): boolean {
  return IGNORED_MESSAGES.some((pattern) => pattern.test(message.trim()));
}

export function runtimeErrorDiagnostic(event: Pick<ErrorEvent, 'error' | 'message' | 'lineno' | 'colno'>): RendererStructuredDiagnosticInput | null {
  const summary = event.error !== undefined && event.error !== null
    ? summarizeError(event.error)
    : { message: String(event.message ?? '').slice(0, RENDERER_DIAGNOSTIC_MESSAGE_CHARS) };
  if (!summary.message || isIgnoredMessage(summary.message)) return null;
  const meta: StructuredDiagnosticMetaInput = { handled: false };
  if (summary.errorName) meta.errorName = summary.errorName;
  if (Number.isFinite(event.lineno) && event.lineno > 0) meta.line = event.lineno;
  if (Number.isFinite(event.colno) && event.colno > 0) meta.column = event.colno;
  return {
    level: 'error',
    category: 'runtime-error',
    code: 'RENDERER_UNCAUGHT_ERROR',
    message: summary.message,
    ...(summary.stack ? { stack: summary.stack } : {}),
    meta,
  };
}

export function unhandledRejectionDiagnostic(reason: unknown): RendererStructuredDiagnosticInput | null {
  const summary = summarizeError(reason);
  if (isIgnoredMessage(summary.message)) return null;
  return {
    level: 'error',
    category: 'unhandled-rejection',
    code: 'RENDERER_UNHANDLED_REJECTION',
    message: summary.message,
    ...(summary.stack ? { stack: summary.stack } : {}),
    meta: { handled: false, ...(summary.errorName ? { errorName: summary.errorName } : {}) },
  };
}

export function securityPolicyViolationDiagnostic(
  event: Pick<SecurityPolicyViolationEvent, 'effectiveDirective' | 'violatedDirective' | 'disposition'> &
    Partial<Pick<SecurityPolicyViolationEvent, 'blockedURI'>>,
): RendererStructuredDiagnosticInput | null {
  const directive = String(event.effectiveDirective || event.violatedDirective || '').trim().split(/\s+/)[0] ?? '';
  if (!CSP_DIRECTIVE_RE.test(directive)) return null;
  const disposition = CSP_DISPOSITIONS.has(String(event.disposition)) ? String(event.disposition) : 'unknown';
  const reason = classifyCspBlockedUri(event.blockedURI);
  return {
    level: 'warn',
    category: 'runtime-error',
    code: 'CSP_VIOLATION',
    message: 'content security policy violation',
    meta: { kind: directive, disposition, reason, source: 'csp' },
  };
}

export function installStructuredDiagnosticsCapture(
  target: Window = window,
  doc: Document = document,
  now: () => number = Date.now,
): () => void {
  const cspSeenAt = new Map<string, number>();

  const onError = (event: ErrorEvent) => {
    const input = runtimeErrorDiagnostic(event);
    if (input) reportRendererDiagnostic(input, now());
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    const input = unhandledRejectionDiagnostic(event.reason);
    if (input) reportRendererDiagnostic(input, now());
  };
  const onSecurityPolicyViolation = (event: SecurityPolicyViolationEvent) => {
    const input = securityPolicyViolationDiagnostic(event);
    if (!input) return;
    const key = `${String(input.meta?.kind)}:${String(input.meta?.disposition)}:${String(input.meta?.reason ?? 'unknown')}`;
    const at = now();
    const last = cspSeenAt.get(key);
    if (last !== undefined && at - last < CSP_DIAGNOSTIC_REPEAT_MS) return;
    cspSeenAt.set(key, at);
    reportRendererDiagnostic(input, at);
  };
  const onOnline = () => {
    const notify = target.electronAPI?.notifyDiagnosticsNetworkOnline;
    if (typeof notify !== 'function') return;
    void Promise.resolve(notify()).catch(() => undefined);
  };

  target.addEventListener('error', onError);
  target.addEventListener('unhandledrejection', onRejection);
  target.addEventListener('online', onOnline);
  doc.addEventListener('securitypolicyviolation', onSecurityPolicyViolation);
  return () => {
    target.removeEventListener('error', onError);
    target.removeEventListener('unhandledrejection', onRejection);
    target.removeEventListener('online', onOnline);
    doc.removeEventListener('securitypolicyviolation', onSecurityPolicyViolation);
  };
}

export function resetRendererDiagnosticBudgetForTests(): void {
  localWindowStartedAt = 0;
  localWindowCount = 0;
}
