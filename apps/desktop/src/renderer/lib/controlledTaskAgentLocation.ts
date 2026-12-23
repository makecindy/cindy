import { isProviderShareAgentDeviceId } from '../../shared/providerShare';

export function controlledTaskSupportsAgentLocation(session: object | null | undefined): boolean {
  return !!session && Object.prototype.hasOwnProperty.call(session, 'agentDeviceId');
}

export function controlledComputerSupportsRemoteAgent(
  providers: readonly { remoteInvocationEnabled?: unknown }[],
): boolean {
  return providers.some((provider) => typeof provider.remoteInvocationEnabled === 'boolean');
}

const NO_SHARES: ReadonlySet<string> = new Set();

export function isControllerReadableAgentDevice(
  deviceId: string | null | undefined,
  selfDeviceId: string | null,
  readableShareIds: ReadonlySet<string> = NO_SHARES,
): deviceId is string {
  if (!deviceId || deviceId === selfDeviceId) return false;
  return isProviderShareAgentDeviceId(deviceId) ? readableShareIds.has(deviceId) : true;
}

export function controlledTaskReadableShareIds(input: {
  agentDeviceId: string | null | undefined;
  pendingAgentDeviceId: string | null | undefined;
  isReceived: (deviceId: string) => boolean;
}): ReadonlySet<string> | undefined {
  const ids = [input.agentDeviceId, input.pendingAgentDeviceId].filter(
    (id): id is string => !!id && isProviderShareAgentDeviceId(id) && input.isReceived(id),
  );
  return ids.length > 0 ? new Set(ids) : undefined;
}

export function controlledTaskAgentLocationReadable(input: {
  agentDeviceId: string | null | undefined;
  pendingAgentDeviceId: string | null | undefined;
  selfDeviceId: string | null;
  readableShareIds?: ReadonlySet<string>;
}): boolean {
  return [input.agentDeviceId, input.pendingAgentDeviceId].every(
    (deviceId) =>
      deviceId == null ||
      isControllerReadableAgentDevice(deviceId, input.selfDeviceId, input.readableShareIds),
  );
}

export function selectControlledTaskAgentDevices(input: {
  devices: readonly { deviceId: string; name: string; online: boolean }[];
  controlledDeviceId: string;
  keepDeviceIds: readonly (string | null | undefined)[];
  shareDevices?: readonly { deviceId: string; name: string }[];
}): { deviceId: string; name: string }[] {
  const keep = new Set(input.keepDeviceIds.filter((id): id is string => !!id));
  return [
    ...input.devices
      .filter(
        (device) =>
          device.deviceId !== input.controlledDeviceId &&
          (device.online || keep.has(device.deviceId)),
      )
      .map(({ deviceId, name }) => ({ deviceId, name })),
    ...(input.shareDevices ?? []),
  ];
}
