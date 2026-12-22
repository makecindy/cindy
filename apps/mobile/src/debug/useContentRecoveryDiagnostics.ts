import { useCallback, useEffect, useRef } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { createForegroundWait } from './foregroundWait';
import { recordMobileHealth } from './structuredDiagnosticEvents';
import { mobileDebugLog } from './mobileDebugLog';

type RecoveryState = 'syncing' | 'recovered';

export function useContentRecoveryDiagnostics(state: RecoveryState, identity: string): void {
  const active = useRef(false);
  const pending = useRef<{
    identity: string;
    wallStartedAt: number;
    wait: ReturnType<typeof createForegroundWait>;
  } | null>(null);
  const setActive = useCallback((next: boolean) => {
    active.current = next;
    pending.current?.wait.sync(next);
  }, []);

  useEffect(() => {
    if (pending.current && pending.current.identity !== identity) {
      pending.current.wait.dispose();
      pending.current = null;
    }
    if (state === 'syncing') {
      const wait = createForegroundWait(10_000, durationMs => {
        recordMobileHealth({ code: 'MOBILE_RECOVERY_SLOW', durationMs });
      });
      pending.current = { identity, wallStartedAt: Date.now(), wait };
      wait.sync(active.current);
      mobileDebugLog('debug', 'recovery', 'content recovery state', {
        state, elapsedMs: 0, foregroundElapsedMs: 0, wallElapsedMs: 0,
      });
    } else if (pending.current) {
      const current = pending.current;
      const elapsedMs = current.wait.sync(false);
      current.wait.dispose();
      pending.current = null;
      mobileDebugLog('debug', 'recovery', 'content recovery state', {
        state, elapsedMs, foregroundElapsedMs: elapsedMs,
        wallElapsedMs: Math.max(0, Date.now() - current.wallStartedAt),
      });
    }
  }, [identity, state]);

  useFocusEffect(useCallback(() => {
    setActive(AppState.currentState === 'active');
    const subscription = AppState.addEventListener('change', next => setActive(next === 'active'));
    return () => {
      setActive(false);
      subscription.remove();
    };
  }, [setActive]));
}
