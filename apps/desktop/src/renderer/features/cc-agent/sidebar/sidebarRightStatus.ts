import {
  hasPendingSessionInterruption,
  projectSessionActivity,
  resolveSessionRightStatus,
  type SessionActivitySnapshot,
  type SessionInterruptionState,
  type SessionRightStatus,
} from '@cindy/maker-shared/session-activity';

import type { Session } from '@/lib/ccAgent.types';
import type { AttentionKind } from '@/lib/sessionAttentionStore';
import { isInterruptedAwaitingAnswer } from '@/hooks/usePendingAlertAttention';

export { resolveSessionRightStatus as resolveSidebarRightStatus } from '@cindy/maker-shared/session-activity';

export type SidebarRightStatusKind = SessionRightStatus | 'queued' | 'auto-continue';

export function isSessionAutoContinueWaiting(
  session: Pick<Session, 'autoContinuePending' | 'status' | 'activeTurnStartedAt' | 'lastTurnEndedAt' | 'clearedAt'>,
): boolean {
  if (session.autoContinuePending !== true || session.status !== 'active') return false;
  const started = session.activeTurnStartedAt;
  if (typeof started !== 'number' || !Number.isFinite(started)) return false;
  const cleared = session.clearedAt ? Date.parse(session.clearedAt) : 0;
  return started > (session.lastTurnEndedAt ?? 0) && started > (Number.isFinite(cleared) ? cleared : 0);
}

export interface SidebarRightStatusInput {
  interruption?: SessionInterruptionState;
  pendingIssueConfirm?: boolean;
  sessionId: string;
  title?: string | null;
  recordStatus?: SessionActivitySnapshot['recordStatus'];
  liveActivity?: {
    phase: SessionActivitySnapshot['phase'];
    recordStatus?: SessionActivitySnapshot['recordStatus'];
    compactDetail?: string;
    currentActionSummary?: string | null;
    interactionKind?: string;
    attention?: boolean;
    currentTurnActive?: boolean;
    startedAtMs?: number | null;
    lastActivityAtMs?: number | null;
    source?: SessionActivitySnapshot['source'];
  } | null;
  attentionKind: AttentionKind | undefined;
  isUrgentFromContext: boolean;
  isRunning: boolean;
  hasAttentionNotification: boolean;
  restoredAwaitingQuestion?: boolean;
}

export function projectSidebarSessionActivity({
  interruption,
  pendingIssueConfirm,
  sessionId,
  title,
  recordStatus,
  liveActivity,
  attentionKind,
  isUrgentFromContext,
  isRunning,
  hasAttentionNotification,
  restoredAwaitingQuestion,
}: SidebarRightStatusInput): SessionActivitySnapshot {
  const pluginPageHasActivePhase = liveActivity?.source === 'plugin-page' &&
    (liveActivity.phase === 'running' || liveActivity.phase === 'needs-interaction');
  const errorAttention = !pluginPageHasActivePhase &&
    (isUrgentFromContext || (hasAttentionNotification && attentionKind === 'error'));
  const awaitingAttention = !pluginPageHasActivePhase &&
    hasAttentionNotification && attentionKind === 'awaiting';
  const doneAttention = !pluginPageHasActivePhase &&
    hasAttentionNotification && !errorAttention && !awaitingAttention;
  const awaitingAnswer = isInterruptedAwaitingAnswer(sessionId) && hasPendingSessionInterruption(interruption);
  const running = isRunning || liveActivity?.currentTurnActive === true;
  return projectSessionActivity({
    interruption: awaitingAnswer ? undefined : interruption,
    sessionId,
    recordStatus: liveActivity?.recordStatus ?? recordStatus,
    title,
    source: liveActivity?.source ?? 'fallback',
    livePhase: liveActivity?.phase ?? null,
    running,
    waitingForUser: awaitingAttention || pendingIssueConfirm === true || awaitingAnswer || (restoredAwaitingQuestion === true && !running),
    terminal: errorAttention ? 'error' : doneAttention ? 'completed' : null,
    startedAtMs: liveActivity?.startedAtMs,
    lastActivityAtMs: liveActivity?.lastActivityAtMs,
    currentActionSummary: liveActivity?.currentActionSummary ?? null,
    interactionKind: liveActivity?.interactionKind,
    attention: liveActivity?.attention === true || hasAttentionNotification || isUrgentFromContext,
  });
}

export function resolveSessionRowRightStatus(
  activity: Pick<SessionActivitySnapshot, 'phase' | 'attention'>,
  hasQueuedInput: boolean,
  autoContinueWaiting = false,
): SidebarRightStatusKind {
  const kind = resolveSessionRightStatus(activity);
  if (kind !== 'time') return kind;
  if (autoContinueWaiting) return 'auto-continue';
  return hasQueuedInput ? 'queued' : kind;
}

export function isSidebarRightStatusUnreadOrBusy(kind: SidebarRightStatusKind): boolean {
  return kind === 'running' || kind === 'done' || kind === 'awaiting' || kind === 'error';
}
