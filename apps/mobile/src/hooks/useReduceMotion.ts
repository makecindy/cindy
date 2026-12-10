import { useEffect, useState } from 'react';
import * as RN from 'react-native';

function accessibilityInfoApi(): typeof RN.AccessibilityInfo | undefined {
  try {
    return (RN as { AccessibilityInfo?: typeof RN.AccessibilityInfo }).AccessibilityInfo;
  } catch {
    return undefined;
  }
}

let cached: boolean | null = null;
const initialA11y = accessibilityInfoApi();
if (typeof initialA11y?.isReduceMotionEnabled === 'function') {
  void initialA11y.isReduceMotionEnabled()
    .then((enabled) => {
      cached = enabled;
    })
    .catch(() => {
      cached = false;
    });
}
if (typeof initialA11y?.addEventListener === 'function') {
  initialA11y.addEventListener('reduceMotionChanged', (enabled) => {
    cached = enabled;
  });
}

export function getCachedReduceMotionEnabled(): boolean | null {
  return cached;
}

export function useReduceMotionEnabled(): boolean | null {
  const [value, setValue] = useState<boolean | null>(cached);
  useEffect(() => {
    const a11y = accessibilityInfoApi();
    if (!a11y || typeof a11y.isReduceMotionEnabled !== 'function') return;
    let active = true;
    void a11y.isReduceMotionEnabled()
      .then((enabled) => {
        cached = enabled;
        if (active) setValue(enabled);
      })
      .catch(() => {
        cached = false;
        if (active) setValue(false);
      });
    const subscription = typeof a11y.addEventListener === 'function'
      ? a11y.addEventListener('reduceMotionChanged', (enabled) => {
        cached = enabled;
        setValue(enabled);
      })
      : null;
    return () => {
      active = false;
      subscription?.remove();
    };
  }, []);
  return value;
}
