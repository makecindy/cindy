import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const revoked = new Set<string>();
let snapshot: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function recompute(): void {
  snapshot = new Set(revoked);
  for (const l of listeners) l();
}

export const revokedDevicesStore = {
  markRevoked(deviceId: string): void {
    if (revoked.has(deviceId)) return;
    revoked.add(deviceId);
    recompute();
  },
  clearRevoked(deviceId: string): void {
    if (!revoked.delete(deviceId)) return;
    recompute();
  },
  clearAll(): void {
    if (revoked.size === 0) return;
    revoked.clear();
    recompute();
  },
  has(deviceId: string): boolean {
    return revoked.has(deviceId);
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

subscribeDataOwnerGeneration(() => {
  revokedDevicesStore.clearAll();
});
