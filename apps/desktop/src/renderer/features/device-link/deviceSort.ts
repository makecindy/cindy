import { compareDevicesByName } from '@cindy/maker-shared/device-list';

export { compareDevicesByName };

export interface SortablePeerDevice {
  deviceId: string;
  name: string;
  online: boolean;
}

export function sortDevicesByOnlineAndRecency<T extends SortablePeerDevice>(
  devices: readonly T[],
  lastUsedAtByDeviceId?: Readonly<Record<string, number>> | null,
): T[] {
  if (devices.length <= 1) return [...devices];
  const recency = lastUsedAtByDeviceId ?? null;
  const lastUsed = (deviceId: string): number => {
    const ts = recency?.[deviceId];
    return typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? ts : 0;
  };
  return [...devices].sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    const recencyDiff = lastUsed(b.deviceId) - lastUsed(a.deviceId);
    if (recencyDiff !== 0) return recencyDiff;
    return compareDevicesByName(a, b);
  });
}
