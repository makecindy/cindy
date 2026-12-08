import type { Session } from '@/lib/ccAgent.types';
import { loadConfirmedActiveBoundScheduleNames } from '@/features/scheduler/lib/archiveScheduleWarning';
import * as sessionService from '@/lib/sessionService';

export async function shouldKeepCompletedTaskActive(
  id: string,
  session?: Pick<Session, 'pinnedAt' | 'deviceLinkDeviceId' | 'orcaRole'>,
): Promise<boolean> {
  if (session?.pinnedAt) return true;
  const target = { id, deviceLinkDeviceId: session?.deviceLinkDeviceId, orcaRole: session?.orcaRole };
  return loadConfirmedActiveBoundScheduleNames([target]).then(
    (names) => names === null || Boolean(names.get(id)?.length),
    () => true,
  );
}

export async function markCompletedTaskHandled(
  id: string,
  session?: Pick<Session, 'deviceLinkDeviceId' | 'inboxHandledAt' | 'lastActivityAt' | 'userSendAt'>,
): Promise<boolean> {
  if (!session) return false;
  if (session.inboxHandledAt === undefined) return true;
  const target: sessionService.SessionStatusWriteTarget = session.deviceLinkDeviceId
    ? { kind: 'device-link', deviceId: session.deviceLinkDeviceId }
    : { kind: 'local' };
  try {
    const updated = await sessionService.patchMeta(id, { inboxHandled: session.lastActivityAt ?? session.userSendAt ?? null }, target);
    return updated.inboxHandledAt != null;
  } catch {
    return false;
  }
}
