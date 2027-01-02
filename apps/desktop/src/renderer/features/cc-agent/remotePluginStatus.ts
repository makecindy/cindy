import { isScopedPeer } from '@cindy/device-link';

export function canShowRemotePluginStatus(
  deviceId: string | undefined,
  confirmedSessionId: string | undefined,
  session: { id: string; remoteHostId?: string | null; deviceLinkDeviceId?: string | null } | null | undefined,
  botDeviceId: string | null | undefined,
  revoked: boolean,
  directory: readonly Pick<DeviceLinkDeviceView, 'deviceId' | 'online' | 'controlEnabled' | 'remoteControlEnabled' | 'isSelf'>[] | null,
): boolean {
  return !!deviceId && !isScopedPeer(deviceId) && !revoked && !!confirmedSessionId &&
    session?.id === confirmedSessionId && !session.remoteHostId &&
    (!session.deviceLinkDeviceId || session.deviceLinkDeviceId === deviceId) && (!botDeviceId || botDeviceId === deviceId) &&
    directory?.some(device => device.deviceId === deviceId && !device.isSelf && device.online &&
      device.remoteControlEnabled && device.controlEnabled) === true;
}
