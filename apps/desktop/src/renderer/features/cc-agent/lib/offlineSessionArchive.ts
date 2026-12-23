import { isSharedTaskPeer } from '@cindy/device-link';
import { isOfflineArchiveIntent, offlineInboxIntentKey } from '@cindy/maker-shared/offline-inbox-intent';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import type { SessionStatusWriteTarget } from '@/lib/sessionService';
import { createLogger } from '@/lib/logger';
import {
  getOfflineInboxIntent,
  getOfflineArchiveReplayWrite,
  queueOfflineSessionArchive,
  removeOfflineInboxIntent,
} from '@/features/device-link/offlineInboxIntentsStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { sessionRowKey } from '../sidebar/sessionRowKey';
import { releaseProjectOrderHold } from './projectOrderHold';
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

const undoByTask = new Map<string, {
  owner: ReturnType<typeof getDataOwnerGeneration>;
  pending: Promise<boolean>;
}>();

export function getPendingOfflineArchiveUndo(deviceId: string, sessionId: string): Promise<boolean> | undefined {
  const entry = undoByTask.get(offlineInboxIntentKey(deviceId, sessionId));
  return entry && isDataOwnerGenerationCurrent(entry.owner) ? entry.pending : undefined;
}

export async function undoQueuedOfflineArchive(
  deviceId: string,
  sessionId: string,
  unarchive: (sessionId: string, target: SessionStatusWriteTarget) => Promise<void>,
): Promise<boolean> {
  const existing = getPendingOfflineArchiveUndo(deviceId, sessionId);
  if (existing) return existing;

  const owner = getDataOwnerGeneration();
  const write = getOfflineArchiveReplayWrite(deviceId, sessionId);
  const queued = isOfflineArchiveIntent(getOfflineInboxIntent(deviceId, sessionId));
  if (!queued && !write) return false;

  const key = offlineInboxIntentKey(deviceId, sessionId);
  const { promise, resolve, reject } = Promise.withResolvers<boolean>();
  const entry = { owner, pending: promise };
  undoByTask.set(key, entry);
  void (async () => {
    try {
      if (queued) await removeOfflineInboxIntent(deviceId, sessionId);
      if (write) {
        await write;
        if (isDataOwnerGenerationCurrent(owner)) {
          await unarchive(sessionId, { kind: 'device-link', deviceId });
        }
      } else if (isDataOwnerGenerationCurrent(owner)) {
        releaseProjectOrderHold(sessionRowKey({ id: sessionId, deviceLinkDeviceId: deviceId }));
      }
      resolve(true);
    } catch (err) {
      reject(err);
    } finally {
      if (undoByTask.get(key) === entry) undoByTask.delete(key);
    }
  })();
  return promise;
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
