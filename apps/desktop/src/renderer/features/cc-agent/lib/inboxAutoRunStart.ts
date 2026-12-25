import { useMemo, useSyncExternalStore } from 'react';
import type { Session } from '@/lib/ccAgent.types';
import {
  getInflightSilencedSessionIdsSnapshot,
  subscribeInflightSilencedSessionIds,
} from '@/lib/silencedSessionDoneStore';
import { getLastLocalAutoRunStart, useLocalAutoRunStarts } from '@/state/agentIslandActivity';
import {
  getRemoteScheduleRunSeenAt,
  useRemoteRunningScheduleRows,
} from '@/features/device-link/remoteProjectsStore';
import {
  getRemoteSessionLifecycle,
  useRemoteSessionActivityRevision,
} from '@/features/device-link/remoteSessionActivityStore';
import { sessionRowKey } from '../sidebar/sessionRowKey';

export type InboxAutoRunStartReader = (session: Session) => number | undefined;

export function useInboxAutoRunStart(): InboxAutoRunStartReader {
  const localStarts = useLocalAutoRunStarts();
  const quietRuns = useSyncExternalStore(
    subscribeInflightSilencedSessionIds,
    getInflightSilencedSessionIdsSnapshot,
  );
  const remoteRevision = useRemoteSessionActivityRevision('phase');
  const runningScheduleRows = useRemoteRunningScheduleRows();
  return useMemo<InboxAutoRunStartReader>(
    () => (session) => {
      const { id, deviceLinkDeviceId } = session;
      if (!deviceLinkDeviceId) {
        return localStarts.get(id) ?? (quietRuns.has(id) ? getLastLocalAutoRunStart(id) : undefined);
      }
      const activity = getRemoteSessionLifecycle(id, deviceLinkDeviceId);
      if (activity) return activity.autoRunStartedAtMs;
      const rowKey = sessionRowKey(session);
      return runningScheduleRows.has(rowKey) ? getRemoteScheduleRunSeenAt(rowKey) : undefined;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remoteRevision tracks the activity read above.
    [localStarts, quietRuns, remoteRevision, runningScheduleRows],
  );
}
