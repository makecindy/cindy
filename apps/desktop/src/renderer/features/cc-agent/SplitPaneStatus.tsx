import { useMemo, useSyncExternalStore } from 'react';
import { resolvePluginPageListActivity } from '@cindy/maker-shared/session-list';

import {
  useRemoteProjectSessions,
} from '@/features/device-link/remoteProjectsStore';
import { useRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { useCCSessions } from '@/hooks/useCCSessions';
import { useSessionQueuedInput } from '@/hooks/useSessionQueuedInput';
import type { Session } from '@/lib/ccAgent.types';
import { makerChatStore } from '@/lib/makerChatStore';
import {
  isRestoredAwaitingQuestion,
  useRestoredAwaitingQuestions,
} from '@/lib/restoredAwaitingQuestions';
import { useSessionAttentionKind } from '@/lib/sessionAttentionStore';
import { useSessionReminderTone } from '@/lib/sessionReminderSeen';
import {
  useReminderFlash,
  useStrongReminderEnabled,
} from '@/lib/strongReminder';
import { useWorktreeCreation } from '@/lib/worktreeCreationStore';
import { useAgentIslandActivity, useUnreadPluginPageIds } from '@/state/agentIslandActivity';
import { useAutomationScheduleSessionInfo } from './hooks/useAutomationScheduleSessionIndex';
import {
  mergeOrcaLeadAttentionKind,
  useOrcaLeadWorkerAttentionKind,
} from './lib/orcaLeadWorkerAttention';
import { useRemoteLeadWorkerRunning } from './lib/sessionLampAggregation';
import { SidebarRightStatusIndicator } from './sidebar/SidebarRightStatusIndicator';
import {
  isSessionAutoContinueWaiting,
  projectSidebarSessionActivity,
  resolveSessionRowRightStatus,
  type SidebarRightStatusKind,
} from './sidebar/sidebarRightStatus';
import { useCindyMakeActivity } from './sidebar/useCindyMakeActivity';
import { useSidebarIssueConfirm } from './sidebar/useSidebarIssueConfirm';
import { sessionReminderProps } from './sidebar/useSessionRowHighlight';

function useSessionPaneStatus(session: Session): SidebarRightStatusKind {
  const deviceId = session.deviceLinkDeviceId;
  const ownAttentionKind = useSessionAttentionKind(session.id, deviceId);
  const workerAttentionKind = useOrcaLeadWorkerAttentionKind(session.id);
  const attentionKind = mergeOrcaLeadAttentionKind(ownAttentionKind, workerAttentionKind);
  const hasUnreadFailedRun =
    useAutomationScheduleSessionInfo(session.id)?.hasUnreadFailedRun === true;
  const worktreeCreation = useWorktreeCreation(deviceId ? undefined : session.id);
  const cindyMakeActivity = useCindyMakeActivity(session);
  const hasUnreadPluginPage = useUnreadPluginPageIds(useMemo(() => [session], [session])).length > 0;
  const islandActivity = useAgentIslandActivity(session.id);
  const remoteActivity = useRemoteSessionActivity(session.id, deviceId);
  const remoteWorkerRunning = useRemoteLeadWorkerRunning(
    session.id,
    session.orcaRole === 'lead' ? deviceId : undefined,
  );
  const localRunning = useSyncExternalStore(
    makerChatStore.subscribeAll,
    () => makerChatStore.getRunningSnapshot().get(session.id)?.isRunning === true,
  );
  const hasQueuedInput = useSessionQueuedInput(session.id);
  const pendingIssueConfirm = useSidebarIssueConfirm(
    deviceId || session.remoteHostId ? undefined : session.id,
  );
  useRestoredAwaitingQuestions();
  const activity = projectSidebarSessionActivity({
    interruption: session,
    pendingIssueConfirm,
    restoredAwaitingQuestion: !deviceId && isRestoredAwaitingQuestion(session.id),
    sessionId: session.id,
    title: session.title,
    recordStatus: session.status,
    liveActivity: resolvePluginPageListActivity(session, deviceId ? remoteActivity : islandActivity),
    attentionKind,
    isUrgentFromContext: hasUnreadFailedRun || worktreeCreation?.status === 'failed',
    isRunning: deviceId
      ? remoteActivity?.phase === 'running' || remoteWorkerRunning
      : localRunning || cindyMakeActivity != null || worktreeCreation?.status === 'creating',
    hasAttentionNotification: attentionKind !== undefined || hasUnreadPluginPage,
  });
  return resolveSessionRowRightStatus(
    activity,
    hasQueuedInput,
    isSessionAutoContinueWaiting(session),
  );
}

export function SplitPaneStatusIndicator({ session }: { session: Session }) {
  const kind = useSessionPaneStatus(session);
  if (kind === 'time') return null;
  return (
    <SidebarRightStatusIndicator kind={kind} isActive={false} showLabel className="shrink-0" />
  );
}

export function SessionReminderFrame({
  session,
  focusedPane,
}: {
  session: Session;
  focusedPane: boolean;
}) {
  const kind = useSessionPaneStatus(session);
  const tone = useSessionReminderTone(session, kind, focusedPane);
  const flashElapsedMs = useReminderFlash(`pane:${session.id}`, tone);
  if (!tone) return null;
  return (
    <div
      aria-hidden
      data-session-tint={tone}
      {...sessionReminderProps(flashElapsedMs)}
      className="session-reminder-frame pointer-events-none absolute inset-0 z-page-top"
    />
  );
}

function SingleSessionReminderContent({ sessionId }: { sessionId: string }) {
  const { sessions } = useCCSessions({ includeArchived: 'all' });
  const remoteSessions = useRemoteProjectSessions();
  const session =
    sessions.find((item) => item.id === sessionId) ??
    remoteSessions.find((item) => item.id === sessionId);
  return session ? <SessionReminderFrame key={sessionId} session={session} focusedPane /> : null;
}

export function SingleSessionReminder({ sessionId }: { sessionId: string }) {
  return useStrongReminderEnabled() ? <SingleSessionReminderContent sessionId={sessionId} /> : null;
}
