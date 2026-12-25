import { useMemo, useSyncExternalStore } from 'react';
import { taskInboxSection } from '@cindy/maker-shared/live-task-priority';
import { subscribeRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { useActiveFollowUpSessions } from '@/features/scheduler/lib/scheduleSessionBinding';
import type { Session } from '@/lib/ccAgent.types';
import { makerChatStore } from '@/lib/makerChatStore';
import { useStartingSessionIds } from '@/lib/sessionStartingStore';
import {
  getInflightSilencedSessionIdsSnapshot,
  subscribeInflightSilencedSessionIds,
} from '@/lib/silencedSessionDoneStore';
import { useAgentIslandActivity } from '@/state/agentIslandActivity';
import { useRemoteLeadWorkerRunning } from '../lib/sessionLampAggregation';
import {
  isRemoteTaskRunning,
  remoteInboxPhase,
  remoteLeadDeviceId,
  useRemoteSidebarWaitingRows,
} from '../lib/sidebarPriorityContext';
import { useRemoteRunningScheduleRows } from '@/features/device-link/remoteProjectsStore';
import { useInboxAutoRunStart } from '../lib/inboxAutoRunStart';
import { useInboxWorkingRow } from './inboxWorkingRegistry';
import { sessionRowKey } from './sessionRowKey';

export function useInboxWorkingTask(session: Session, inboxMode: boolean, localRunning: boolean): boolean {
  const rowKey = sessionRowKey(session);
  const workingFromInbox = useInboxWorkingRow(rowKey);
  const runningScheduleRows = useRemoteRunningScheduleRows();
  const starting = useStartingSessionIds().has(session.id);
  const islandPhase = useAgentIslandActivity(session.id)?.phase;
  const localWaiting = useSyncExternalStore(makerChatStore.subscribeAll, () => {
    const info = makerChatStore.getRunningSnapshot().get(session.id);
    return Boolean(
      info?.hasPendingPermission ||
      info?.hasPendingPlanReview ||
      info?.hasPendingAskUser ||
      info?.hasPendingPluginSetup ||
      info?.hasPendingInputHandoff,
    );
  });
  const remotePhase = useSyncExternalStore(subscribeRemoteSessionActivity,
    () => remoteInboxPhase(session, runningScheduleRows, localWaiting));
  const remoteWorkerRunning = useRemoteLeadWorkerRunning(
    session.id,
    inboxMode && workingFromInbox === null ? remoteLeadDeviceId(session) : undefined,
  );
  const remoteRowWaiting = useRemoteSidebarWaitingRows(
    inboxMode && workingFromInbox === null && Boolean(session.deviceLinkDeviceId),
  ).has(rowKey);
  const headerSessions = useMemo(() => [session], [session]);
  const followingSessions = useActiveFollowUpSessions(headerSessions);
  const inflightSilencedSessions = useSyncExternalStore(
    subscribeInflightSilencedSessionIds,
    getInflightSilencedSessionIdsSnapshot,
  );
  const autoRunStartOf = useInboxAutoRunStart();
  if (!inboxMode) return false;
  if (workingFromInbox !== null) return workingFromInbox;
  const remote = Boolean(session.deviceLinkDeviceId);
  const phase = remote ? remotePhase : islandPhase;
  return taskInboxSection(session, {
    running: remote ? isRemoteTaskRunning(remotePhase, starting) || remoteWorkerRunning : localRunning || starting,
    waiting: phase === 'needs-interaction' || phase === 'error' || (remote ? remoteRowWaiting : localWaiting),
    unread: phase === 'completed',
    following: followingSessions.has(session),
    quietRun: !remote && inflightSilencedSessions.has(session.id),
    autoRunStartedAtMs: autoRunStartOf(session),
  }, Date.now()) === 'working';
}
