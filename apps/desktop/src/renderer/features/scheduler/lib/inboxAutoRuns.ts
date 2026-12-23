import { useEffect, useMemo } from 'react';
import { isTimedAutoRun, type AutoRunTiming } from '@cindy/maker-shared/live-task-priority';
import { usePublishedAutomationScheduleSessionIndex } from '@/features/cc-agent/hooks/useAutomationScheduleSessionIndex';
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

export function useInboxAutoRuns(remote = true): InboxAutoRunReader {
  const snapshot = useSchedulesSnapshot();
  const localIndex = usePublishedAutomationScheduleSessionIndex();
  const remoteIndex = useRemoteScheduleIndex(remote);
  const remoteBindingsRevision = useRemoteScheduleBindingsRevision(remote);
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
        : localIndex.get(id)?.hasFailedRun === true;
      if (failed) return undefined;
      const bindings = deviceLinkDeviceId
        ? remoteProjectsStore.getSessionScheduleBindings(deviceLinkDeviceId, id)
        : localBindings.get(id);
      return bindings?.filter(isTimedAutoRun);
    };
  }, [snapshot, localIndex, remoteIndex, remoteBindingsRevision]);
}
