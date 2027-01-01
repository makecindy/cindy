import { isCindyApp, isMobilePlatform } from '@cindy/maker-shared/device-list';

type DeviceInstance = Pick<DeviceLinkDeviceView, 'deviceId' | 'name'> &
  Partial<Pick<DeviceLinkDeviceView, 'appVersion' | 'app' | 'platform'>>;

const MAX_ID_SUFFIX_LENGTH = 8;

function versionOf(device: DeviceInstance): string {
  return device.appVersion?.trim().replace(/^v/i, '') ?? '';
}

export function isDevelopmentDevice(device: DeviceInstance): boolean {
  if (!isCindyApp(device.app) || isMobilePlatform(device.platform)) return false;
  const version = versionOf(device);
  return device.deviceId.startsWith('dev-') || /^0\.0\.0(?:$|[-+])|^\d+\.\d+\.\d+-dev(?:elopment)?(?:$|[.+-])/i.test(version);
}

export function formatDeviceInstanceName(name: string, suffix?: string, development?: boolean): string {
  return [name, suffix, development ? 'DEV' : undefined].filter(Boolean).join(' · ');
}

export function deviceInstanceSuffixes(devices: readonly DeviceInstance[]): ReadonlyMap<string, string> {
  const groups = new Map<string, Map<string, DeviceInstance>>();
  for (const device of devices) {
    const name = device.name.trim();
    if (!name || name === device.deviceId) continue;
    const key = name.toLowerCase();
    const group = groups.get(key) ?? new Map<string, DeviceInstance>();
    group.set(device.deviceId, device);
    groups.set(key, group);
  }

  const suffixes = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.size < 2) continue;
    const peers = [...group.values()];
    const versions = peers.map(versionOf);
    for (const [index, device] of peers.entries()) {
      const version = versions[index];
      if (version && versions.indexOf(version) === versions.lastIndexOf(version)) {
        suffixes.set(device.deviceId, `v${version}`);
        continue;
      }
      let length = 6;
      while (length <= MAX_ID_SUFFIX_LENGTH && peers.some((peer) =>
        peer.deviceId !== device.deviceId && peer.deviceId.slice(-length) === device.deviceId.slice(-length),
      )) {
        length++;
      }
      if (length > MAX_ID_SUFFIX_LENGTH) {
        const position = peers.filter((peer) => peer.deviceId < device.deviceId).length + 1;
        suffixes.set(device.deviceId, `(${position})`);
      } else {
        suffixes.set(device.deviceId, `…${device.deviceId.slice(-length)}`);
      }
    }
  }
  return suffixes;
}
