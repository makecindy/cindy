import type { AgentEvent, Session } from '@cindy/maker-core';
import { forgetSilentContinuationProjection, markSessionTurnEndedIfStarted } from '../localDb/sessionActiveTurn.js';
import type { AgentInputCoordinator } from './agent-input-coordinator.js';

type TerminalIdentity = Pick<AgentEvent, 'sessionInstanceId' | 'sessionTurnGeneration' | 'turnScope'> &
  Partial<Pick<AgentEvent, 'type' | 'data'>>;
/** What is remembered for a held ending: its identity, what it was, and when it really happened. */
type HeldTerminal = TerminalIdentity & { endedAt: number };
type RecoveryState = Pick<AgentInputCoordinator,
  'isExecutionPaused' | 'isAutoResumePending' | 'isAutoResumeDeferred' | 'hasQueuedInMemoryAutoResume' |
  'getProviderGroupSwitchHoldId' | 'hasActiveDispatchedTurn'>;

export function createAutoResumeTurnEnd(deps: {
  getCoordinator(): RecoveryState | null | undefined;
  hasPendingProviderGroupContinuation(sessionId: string): boolean;
  markTurnEndedAfterPersistDrain(sessionId: string, terminal: HeldTerminal): void;
}) {
  const held = new Map<string, HeldTerminal>();

  function hasPendingInMemoryAutoResumeRecovery(sessionId: string): boolean {
    const coordinator = deps.getCoordinator();
    if (!coordinator || coordinator.isExecutionPaused(sessionId)) return false;
    return (
      coordinator.isAutoResumePending(sessionId) ||
      coordinator.isAutoResumeDeferred(sessionId) ||
      coordinator.hasQueuedInMemoryAutoResume(sessionId) ||
      coordinator.getProviderGroupSwitchHoldId(sessionId) !== null ||
      deps.hasPendingProviderGroupContinuation(sessionId)
    );
  }

  function noteTurnEndHeldForAutoResume(sessionId: string, terminal: TerminalIdentity): void {
    const { sessionInstanceId, sessionTurnGeneration, turnScope, type, data } = terminal;
    if ((sessionInstanceId !== undefined && sessionTurnGeneration !== undefined) || !held.has(sessionId)) {
      held.set(sessionId, { sessionInstanceId, sessionTurnGeneration, turnScope, type, data, endedAt: Date.now() });
    }
  }

  function clearHeldTurnEndForAutoResume(sessionId: string): void {
    held.delete(sessionId);
  }

  function reconcileHeldTurnEndForAutoResume(sessionId: string): void {
    const terminal = held.get(sessionId);
    if (!terminal || deps.getCoordinator()?.hasActiveDispatchedTurn(sessionId) ||
      hasPendingInMemoryAutoResumeRecovery(sessionId)) return;
    held.delete(sessionId);
    deps.markTurnEndedAfterPersistDrain(sessionId, terminal);
  }

  function finalizeClosedTurnEnd(session: Pick<Session, 'id' | 'instanceId' | 'getTurnGeneration'>, holdForRecovery: boolean): void {
    const terminal = { sessionInstanceId: session.instanceId, sessionTurnGeneration: session.getTurnGeneration() };
    if (holdForRecovery && hasPendingInMemoryAutoResumeRecovery(session.id)) {
      noteTurnEndHeldForAutoResume(session.id, terminal);
    } else {
      clearHeldTurnEndForAutoResume(session.id);
      markSessionTurnEndedIfStarted(session.id, terminal);
    }
    forgetSilentContinuationProjection(session.id, session.instanceId);
  }

  return {
    hasPendingInMemoryAutoResumeRecovery,
    noteTurnEndHeldForAutoResume,
    clearHeldTurnEndForAutoResume,
    reconcileHeldTurnEndForAutoResume,
    finalizeClosedTurnEnd,
    clearAll: () => held.clear(),
  };
}
