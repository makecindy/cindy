import {
  classifyUnknownError,
  type DiagnosticDomain,
  type DiagnosticSeverity,
} from '@cindy/maker-shared/diagnostic-errors';

import type { RendererErrorReportInput } from '../../shared/rendererErrorReport';

const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_ID_SEGMENT_RE = /^[A-Za-z0-9_-]{16,}$/;

export function sanitizeRendererRoute(rawHashOrPath: string): string {
  const withoutHash = rawHashOrPath.replace(/^#/, '');
  const pathOnly = withoutHash.split(/[?#]/, 1)[0] ?? '/';
  const segments = pathOnly
    .split('/')
    .filter((segment) => segment.length > 0)
    .slice(0, 8)
    .map((segment) => {
      if (UUID_SEGMENT_RE.test(segment) || LONG_ID_SEGMENT_RE.test(segment)) return ':id';
      if (/^\d+$/.test(segment)) return ':num';
      return segment.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 24);
    });
  return `/${segments.join('/')}`;
}

export function reportRendererDiagnosticError(input: RendererErrorReportInput): void {
  try {
    window.electronAPI?.reportRendererError?.(input);
  } catch {
  }
}

export function reportRendererUnknownError(params: {
  domain?: DiagnosticDomain;
  code: string;
  severity?: DiagnosticSeverity;
  component: string;
  error: unknown;
  context?: Record<string, unknown>;
}): void {
  const classified = classifyUnknownError(params.error, params.code);
  reportRendererDiagnosticError({
    domain: params.domain ?? 'renderer',
    code: classified.code === 'UNHANDLED_ERROR' ? params.code : classified.code,
    severity: params.severity ?? 'error',
    component: params.component,
    status: classified.status,
    errorName: classified.errorName,
    stackFrames: classified.stackFrames,
    context: {
      route: sanitizeRendererRoute(window.location.hash || window.location.pathname),
      ...params.context,
    },
  });
}

export function installRendererErrorCapture(targetWindow: Window = window): () => void {
  const onError = (event: ErrorEvent) => {
    const error = event.error;
    if (error !== undefined && error !== null) {
      reportRendererUnknownError({
        code: 'WINDOW_ERROR',
        component: 'window',
        error,
      });
      return;
    }
    const targetTag =
      event.target && typeof event.target === 'object' && 'tagName' in event.target
        ? String((event.target as { tagName?: unknown }).tagName ?? '').toLowerCase()
        : '';
    reportRendererDiagnosticError({
      domain: 'renderer',
      code: targetTag ? 'RESOURCE_LOAD_ERROR' : 'WINDOW_ERROR',
      severity: targetTag ? 'warn' : 'error',
      component: targetTag ? `resource:${targetTag}` : 'window',
      context: {
        route: sanitizeRendererRoute(targetWindow.location.hash || targetWindow.location.pathname),
        lineno: typeof event.lineno === 'number' ? event.lineno : 0,
        colno: typeof event.colno === 'number' ? event.colno : 0,
      },
    });
  };

  const onUnhandledRejection = (event: PromiseRejectionEvent) => {
    reportRendererUnknownError({
      code: 'UNHANDLED_REJECTION',
      component: 'window',
      error: event.reason,
    });
  };

  targetWindow.addEventListener('error', onError, true);
  targetWindow.addEventListener('unhandledrejection', onUnhandledRejection);

  return () => {
    targetWindow.removeEventListener('error', onError, true);
    targetWindow.removeEventListener('unhandledrejection', onUnhandledRejection);
  };
}
