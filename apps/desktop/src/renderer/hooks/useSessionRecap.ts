import { useCallback, useEffect, useState } from 'react';

import { SESSION_RECAP_QUIET_MS, type SessionRecap } from '../../shared/sessionRecap';

const DWELL_MS = 1_500;

interface SessionRecapOptions {
  sessionId: string | null | undefined;
  ownerKey: string | number;
  active: boolean;
  busy: boolean;
}

interface LoadedRecap extends SessionRecap {
  scope: string;
}

export function useSessionRecap({ sessionId, ownerKey, active, busy }: SessionRecapOptions): {
  recap: SessionRecap | null;
  dismiss: () => void;
} {
  const [loaded, setLoaded] = useState<LoadedRecap | null>(null);
  const ready = active && !busy && !!sessionId;
  const scope = `${ownerKey}\n${sessionId ?? ''}`;

  useEffect(() => {
    const request = window.electronAPI?.localDb?.sessions?.recap;
    if (!ready || !sessionId || !request) return;
    let round = 0;
    let dwell: number | undefined;
    let awaySince: number | null = null;

    const load = (mode: 'cached' | 'generate', current: number) => request({ sessionId, mode }).then(
      ({ recap }) => { if (current === round) setLoaded(recap && { ...recap, scope }); },
      () => { if (current === round) setLoaded(null); },
    );
    const start = () => {
      const current = ++round;
      window.clearTimeout(dwell);
      void load('cached', current);
      dwell = window.setTimeout(() => {
        if (document.visibilityState === 'visible') void load('generate', current);
      }, DWELL_MS);
    };
    const leave = () => { awaySince ??= Date.now(); };
    const comeBack = () => {
      if (document.visibilityState !== 'visible') return;
      const away = awaySince === null ? 0 : Date.now() - awaySince;
      awaySince = null;
      if (away >= SESSION_RECAP_QUIET_MS) start();
    };
    const onVisibility = () => (document.visibilityState === 'visible' ? comeBack() : leave());

    start();
    window.addEventListener('blur', leave);
    window.addEventListener('focus', comeBack);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      round = -1;
      window.clearTimeout(dwell);
      window.removeEventListener('blur', leave);
      window.removeEventListener('focus', comeBack);
      document.removeEventListener('visibilitychange', onVisibility);
      setLoaded(null);
    };
  }, [ready, scope, sessionId]);

  const recap = ready && loaded?.scope === scope ? loaded : null;
  const revision = recap?.revision;
  const dismiss = useCallback(() => {
    if (!sessionId || !revision) return;
    setLoaded(null);
    void window.electronAPI?.localDb?.sessions?.recap?.({ sessionId, mode: 'dismiss', revision }).catch(() => undefined);
  }, [revision, sessionId]);

  return { recap, dismiss };
}
