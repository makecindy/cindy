import { useMemo } from 'react';
import type { DeviceListDeviceLike, toDeviceListItems } from '@/device-link/devices';
import { useStableValue } from '@/utils/useStableValue';
import { deepValueEqual } from '@/utils/valueEquality';

export function useHomeDeviceModels(rows: ReturnType<typeof toDeviceListItems<DeviceListDeviceLike>>) {
  const models = useMemo(() => rows.map((item) => ({
    canOpen: item.canOpen,
    deviceId: item.device.deviceId,
    name: item.device.name,
    state: item.state,
    statusDetail: item.statusDetail,
    statusLabel: item.statusLabel,
  })), [rows]);
  return useStableValue(models, deepValueEqual);
}
