import { useEffect, useMemo, useSyncExternalStore } from 'react';
import {
  getActiveOrcaWorkersForLead,
  indexActiveOrcaWorkersByLead,
  type OrcaBoundSessionRef,
  type OrcaRetainedWorkerProjection,
} from '@cindy/maker-shared/orca-team';
import { useCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import {
  listRetainedWorkerProjections,
  subscribeAllWorkerProjections,
} from '@/features/cc-agent/hooks/workerProjectionStore';
import { remoteProjectsStore, useRemoteSessionScheduleBindings } from '@/features/device-link/remoteProjectsStore';
import { sessionsStore } from '@/lib/sessionsStore';
import { buildBindingMap, type ScheduleBinding } from './scheduleBindingIndex';
import { schedulesStore, useSchedulesSnapshot } from './schedulesStore';

export { buildBindingMap, __resetBindingMemoForTest } from './scheduleBindingIndex';

const EMPTY: readonly ScheduleBinding[] = Object.freeze([]);

function collectRetainedOrcaWorkerProjections(): OrcaRetainedWorkerProjection[] {
  const projections: OrcaRetainedWorkerProjection[] = [];
  for (const [leadSessionId, snapshot] of listRetainedWorkerProjections()) {
    const leadDeviceId = remoteProjectsStore.getSessionDeviceId(leadSessionId) ?? null;
    const workers: OrcaBoundSessionRef[] = snapshot.workers.map((worker) =>
      worker.executionDevice
        ? { sessionId: worker.executionDevice.remoteSessionId, deviceId: worker.executionDevice.deviceId }
        : { sessionId: worker.sessionId, deviceId: leadDeviceId },
    );
    if (workers.length > 0) projections.push([leadSessionId, leadDeviceId, workers]);
  }
  return projections;
}

function subscribeFollowUpSources(listener: () => void): () => void {
  const unsubRemote = remoteProjectsStore.subscribe(listener);
  const unsubLocal = sessionsStore.subscribe(listener);
  const unsubWorkers = subscribeAllWorkerProjections(listener);
  return () => {
    unsubRemote();
    unsubLocal();
    unsubWorkers();
  };
}

export function scheduleFocusPath(scheduleId: string, deviceId?: string | null): string {
  const params = new URLSearchParams();
  if (deviceId) params.set('device', deviceId);
  params.set('focus', scheduleId);
  return `/cc-agent/scheduled?${params.toString().replace(/\+/g, '%20')}`;
}

export function scheduleDevicePath(deviceId: string): string {
  return `/cc-agent/scheduled?device=${encodeURIComponent(deviceId)}`;
}

export function useSessionBoundSchedules(
  sessionId: string,
  deviceLinkDeviceId?: string | null,
): readonly ScheduleBinding[] {
  const snapshot = useSchedulesSnapshot();
  const remoteBindings = useRemoteSessionScheduleBindings(deviceLinkDeviceId, sessionId);
  useEffect(() => {
    if (!deviceLinkDeviceId) void schedulesStore.ensure().catch(() => {});
  }, [deviceLinkDeviceId]);
  if (deviceLinkDeviceId) return remoteBindings;
  return buildBindingMap(snapshot).get(sessionId) ?? EMPTY;
}

export function useActiveFollowUpSessions<
  T extends { id: string; deviceLinkDeviceId?: string | null; orcaRole?: string | null },
>(
  sessions: readonly T[],
): ReadonlySet<T> {
  const snapshot = useSchedulesSnapshot();
  const selfDeviceId = useCurrentAuthDeviceId();
  const hasLocalSessions = sessions.some(
    (session) => !session.deviceLinkDeviceId || session.orcaRole === 'lead',
  );
  useEffect(() => {
    if (hasLocalSessions) void schedulesStore.ensure().catch(() => {});
  }, [hasLocalSessions]);
  const getSnapshot = useMemo(() => {
    const localBindings = buildBindingMap(snapshot);
    let previous: ReadonlySet<T> = new Set();
    return () => {
      const hasAnyLead = sessions.some((session) => session.orcaRole === 'lead');
      const workerIndex = hasAnyLead
        ? indexActiveOrcaWorkersByLead(
            [
              ...(sessionsStore.getByFilter('active') ?? sessionsStore.getByFilter('all') ?? []),
              ...(remoteProjectsStore.getVisibleMergedRemoteSessions?.() ?? []),
            ],
            {
              selfDeviceId,
              retainedProjections: collectRetainedOrcaWorkerProjections(),
            },
          )
        : null;
      const isBoundActive = (sessionId: string, deviceId: string | null | undefined): boolean => {
        const bindings = deviceId
          ? remoteProjectsStore.getSessionScheduleBindings(deviceId, sessionId)
          : localBindings.get(sessionId) ?? EMPTY;
        return bindings.some((binding) => binding.status === 'active');
      };
      const next = new Set(sessions.filter((session) => {
        if (isBoundActive(session.id, session.deviceLinkDeviceId)) return true;
        if (session.orcaRole !== 'lead' || !workerIndex) return false;
        const workers = getActiveOrcaWorkersForLead(workerIndex, session, selfDeviceId);
        return workers.some((worker) => isBoundActive(worker.sessionId, worker.deviceId));
      }));
      if (next.size !== previous.size || [...next].some((session) => !previous.has(session))) {
        previous = next;
      }
      return previous;
    };
  }, [sessions, snapshot, selfDeviceId]);
  return useSyncExternalStore(subscribeFollowUpSources, getSnapshot, getSnapshot);
}
