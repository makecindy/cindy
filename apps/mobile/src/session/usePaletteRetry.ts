import { useCallback, useEffect, useRef, useState } from 'react';

export function usePaletteRetry(controlsAvailable: boolean, active: boolean, scopeKey = '') {
  const [retryState, setRetryState] = useState({ attempt: 0, scopeKey, fresh: false });
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const retry = useCallback(() => {
    setRetryState(state => ({ attempt: state.attempt + 1, scopeKey: scopeKeyRef.current, fresh: true }));
  }, []);
  const wasAvailable = useRef(controlsAvailable);
  useEffect(() => {
    const reconnected = !wasAvailable.current && controlsAvailable;
    wasAvailable.current = controlsAvailable;
    if (reconnected && active) retry();
  }, [controlsAvailable, active, retry]);
  useEffect(() => {
    if (!active) setRetryState(state => (state.fresh ? { ...state, fresh: false } : state));
  }, [active]);
  const forceReload = retryState.fresh && active && retryState.scopeKey === scopeKey;
  return { attempt: retryState.attempt, retry, forceReload };
}
