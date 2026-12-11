import type { DeviceLinkConnectionIssueKind, DeviceLinkStatus } from '@cindy/device-link';
import type { DeviceLinkConnectionState } from '@/device-link/DeviceLinkContext';

export type AvatarConnection = 'connecting' | 'waiting' | 'connected' | 'offline';

function isHardOfflineIssue(issue: DeviceLinkConnectionIssueKind | undefined): boolean {
  return Boolean(issue && issue !== 'unstable' && issue !== 'replaced');
}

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
  if (status === 'stopped' || isHardOfflineIssue(issue)) return 'offline';
  return 'connecting';
}

export function resolveHomeAvatarNoticeState(
  connection: AvatarConnection,
  networkUnavailable: boolean,
  issue: DeviceLinkConnectionIssueKind | undefined,
  backgrounded: boolean,
): { active: boolean; immediate: boolean } {
  const immediate = connection === 'offline' && (networkUnavailable || isHardOfflineIssue(issue));
  return {
    active: connection !== 'connected' && (!backgrounded || immediate),
    immediate,
  };
}
