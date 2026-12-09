import { isSharedTaskPeer } from '@cindy/device-link';
import { isOfflineArchiveIntent } from '@cindy/maker-shared/offline-inbox-intent';
import type { Session } from '@/lib/ccAgent.types';
import { createLogger } from '@/lib/logger';
import {
  getOfflineInboxIntent,
  queueOfflineSessionArchive,
} from '@/features/device-link/offlineInboxIntentsStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { isDeviceLinkWriteBlocked } from './remoteSessionWriteGuard';

const log = createLogger('offlineSessionArchive');

export type OfflineSessionArchiveResult = 'queued' | 'automation' | 'failed';

type OfflineArchiveTarget = Pick<Session, 'deviceLinkDeviceId' | 'deviceLinkConnectionStatus'>;

export function canQueueOfflineSessionArchive(session: OfflineArchiveTarget | null | undefined): boolean {
  const deviceId = session?.deviceLinkDeviceId;
  return Boolean(deviceId) && isDeviceLinkWriteBlocked(session) && !isSharedTaskPeer(deviceId ?? '');
}

export function hasQueuedOfflineArchive(
  session: Pick<Session, 'id' | 'deviceLinkDeviceId'> | null | undefined,
): boolean {
  const deviceId = session?.deviceLinkDeviceId;
  return Boolean(deviceId) && isOfflineArchiveIntent(getOfflineInboxIntent(deviceId ?? '', session?.id ?? ''));
}

export async function queueOfflineArchiveForSession(
  session: Session,
): Promise<OfflineSessionArchiveResult> {
  const deviceId = session.deviceLinkDeviceId;
  if (!deviceId) return 'failed';
  const bound = remoteProjectsStore
    .getSessionScheduleBindings(deviceId, session.id)
    .some((schedule) => schedule.status === 'active');
  if (bound) return 'automation';
  const rawHostSession =
    remoteProjectsStore.getDeviceSessions(deviceId).find((row) => row.id === session.id) ?? session;
  try {
    await queueOfflineSessionArchive(deviceId, session.id, rawHostSession);
    return 'queued';
  } catch (err) {
    log.warn('queue offline archive failed', err);
    return 'failed';
  }
}
