export const PROVIDER_SHARE_AGENT_DEVICE_PREFIX = 'share:';

export function isProviderShareAgentDeviceId(deviceId: string | null | undefined): deviceId is string {
  return typeof deviceId === 'string'
    && deviceId.length > PROVIDER_SHARE_AGENT_DEVICE_PREFIX.length
    && deviceId.startsWith(PROVIDER_SHARE_AGENT_DEVICE_PREFIX);
}
