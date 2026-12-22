import type { DeviceView } from '@cindy/device-link';

import { compareSchedulerStrings, isDesktopSchedulerPlatform } from './state';

export interface SchedulerDesktopDeviceSnapshot {
  selfDeviceId: string;
  peers: Array<{ deviceId: string; platform: string }>;
  observedAt: number;
}

export function buildSchedulerDesktopDeviceSnapshot(
  devices: readonly Pick<DeviceView, 'deviceId' | 'platform' | 'online' | 'isSelf'>[],
  observedAt = Date.now(),
): SchedulerDesktopDeviceSnapshot | null {
  const self = devices.find(
    (device) => device.isSelf && device.online && isDesktopSchedulerPlatform(device.platform),
  );
  if (!self) return null;

  return {
    selfDeviceId: self.deviceId,
    peers: devices
      .flatMap((device) => {
        if (device.isSelf || !device.online || !isDesktopSchedulerPlatform(device.platform))
          return [];
        return [{ deviceId: device.deviceId, platform: device.platform }];
      })
      .sort((left, right) => compareSchedulerStrings(left.deviceId, right.deviceId)),
    observedAt,
  };
}
