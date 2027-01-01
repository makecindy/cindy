import type { InteractionDecision, InteractionRequest } from '@cindy/maker-core';
import { isUnattendedTurn } from '../mcp-integrations/unattendedTurn.js';
import type { SharedPermission } from './sharedPermission.js';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from '../device-link/broadcast-tap.js';

const PERMISSION_INTERACTION_TIMEOUT_MS = 10 * 60 * 1000;
const UNATTENDED_PERMISSION_INTERACTION_TIMEOUT_MS = 2 * 60 * 1000;

export interface PendingInteractionTimeoutEntry {
  sharedPermission?: SharedPermission;
  sessionId: string;
  kind: InteractionRequest['kind'];
  request: InteractionRequest;
  resolve: (decision: InteractionDecision) => void;
  timeoutId?: ReturnType<typeof setTimeout>;
  timeoutDeadlineAt?: number;
  timeoutRemainingMs?: number;
  questionTimerSnoozed?: boolean;
  migrated?: boolean;
  wakeReportsAfterTimeout?: () => void;
}

export function bindPermissionTimeoutReportWake(
  session: { getTurnGeneration?(): number; afterPendingInteractionRepliesWritten?(callback: () => void): void },
  isRegistered: () => boolean,
  hasPendingInteraction: () => boolean,
  wake: (isCurrent: () => boolean) => void,
): () => void {
  const scope = captureDataOwnerBroadcastScope();
  const registeredDuringBoundary = isAppSessionBoundaryPending();
  const isCurrent = () => !registeredDuringBoundary && !isAppSessionBoundaryPending()
    && isDataOwnerBroadcastScopeCurrent(scope) && isRegistered();
  return () => {
    if (!isCurrent() || hasPendingInteraction()) return;
    const generation = session.getTurnGeneration?.();
    session.afterPendingInteractionRepliesWritten?.(() => {
      if (session.getTurnGeneration?.() === generation && isCurrent() && !hasPendingInteraction()) wake(isCurrent);
    });
  };
}

export function schedulePendingInteractionTimeout<Entry extends PendingInteractionTimeoutEntry>(
  requestId: string,
  entry: Entry,
  deps: {
    getPending(id: string): Entry | undefined;
    isExecutionPaused(sessionId: string): boolean;
    clearPending(id: string): Entry | null;
    dismiss(entry: Entry, id: string): void;
    publishTimeout(entry: Entry, id: string): void;
    onInteractionTimedOut(sessionId: string): void;
  },
): void {
  const optionalQuestion = entry.request.kind === 'ask_user_question'
    && entry.request.isBlocking === false
    && !entry.questionTimerSnoozed;
  if (entry.migrated || entry.sharedPermission || (entry.kind !== 'permission' && !optionalQuestion)
    || entry.timeoutId !== undefined || deps.getPending(requestId) !== entry
    || deps.isExecutionPaused(entry.sessionId)) return;

  const defaultTimeoutMs = entry.kind === 'ask_user_question'
    ? 120_000
    : isUnattendedTurn(entry.sessionId)
      ? UNATTENDED_PERMISSION_INTERACTION_TIMEOUT_MS
      : PERMISSION_INTERACTION_TIMEOUT_MS;
  const remaining = entry.timeoutRemainingMs ?? defaultTimeoutMs;
  entry.timeoutDeadlineAt = Date.now() + remaining;
  entry.timeoutId = setTimeout(() => {
    if (deps.getPending(requestId) !== entry) return;
    entry.timeoutId = undefined;
    entry.timeoutRemainingMs = 0;
    entry.timeoutDeadlineAt = undefined;
    if (deps.isExecutionPaused(entry.sessionId)) return;
    const pending = deps.clearPending(requestId);
    if (!pending) return;
    deps.dismiss(pending, requestId);
    pending.resolve(entry.kind === 'ask_user_question'
      ? { kind: 'ask_user_question', answers: {}, dismissed: true }
      : { kind: 'permission', behavior: 'deny', reason: 'timeout' });
    deps.publishTimeout(pending, requestId);
    deps.onInteractionTimedOut(pending.sessionId);
    pending.wakeReportsAfterTimeout?.();
  }, remaining);
}
