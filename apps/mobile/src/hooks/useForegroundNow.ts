import { useCallback, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { useAnimationVisibility } from './useLoopingAnimation';

function createDisplayClock(intervalMs: number) {
  let now = Date.now();
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let appState: ReturnType<typeof AppState.addEventListener> | undefined;
  const publish = () => {
    now = Date.now();
    listeners.forEach(listener => listener());
  };
  const stop = () => {
    clearInterval(timer);
    timer = undefined;
  };
  const resume = () => {
    stop();
    if (AppState.currentState !== 'active') return;
    // Resume at wall-clock time, without replaying ticks missed while hidden.
    publish();
    timer = setInterval(publish, intervalMs);
  };
  return {
    getSnapshot: () => now,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        appState = AppState.addEventListener('change', resume);
        resume();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          stop();
          appState?.remove();
          appState = undefined;
        }
      };
    },
  };
}

// Fixed display cadences share one timer each, including hundreds of Home rows.
const clocks = { 1000: createDisplayClock(1000), 60000: createDisplayClock(60000) };
const noSubscription = () => () => {};

/** Display-only wall clock. Visibility pauses rendering, never the underlying
 * task's elapsed time. Reduced motion does not affect factual time labels. */
export function useForegroundNow(intervalMs: 1000 | 60000, enabled = true): number {
  const visible = useAnimationVisibility();
  const clock = clocks[intervalMs];
  const subscribe = useCallback((listener: () => void) =>
    enabled && visible ? clock.subscribe(listener) : noSubscription(),
  [clock, enabled, visible]);
  return useSyncExternalStore(subscribe, clock.getSnapshot, clock.getSnapshot);
}
