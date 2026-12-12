import { useMemo, useSyncExternalStore } from 'react';
import { taskInboxSection } from '@cindy/maker-shared/live-task-priority';
import { useRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { useActiveFollowUpSessions } from '@/features/scheduler/lib/scheduleSessionBinding';
import type { Session } from '@/lib/ccAgent.types';
import { makerChatStore } from '@/lib/makerChatStore';
import { useStartingSessionIds } from '@/lib/sessionStartingStore';
import {
  getInflightSilencedSessionIdsSnapshot,
  subscribeInflightSilencedSessionIds,
} from '@/lib/silencedSessionDoneStore';
import { useAgentIslandActivity } from '@/state/agentIslandActivity';
import { isRemoteTaskRunning } from '../lib/sidebarPriorityContext';
import { useRemoteLeadWorkerRunning } from '../lib/sessionLampAggregation';
import { useInboxWorkingRow } from './inboxWorkingRegistry';
import { sessionRowKey } from './sessionRowKey';

export function useInboxWorkingTask(session: Session, inboxMode: boolean, localRunning: boolean): boolean {
  const workingFromInbox = useInboxWorkingRow(sessionRowKey(session));
  const workerRunning = useRemoteLeadWorkerRunning(session.id,
    inboxMode && workingFromInbox === null && session.orcaRole === 'lead' ? session.deviceLinkDeviceId : undefined);
  const remotePhase = useRemoteSessionActivity(session.id, session.deviceLinkDeviceId)?.phase;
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
  const headerSessions = useMemo(() => [session], [session]);
  const followingSessions = useActiveFollowUpSessions(headerSessions);
  const inflightSilencedSessions = useSyncExternalStore(
    subscribeInflightSilencedSessionIds,
    getInflightSilencedSessionIdsSnapshot,
  );
  if (!inboxMode) return false;
  if (workingFromInbox !== null) return workingFromInbox;
  const remote = Boolean(session.deviceLinkDeviceId);
  const phase = remote ? remotePhase : islandPhase;
  return taskInboxSection(session, {
    running: remote ? isRemoteTaskRunning(remotePhase, starting) || workerRunning : localRunning || starting,
    waiting: phase === 'needs-interaction' || phase === 'error' || (!remote && localWaiting),
    unread: phase === 'completed',
    following: followingSessions.has(session),
    quietRun: !remote && inflightSilencedSessions.has(session.id),
  }, Date.now()) === 'working';
}
