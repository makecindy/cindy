import type { AgentEvent, Session } from '@cindy/maker-core';
import {
  captureProductTurnFailureOwner,
  createDeferredProductTurnFailureGate,
  createProductTurnFailureFinalizer,
  type ProductTurnFailureOwner,
} from '../../../desktop/src/main/maker-ipc/productTurnFailureOwner.js';
import { rebaseRestoredWorkerTerminal, type OrcaTeamService, type WorkerTerminalTurnParams } from '../../../desktop/src/main/maker-ipc/orcaTeamService.js';
import type { ActiveTurnDeliveredSnapshot } from '../../../desktop/src/main/maker-ipc/orcaTurnAttribution.js';
import type { OrcaSuppressedTerminal } from '../../../desktop/src/main/maker-ipc/autoResumeBookkeeping.js';
import { isKnownOrcaWorkerSession } from '../../../desktop/src/main/maker-ipc/orcaManualInterrupt.js';
import {
  resolveWorkerTerminalOutcome,
  SessionListActivityTracker,
} from '../../../desktop/src/main/maker-ipc/sessionTurnActivityTracker.js';

export function createHostProductTurn(deps: {
  getBoundSession: (sessionId: string) => Session | undefined;
  touchActivity?: (sessionId: string, atMs: number, skipActiveGoal: boolean) => Promise<void>;
  getOrcaTeam?(): OrcaTeamService | undefined;
  isPeerCollabEnabled?(): boolean;
  log: { warn(message: string): void };
}) {
  const workerTerminal = Symbol('worker terminal');
  type OrcaTurnOwner = ProductTurnFailureOwner & { [workerTerminal]?: {
    terminal: WorkerTerminalTurnParams;
    settled: boolean;
  } };
  const gate = createDeferredProductTurnFailureGate();
  const workerStartTails = new Map<string, Promise<void>>();
  const listActivity = new SessionListActivityTracker((sessionId, atMs) => {
    void deps.touchActivity?.(sessionId, atMs, true);
  });

  function noteWorkerTurnStarted(sessionId: string): void {
    if (deps.isPeerCollabEnabled?.() !== true || !isKnownOrcaWorkerSession(sessionId)) return;
    const team = deps.getOrcaTeam?.();
    if (!team) return;
    const prev = workerStartTails.get(sessionId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => team.handleWorkerTurnStarted(sessionId))
      .catch(() => undefined);
    workerStartTails.set(sessionId, next);
    void next.finally(() => {
      if (workerStartTails.get(sessionId) === next) {
        workerStartTails.delete(sessionId);
      }
    });
  }

  function isCurrentOwner(owner: ProductTurnFailureOwner): boolean {
    const bound = deps.getBoundSession(owner.sessionId);
    if (bound && bound !== owner.session) return false;
    if (owner.session.instanceId !== owner.instanceId) return false;
    try {
      return owner.session.getTurnGeneration() === owner.generation;
    } catch {
      return false;
    }
  }

  const settleWorker = async (owner: OrcaTurnOwner) => {
    const state = owner[workerTerminal];
    if (!state || state.settled) return;
    state.settled = true;
    const team = deps.getOrcaTeam?.();
    if (!team) return;
    const terminal = state.terminal;
    const pendingStart = workerStartTails.get(terminal.sessionId);
    if (pendingStart) {
      await pendingStart.catch(() => undefined);
    }
    team.noteWorkerProductTerminal(terminal.capture);
    return team.handleWorkerTerminalTurn({
      ...terminal,
      capture: owner.originalExecution ? rebaseRestoredWorkerTerminal(terminal.capture, owner.session) : terminal.capture,
    });
  };
  const finalize = createProductTurnFailureFinalizer({
    gate,
    isCurrentOwner,
    commitActivity: (sessionId) => listActivity.commit(sessionId),
    settlePluginTasks: () => {},
    interrupt: async (_sessionId, owner) => { if (owner) await settleWorker(owner); },
  });

  return {
    listActivity,
    noteWorkerTurnStarted,
    capture(
      session: Session,
      event: AgentEvent,
      deliveredTurn?: ActiveTurnDeliveredSnapshot | null,
    ): ProductTurnFailureOwner {
      const owner: OrcaTurnOwner = captureProductTurnFailureOwner(session, event, (event as AgentEvent & { agentMeta?: unknown }).agentMeta);
      const team = deps.getOrcaTeam?.();
      if (team && isKnownOrcaWorkerSession(session.id)) {
        const outcome = resolveWorkerTerminalOutcome(event);
        owner[workerTerminal] = { settled: false, terminal: {
          sessionId: session.id,
          status: outcome.status,
          finalText: outcome.finalText,
          diagnostic: outcome.diagnostic,
          capture: team.captureWorkerTerminalTurn(session.id, {
            ...(deliveredTurn !== undefined ? { deliveredTurn } : {}),
            vendorTurnGeneration: event.sessionTurnGeneration ?? session.getTurnGeneration?.(),
            sessionInstanceId: event.sessionInstanceId ?? session.instanceId,
          }),
        } };
      }
      return owner;
    },
    peekWorkerTerminal(owner: ProductTurnFailureOwner): OrcaSuppressedTerminal | null {
      const state = (owner as OrcaTurnOwner)[workerTerminal];
      if (!state || state.settled || state.terminal.status !== 'error') return null;
      return {
        status: 'error',
        finalText: state.terminal.finalText,
        diagnostic: state.terminal.diagnostic,
        capture: state.terminal.capture,
      };
    },
    markWorkerTerminalSettled(owner: ProductTurnFailureOwner): void {
      const state = (owner as OrcaTurnOwner)[workerTerminal];
      if (state) state.settled = true;
    },
    defer: (owner: ProductTurnFailureOwner) => gate.defer(owner),
    interrupt(sessionId: string, owner: ProductTurnFailureOwner): void {
      void finalize(sessionId, owner).catch(() => deps.log.warn('Could not interrupt product turn follow-up'));
    },
    finish(owner: ProductTurnFailureOwner): void {
      gate.clear(owner);
      void settleWorker(owner)?.catch(() => deps.log.warn('Could not settle Worker turn'));
    },
    settleDeferred(sessionId: string): void {
      gate.settle(sessionId, isCurrentOwner, (owner) => {
        void finalize(sessionId, owner).catch(() => deps.log.warn('Could not interrupt product turn follow-up'));
      });
    },
    rebind: (sessionId: string, session: Session) => gate.rebindSession(sessionId, session),
    closed(sessionId: string, session: Session): void {
      gate.clearSession(sessionId, session);
      listActivity.deleteSession(sessionId);
    },
    stopped: (sessionId: string) => gate.clearSession(sessionId),
  };
}

export type HostProductTurn = ReturnType<typeof createHostProductTurn>;
