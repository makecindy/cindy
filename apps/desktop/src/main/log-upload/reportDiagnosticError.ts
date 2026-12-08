import {
  classifyUnknownError,
  DIAGNOSTIC_ERROR_SCOPE,
  formatDiagnosticErrorLine,
  sanitizeDiagnosticError,
  type DiagnosticDomain,
  type DiagnosticErrorInput,
  type DiagnosticSeverity,
} from '@cindy/maker-shared/diagnostic-errors';

import { createLogger } from '../logger';

const diagErrorLog = createLogger(DIAGNOSTIC_ERROR_SCOPE);

export function reportDiagnosticError(input: DiagnosticErrorInput): boolean {
  const sanitized = sanitizeDiagnosticError(input);
  if (!sanitized) return false;
  const line = formatDiagnosticErrorLine(sanitized);
  switch (sanitized.severity) {
    case 'warn':
      diagErrorLog.warn(line);
      break;
    case 'fatal':
      diagErrorLog.fatal(line);
      break;
    default:
      diagErrorLog.error(line);
      break;
  }
  return true;
}

export function reportUnknownDiagnosticError(
  domain: DiagnosticDomain,
  fallbackCode: string,
  err: unknown,
  options?: {
    severity?: DiagnosticSeverity;
    component?: string;
    retryable?: boolean;
    context?: Readonly<Record<string, unknown>>;
  },
): boolean {
  const classified = classifyUnknownError(err, fallbackCode);
  return reportDiagnosticError({
    domain,
    code: classified.code,
    severity: options?.severity ?? 'error',
    component: options?.component,
    retryable: options?.retryable,
    status: classified.status,
    errorName: classified.errorName,
    stackFrames: classified.stackFrames,
    context: options?.context,
  });
}
