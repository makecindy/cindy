import { useMemo, useSyncExternalStore } from 'react';
import { getStartingSessionIds } from '@/lib/sessionStartingStore';
import type { Session } from '@/lib/ccAgent.types';
import {
  getRemoteSessionActivity,
  useRemoteRunningActivityAtByRow,
  type RemoteSessionActivityPhase,
} from '@/features/device-link/remoteSessionActivityStore';
import { useLocalRunningActivityAtMap } from '@/state/agentIslandActivity';
import { liveTaskPriorityRank } from '@cindy/maker-shared/live-task-priority';
import { sessionRowKey } from '../sidebar/sessionRowKey';
import type { MainListPriorityContext } from './mainListModel';
import {
  getSessionDeviceId,
  remoteProjectsStore,
  useRemoteFailedScheduleRows,
} from '@/features/device-link/remoteProjectsStore';
import { useRemoteOrcaQuestionLeadRows } from './orcaLeadWorkerAttention';
import { remoteLeadHasRunningWorker } from './sessionLampAggregation';

export function useRemoteActiveWorkerLinks() {
  return useSyncExternalStore(
    remoteProjectsStore.subscribe,
    remoteProjectsStore.getActiveWorkerLinks,
    remoteProjectsStore.getActiveWorkerLinks,
  );
}

export function remoteLeadDeviceId(session: Session): string | undefined {
  const { deviceLinkDeviceId, deviceLinkConnectionStatus, status, orcaRole } = session;
  if (!deviceLinkDeviceId || status === 'archived' || status === 'deleted' || orcaRole === 'worker') return undefined;
  if (deviceLinkConnectionStatus && deviceLinkConnectionStatus !== 'connected') return undefined;
  return deviceLinkDeviceId;
}

function remoteRowRunning(session: Session, phase: RemoteSessionActivityPhase | undefined, starting: ReadonlySet<string>): boolean {
  if (isRemoteTaskRunning(phase, starting.has(session.id))) return true;
  const deviceId = remoteLeadDeviceId(session);
  return Boolean(deviceId && remoteLeadHasRunningWorker(session.id, deviceId));
}

export function useRemoteSidebarWaitingRows(enabled = true): ReadonlySet<string> {
  const failedRuns = useRemoteFailedScheduleRows(enabled);
  const pendingQuestions = useRemoteOrcaQuestionLeadRows(enabled);
  return useMemo(() => new Set([...failedRuns, ...pendingQuestions]), [failedRuns, pendingQuestions]);
}

export function useSidebarRunningActivity(enabled: boolean): ReadonlyMap<string, number> | undefined {
  const local = useLocalRunningActivityAtMap(enabled, 'first');
  const remote = useRemoteRunningActivityAtByRow(enabled, 'first');
  return useMemo(() => buildRunningActivityAtByRow(local, remote), [local, remote]);
}

export function buildRunningActivityAtByRow(
  localRunningActivityAt: ReadonlyMap<string, number>,
  remoteRunningActivityAtByRow: ReadonlyMap<string, number>,
): ReadonlyMap<string, number> | undefined {
  if (localRunningActivityAt.size === 0 && remoteRunningActivityAtByRow.size === 0) {
    return undefined;
  }
  const combined = new Map<string, number>();
  for (const [sessionId, ts] of localRunningActivityAt) {
    if (Number.isFinite(ts) && ts > 0) combined.set(`:${sessionId}`, ts);
  }
  for (const [rowKey, ts] of remoteRunningActivityAtByRow) {
    if (Number.isFinite(ts) && ts > 0) combined.set(rowKey, ts);
  }
  return combined.size > 0 ? combined : undefined;
}

export function remoteInboxPhase(
  session: Session,
  runningScheduleRows: ReadonlySet<string>,
  pendingInteraction = false,
): RemoteSessionActivityPhase | undefined {
  const { id, deviceLinkDeviceId: deviceId, deviceLinkConnectionStatus: connection } = session;
  if (!deviceId) return undefined;
  const phase = getRemoteSessionActivity(id, deviceId)?.phase;
  if (phase || (connection && connection !== 'connected') || !runningScheduleRows.has(sessionRowKey(session))) return phase;
  return pendingInteraction && getSessionDeviceId(id) === deviceId ? 'needs-interaction' : 'running';
}

export function isRemoteTaskRunning(phase: RemoteSessionActivityPhase | undefined, starting: boolean): boolean {
  return phase === 'running' || (!phase && starting);
}

export function remoteSidebarPriorityRank(
  session: Session,
  phase: RemoteSessionActivityPhase | undefined,
  ctx: MainListPriorityContext,
  starting: ReadonlySet<string>,
) {
  return remoteRowRank(sessionRowKey(session), phase, ctx, remoteRowRunning(session, phase, starting));
}

function remoteRowRank(
  rowKey: string,
  phase: RemoteSessionActivityPhase | undefined,
  ctx: MainListPriorityContext,
  running: boolean,
) {
  return liveTaskPriorityRank({
    running,
    waiting: phase === 'needs-interaction' || phase === 'error' || ctx.remoteWaitingRows?.has(rowKey) === true,
    unread: phase === 'completed' || ctx.remoteUnreadScheduleRows?.has(rowKey) === true,
  });
}

export function sidebarPriorityContext(
  ctx: MainListPriorityContext,
  sessions: Iterable<Session>,
  remotePhaseOf: (session: Session) => RemoteSessionActivityPhase | undefined,
  { projectRemotePhasesById = true } = {},
): MainListPriorityContext {
  const starting = getStartingSessionIds();
  const running = new Set(ctx.runningSessionIds);
  const attention = new Set(ctx.attentionSessionIds);
  const waiting = new Set(ctx.waitingSessionIds);
  const remotePriorityByRow = new Map(ctx.remotePriorityByRow);
  const remoteRunningRows = new Set(ctx.remoteRunningRows);
  for (const session of sessions) {
    const phase = remotePhaseOf(session);
    if (session.deviceLinkDeviceId) {
      const rowKey = sessionRowKey(session);
      const isRunning = remoteRowRunning(session, phase, starting);
      remotePriorityByRow.set(rowKey, remoteRowRank(rowKey, phase, ctx, isRunning));
      if (isRunning) {
        remoteRunningRows.add(rowKey);
      } else {
        remoteRunningRows.delete(rowKey);
      }
    }
    if (!phase || !projectRemotePhasesById) continue;
    if (phase === 'running') {
      running.add(session.id);
    } else {
      attention.add(session.id);
      if (phase === 'needs-interaction' || phase === 'error') waiting.add(session.id);
    }
  }
  return {
    ...ctx,
    remoteRunningRows,
    remotePriorityByRow,
    runningSessionIds: running,
    attentionSessionIds: attention,
    waitingSessionIds: waiting,
  };
}
