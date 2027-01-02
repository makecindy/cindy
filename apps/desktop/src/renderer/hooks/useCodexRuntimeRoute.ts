import { useEffect, useState } from 'react';

import { createLogger } from '@/lib/logger';

export type CodexAuthInjection = 'oauth-bearer' | 'env-key' | 'provider-oauth';

export interface CodexRuntimeRoute {
  authInjection: CodexAuthInjection;
}

type CodexRuntimeRouteDiagnosticStage =
  | 'initial_read'
  | 'auth_refresh'
  | 'route_subscribe'
  | 'auth_subscribe';

type CodexRuntimeRouteDiagnosticCode =
  | 'CODEX_RUNTIME_ROUTE_BRIDGE_SYNC_THROW'
  | 'CODEX_RUNTIME_ROUTE_BRIDGE_REJECTED';

const DEFAULT_CODEX_RUNTIME_ROUTE: CodexRuntimeRoute = {
  authInjection: 'env-key',
};

const DIAGNOSTIC_THROTTLE_MS = 60_000;
const log = createLogger('useCodexRuntimeRoute');
const lastDiagnosticAtByKey = new Map<string, number>();

export function resetCodexRuntimeRouteDiagnosticsForTest(): void {
  lastDiagnosticAtByKey.clear();
}

function recordDegradedDiagnostic(
  stage: CodexRuntimeRouteDiagnosticStage,
  code: CodexRuntimeRouteDiagnosticCode,
): void {
  const key = `${stage}:${code}`;
  const now = Date.now();
  const lastAt = lastDiagnosticAtByKey.get(key);
  if (lastAt !== undefined && now - lastAt < DIAGNOSTIC_THROTTLE_MS) return;
  lastDiagnosticAtByKey.set(key, now);
  log.warn('codex_runtime_route degraded', { stage, code });
}

function clearStageDiagnostics(stage: CodexRuntimeRouteDiagnosticStage): void {
  lastDiagnosticAtByKey.delete(`${stage}:CODEX_RUNTIME_ROUTE_BRIDGE_SYNC_THROW`);
  lastDiagnosticAtByKey.delete(`${stage}:CODEX_RUNTIME_ROUTE_BRIDGE_REJECTED`);
}

function isCodexRuntimeRoute(value: unknown): value is CodexRuntimeRoute {
  if (!value || typeof value !== 'object') return false;
  const authInjection = (value as { authInjection?: unknown }).authInjection;
  return authInjection === 'oauth-bearer' || authInjection === 'env-key' || authInjection === 'provider-oauth';
}

function fetchCodexRuntimeRoute(
  stage: 'initial_read' | 'auth_refresh',
  isCancelled: () => boolean,
  onRoute: (next: CodexRuntimeRoute) => void,
): void {
  const getRoute = window.electronAPI?.maker?.codexRuntimeRouteGet;
  if (typeof getRoute !== 'function') return;
  try {
    Promise.resolve(getRoute())
      .then((next) => {
        if (isCancelled()) return;
        clearStageDiagnostics(stage);
        if (isCodexRuntimeRoute(next)) onRoute(next);
      })
      .catch(() => {
        if (!isCancelled()) {
          recordDegradedDiagnostic(stage, 'CODEX_RUNTIME_ROUTE_BRIDGE_REJECTED');
        }
      });
  } catch {
    recordDegradedDiagnostic(stage, 'CODEX_RUNTIME_ROUTE_BRIDGE_SYNC_THROW');
  }
}

export function useCodexRuntimeRoute(options?: { enabled?: boolean; refreshKey?: unknown }) {
  const enabled = options?.enabled ?? true;
  const refreshKey = options?.refreshKey;
  const [route, setRoute] = useState<CodexRuntimeRoute>(DEFAULT_CODEX_RUNTIME_ROUTE);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    fetchCodexRuntimeRoute('initial_read', () => cancelled, setRoute);
    return () => {
      cancelled = true;
    };
  }, [enabled, refreshKey]);

  useEffect(() => {
    if (!enabled) return undefined;
    const onChanged = window.electronAPI?.maker?.onCodexRuntimeRouteChanged;
    if (typeof onChanged !== 'function') return undefined;
    try {
      const off = onChanged((next) => {
        if (isCodexRuntimeRoute(next)) setRoute(next);
      });
      clearStageDiagnostics('route_subscribe');
      return typeof off === 'function' ? off : undefined;
    } catch {
      recordDegradedDiagnostic('route_subscribe', 'CODEX_RUNTIME_ROUTE_BRIDGE_SYNC_THROW');
      return undefined;
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return undefined;
    const onAuthStateChanged = window.electronAPI?.maker?.auth?.onStateChanged;
    if (typeof onAuthStateChanged !== 'function') return undefined;
    let cancelled = false;
    let off: (() => void) | undefined;
    try {
      off = onAuthStateChanged((payload) => {
        if (payload?.agentKind !== 'codex') return;
        fetchCodexRuntimeRoute('auth_refresh', () => cancelled, setRoute);
      });
      clearStageDiagnostics('auth_subscribe');
    } catch {
      recordDegradedDiagnostic('auth_subscribe', 'CODEX_RUNTIME_ROUTE_BRIDGE_SYNC_THROW');
      return undefined;
    }
    return () => {
      cancelled = true;
      if (typeof off === 'function') off();
    };
  }, [enabled]);

  return route;
}
