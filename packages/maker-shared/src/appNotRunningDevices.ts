export const APP_NOT_RUNNING_CONFIRM_MS = 4_000;
export const APP_NOT_RUNNING_MAX_GAP_MS = 5 * 60_000;

export interface AppNotRunningDevices {
  noteNotRunning(deviceId: string): void;
  clear(deviceId: string): void;
  clearAll(): void;
  clearUnconfirmed(): void;
  isUnconfirmed(deviceId: string): boolean;
  failureMark(deviceId: string): number;
  getSnapshot(): ReadonlySet<string>;
  subscribe(listener: () => void): () => void;
}

export function createAppNotRunningDevices(now: () => number = () => Date.now()): AppNotRunningDevices {
  const failing = new Map<string, { since: number; last: number }>();
  const failureMarks = new Map<string, number>();
  const listeners = new Set<() => void>();
  let confirmed: ReadonlySet<string> = new Set();

  const publish = (next: ReadonlySet<string>): void => {
    confirmed = next;
    for (const listener of listeners) listener();
  };

  return {
    noteNotRunning(deviceId) {
      if (!deviceId) return;
      failureMarks.set(deviceId, (failureMarks.get(deviceId) ?? 0) + 1);
      if (confirmed.has(deviceId)) return;
      const at = now();
      const run = failing.get(deviceId);
      if (!run || at < run.last || at - run.last > APP_NOT_RUNNING_MAX_GAP_MS) {
        failing.set(deviceId, { since: at, last: at });
        return;
      }
      run.last = at;
      if (at - run.since < APP_NOT_RUNNING_CONFIRM_MS) return;
      failing.delete(deviceId);
      publish(new Set([...confirmed, deviceId]));
    },
    clear(deviceId) {
      failing.delete(deviceId);
      if (confirmed.has(deviceId)) publish(new Set([...confirmed].filter((id) => id !== deviceId)));
    },
    clearAll() {
      failing.clear();
      if (confirmed.size > 0) publish(new Set());
    },
    clearUnconfirmed: () => failing.clear(),
    isUnconfirmed: (deviceId) => failing.has(deviceId),
    failureMark: (deviceId) => failureMarks.get(deviceId) ?? 0,
    getSnapshot: () => confirmed,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
