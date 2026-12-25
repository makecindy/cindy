import { useMemo, useSyncExternalStore } from 'react';
import type { Session } from '@/lib/ccAgent.types';
import {
  getInflightSilencedSessionIdsSnapshot,
  subscribeInflightSilencedSessionIds,
} from '@/lib/silencedSessionDoneStore';
import { getLastLocalAutoRunStart, useLocalAutoRunStarts } from '@/state/agentIslandActivity';
import {
  getRemoteSessionLifecycle,
  useRemoteSessionActivityRevision,
} from '@/features/device-link/remoteSessionActivityStore';

export type InboxAutoRunStartReader = (session: Session) => number | undefined;

export function useInboxAutoRunStart(): InboxAutoRunStartReader {
  const localStarts = useLocalAutoRunStarts();
  const quietRuns = useSyncExternalStore(
    subscribeInflightSilencedSessionIds,
    getInflightSilencedSessionIdsSnapshot,
  );
  const remoteRevision = useRemoteSessionActivityRevision('phase');
  return useMemo<InboxAutoRunStartReader>(
    () => (session) => {
      const { id, deviceLinkDeviceId } = session;
      if (!deviceLinkDeviceId) {
        return localStarts.get(id) ?? (quietRuns.has(id) ? getLastLocalAutoRunStart(id) : undefined);
      }
      return getRemoteSessionLifecycle(id, deviceLinkDeviceId)?.autoRunStartedAtMs;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remoteRevision tracks the activity read above.
    [localStarts, quietRuns, remoteRevision],
  );
}
