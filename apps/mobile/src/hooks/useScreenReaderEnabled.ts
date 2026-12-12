import { useSyncExternalStore } from 'react';
import * as ReactNative from 'react-native';

let enabled = false;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(listener => listener());
const update = (next: boolean) => {
  if (next === enabled) return;
  enabled = next;
  notify();
};

const accessibilityInfo = (() => {
  try {
    return ReactNative.AccessibilityInfo;
  } catch {
    return undefined;
  }
})();
if (typeof accessibilityInfo?.isScreenReaderEnabled === 'function') {
  void accessibilityInfo.isScreenReaderEnabled().then(update, () => undefined);
  accessibilityInfo.addEventListener('screenReaderChanged', update);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function useScreenReaderEnabled(): boolean {
  return useSyncExternalStore(subscribe, () => enabled, () => false);
}
