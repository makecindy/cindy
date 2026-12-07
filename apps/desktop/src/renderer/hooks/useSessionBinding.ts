import { useEffect, useState } from 'react';

interface SessionBindingState {
  attached: boolean;
  unavailable?: boolean;
  identity: {
    channel: string;
    botContextId: string;
    userId: string;
  } | null;
  displayName: string | null;
}

const INITIAL: SessionBindingState = { attached: false, identity: null, displayName: null };

const UNAVAILABLE: SessionBindingState = { ...INITIAL, unavailable: true };

export function useSessionBinding(sessionId: string | undefined): SessionBindingState {
  const clientMode = window.electronAPI?.hostClientMode === true;
  const [snapshot, setSnapshot] = useState<{ sessionId: string; state: SessionBindingState } | null>(null);

  useEffect(() => {
    if (!sessionId) {
      setSnapshot(null);
      return;
    }
    let cancelled = false;
    let revision = 0;

    const refresh = async () => {
      const request = ++revision;
      try {
        const r = await window.electronAPI.binding.resolveSession(sessionId);
        if (cancelled || request !== revision) return;
        setSnapshot({ sessionId, state: { attached: r.attached, identity: r.identity ?? null, displayName: r.displayName ?? null } });
      } catch {
        if (cancelled || request !== revision) return;
        setSnapshot({ sessionId, state: clientMode ? UNAVAILABLE : INITIAL });
      }
    };

    const unsubscribe = window.electronAPI.binding.onChanged((payload) => {
      if (clientMode) setSnapshot({ sessionId, state: UNAVAILABLE });
      if (payload && 'unavailable' in payload) {
        revision++;
        return;
      }
      void refresh();
    });
    void refresh();

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [sessionId, clientMode]);

  if (snapshot && snapshot.sessionId === sessionId) return snapshot.state;
  return sessionId && clientMode ? UNAVAILABLE : INITIAL;
}
