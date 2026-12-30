import { useSyncExternalStore } from 'react';
import { endRemoteAccess } from '@cindy/maker-shared/remote-access-scope';

const revoked = new Set<string>();
const revocationTokens = new Map<string, object>();
let snapshot: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function emit(): void {
  snapshot = new Set(revoked);
  for (const listener of listeners) listener();
}

export const revokedDevicesStore = {
  markRevoked(deviceId: string): void {
    if (deviceId) {
      revocationTokens.set(deviceId, {});
      endRemoteAccess(deviceId);
    }
    if (!deviceId || revoked.has(deviceId)) return;
    revoked.add(deviceId);
    emit();
  },

  clearRevoked(deviceId: string): void {
    if (!revoked.delete(deviceId)) return;
    emit();
  },

  clearAll(): void {
    revocationTokens.clear();
    if (revoked.size === 0) return;
    revoked.clear();
    emit();
  },

  has(deviceId: string): boolean {
    return revoked.has(deviceId);
  },

  getRevocationToken(deviceId: string): object | undefined {
    return revocationTokens.get(deviceId);
  },

  captureRevocationCheck(): (deviceId: string) => boolean {
    const tokens = new Map(revocationTokens);
    const blocked = snapshot;
    return id => !blocked.has(id) && !revoked.has(id) && tokens.get(id) === revocationTokens.get(id);
  },

  getSnapshot(): ReadonlySet<string> {
    return snapshot;
  },

  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

export function useRevokedDevices(): ReadonlySet<string> {
  return useSyncExternalStore(revokedDevicesStore.subscribe, revokedDevicesStore.getSnapshot);
}
