import type { Session } from '@/lib/ccAgent.types';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { isOrcaWorkerSession } from '@/lib/orcaSessionIdentity';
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

export interface AppAttentionCountInput {
  sessions: readonly Session[];
  attentionKinds: ReadonlyMap<string, AttentionKind>;
  runningSessionIds: ReadonlySet<string>;
  localActivities: ReadonlyMap<string, SidebarRightStatusInput['liveActivity']>;
  localSchedules: ReadonlyMap<string, ScheduleAttention>;
  orcaLeadWorkerAttention?: ReadonlyMap<string, OrcaLeadWorkerAttentionKind>;
}

export function countAppAttention(input: AppAttentionCountInput): number {
  const attentionIds = new Set<string>();
  for (const session of input.sessions) {
    if (
      session.status !== 'active' ||
      (!CINDY_MAKE_ENABLED && isCindyMakeSource(session.source)) ||
      session.source === 'bot' ||
      isOrcaWorkerSession(session) ||
      session.deviceLinkDeviceId !== undefined ||
      isAutomationGeneratedSession(session)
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
    if (status === 'done' || status === 'awaiting' || status === 'error') {
      attentionIds.add(session.id);
    }
  }
  return attentionIds.size;
}
