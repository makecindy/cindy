import { useCallback, useEffect, useState } from 'react';

export function useSessionBackgroundActivity(sessionId: string | undefined): {
  active: boolean;
  stopping: boolean;
  stopAll: () => Promise<void>;
} {
  const [active, setActive] = useState(false);
  const [stopping, setStopping] = useState(false);

  useEffect(() => {
    setActive(false);
    if (!sessionId) return;
    const api = window.electronAPI?.maker;
    if (!api?.getSessionBackgroundActivity) return;
    let disposed = false;
    void api
      .getSessionBackgroundActivity(sessionId)
      .then((snap) => {
        if (!disposed) setActive(snap.active);
      })
      .catch(() => {
      });
    const off = api.onSessionBackgroundActivityChanged?.((payload) => {
      if (payload.sessionId === sessionId) setActive(payload.active);
    });
    return () => {
      disposed = true;
      off?.();
    };
  }, [sessionId]);

  const stopAll = useCallback(async () => {
    if (!sessionId) return;
    const api = window.electronAPI?.maker;
    if (!api?.stopSessionBackgroundTasks) return;
    setStopping(true);
    try {
      await api.stopSessionBackgroundTasks(sessionId);
      setActive(false);
    } catch {
    } finally {
      setStopping(false);
    }
  }, [sessionId]);

  return { active, stopping, stopAll } as const;
}
