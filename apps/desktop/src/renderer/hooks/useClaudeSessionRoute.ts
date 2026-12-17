import { useEffect, useState } from 'react';

export type ClaudeSessionBillingRoute = 'gateway' | 'subscription';

export function useClaudeSessionRoute(
  sessionId: string | undefined,
  enabled: boolean,
): ClaudeSessionBillingRoute | null {
  const [route, setRoute] = useState<ClaudeSessionBillingRoute | null>(null);

  useEffect(() => {
    setRoute(null);
    if (!enabled || !sessionId) return undefined;
    let cancelled = false;
    void window.electronAPI.maker
      .claudeSessionRouteGet(sessionId)
      .then((value) => {
        if (!cancelled) setRoute(value);
      })
      .catch(() => {
      });
    const off = window.electronAPI.maker.onClaudeSessionRouteChanged((payload) => {
      if (payload.sessionId === sessionId) setRoute(payload.route);
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [sessionId, enabled]);

  return route;
}
