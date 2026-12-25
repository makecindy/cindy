import { useCallback, useEffect, useRef } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { createForegroundWait } from './foregroundWait';
import { recordMobileHealth } from './structuredDiagnosticEvents';
import { mobileDebugLog } from './mobileDebugLog';
import type { SubscriptionWait } from '@/device-link/subscriptionWait';

type RecoveryState = 'syncing' | 'recovered';
type RecoveryStage = 'connect' | 'subscribe' | 'content' | 'settle';

export function useContentRecoveryDiagnostics(
  state: RecoveryState,
  identity: string,
  stage: RecoveryStage,
  trackSubscription?: () => (() => SubscriptionWait | null) | undefined,
): void {
  const active = useRef(false);
  const latestStage = useRef(stage);
  latestStage.current = stage;
  const latestTrackSubscription = useRef(trackSubscription);
  latestTrackSubscription.current = trackSubscription;
  const pending = useRef<{
    identity: string;
    wallStartedAt: number;
    wait: ReturnType<typeof createForegroundWait>;
    enterStage(next: RecoveryStage, elapsedMs: number): void;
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
      const spent = { connect: 0, subscribe: 0, content: 0, settle: 0 };
      let currentStage = latestStage.current;
      let enteredMs = 0;
      const readSubscription = latestTrackSubscription.current?.();
      const enterStage = (next: RecoveryStage, elapsedMs: number) => {
        spent[currentStage] += elapsedMs - enteredMs;
        enteredMs = elapsedMs;
        currentStage = next;
      };
      const wait = createForegroundWait(10_000, durationMs => {
        enterStage(currentStage, durationMs);
        recordMobileHealth({
          code: 'MOBILE_RECOVERY_SLOW', action: currentStage, durationMs,
          connectMs: spent.connect, subscribeMs: spent.subscribe, contentMs: spent.content,
          ...(currentStage === 'subscribe' ? readSubscription?.() : undefined),
        });
      });
      pending.current = { identity, wallStartedAt: Date.now(), wait, enterStage };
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

  useEffect(() => {
    const current = pending.current;
    current?.enterStage(stage, current.wait.sync(active.current));
  }, [stage]);

  useFocusEffect(useCallback(() => {
    setActive(AppState.currentState === 'active');
    const subscription = AppState.addEventListener('change', next => setActive(next === 'active'));
    return () => {
      setActive(false);
      subscription.remove();
    };
  }, [setActive]));
}
