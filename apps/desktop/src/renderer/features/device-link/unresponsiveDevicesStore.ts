const unresponsive = new Set<string>();
let snapshot: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function recompute(): void {
  snapshot = new Set(unresponsive);
  for (const l of listeners) l();
}

export const unresponsiveDevicesStore = {
  replaceAll(deviceIds: readonly string[]): void {
    if (deviceIds.length === unresponsive.size && deviceIds.every((id) => unresponsive.has(id))) {
      return;
    }
    unresponsive.clear();
    for (const id of deviceIds) unresponsive.add(id);
    recompute();
  },
  apply(deviceId: string, isUnresponsive: boolean): void {
    if (isUnresponsive ? unresponsive.has(deviceId) : !unresponsive.has(deviceId)) return;
    if (isUnresponsive) unresponsive.add(deviceId);
    else unresponsive.delete(deviceId);
    recompute();
  },
  clearAll(): void {
    if (unresponsive.size === 0) return;
    unresponsive.clear();
    recompute();
  },
  has(deviceId: string): boolean {
    return unresponsive.has(deviceId);
  },
  subscribe(cb: () => void): () => void {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  },
  getSnapshot(): ReadonlySet<string> {
    return snapshot;
  },
};
