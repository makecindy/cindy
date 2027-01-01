export const APP_NOT_RUNNING_CONFIRM_MS = 4_000;

export interface AppNotRunningDevices {
  noteNotRunning(deviceId: string): void;
  clear(deviceId: string): void;
  clearAll(): void;
  getSnapshot(): ReadonlySet<string>;
  subscribe(listener: () => void): () => void;
}

export function createAppNotRunningDevices(now: () => number = () => Date.now()): AppNotRunningDevices {
  const failingSince = new Map<string, number>();
  const listeners = new Set<() => void>();
  let confirmed: ReadonlySet<string> = new Set();

  const publish = (next: ReadonlySet<string>): void => {
    confirmed = next;
    for (const listener of listeners) listener();
  };

  return {
    noteNotRunning(deviceId) {
      if (!deviceId || confirmed.has(deviceId)) return;
      const at = now();
      const since = failingSince.get(deviceId);
      if (since === undefined || at < since) {
        failingSince.set(deviceId, at);
        return;
      }
      if (at - since >= APP_NOT_RUNNING_CONFIRM_MS) publish(new Set([...confirmed, deviceId]));
    },
    clear(deviceId) {
      failingSince.delete(deviceId);
      if (confirmed.has(deviceId)) publish(new Set([...confirmed].filter((id) => id !== deviceId)));
    },
    clearAll() {
      failingSince.clear();
      if (confirmed.size > 0) publish(new Set());
    },
    getSnapshot: () => confirmed,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
