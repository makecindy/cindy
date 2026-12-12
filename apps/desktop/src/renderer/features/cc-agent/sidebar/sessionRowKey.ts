import type { Session } from '@/lib/ccAgent.types';

export function sessionRowKey(session: Pick<Session, 'id' | 'deviceLinkDeviceId'>): string {
  return `${session.deviceLinkDeviceId ?? ''}:${session.id}`;
}
