import {
  classifyUnknownError,
  type DiagnosticDomain,
  type DiagnosticSeverity,
} from '@cindy/maker-shared/diagnostic-errors';

import type { RendererErrorReportInput } from '../../shared/rendererErrorReport';

const KNOWN_ROUTE_TEMPLATES: ReadonlyArray<readonly string[]> = [
  [],
  ['login'],
  ['add-account'],
  ['sidebar-window'],
  ['cc-agent'],
  ['cc-agent', 'boot'],
  ['cc-agent', 'new'],
  ['cc-agent', 'new-dialogue'],
  ['cc-agent', 'scheduled'],
  ['cc-agent', 'files', ':sessionId'],
  ['cc-agent', 'orca', 'new'],
  ['cc-agent', 'orca', ':sessionId'],
  ['cc-agent', ':sessionId'],
  ['bots'],
  ['bots', 'list'],
  ['bots', 'roster'],
  ['bots', 'market'],
  ['bots', 'market', ':packageId'],
  ['bots', 'groups', ':groupId'],
  ['bots', 'remote', ':deviceId', ':botId'],
  ['bots', 'remote', ':deviceId', ':botId', 'session', ':sessionId'],
  ['bots', 'remote', ':deviceId', ':botId', 'history', ':sessionId'],
  ['bots', ':botId', 'direct', ':threadId'],
  ['bots', ':botId', 'session', ':sessionId'],
  ['bots', ':botId', 'history', ':sessionId'],
  ['bots', ':botId'],
  ['issues'],
  ['skillhub'],
  ['skillhub', 'detail'],
  ['skillhub', 'local'],
  ['skillhub', 'local', 'by-path'],
  ['skillhub', 'local', ':kind', 'global', ':name'],
  ['skillhub', 'local', ':kind', 'project', ':projectHash', ':name'],
  ['skillhub', 'market'],
  ['skillhub', 'market', 'manage', ':name'],
  ['skillhub', 'market', ':kind', ':name'],
  ['skillhub', 'market', ':name'],
  ['settings'],
  ['cloud-settings'],
  ['device-settings'],
  ['plugins'],
  ['apps', ':ghostId'],
  ['billing'],
  ['maker-experimental'],
];

export function sanitizeRendererRoute(rawHashOrPath: string): string {
  const withoutHash = rawHashOrPath.replace(/^#/, '');
  const pathOnly = withoutHash.split(/[?#]/, 1)[0] ?? '/';
  const segments = pathOnly.split('/').filter((segment) => segment.length > 0);
  for (const template of KNOWN_ROUTE_TEMPLATES) {
    if (template.length !== segments.length) continue;
    let matches = true;
    for (let i = 0; i < template.length; i += 1) {
      if (!template[i].startsWith(':') && template[i] !== segments[i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      return `/${template.join('/')}`;
    }
  }
  return '/unknown';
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
