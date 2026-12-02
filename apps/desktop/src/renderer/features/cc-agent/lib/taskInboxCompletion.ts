import type { Session } from '@/lib/ccAgent.types';
import { loadActiveBoundScheduleNames } from '@/features/scheduler/lib/archiveScheduleWarning';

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
