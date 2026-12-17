import { useCallback, useEffect, useRef } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { recordMobileHealth } from './structuredDiagnosticEvents';
import { mobileDebugLog } from './mobileDebugLog';

type RecoveryState = 'syncing' | 'recovered';

export function useContentRecoveryDiagnostics(state: RecoveryState, identity: string): void {
  const active = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<{
    identity: string;
    wallStartedAt: number;
    activeStartedAt: number | null;
    foregroundMs: number;
    reported: boolean;
  } | null>(null);
  const setActive = useCallback(function update(next: boolean, finish = false) {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    active.current = next;
    const current = pending.current;
    if (!current) return;
    const now = performance.now();
    if (current.activeStartedAt !== null) {
      current.foregroundMs += Math.max(0, now - current.activeStartedAt);
    }
    current.activeStartedAt = next ? now : null;
    if (current.reported) return;
    const remaining = 10_000 - current.foregroundMs;
    if (remaining <= 0) {
      current.reported = true;
      recordMobileHealth({ code: 'MOBILE_RECOVERY_SLOW', durationMs: current.foregroundMs });
    } else if (next && !finish) {
      timer.current = setTimeout(() => {
        if (pending.current === current && active.current) update(AppState.currentState === 'active');
      }, Math.ceil(remaining));
    }
  }, []);

  useEffect(() => {
    if (pending.current && pending.current.identity !== identity) {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
      pending.current = null;
    }
    if (state === 'syncing') {
      pending.current = {
        identity, wallStartedAt: Date.now(), foregroundMs: 0,
        activeStartedAt: null, reported: false,
      };
      setActive(active.current);
      mobileDebugLog('debug', 'recovery', 'content recovery state', {
        state, elapsedMs: 0, foregroundElapsedMs: 0, wallElapsedMs: 0,
      });
    } else if (pending.current) {
      setActive(active.current, true);
      const current = pending.current;
      mobileDebugLog('debug', 'recovery', 'content recovery state', {
        state,
        elapsedMs: current.foregroundMs,
        foregroundElapsedMs: current.foregroundMs,
        wallElapsedMs: Math.max(0, Date.now() - current.wallStartedAt),
      });
      pending.current = null;
    }
  }, [identity, setActive, state]);

  useFocusEffect(useCallback(() => {
    setActive(AppState.currentState === 'active');
    const subscription = AppState.addEventListener('change', next => setActive(next === 'active'));
    return () => {
      setActive(false);
      subscription.remove();
    };
  }, [setActive]));
}
