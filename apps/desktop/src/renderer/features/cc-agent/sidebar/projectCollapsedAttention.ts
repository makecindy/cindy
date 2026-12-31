import { sessionRowKey } from './sessionRowKey';
import type { AttentionKind } from '@/lib/sessionAttentionStore';
import {
  pendingSessionInterruptionKind,
  type SessionInterruptionState,
} from '@cindy/maker-shared/session-activity';
import type { RemoteSessionActivityPhase } from '@/features/device-link/remoteSessionActivityStore';
import { isInterruptedAwaitingAnswer } from '@/hooks/usePendingAlertAttention';

export type CollapsedAttentionTone = 'error' | 'done';
export type CollapsedProjectAttentionTone = CollapsedAttentionTone;

interface CollapsedAttentionInput {
  sessions: readonly ({
    id: string;
    deviceLinkDeviceId?: string | null;
  } & SessionInterruptionState)[];
  runningSessionIds: ReadonlySet<string>;
  notifications: ReadonlySet<string>;
  attentionKinds: ReadonlyMap<string, AttentionKind>;
  urgentSessionIds: ReadonlySet<string>;
  remoteFailedScheduleRows?: ReadonlySet<string>;
  remoteUnreadScheduleRows?: ReadonlySet<string>;
  remotePhaseOf: (
    sessionId: string,
    deviceId?: string | null,
  ) => RemoteSessionActivityPhase | undefined;
}

export interface CollapsedAttentionSummary {
  tone: CollapsedAttentionTone | null;
  errorSessionIds: readonly string[];
}

export function resolveCollapsedAttention({
  sessions,
  runningSessionIds,
  notifications,
  attentionKinds,
  urgentSessionIds,
  remoteFailedScheduleRows,
  remoteUnreadScheduleRows,
  remotePhaseOf,
}: CollapsedAttentionInput): CollapsedAttentionSummary {
  let hasDone = false;
  const errorSessionIds: string[] = [];

  for (const session of sessions) {
    if (pendingSessionInterruptionKind(session) === 'interrupted' && !isInterruptedAwaitingAnswer(session.id)) {
      errorSessionIds.push(session.id);
      continue;
    }
    if (session.deviceLinkDeviceId
      ? remoteFailedScheduleRows?.has(sessionRowKey({ id: session.id, deviceLinkDeviceId: session.deviceLinkDeviceId }))
      : urgentSessionIds.has(session.id)) {
      errorSessionIds.push(session.id);
      continue;
    }
    const remotePhase = remotePhaseOf(session.id, session.deviceLinkDeviceId);
    if (remotePhase) {
      if (remotePhase === 'error') errorSessionIds.push(session.id);
      else if (remotePhase === 'completed') hasDone = true;
      continue;
    }
    if (session.deviceLinkDeviceId) {
      if (remoteUnreadScheduleRows?.has(sessionRowKey({ id: session.id, deviceLinkDeviceId: session.deviceLinkDeviceId }))) {
        hasDone = true;
      }
      continue;
    }

    if (!notifications.has(session.id)) continue;

    const attentionKind = attentionKinds.get(session.id);
    if (attentionKind === 'error') {
      errorSessionIds.push(session.id);
      continue;
    }
    if (attentionKind === 'awaiting' || runningSessionIds.has(session.id)) continue;
    hasDone = true;
  }

  return {
    tone: errorSessionIds.length > 0 ? 'error' : hasDone ? 'done' : null,
    errorSessionIds,
  };
}

export function resolveCollapsedProjectAttentionTone(
  input: CollapsedAttentionInput,
): CollapsedAttentionTone | null {
  return resolveCollapsedAttention(input).tone;
}

export { resolveCollapsedGroupRightStatus } from '@cindy/maker-shared/session-activity';

export function resolveCollapsedGroupHeaderSessionId({
  collapsed,
  latestSessionId,
  attention,
}: {
  collapsed: boolean;
  latestSessionId: string | undefined;
  attention: Pick<CollapsedAttentionSummary, 'tone' | 'errorSessionIds'>;
}): string | undefined {
  if (collapsed && attention.tone === 'error' && attention.errorSessionIds[0]) {
    return attention.errorSessionIds[0];
  }
  return latestSessionId;
}
