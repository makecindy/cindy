import type { Session } from '@/lib/ccAgent.types';
import { loadActiveBoundScheduleNames } from '@/features/scheduler/lib/archiveScheduleWarning';
import * as sessionService from '@/lib/sessionService';

export async function shouldKeepCompletedTaskActive(
  id: string,
  session?: Pick<Session, 'pinnedAt' | 'deviceLinkDeviceId' | 'orcaRole'>,
): Promise<boolean> {
  if (session?.pinnedAt) return true;
  const target = { id, deviceLinkDeviceId: session?.deviceLinkDeviceId, orcaRole: session?.orcaRole };
  return loadActiveBoundScheduleNames([target]).then(
    (names) => Boolean(names.get(id)?.length),
    () => false,
  );
}

/**
 * Records Done on a task that stays open (pinned or bound to an active automation) on the task's
 * own computer, which stamps `inboxHandledAt` with its clock so it compares with the task's
 * activity there. Reading alone no longer settles the task, so without this write it would stay
 * in Pending. A host that predates the field reports none (`undefined`): reading still settles
 * its tasks, so nothing is written and Done succeeds as before.
 */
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
