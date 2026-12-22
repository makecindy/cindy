import { useEffect, useLayoutEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  isRouteErrorResponse,
  matchPath,
  useLocation,
  useNavigate,
  useRouteError,
} from 'react-router-dom';

import { useAppShellCover } from '@/contexts/appShellCoverState';

import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { buildSessionDeepLink } from '@/lib/deepLink';
import { buildErrorDiagnosisPrompt, prefillErrorDiagnosisDraft } from '@/lib/errorDiagnosisPrompt';
import { createLogger } from '@/lib/logger';
import { routeDepthTrace } from './routeCrashDiagnostics';
import { AppCrashScreen } from './AppCrashScreen';

const log = createLogger('route-error-fallback');

let lastDepthLogAt = -Infinity;

interface NormalizedError {
  message: string;
  stack?: string;
}

function normalizeRouteError(error: unknown): NormalizedError {
  if (isRouteErrorResponse(error)) {
    return { message: `${error.status} ${error.statusText}` };
  }
  if (error instanceof Error) {
    return { message: error.message, stack: error.stack };
  }
  return { message: String(error) };
}

const NON_SESSION_SEGMENTS = new Set(['new', 'new-dialogue', 'boot', 'scheduled']);
const SESSION_ROUTES = [
  '/cc-agent/orca/:sessionId',
  '/cc-agent/files/:sessionId',
  '/cc-agent/:sessionId',
  '/bots/remote/:deviceId/:botId/session/:sessionId',
  '/bots/remote/:deviceId/:botId/history/:sessionId',
  '/bots/:botId/session/:sessionId',
  '/bots/:botId/history/:sessionId',
];

function crashedSession(pathname: string): { sessionId: string; deviceId?: string } | null {
  for (const pattern of SESSION_ROUTES) {
    const params = matchPath(pattern, pathname)?.params;
    const sessionId = params?.sessionId;
    if (!sessionId || NON_SESSION_SEGMENTS.has(sessionId)) continue;
    return { sessionId, deviceId: params.deviceId ?? getStickySessionDeviceId(sessionId) };
  }
  return null;
}

export function RouteErrorFallback({
  variant = 'fullscreen',
}: {
  variant?: 'fullscreen' | 'section';
}) {
  const { t } = useTranslation();
  const { enterRouteErrorFallback } = useAppShellCover();
  const error = useRouteError();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { message, stack } = useMemo(() => normalizeRouteError(error), [error]);
  const crashedAt = useMemo(() => new Date().toISOString(), [error]);

  useLayoutEffect(() => {
    if (variant !== 'fullscreen') return undefined;
    return enterRouteErrorFallback();
  }, [variant, enterRouteErrorFallback]);

  useEffect(() => {
    const trace = routeDepthTrace(error);
    if (trace) {
      const now = Date.now();
      if (now >= lastDepthLogAt && now - lastDepthLogAt < 60_000) return;
      lastDepthLogAt = now;
      log.error('route render crashed', { variant, ...trace });
      return;
    }
    log.error('route render crashed', { variant, message, stack });
  }, [error, variant, message, stack]);

  const handleDiagnose = () => {
    const session = crashedSession(pathname);
    const sessionUrl = session
      ? buildSessionDeepLink(session.sessionId, { deviceId: session.deviceId })
      : null;
    const state = prefillErrorDiagnosisDraft(
      buildErrorDiagnosisPrompt(t, sessionUrl, {
        message: t('appError.title'),
        details: `${stack ?? message}\n\npage: ${pathname}\ntime: ${crashedAt}`,
      }),
      session ? { deviceId: session.deviceId ?? null } : undefined,
    );
    navigate('/cc-agent/new', { state });
  };

  return (
    <AppCrashScreen
      variant={variant}
      message={message}
      stack={stack}
      onDiagnose={handleDiagnose}
      diagnosticCode="REACT_ROUTE_CRASH"
    />
  );
}
