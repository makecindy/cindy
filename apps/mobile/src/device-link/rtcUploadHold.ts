import { subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { revokedDevicesStore } from './revokedDevicesStore';

const holds = new Map<() => void, string | null>();
const listeners = new Set<() => void>();

function hold(deviceId: string | null): () => void {
  if (!listeners.size || (deviceId !== null && revokedDevicesStore.has(deviceId))) return () => {};
  const release = () => {
    if (!holds.delete(release)) return;
    offOwner();
    offRevoked?.();
    for (const listener of [...listeners]) listener();
  };
  const offOwner = subscribeMobileAuthOwner(release);
  const offRevoked = deviceId === null ? undefined : revokedDevicesStore.subscribe(() => {
    if (revokedDevicesStore.has(deviceId)) release();
  });
  holds.set(release, deviceId);
  for (const listener of [...listeners]) listener();
  return release;
}

export function holdRtcUpload(deviceId: string): () => void {
  return hold(deviceId);
}

export function holdGrantedRtcUploads(): () => void {
  return hold(null);
}

export function rtcUploadState(deviceId?: string): 'none' | 'pending' | 'granted' {
  if (!deviceId || !holds.size) return 'none';
  const targets = [...holds.values()];
  if (!targets.includes(deviceId)) return 'none';
  return targets.includes(null) ? 'granted' : 'pending';
}

export function subscribeRtcUploadHolds(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) for (const release of [...holds.keys()]) release();
  };
}
