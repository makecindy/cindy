import { isDeviceUnresponsiveRemoteError } from '@cindy/maker-shared/device-link-contract';
import { isMissedOnceRunId } from '@cindy/maker-shared/schedule-model';
import type { RemoteSessionScheduleInfo } from '@/session/sessionList';
import type { ScheduleEventProjection } from '@cindy/maker-shared/schedule-events';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { isTransientRemoteError } from '@/device-link/remoteRetry';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { invalidateScheduleIndexForDevice, loadSharedSessionScheduleIndex } from '@/session/scheduleIndex';
import { remoteScheduleEventStore } from '@/scheduler/remoteScheduleEvents';
import {
  confirmMobileScheduleRunRead,
  markMobileScheduleRunsReadOptimistically,
  publishMobileReplayedScheduleReads,
  revertMobileScheduleRunRead,
} from '@/session/remoteReadReplay';

type ScheduleReadTransport = Pick<MobileMakerTransport, 'schedule'>;

function isRetryableScheduleReadError(error: unknown): boolean {
  return isTransientRemoteError(error) || isDeviceUnresponsiveRemoteError(error);
}

export async function markSessionScheduleRunsRead(
  maker: ScheduleReadTransport,
  sessionId: string,
  deviceId: string,
  isActive: () => boolean = () => true,
  options: {
    archived?: boolean;
    knownUnreadRunIds?: readonly string[];
    onIndex?: (index: Map<string, RemoteSessionScheduleInfo>) => void;
    queueTransientReplay?: boolean;
    keepMissedUnread?: boolean;
  } = {},
): Promise<string[]> {
  if (!sessionId || !deviceId || !isActive()) return [];
  const owner = getMobileAuthOwner();
  const queueTransientReplay = options.queueTransientReplay ?? true;
  const index = options.knownUnreadRunIds ? undefined : await loadSharedSessionScheduleIndex(deviceId, maker, isActive, {
    includeHistory: options.archived,
    coalesceEvents: false,
  });
  if (!isActive() || !isMobileAuthOwnerCurrent(owner)) return [];
  if (index) options.onIndex?.(index);
  const info = index?.get(sessionId);
  const knownRunIds = options.knownUnreadRunIds ?? info?.unreadRunIds ?? [];
  const unreadRunIds = options.keepMissedUnread ? knownRunIds.filter((id) => !isMissedOnceRunId(id)) : knownRunIds;
  if (unreadRunIds.length === 0) return [];
  markMobileScheduleRunsReadOptimistically(deviceId, sessionId, unreadRunIds);
  const results = await Promise.allSettled(
    unreadRunIds.map(async (runId) => {
      if (!isActive() || !isMobileAuthOwnerCurrent(owner)) throw new Error('READ_INACTIVE');
      await maker.schedule.markRunRead(runId);
    }),
  );
  if (isMobileAuthOwnerCurrent(owner)) {
    results.forEach((result, i) => {
      const runId = unreadRunIds[i];
      if (!runId) return;
      if (result.status === 'fulfilled') {
        confirmMobileScheduleRunRead(deviceId, runId);
      } else if (queueTransientReplay && isRetryableScheduleReadError(result.reason)) {
        markMobileScheduleRunsReadOptimistically(deviceId, sessionId, [runId], { pendingReplay: true });
      } else {
        revertMobileScheduleRunRead(deviceId, runId);
      }
    });
  }
  const marked = unreadRunIds.filter((_, i) => results[i].status === 'fulfilled');
  if (marked.length > 0 && isMobileAuthOwnerCurrent(owner)) {
    if (info) {
      remoteScheduleEventStore.apply(deviceId, { type: 'read', scheduleId: info.scheduleId });
    } else {
      invalidateScheduleIndexForDevice(deviceId);
      publishMobileReplayedScheduleReads(deviceId);
    }
  }
  const transientError = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected' && isRetryableScheduleReadError(result.reason),
  )?.reason;
  if (transientError) throw transientError;
  return marked;
}

export function unreadRunIdFromProjection(
  projection: ScheduleEventProjection | null,
  sessionId: string,
): string | null {
  if (!projection || !sessionId) return null;
  const patch = projection.runPatch;
  if (patch.status !== 'terminal' || patch.sessionId !== sessionId || isMissedOnceRunId(patch.runId)) return null;
  return patch.runId;
}
