import type { DeviceView } from '@cindy/device-link';
import type { createHostServerApi } from '../server-api.js';

export async function readHostCompanionDirectory(serverApi: ReturnType<typeof createHostServerApi>, endpoint: string) {
  const response = await serverApi<{ devices?: DeviceView[] }>('/api/device-link/devices', {
    baseUrl: endpoint, timeoutMs: 10_000, cache: 'no-store', redactErrorDetails: true,
    skipAutoRefresh: true, skipSessionInvalidation: true,
  });
  return Array.isArray(response?.devices) ? response.devices.filter(device => typeof device?.deviceId === 'string') : [];
}
