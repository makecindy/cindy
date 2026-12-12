import { isProviderShareAgentDeviceId } from './providerShare.js';

const AGENT_DEVICE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

export function sanitizeAgentDeviceId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const deviceId = value.trim();
  if (!AGENT_DEVICE_ID_PATTERN.test(deviceId)) return null;
  if (isProviderShareAgentDeviceId(deviceId) && !/^share:[A-Za-z0-9]/.test(deviceId)) return null;
  return deviceId;
}
