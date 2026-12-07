import { useEffect, useState } from 'react';

export type CodexAuthInjection = 'oauth-bearer' | 'env-key' | 'provider-oauth';

export interface CodexRuntimeRoute {
  authInjection: CodexAuthInjection;
}

export function useCodexRuntimeRoute(options?: { enabled?: boolean; refreshKey?: unknown }) {
  const enabled = options?.enabled ?? true;
  const refreshKey = options?.refreshKey;
  const [route, setRoute] = useState<CodexRuntimeRoute>({
    authInjection: 'env-key',
  });

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    window.electronAPI.maker
      .codexRuntimeRouteGet()
      .then((next) => {
        if (!cancelled) setRoute(next);
      })
      .catch(() => {
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, refreshKey]);

  useEffect(() => {
    if (!enabled) return undefined;
    return window.electronAPI.maker.onCodexRuntimeRouteChanged((next) => {
      setRoute(next);
    });
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    const off = window.electronAPI.maker.auth.onStateChanged((payload) => {
      if (payload.agentKind !== 'codex') return;
      window.electronAPI.maker
        .codexRuntimeRouteGet()
        .then((next) => {
          if (!cancelled) setRoute(next);
        })
        .catch(() => {
        });
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [enabled]);

  return route;
}
