import { useContext, useMemo } from 'react';
import { isSharedTaskPeer, type SharedTaskOwnedItem } from '@cindy/device-link';
import { useAuth } from '@/contexts/AuthContext';
import { sessionActivityMs } from '@/features/cc-agent/lib/dateSessionGrouping';
import type { Session } from '@/lib/ccAgent.types';
import { OwnedSharedTasksContext } from './ownedSharedTasks';
import { useRemoteProjectSessions } from './remoteProjectsStore';

export type SharedTaskRow = {
  key: string;
  role: 'owned' | 'joined';
  session?: Session;
  owned?: SharedTaskOwnedItem;
  order: number;
};

const NO_ROWS: readonly SharedTaskRow[] = [];

function sharedTaskActivity(session?: Session): number | null {
  if (!session) return null;
  const activity = sessionActivityMs(session);
  return activity > 0 ? activity : null;
}

export function useSharedTaskRows(localSessions: readonly Session[]): readonly SharedTaskRow[] {
  const { isAuthenticated } = useAuth();
  const sessions = useRemoteProjectSessions();
  const owned = useContext(OwnedSharedTasksContext);
  return useMemo(() => {
    if (!isAuthenticated) return NO_ROWS;
    const result: SharedTaskRow[] = [];
    for (const item of owned) {
      const session = item.local
        ? localSessions.find(candidate => candidate.id === item.sessionId && !candidate.deviceLinkDeviceId)
        : sessions.find(candidate => candidate.id === item.sessionId && candidate.deviceLinkDeviceId === item.hostDeviceId);
      result.push({ key: item.sharedTaskId, role: 'owned', session, owned: item, order: result.length });
    }
    for (const session of sessions) {
      if (!session.deviceLinkDeviceId || !isSharedTaskPeer(session.deviceLinkDeviceId)) continue;
      result.push({ key: session.id, role: 'joined', session, order: result.length });
    }
    return result.sort((left, right) => {
      const leftActivity = sharedTaskActivity(left.session);
      const rightActivity = sharedTaskActivity(right.session);
      if (leftActivity === null) return rightActivity === null ? left.order - right.order : 1;
      if (rightActivity === null) return -1;
      return rightActivity - leftActivity || left.order - right.order;
    });
  }, [isAuthenticated, localSessions, owned, sessions]);
}
