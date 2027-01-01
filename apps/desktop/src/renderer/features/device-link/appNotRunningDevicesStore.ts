import { useSyncExternalStore } from 'react';

let snapshot: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function publish(next: ReadonlySet<string>): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

export const appNotRunningDevicesStore = {
  apply(deviceId: string, appNotRunning: boolean): void {
    if (snapshot.has(deviceId) === appNotRunning) return;
    publish(new Set(appNotRunning ? [...snapshot, deviceId] : [...snapshot].filter((id) => id !== deviceId)));
  },
  clearAll(): void {
    if (snapshot.size > 0) publish(new Set());
  },
  getSnapshot: (): ReadonlySet<string> => snapshot,
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
};

export function useAppNotRunningDevices(): ReadonlySet<string> {
  return useSyncExternalStore(
    appNotRunningDevicesStore.subscribe,
    appNotRunningDevicesStore.getSnapshot,
    appNotRunningDevicesStore.getSnapshot,
  );
}
