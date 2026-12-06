import type { DeviceLinkConnectionIssueKind, DeviceLinkStatus } from '@cindy/device-link';
import type { DeviceLinkConnectionState } from '@/device-link/DeviceLinkContext';

export type AvatarConnection = 'connecting' | 'waiting' | 'connected' | 'offline';

export function resolveHomeAvatarConnection(
  networkUnavailable: boolean,
  status: DeviceLinkStatus,
  issue: DeviceLinkConnectionIssueKind | undefined,
  computers: readonly { canOpen: boolean; device: { deviceId: string } }[],
  getPresenceAvailability: (deviceId: string) => boolean | null,
  getConnectionState?: (deviceId: string) => Pick<DeviceLinkConnectionState, 'status' | 'usingRetainedDirect'>,
): AvatarConnection {
  if (networkUnavailable) return 'offline';
  const connected = computers.some(({ canOpen, device }) => {
    if (!canOpen) return false;
    const route = getConnectionState?.(device.deviceId);
    const available = getPresenceAvailability(device.deviceId);
    return (route?.status ?? status) === 'online'
      && (available === true || (available !== false && route?.usingRetainedDirect === true));
  });
  if (connected) return 'connected';
  if (status === 'online') return 'waiting';
  if (status === 'stopped' || (issue && issue !== 'unstable' && issue !== 'replaced')) return 'offline';
  return 'connecting';
}
