import type { Session } from '@/lib/ccAgent.types';
import { loadActiveBoundScheduleNames } from '@/features/scheduler/lib/archiveScheduleWarning';
import * as sessionService from '@/lib/sessionService';

export async function shouldKeepCompletedTaskActive(
  id: string,
  session?: Pick<Session, 'pinnedAt' | 'imInboxBound' | 'deviceLinkDeviceId' | 'orcaRole'>,
): Promise<boolean> {
  if (session?.imInboxBound || session?.pinnedAt) return true;
  const target = { id, deviceLinkDeviceId: session?.deviceLinkDeviceId, orcaRole: session?.orcaRole };
  return loadActiveBoundScheduleNames([target]).then(
    (names) => Boolean(names.get(id)?.length),
    () => false,
  );
}

export async function markCompletedTaskHandled(
  id: string,
  session?: Pick<Session, 'deviceLinkDeviceId' | 'inboxHandledAt' | 'lastActivityAt' | 'userSendAt'>,
  reopen = false,
): Promise<boolean> {
  if (!session) return false;
  if (session.inboxHandledAt === undefined) return true;
  const target: sessionService.SessionStatusWriteTarget = session.deviceLinkDeviceId
    ? { kind: 'device-link', deviceId: session.deviceLinkDeviceId }
    : { kind: 'local' };
  try {
    if (reopen && !session.inboxHandledAt) return false;
    const inboxHandled = reopen ? { reopen: session.inboxHandledAt! } : session.lastActivityAt ?? session.userSendAt ?? null;
    const updated = await sessionService.patchMeta(id, { inboxHandled }, target);
    return reopen ? updated.inboxHandledAt === null : updated.inboxHandledAt != null;
  } catch {
    return false;
  }
}
