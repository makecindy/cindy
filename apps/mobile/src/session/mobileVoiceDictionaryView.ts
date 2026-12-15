import { deviceDisplayName } from '@/device-link/deviceName';

import type { DeviceView, PresenceSnapshot } from '@cindy/device-link';

const DESKTOP_PLATFORMS = new Set(['darwin', 'win32', 'linux']);

export interface MobileVoiceDictionaryHost {
  deviceId: string;
  name: string;
  online: boolean;
}

export function collectMobileVoiceDictionaryHosts(
  devices: readonly DeviceView[],
): MobileVoiceDictionaryHost[] {
  const mapped = devices
    .filter((device) => !device.isSelf && isDesktopDevice(device.platform))
    .map((device) => ({
      deviceId: device.deviceId,
      name: deviceDisplayName(device.deviceId, device.name),
      online: Boolean(device.online),
    }))
  ;
  return sortHosts(mapped);
}

function sortHosts(hosts: MobileVoiceDictionaryHost[]): MobileVoiceDictionaryHost[] {
  return [...hosts].sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.name.localeCompare(b.name) || (a.deviceId < b.deviceId ? -1 : 1);
  });
}

export function patchMobileVoiceDictionaryHosts(
  hosts: readonly MobileVoiceDictionaryHost[],
  snapshot: PresenceSnapshot,
): readonly MobileVoiceDictionaryHost[] {
  if (!snapshot?.deviceId || !isDesktopDevice(snapshot.platform)) return hosts;
  const name = deviceDisplayName(snapshot.deviceId, snapshot.deviceName || hosts.find((host) => host.deviceId === snapshot.deviceId)?.name);
  const index = hosts.findIndex((host) => host.deviceId === snapshot.deviceId);
  if (index < 0) {
    return sortHosts([...hosts, { deviceId: snapshot.deviceId, name, online: Boolean(snapshot.online) }]);
  }
  const previous = hosts[index];
  if (previous.online === Boolean(snapshot.online) && previous.name === name) return hosts;
  const next = [...hosts];
  next[index] = { ...previous, name, online: Boolean(snapshot.online) };
  return sortHosts(next);
}

export function isDesktopDevice(platform: string | null | undefined): boolean {
  return typeof platform === 'string' && DESKTOP_PLATFORMS.has(platform);
}

export * from './mobileVoiceDictionarySnapshot';
