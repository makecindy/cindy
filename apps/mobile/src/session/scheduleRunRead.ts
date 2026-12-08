import type { RemoteSessionScheduleInfo } from '@/session/sessionList';
import type { ScheduleEventProjection } from '@cindy/maker-shared/schedule-events';
import { isTransientRemoteError } from '@/device-link/remoteRetry';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { loadSharedSessionScheduleIndex } from '@/session/scheduleIndex';
import { remoteScheduleEventStore } from '@/scheduler/remoteScheduleEvents';

type ScheduleReadTransport = Pick<MobileMakerTransport, 'schedule'>;

export async function markSessionScheduleRunsRead(
  maker: ScheduleReadTransport,
  sessionId: string,
  deviceId: string,
  isActive: () => boolean = () => true,
  options: { archived?: boolean; onIndex?: (index: Map<string, RemoteSessionScheduleInfo>) => void } = {},
): Promise<string[]> {
  if (!sessionId || !deviceId || !isActive()) return [];
  const index = await loadSharedSessionScheduleIndex(deviceId, maker, isActive, {
    includeHistory: options.archived,
    coalesceEvents: false,
  });
  if (!isActive()) return [];
  options.onIndex?.(index);
  const info = index.get(sessionId);
  const unreadRunIds = info?.unreadRunIds ?? [];
  if (unreadRunIds.length === 0) return [];
  const results = await Promise.allSettled(
    unreadRunIds.map((runId) => !isActive() ? Promise.reject(new Error('READ_INACTIVE')) : maker.schedule.markRunRead(runId)),
  );
  const transientError = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected' && isTransientRemoteError(result.reason),
  )?.reason;
  if (transientError) throw transientError;
  const marked = unreadRunIds.filter((_, i) => results[i].status === 'fulfilled');
  if (marked.length > 0 && info) remoteScheduleEventStore.apply(deviceId, { type: 'read', scheduleId: info.scheduleId });
  return marked;
}

export function unreadRunIdFromProjection(
  projection: ScheduleEventProjection | null,
  sessionId: string,
): string | null {
  if (!projection || !sessionId) return null;
  const patch = projection.runPatch;
  if (patch.status !== 'terminal' || patch.sessionId !== sessionId) return null;
  return patch.runId;
}
