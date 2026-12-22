import { useEffect, useState } from 'react';

export function useClaudeOAuthConnected(enabled: boolean): boolean | null {
  const [connected, setConnected] = useState<boolean | null>(null);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    const query = () => {
      void window.electronAPI.maker
        .claudeOAuthStatus()
        .then((r) => {
          if (!cancelled) setConnected(r.authorized);
        })
        .catch(() => {
        });
    };
    query();
    const off = window.electronAPI.maker.auth.onStateChanged((payload) => {
      if (payload.agentKind !== 'claude-code') return;
      query();
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [enabled]);

  return connected;
}
