import type { DeviceLinkConnectionStatus, Session } from '@/lib/ccAgent.types';

interface DeviceLinkWriteState {
  deviceLinkDeviceId?: string | null;
  deviceLinkConnectionStatus?: DeviceLinkConnectionStatus | null;
}

export function isDeviceLinkWriteBlocked(
  target: DeviceLinkWriteState | null | undefined,
): boolean {
  const status = target?.deviceLinkConnectionStatus;
  return Boolean(
    target?.deviceLinkDeviceId &&
      (status === 'disconnected' || status === 'connecting'),
  );
}

export function isRemoteSessionWriteBlocked(
  session: Pick<Session, 'deviceLinkDeviceId' | 'deviceLinkConnectionStatus'> | null | undefined,
): boolean {
  return isDeviceLinkWriteBlocked(session);
}
