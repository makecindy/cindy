import type { AgentEvent } from '@cindy/maker-core';
import { syncBackgroundCommandWork, type BackgroundCommandWorkSession } from '../maker-host/claude-background-command-work-sync.js';
import { noteClaudeSessionTurnState } from '../maker-host/claude-session-background-activity.js';
import { isSubstantiveProgressEvent } from './interruptedTurnAutoResume.js';
import type { PrepareSessionEventDeps } from './sessionEventPreparation.js';

type AutoResumeStepDeps = Pick<
  PrepareSessionEventDeps,
  | 'autoResumeBookkeeping'
  | 'pendingFailedTurnAssistantPersistId'
  | 'silentStopAutoResumeGuard'
  | 'interruptedTurnAutoResumeGuard'
  | 'usageLimitAutoResume'
  | 'networkRecoveryAutoResume'
>;

export function isForegroundRunningStatus<T extends { isRunning?: boolean }>(
  data: T,
  event: AgentEvent,
): data is T & { isRunning: true } {
  return data.isRunning === true && event.turnScope !== 'background';
}

export function endsForegroundTurnByStatus(
  data: { isRunning?: boolean },
  isContinuationBoundary: boolean,
  event: AgentEvent,
): boolean {
  return (
    data.isRunning === false &&
    !isContinuationBoundary &&
    event.turnScope !== 'background'
  );
}

export function noteForegroundTurnStarted(
  deps: AutoResumeStepDeps,
  session: { id: string },
  event: AgentEvent,
  { noteTurnStarted, noteSubagentObservationTurnStarted }: {
    noteTurnStarted(sessionId: string, turnAttemptToken: number | undefined): void;
    noteSubagentObservationTurnStarted(sessionId: string): void;
  },
): void {
  deps.autoResumeBookkeeping.discardReplacementProvenByProviderEvent(session.id);
  deps.pendingFailedTurnAssistantPersistId.delete(session.id);
  if (typeof event.turnAttemptToken === 'number') {
    deps.autoResumeBookkeeping.clearFailedTurnCompletionTail(session.id);
  }
  noteTurnStarted(session.id, event.turnAttemptToken);
  noteSubagentObservationTurnStarted(session.id);
  deps.silentStopAutoResumeGuard.noteTurnStarted(session.id);
  deps.interruptedTurnAutoResumeGuard.noteTurnStarted(session.id, {
    clearPending: typeof event.turnAttemptToken === 'number',
  });
}

export function settleAutoResumeAttemptOnDone(
  deps: AutoResumeStepDeps,
  session: { id: string },
  event: AgentEvent,
  isContinuationBoundary: boolean,
): void {
  const doneAttemptToken = event.turnAttemptToken;
  if (typeof doneAttemptToken === 'number' && !isContinuationBoundary) {
    deps.autoResumeBookkeeping.settleOutcome(session.id, doneAttemptToken, 'failed');
    deps.interruptedTurnAutoResumeGuard.noteAttemptSettled(session.id, doneAttemptToken);
  }
}

export function settleAutoResumeAttemptOnTerminalError(
  deps: AutoResumeStepDeps,
  session: { id: string },
  event: AgentEvent,
): void {
  const failedAttemptToken = event.turnAttemptToken;
  if (typeof failedAttemptToken === 'number') {
    deps.autoResumeBookkeeping.settleOutcome(session.id, failedAttemptToken, 'failed');
    const reason = (event.data as { reason?: string } | null)?.reason;
    deps.interruptedTurnAutoResumeGuard.noteAttemptSettled(session.id, failedAttemptToken, reason);
  }
}

export function noteAutoResumeProgress(
  deps: AutoResumeStepDeps,
  session: { id: string },
  event: AgentEvent,
): void {
  if (event.turnScope !== 'background' && isSubstantiveProgressEvent(event)) {
    const progressAttemptToken = event.turnAttemptToken;
    const accepted = deps.interruptedTurnAutoResumeGuard.noteProgress(
      session.id,
      progressAttemptToken ?? undefined,
    );
    if (accepted && typeof progressAttemptToken === 'number') {
      deps.autoResumeBookkeeping.settleOutcome(session.id, progressAttemptToken, 'succeeded');
    }
    deps.usageLimitAutoResume?.noteProgress(session.id);
    deps.networkRecoveryAutoResume?.noteProgress(session.id);
  }
}

export function noteBackgroundActivityTurnEnded(session: BackgroundCommandWorkSession): void {
  syncBackgroundCommandWork(session);
  noteClaudeSessionTurnState(session.id, false);
}
