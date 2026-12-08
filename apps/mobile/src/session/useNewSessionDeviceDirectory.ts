import { useEffect, useMemo, useState } from 'react';
import type { DeviceView } from '@cindy/device-link';

import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { toDeviceListItems } from '@/device-link/devices';
import type { NewSessionDeviceOption } from './newSession';

export function useNewSessionDeviceDirectory(input: {
  enabled: boolean;
  connectionEpoch: number;
  revokedDevices: ReadonlySet<string>;
  readDeviceList: () => Promise<{ devices: DeviceView[] }>;
}): NewSessionDeviceOption[] {
  const { enabled, connectionEpoch, readDeviceList, revokedDevices } = input;
  const [devices, setDevices] = useState<readonly DeviceView[]>([]);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    const owner = getMobileAuthOwner();
    void readDeviceList()
      .then((response) => {
        if (cancelled || !isMobileAuthOwnerCurrent(owner)) return;
        setDevices(response.devices);
      })
      .catch(() => {
      });
    return () => { cancelled = true; };
  }, [connectionEpoch, enabled, readDeviceList]);

  return useMemo(
    () => toDeviceListItems(devices, Date.now(), revokedDevices)
      .filter((item) => item.canOpen)
      .map((item) => ({ deviceId: item.device.deviceId, name: item.device.name })),
    [devices, revokedDevices],
  );
}
