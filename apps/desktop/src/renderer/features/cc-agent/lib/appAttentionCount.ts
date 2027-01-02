import type { Session } from '@/lib/ccAgent.types';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { taskInboxSection, type TurnInboxPolicy } from '@cindy/maker-shared/live-task-priority';
import type { InboxAutoRunReader } from '@/features/scheduler/lib/inboxAutoRuns';
import { isTaskListSession } from '@/lib/orcaSessionIdentity';
import type { AttentionKind } from '@/lib/sessionAttentionStore';
import {
  projectSidebarSessionActivity,
  resolveSidebarRightStatus,
  type SidebarRightStatusInput,
} from '../sidebar/sidebarRightStatus';
import { isAutomationGeneratedSession } from './scheduledSessionGrouping';
import {
  mergeOrcaLeadAttentionKind,
  type OrcaLeadWorkerAttentionKind,
} from './orcaLeadWorkerAttention';

type ScheduleAttention = { hasUnreadRun: boolean; hasUnreadFailedRun: boolean };

export type AppAttentionStatus = 'done' | 'awaiting' | 'error';

const ATTENTION_STATUS_PRIORITY: Record<AppAttentionStatus, number> = {
  done: 1,
  awaiting: 2,
  error: 3,
};

export interface AppAttentionCountInput {
  sessions: readonly Session[];
  attentionKinds: ReadonlyMap<string, AttentionKind>;
  runningSessionIds: ReadonlySet<string>;
  localActivities: ReadonlyMap<string, SidebarRightStatusInput['liveActivity']>;
  localSchedules: ReadonlyMap<string, ScheduleAttention>;
  orcaLeadWorkerAttention?: ReadonlyMap<string, OrcaLeadWorkerAttentionKind>;
  isSessionHidden?: (session: Session) => boolean;
  autoRunsFor?: InboxAutoRunReader;
  turnInboxPolicies?: ReadonlyMap<string, TurnInboxPolicy>;
  now?: number;
}

function isHeldForAutoRun(session: Session, input: AppAttentionCountInput): boolean {
  const autoRuns = input.autoRunsFor?.(session);
  if (!autoRuns?.length) return false;
  return (
    taskInboxSection(
      session,
      {
        unread: true,
        waiting: false,
        running: false,
        teammate: false,
        turnInboxPolicy: input.turnInboxPolicies?.get(session.id),
        autoRuns,
      },
      input.now ?? Date.now(),
    ) === 'working'
  );
}

export function collectAppAttentionStatuses(
  input: AppAttentionCountInput,
): Map<string, AppAttentionStatus> {
  const attentionStatuses = new Map<string, AppAttentionStatus>();
  for (const session of input.sessions) {
    if (
      session.status !== 'active' ||
      (!CINDY_MAKE_ENABLED && isCindyMakeSource(session.source)) ||
      session.source === 'bot' ||
      !isTaskListSession(session) ||
      session.deviceLinkDeviceId !== undefined ||
      isAutomationGeneratedSession(session) ||
      input.isSessionHidden?.(session) === true
    )
      continue;
    const orcaWorkerAttentionKind = input.orcaLeadWorkerAttention?.get(session.id);
    const activity = projectSidebarSessionActivity({
      interruption: session,
      sessionId: session.id,
      title: session.title,
      recordStatus: session.status,
      liveActivity: input.localActivities.get(session.id),
      attentionKind: mergeOrcaLeadAttentionKind(
        input.attentionKinds.get(session.id),
        orcaWorkerAttentionKind,
      ),
      isUrgentFromContext: false,
      isRunning: input.runningSessionIds.has(session.id),
      hasAttentionNotification:
        input.attentionKinds.has(session.id) || orcaWorkerAttentionKind !== undefined,
    });
    const status = resolveSidebarRightStatus(activity);
    if (status === 'done' && input.localSchedules.get(session.id)?.hasUnreadRun === true) {
      continue;
    }
    if (status === 'done' && isHeldForAutoRun(session, input)) continue;
    if (status === 'done' || status === 'awaiting' || status === 'error') {
      const existing = attentionStatuses.get(session.id);
      if (existing === undefined || ATTENTION_STATUS_PRIORITY[status] > ATTENTION_STATUS_PRIORITY[existing]) {
        attentionStatuses.set(session.id, status);
      }
    }
  }
  return attentionStatuses;
}

export function countAppAttention(input: AppAttentionCountInput): number {
  return collectAppAttentionStatuses(input).size;
}
