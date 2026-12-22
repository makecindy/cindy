const untrusted = new Set<string>();
let snapshot: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function recompute(): void {
  snapshot = new Set(untrusted);
  for (const l of listeners) l();
}

export const untrustedTransportDevicesStore = {
  apply(deviceId: string, isUntrusted: boolean): void {
    if (isUntrusted ? untrusted.has(deviceId) : !untrusted.has(deviceId)) return;
    if (isUntrusted) untrusted.add(deviceId);
    else untrusted.delete(deviceId);
    recompute();
  },
  clearAll(): void {
    if (untrusted.size === 0) return;
    untrusted.clear();
    recompute();
  },
  has(deviceId: string): boolean {
    return untrusted.has(deviceId);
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
