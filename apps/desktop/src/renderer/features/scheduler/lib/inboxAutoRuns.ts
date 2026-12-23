import { useEffect, useMemo } from 'react';
import { isTimedAutoRun, type AutoRunTiming } from '@cindy/maker-shared/live-task-priority';
import { useLocalFailedScheduleSessionIds } from '@/features/cc-agent/hooks/useAutomationScheduleSessionIndex';
import {
  remoteProjectsStore,
  useRemoteScheduleBindingsRevision,
  useRemoteScheduleIndex,
} from '@/features/device-link/remoteProjectsStore';
import { buildBindingMap } from './scheduleBindingIndex';
import { schedulesStore, useSchedulesSnapshot } from './schedulesStore';

export type InboxAutoRunReader = (
  session: { id: string; deviceLinkDeviceId?: string | null },
) => readonly AutoRunTiming[] | undefined;

export function useInboxAutoRuns(): InboxAutoRunReader {
  const snapshot = useSchedulesSnapshot();
  const localFailedSessionIds = useLocalFailedScheduleSessionIds();
  const remoteIndex = useRemoteScheduleIndex();
  const remoteBindingsRevision = useRemoteScheduleBindingsRevision();
  useEffect(() => {
    void schedulesStore.ensure().catch(() => {});
  }, []);
  return useMemo<InboxAutoRunReader>(() => {
    void remoteIndex;
    void remoteBindingsRevision;
    const localBindings = buildBindingMap(snapshot);
    return ({ id, deviceLinkDeviceId }) => {
      const failed = deviceLinkDeviceId
        ? remoteProjectsStore.getSessionScheduleInfo(id, deviceLinkDeviceId)?.hasFailedRun === true
        : localFailedSessionIds.has(id);
      if (failed) return undefined;
      const bindings = deviceLinkDeviceId
        ? remoteProjectsStore.getSessionScheduleBindings(deviceLinkDeviceId, id)
        : localBindings.get(id);
      return bindings?.filter(isTimedAutoRun);
    };
  }, [snapshot, localFailedSessionIds, remoteIndex, remoteBindingsRevision]);
}
