import { useEffect, useRef } from 'react';

import {
  STARTUP_GATE_STALL_AFTER_MS,
  clampStartupGateStallMs,
  type StartupGateStallSnapshot,
} from '../../../shared/startupGateStall';

export type StartupGateState = Omit<
  StartupGateStallSnapshot,
  'elapsedMs' | 'waitingMs' | 'documentVisible'
>;

export function useStartupGateStallReport(waiting: boolean, state: StartupGateState): void {
  const loadedAtRef = useRef(Date.now());
  const stateRef = useRef(state);
  stateRef.current = state;
  const reportedRef = useRef(false);

  useEffect(() => {
    if (!waiting || reportedRef.current) return;
    const waitingSince = Date.now();
    const timer = window.setTimeout(() => {
      reportedRef.current = true;
      const now = Date.now();
      window.electronAPI?.reportStartupGateStall?.({
        ...stateRef.current,
        elapsedMs: clampStartupGateStallMs(now - loadedAtRef.current),
        waitingMs: clampStartupGateStallMs(now - waitingSince),
        documentVisible: document.visibilityState === 'visible',
      });
    }, STARTUP_GATE_STALL_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [waiting]);
}
