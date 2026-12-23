import { useCallback, useEffect, useRef } from 'react';
import { AppState } from 'react-native';

export const COMPOSER_PRESS_FALLBACK_DELAY_MS = 300;
export const COMPOSER_PRESS_FALLBACK_MAX_DRIFT_PT = 12;

export interface ComposerPressFallback {
  beginPress(x: number, y: number): void;
  movePress(x: number, y: number): void;
  finishPress(): boolean;
}

export interface ComposerPressFallbackOptions {
  enabled: boolean;
  delayMs?: number;
  maxDriftPt?: number;
  onPress: () => void;
}

export function useComposerPressFallback(options: ComposerPressFallbackOptions): ComposerPressFallback {
  const {
    enabled,
    delayMs = COMPOSER_PRESS_FALLBACK_DELAY_MS,
    maxDriftPt = COMPOSER_PRESS_FALLBACK_MAX_DRIFT_PT,
    onPress,
  } = options;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activitySubscription = useRef<ReturnType<typeof AppState.addEventListener> | null>(null);
  const firedRef = useRef(false);
  const originRef = useRef<{ x: number; y: number } | null>(null);
  const onPressRef = useRef(onPress);
  onPressRef.current = onPress;

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    activitySubscription.current?.remove();
    activitySubscription.current = null;
  }, []);

  useEffect(() => cancel, [cancel]);

  useEffect(() => {
    if (!enabled) cancel();
  }, [cancel, enabled]);

  const beginPress = useCallback((x: number, y: number) => {
    firedRef.current = false;
    originRef.current = { x, y };
    cancel();
    if (!enabled || AppState.currentState === 'background') return;
    activitySubscription.current = AppState.addEventListener('change', (state) => {
      if (state === 'background') cancel();
    });
    timerRef.current = setTimeout(() => {
      cancel();
      if (firedRef.current || AppState.currentState === 'background') return;
      firedRef.current = true;
      onPressRef.current();
    }, delayMs);
  }, [cancel, delayMs, enabled]);

  const movePress = useCallback((x: number, y: number) => {
    if (timerRef.current === null) return;
    const origin = originRef.current;
    if (!origin) return;
    if (Math.hypot(x - origin.x, y - origin.y) > maxDriftPt) cancel();
  }, [cancel, maxDriftPt]);

  const finishPress = useCallback(() => {
    cancel();
    const fired = firedRef.current;
    firedRef.current = false;
    return fired;
  }, [cancel]);

  return { beginPress, movePress, finishPress };
}
