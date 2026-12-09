import {
  sanitizeDiagnosticError,
  type DiagnosticDomain,
  type DiagnosticErrorInput,
  type SanitizedDiagnosticError,
} from '@cindy/maker-shared/diagnostic-errors';

export const RENDERER_ERROR_REPORT_CHANNEL = 'diagnostics:renderer-error';

const ALLOWED_RENDERER_DOMAINS: ReadonlySet<DiagnosticDomain> = new Set<DiagnosticDomain>([
  'renderer',
  'auth',
  'agent-engine',
  'device-link',
  'files',
  'im',
  'media',
  'plugin',
  'remote-desktop',
  'voice',
]);

export type RendererErrorReportInput = DiagnosticErrorInput;

export function parseRendererErrorReport(raw: unknown): SanitizedDiagnosticError | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  const domain =
    typeof candidate.domain === 'string' &&
    ALLOWED_RENDERER_DOMAINS.has(candidate.domain as DiagnosticDomain)
      ? (candidate.domain as DiagnosticDomain)
      : 'renderer';
  const severity =
    candidate.severity === 'warn' || candidate.severity === 'error' || candidate.severity === 'fatal'
      ? candidate.severity
      : 'error';
  return sanitizeDiagnosticError({
    domain,
    code: typeof candidate.code === 'string' ? candidate.code : 'RENDERER_ERROR',
    severity,
    component: typeof candidate.component === 'string' ? candidate.component : undefined,
    retryable: typeof candidate.retryable === 'boolean' ? candidate.retryable : undefined,
    status: typeof candidate.status === 'number' ? candidate.status : undefined,
    errorName: typeof candidate.errorName === 'string' ? candidate.errorName : undefined,
    stackFrames: Array.isArray(candidate.stackFrames)
      ? candidate.stackFrames.filter((item): item is string => typeof item === 'string')
      : undefined,
    context:
      candidate.context && typeof candidate.context === 'object' && !Array.isArray(candidate.context)
        ? (candidate.context as Record<string, unknown>)
        : undefined,
  });
}
