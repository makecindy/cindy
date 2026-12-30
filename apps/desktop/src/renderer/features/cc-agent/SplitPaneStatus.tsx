import { useMemo, useSyncExternalStore } from 'react';
import { resolvePluginPageListActivity } from '@cindy/maker-shared/session-list';

import {
  useRemoteProjectSessionById,
  useRemoteSessionScheduleInfo,
  useStickyRemoteSessionDeviceId,
} from '@/features/device-link/remoteProjectsStore';
import { useRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { useCCSessions } from '@/hooks/useCCSessions';
import { useTaskListMode } from '@/hooks/useTaskListMode';
import { useSessionQueuedInput } from '@/hooks/useSessionQueuedInput';
import type { Session } from '@/lib/ccAgent.types';
import { makerChatStore } from '@/lib/makerChatStore';
import {
  isRestoredAwaitingQuestion,
  useRestoredAwaitingQuestions,
} from '@/lib/restoredAwaitingQuestions';
import { useSessionAttentionKind, useSessionAttentionSnapshot } from '@/lib/sessionAttentionStore';
import { useSessionReminderTone } from '@/lib/sessionReminderSeen';
import {
  useReminderFlash,
  useStrongReminderEnabled,
} from '@/lib/strongReminder';
import { useWorktreeCreation } from '@/lib/worktreeCreationStore';
import { useAgentIslandActivity, useUnreadPluginPageIds } from '@/state/agentIslandActivity';
import { usePublishedAutomationScheduleSessionIndex } from './hooks/useAutomationScheduleSessionIndex';
import { useSessionDisplayRunningState } from './hooks/useSessionDisplayRunningState';
import {
  mergeOrcaLeadAttentionKind,
  useOrcaLeadWorkerAttention,
} from './lib/orcaLeadWorkerAttention';
import { useRemoteLeadWorkerRunning } from './lib/sessionLampAggregation';
import { collectSidebarNotificationIds } from './lib/sidebarNotificationIds';
import { SidebarRightStatusIndicator } from './sidebar/SidebarRightStatusIndicator';
import {
  isSessionAutoContinueWaiting,
  projectSidebarSessionActivity,
  resolveSessionRowRightStatus,
  type SidebarRightStatusKind,
} from './sidebar/sidebarRightStatus';
import { useCindyMakeActivity } from './sidebar/useCindyMakeActivity';
import { useSidebarIssueConfirm } from './sidebar/useSidebarIssueConfirm';
import { sessionRowKey } from './sidebar/sessionRowKey';
import { sessionReminderProps } from './sidebar/useSessionRowHighlight';

function useLocalRowInputs(session: Session): { running: boolean; notified: boolean } {
  const sessions = useMemo(() => [session], [session]);
  const statuses = useSyncExternalStore(
    makerChatStore.subscribeAll,
    makerChatStore.getRunningSnapshot,
  );
  const runningSessionIds = useMemo(
    () => new Set([...statuses].filter(([, status]) => status.isRunning).map(([id]) => id)),
    [statuses],
  );
  const { displayRunningSessionIds } = useSessionDisplayRunningState(sessions, runningSessionIds);
  const notifications = useSessionAttentionSnapshot();
  const orcaLeadWorkerAttention = useOrcaLeadWorkerAttention();
  const scheduleIndex = usePublishedAutomationScheduleSessionIndex();
  const unreadPluginPageIds = useUnreadPluginPageIds(sessions);
  const notificationIds = useMemo(
    () =>
      collectSidebarNotificationIds({
        notifications,
        orcaLeadWorkerAttention,
        scheduleIndexes: [scheduleIndex],
        unreadPluginPageIds,
      }),
    [notifications, orcaLeadWorkerAttention, scheduleIndex, unreadPluginPageIds],
  );
  return {
    running: displayRunningSessionIds.has(session.id),
    notified: notificationIds.has(session.id),
  };
}

function useSessionPaneStatus(session: Session): SidebarRightStatusKind {
  const deviceId = session.deviceLinkDeviceId;
  const ownAttentionKind = useSessionAttentionKind(session.id, deviceId);
  const workerAttentionKind = useOrcaLeadWorkerAttention().get(session.id);
  const attentionKind = mergeOrcaLeadAttentionKind(ownAttentionKind, workerAttentionKind);
  const { running, notified } = useLocalRowInputs(session);
  const localSchedule = usePublishedAutomationScheduleSessionIndex().get(session.id);
  const remoteSchedule = useRemoteSessionScheduleInfo(session.id, deviceId ?? null);
  const scheduleInfo = deviceId ? remoteSchedule : localSchedule;
  const { mode: taskListMode } = useTaskListMode();
  const worktreeCreation = useWorktreeCreation(deviceId ? undefined : session.id);
  const cindyMakeActivity = useCindyMakeActivity(session);
  const islandActivity = useAgentIslandActivity(session.id);
  const remoteActivity = useRemoteSessionActivity(session.id, deviceId);
  const remoteWorkerRunning = useRemoteLeadWorkerRunning(
    session.id,
    session.orcaRole === 'lead' ? deviceId : undefined,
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
    isUrgentFromContext:
      scheduleInfo?.hasUnreadFailedRun === true || worktreeCreation?.status === 'failed',
    isRunning: deviceId
      ? remoteActivity?.phase === 'running' || remoteWorkerRunning
      : running || cindyMakeActivity != null || worktreeCreation?.status === 'creating',
    hasAttentionNotification: deviceId
      ? attentionKind !== undefined ||
        (taskListMode === 'inbox' && scheduleInfo?.hasUnreadRun === true)
      : notified,
  });
  return resolveSessionRowRightStatus(
    activity,
    hasQueuedInput,
    isSessionAutoContinueWaiting(session),
  );
}

function useConversationSession(
  sessionId: string,
  listed: Session | undefined,
): Session | undefined {
  const deviceId = useStickyRemoteSessionDeviceId(sessionId);
  const remote = useRemoteProjectSessionById(sessionId);
  if (!deviceId || listed?.deviceLinkDeviceId === deviceId) return listed;
  return remote?.deviceLinkDeviceId === deviceId ? remote : undefined;
}

function PaneStatusIndicator({ session }: { session: Session }) {
  const kind = useSessionPaneStatus(session);
  if (kind === 'time') return null;
  return (
    <SidebarRightStatusIndicator kind={kind} isActive={false} showLabel className="shrink-0" />
  );
}

export function SplitPaneStatusIndicator({ session: listed }: { session: Session }) {
  const session = useConversationSession(listed.id, listed);
  return session ? <PaneStatusIndicator key={sessionRowKey(session)} session={session} /> : null;
}

function ConversationReminderFrame({
  session,
  focusedPane,
}: {
  session: Session;
  focusedPane: boolean;
}) {
  const kind = useSessionPaneStatus(session);
  const tone = useSessionReminderTone(session, kind, focusedPane);
  const flashElapsedMs = useReminderFlash(`pane:${sessionRowKey(session)}`, tone);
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

export function SessionReminderFrame({
  session: listed,
  focusedPane,
}: {
  session: Session;
  focusedPane: boolean;
}) {
  const session = useConversationSession(listed.id, listed);
  return session ? (
    <ConversationReminderFrame
      key={sessionRowKey(session)}
      session={session}
      focusedPane={focusedPane}
    />
  ) : null;
}

function SingleSessionReminderContent({ sessionId }: { sessionId: string }) {
  const { sessions } = useCCSessions({ includeArchived: 'all' });
  const session = useConversationSession(
    sessionId,
    sessions.find((item) => item.id === sessionId),
  );
  return session ? (
    <ConversationReminderFrame key={sessionRowKey(session)} session={session} focusedPane />
  ) : null;
}

export function SingleSessionReminder({ sessionId }: { sessionId: string }) {
  return useStrongReminderEnabled() ? <SingleSessionReminderContent sessionId={sessionId} /> : null;
}
