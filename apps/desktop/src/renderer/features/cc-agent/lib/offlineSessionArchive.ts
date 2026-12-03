/**
 * Explicit archive of a task whose computer is offline (2026-12-03 user decision).
 *
 * The archive is queued as an `archive` offline intent: the row moves to Archived at once
 * (projection with a pending-sync note) and is replayed with the inbox's host-side guards
 * when the computer reconnects (`offlineInboxReplay.ts`). Delete still needs the computer
 * online because it cannot be undone.
 */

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

/** Own-account remote task whose computer is offline; shared-task guests keep their write guard. */
export function canQueueOfflineSessionArchive(session: OfflineArchiveTarget | null | undefined): boolean {
  const deviceId = session?.deviceLinkDeviceId;
  return Boolean(deviceId) && isDeviceLinkWriteBlocked(session) && !isSharedTaskPeer(deviceId ?? '');
}

/** Archived row that only exists as a queued offline archive; 「取消归档」 just drops the intent. */
export function hasQueuedOfflineArchive(
  session: Pick<Session, 'id' | 'deviceLinkDeviceId'> | null | undefined,
): boolean {
  const deviceId = session?.deviceLinkDeviceId;
  return Boolean(deviceId) && isOfflineArchiveIntent(getOfflineInboxIntent(deviceId ?? '', session?.id ?? ''));
}

/**
 * Queue the archive against the cached host snapshot. A task the cache already knows is bound to
 * an active automation is refused: the online archive asks first (archive-pauses-automations.md),
 * and nobody can be asked on the computer's behalf. Replay re-checks against the live host.
 */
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
