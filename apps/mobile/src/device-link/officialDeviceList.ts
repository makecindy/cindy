import { apiFetchRaw } from '@/api/client';
import { getOfficialDeviceLinkApiBaseUrl } from '@/config/env';
import { DEVICE_LINK_DEVICE_LIST_TIMEOUT_MS } from './networkWaitBudgets';

export async function readOfficialDeviceIds(getAccessToken: () => Promise<string | null>, assertCurrent: () => void): Promise<string[] | null> {
  assertCurrent();
  const token = await getAccessToken();
  assertCurrent();
  if (!token) return null;
  const list = await apiFetchRaw<{ devices: { deviceId: string }[] }>('/api/device-link/devices', {
    baseUrl: getOfficialDeviceLinkApiBaseUrl(), token, assertCurrent, timeoutMs: DEVICE_LINK_DEVICE_LIST_TIMEOUT_MS,
  });
  assertCurrent();
  return list.devices.map(device => device.deviceId);
}
