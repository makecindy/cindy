import { useSyncExternalStore } from 'react';

let currentAuthDeviceId: string | null = null;
const listeners = new Set<() => void>();

export function setCurrentAuthDeviceId(deviceId: string | null): void {
  if (currentAuthDeviceId === deviceId) return;
  currentAuthDeviceId = deviceId;
  for (const listener of [...listeners]) listener();
}

export function getCurrentAuthDeviceId(): string | null {
  return currentAuthDeviceId;
}

export function subscribeCurrentAuthDeviceId(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useCurrentAuthDeviceId(): string | null {
  return useSyncExternalStore(
    subscribeCurrentAuthDeviceId,
    getCurrentAuthDeviceId,
    getCurrentAuthDeviceId,
  );
}
