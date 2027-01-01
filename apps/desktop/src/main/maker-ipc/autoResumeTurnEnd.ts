import type { AgentEvent, Session } from '@cindy/maker-core';
import { forgetSilentContinuationProjection, markSessionTurnEndedIfStarted } from '../localDb/sessionActiveTurn.js';
import type { AgentInputCoordinator } from './agent-input-coordinator.js';

type TerminalIdentity = Pick<AgentEvent, 'sessionInstanceId' | 'sessionTurnGeneration' | 'turnScope'> &
  Partial<Pick<AgentEvent, 'type' | 'data'>>;
type HeldTerminal = TerminalIdentity & { endedAt: number };
type RecoveryState = Pick<AgentInputCoordinator,
  'isExecutionPaused' | 'isAutoResumePending' | 'isAutoResumeDeferred' | 'hasQueuedInMemoryAutoResume' |
  'getProviderGroupSwitchHoldId' | 'hasActiveDispatchedTurn'>;

export function createAutoResumeTurnEnd(deps: {
  getCoordinator(): RecoveryState | null | undefined;
  hasPendingProviderGroupContinuation(sessionId: string): boolean;
  markTurnEndedAfterPersistDrain(sessionId: string, terminal: HeldTerminal): void;
  recordClosedTurnEnd(sessionId: string, ending: TerminalIdentity & { endedAt?: number; closed: true }): void;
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

  const isTerminalEvent = (terminal: TerminalIdentity) => terminal.type !== undefined && terminal.type !== 'status';
  const hasIdentity = (terminal: TerminalIdentity) =>
    terminal.sessionInstanceId !== undefined && terminal.sessionTurnGeneration !== undefined;

  function noteTurnEndHeldForAutoResume(sessionId: string, terminal: TerminalIdentity): void {
    const { sessionInstanceId, sessionTurnGeneration, turnScope, type, data } = terminal;
    const next: HeldTerminal = { sessionInstanceId, sessionTurnGeneration, turnScope, type, data, endedAt: Date.now() };
    const prev = held.get(sessionId);
    const otherTurn = prev !== undefined && hasIdentity(prev) && hasIdentity(next) &&
      (prev.sessionInstanceId !== next.sessionInstanceId || prev.sessionTurnGeneration !== next.sessionTurnGeneration);
    if (!prev || otherTurn) {
      held.set(sessionId, next);
    } else if (isTerminalEvent(prev)) {
      if (!hasIdentity(prev) && hasIdentity(next)) {
        held.set(sessionId, { ...prev, sessionInstanceId, sessionTurnGeneration, turnScope: turnScope ?? prev.turnScope });
      }
    } else if (isTerminalEvent(next)) {
      held.set(sessionId, hasIdentity(next) || !hasIdentity(prev) ? next : {
        ...next, sessionInstanceId: prev.sessionInstanceId, sessionTurnGeneration: prev.sessionTurnGeneration,
        turnScope: next.turnScope ?? prev.turnScope,
      });
    } else if (hasIdentity(next)) {
      held.set(sessionId, next);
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

  function finalizeClosedTurnEnd(
    session: Pick<Session, 'id' | 'instanceId' | 'getTurnGeneration' | 'getObservedCurrentTurnTerminal'>,
    holdForRecovery: boolean,
  ): void {
    const terminal = { sessionInstanceId: session.instanceId, sessionTurnGeneration: session.getTurnGeneration() };
    if (holdForRecovery && hasPendingInMemoryAutoResumeRecovery(session.id)) {
      noteTurnEndHeldForAutoResume(session.id, terminal);
    } else {
      const heldEnd = held.get(session.id);
      clearHeldTurnEndForAutoResume(session.id);
      if (heldEnd) {
        const identity = hasIdentity(heldEnd) ? heldEnd : { ...heldEnd, ...terminal };
        deps.recordClosedTurnEnd(session.id, isTerminalEvent(heldEnd)
          ? { ...identity, closed: true }
          : { sessionInstanceId: identity.sessionInstanceId, sessionTurnGeneration: identity.sessionTurnGeneration,
            turnScope: identity.turnScope, endedAt: heldEnd.endedAt, closed: true });
      } else if (session.getTurnGeneration() > 0 && session.getObservedCurrentTurnTerminal().kind === 'none') {
        deps.recordClosedTurnEnd(session.id, { ...terminal, closed: true });
      }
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
