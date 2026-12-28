import { isSessionProjectNotificationsMuted } from '@cindy/maker-shared/project-alias-sync';
import { useAllProjectInfo } from '../hooks/useProjectInfo';
import { useEffect, useMemo, useState } from 'react';
import { LIVE_TASK_PRIORITY, taskInboxSection, taskInboxWakeAt } from '@cindy/maker-shared/live-task-priority';
import type { Session } from '@/lib/ccAgent.types';
import { getRemoteTurnInboxPolicy, useRemoteSessionActivityRevision } from '@/features/device-link/remoteSessionActivityStore';
import { useLocalTurnInboxPolicies } from '@/state/agentIslandActivity';
import { sessionNaturalPriorityRank, type MainListPriorityContext } from '../lib/mainListModel';
import { getStartingSessionIds } from '@/lib/sessionStartingStore';
import { remoteInboxPhase, remoteSidebarPriorityRank, useRemoteActiveWorkerLinks } from '../lib/sidebarPriorityContext';
import { useRemoteRunningScheduleRows } from '@/features/device-link/remoteProjectsStore';
import type { InboxAutoRunReader } from '@/features/scheduler/lib/inboxAutoRuns';

export function useTaskInboxClock(sessions: readonly Session[], autoRunsFor?: InboxAutoRunReader): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const refresh = () => setNow(Date.now());
    const next = Math.min(...sessions.map((session) => taskInboxWakeAt(session, autoRunsFor?.(session), now)));
    const timer = Number.isFinite(next)
      ? setTimeout(refresh, Math.min(2_147_483_647, Math.max(1, next - Date.now())))
      : undefined;
    window.addEventListener('focus', refresh);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [sessions, now, autoRunsFor]);
  return now;
}

export function useInboxUnread(
  sessions: readonly Session[],
  priority: MainListPriorityContext,
  isTeammateTask: (session: Session) => boolean,
  autoRunsFor?: InboxAutoRunReader,
) {
  const { local, remote } = useAllProjectInfo();
  const runningScheduleRows = useRemoteRunningScheduleRows();
  const remoteWorkerLinks = useRemoteActiveWorkerLinks();
  const remoteRevision = useRemoteSessionActivityRevision('phase');
  const localInboxPolicies = useLocalTurnInboxPolicies();
  const now = useTaskInboxClock(sessions, autoRunsFor);
  const hasUnread = useMemo(() => {
    const starting = getStartingSessionIds();
    return sessions.some(session => {
      if (session.status === 'deleted') return false;
      const rank = session.deviceLinkDeviceId
        ? remoteSidebarPriorityRank(session, remoteInboxPhase(session, runningScheduleRows), priority, starting)
        : sessionNaturalPriorityRank(session, priority);
      const unread = rank === LIVE_TASK_PRIORITY.unread;
      return unread && taskInboxSection(session, {
        projectMuted: isSessionProjectNotificationsMuted(session, remote, { localSnapshot: local }),
        directWorkerUnread: !session.deviceLinkDeviceId && priority.directWorkerUnread?.has(session.id),
        unread, waiting: false, running: false, teammate: isTeammateTask(session),
        turnInboxPolicy: session.deviceLinkDeviceId
          ? getRemoteTurnInboxPolicy(session.id, session.deviceLinkDeviceId)
          : localInboxPolicies.get(session.id),
        autoRuns: autoRunsFor?.(session),
      }, now) === 'inbox';
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remoteRevision tracks the activity read above.
  }, [local, remote, sessions, priority, isTeammateTask, autoRunsFor, localInboxPolicies, now, remoteRevision, runningScheduleRows, remoteWorkerLinks]);
  return { hasUnread, now };
}
