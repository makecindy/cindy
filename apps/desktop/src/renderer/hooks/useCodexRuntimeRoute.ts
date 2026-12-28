import { useEffect, useState } from 'react';

export type CodexAuthInjection = 'oauth-bearer' | 'env-key' | 'provider-oauth';

export interface CodexRuntimeRoute {
  authInjection: CodexAuthInjection;
}

const DEFAULT_CODEX_RUNTIME_ROUTE: CodexRuntimeRoute = {
  authInjection: 'env-key',
};

function isCodexRuntimeRoute(value: unknown): value is CodexRuntimeRoute {
  if (!value || typeof value !== 'object') return false;
  const authInjection = (value as { authInjection?: unknown }).authInjection;
  return authInjection === 'oauth-bearer' || authInjection === 'env-key' || authInjection === 'provider-oauth';
}

export function useCodexRuntimeRoute(options?: { enabled?: boolean; refreshKey?: unknown }) {
  const enabled = options?.enabled ?? true;
  const refreshKey = options?.refreshKey;
  const [route, setRoute] = useState<CodexRuntimeRoute>(DEFAULT_CODEX_RUNTIME_ROUTE);

  useEffect(() => {
    if (!enabled) return undefined;
    const getRoute = window.electronAPI?.maker?.codexRuntimeRouteGet;
    if (typeof getRoute !== 'function') return undefined;
    let cancelled = false;
    try {
      Promise.resolve(getRoute())
        .then((next) => {
          if (!cancelled && isCodexRuntimeRoute(next)) setRoute(next);
        })
        .catch(() => {
        });
    } catch {
    }
    return () => {
      cancelled = true;
    };
  }, [enabled, refreshKey]);

  useEffect(() => {
    if (!enabled) return undefined;
    const onChanged = window.electronAPI?.maker?.onCodexRuntimeRouteChanged;
    if (typeof onChanged !== 'function') return undefined;
    const off = onChanged((next) => {
      if (isCodexRuntimeRoute(next)) setRoute(next);
    });
    return typeof off === 'function' ? off : undefined;
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return undefined;
    const onAuthStateChanged = window.electronAPI?.maker?.auth?.onStateChanged;
    if (typeof onAuthStateChanged !== 'function') return undefined;
    let cancelled = false;
    const off = onAuthStateChanged((payload) => {
      if (payload?.agentKind !== 'codex') return;
      const getRoute = window.electronAPI?.maker?.codexRuntimeRouteGet;
      if (typeof getRoute !== 'function') return;
      try {
        Promise.resolve(getRoute())
          .then((next) => {
            if (!cancelled && isCodexRuntimeRoute(next)) setRoute(next);
          })
          .catch(() => {
          });
      } catch {
      }
    });
    return () => {
      cancelled = true;
      if (typeof off === 'function') off();
    };
  }, [enabled]);

  return route;
}
