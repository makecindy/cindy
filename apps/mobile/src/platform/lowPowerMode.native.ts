import { requireOptionalNativeModule, type EventSubscription } from 'expo-modules-core';

const native = requireOptionalNativeModule<{
  isLowPowerModeEnabled(): boolean;
  addListener(event: 'onLowPowerModeChange', listener: (event: { enabled: boolean }) => void): EventSubscription;
}>('CindyLoopMotion');

function readNative(): boolean {
  try {
    return native?.isLowPowerModeEnabled() === true;
  } catch {
    return false;
  }
}

const listeners = new Set<() => void>();
let subscription: EventSubscription | undefined;
let enabled = readNative();

function publish(next: boolean) {
  if (enabled === next) return;
  enabled = next;
  listeners.forEach(listener => listener());
}

export function isLowPowerModeEnabled(): boolean {
  return enabled;
}

export function subscribeLowPowerMode(listener: () => void): () => void {
  listeners.add(listener);
  if (native && !subscription) {
    subscription = native.addListener('onLowPowerModeChange', event => publish(event.enabled));
    publish(readNative());
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    subscription?.remove();
    subscription = undefined;
  };
}
