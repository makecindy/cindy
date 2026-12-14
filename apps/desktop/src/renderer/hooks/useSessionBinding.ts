import { useCallback, useEffect, useRef, useState } from 'react';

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

export function useSessionBinding(sessionId: string | undefined, threadImAttached?: boolean): SessionBindingState & { refresh(): void } {
  const clientMode = window.electronAPI?.hostClientMode === true;
  const [snapshot, setSnapshot] = useState<{ sessionId: string; state: SessionBindingState } | null>(null);

  const currentRead = useRef<{ sessionId: string; run(): Promise<void> } | null>(null);
  const refresh = useCallback(() => {
    const read = currentRead.current;
    if (read && read.sessionId === sessionId) void read.run();
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId || !window.electronAPI.binding) {
      setSnapshot(null);
      return;
    }
    let cancelled = false;
    let revision = 0;
    let connected = true;

    const read = async () => {
      if (!connected) return;
      const request = ++revision;
      if (clientMode) setSnapshot({ sessionId, state: UNAVAILABLE });
      try {
        const r = await window.electronAPI.binding.resolveSession(sessionId);
        if (cancelled || request !== revision) return;
        setSnapshot({ sessionId, state: { attached: r.attached, identity: r.identity ?? null, displayName: r.displayName ?? null } });
      } catch {
        if (cancelled || request !== revision) return;
        setSnapshot({ sessionId, state: clientMode ? UNAVAILABLE : INITIAL });
      }
    };

    currentRead.current = { sessionId, run: read };
    const unsubscribe = window.electronAPI.binding.onChanged((payload) => {
      if (payload && 'unavailable' in payload) {
        revision++;
        connected = false;
        if (clientMode) setSnapshot({ sessionId, state: UNAVAILABLE });
        return;
      }
      connected = true;
      void read();
    });
    void read();

    return () => {
      cancelled = true;
      currentRead.current = null;
      unsubscribe();
    };
  }, [sessionId, clientMode]);

  if (sessionId && !window.electronAPI.binding) {
    return { ...(threadImAttached === false && !clientMode ? INITIAL : UNAVAILABLE), refresh };
  }
  const state = snapshot && snapshot.sessionId === sessionId
    ? snapshot.state
    : (sessionId && clientMode ? UNAVAILABLE : INITIAL);
  return { ...state, refresh };
}
