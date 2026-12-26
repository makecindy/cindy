import { useSyncExternalStore } from 'react';
import * as RN from 'react-native';

function accessibilityInfoApi(): typeof RN.AccessibilityInfo | undefined {
  try {
    return (RN as { AccessibilityInfo?: typeof RN.AccessibilityInfo }).AccessibilityInfo;
  } catch {
    return undefined;
  }
}

let cached: boolean | null = null;
const listeners = new Set<() => void>();

function publish(next: boolean) {
  if (cached === next) return;
  cached = next;
  listeners.forEach((listener) => listener());
}

function query(a11y: typeof RN.AccessibilityInfo) {
  void a11y.isReduceMotionEnabled()
    .then((enabled) => {
      publish(enabled);
    })
    .catch(() => {
      publish(false);
    });
}

const initialA11y = accessibilityInfoApi();
if (typeof initialA11y?.isReduceMotionEnabled === 'function') {
  query(initialA11y);
}
if (typeof initialA11y?.addEventListener === 'function') {
  initialA11y.addEventListener('reduceMotionChanged', (enabled) => {
    publish(enabled);
  });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCachedReduceMotionEnabled(): boolean | null {
  return cached;
}

export function useReduceMotionEnabled(): boolean | null {
  return useSyncExternalStore(subscribe, getCachedReduceMotionEnabled, getCachedReduceMotionEnabled);
}
