import { useSyncExternalStore } from 'react';
import { native } from './native';

function isCarPlayEnabled(): boolean {
  return native?.enabled ?? false;
}

function subscribeToEnabled(onChange: () => void) {
  const listener = native?.addListener('enabledChanged', onChange);
  return () => listener?.remove();
}

export function useCarPlayEnabled(): boolean {
  return useSyncExternalStore(subscribeToEnabled, isCarPlayEnabled, isCarPlayEnabled);
}
