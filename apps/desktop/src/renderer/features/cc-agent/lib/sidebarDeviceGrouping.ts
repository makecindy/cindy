import type { SwitcherDevice } from '../../device-link/switcherDevices';

export function buildSidebarDeviceIndex(
  devices: readonly SwitcherDevice[],
): Map<string, { name: string; online: boolean }> {
  const index = new Map<string, { name: string; online: boolean }>();
  for (const device of devices) {
    if (device.status === 'rejected') continue;
    index.set(device.deviceId, {
      name: device.name,
      online: device.online,
    });
  }
  return index;
}
