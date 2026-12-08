import type { AgentEvent, Session } from '@cindy/maker-core';
import {
  captureProductTurnFailureOwner,
  createDeferredProductTurnFailureGate,
  createProductTurnFailureFinalizer,
  type ProductTurnFailureOwner,
} from '../../../desktop/src/main/maker-ipc/productTurnFailureOwner.js';
import { rebaseRestoredWorkerTerminal, type OrcaTeamService, type WorkerTerminalTurnParams } from '../../../desktop/src/main/maker-ipc/orcaTeamService.js';
import type { OrcaSuppressedTerminal } from '../../../desktop/src/main/maker-ipc/autoResumeBookkeeping.js';
import { isKnownOrcaWorkerSession } from '../../../desktop/src/main/maker-ipc/orcaManualInterrupt.js';
import { SessionListActivityTracker } from '../../../desktop/src/main/maker-ipc/sessionTurnActivityTracker.js';

export function createHostProductTurn(deps: {
  getBoundSession: (sessionId: string) => Session | undefined;
  touchActivity?: (sessionId: string, atMs: number, skipActiveGoal: boolean) => Promise<void>;
  getOrcaTeam?(): OrcaTeamService | undefined;
  log: { warn(message: string): void };
}) {
  const workerTerminal = Symbol('worker terminal');
  type OrcaTurnOwner = ProductTurnFailureOwner & { [workerTerminal]?: {
    terminal: WorkerTerminalTurnParams;
    settled: boolean;
  } };
  const gate = createDeferredProductTurnFailureGate();
  const listActivity = new SessionListActivityTracker((sessionId, atMs) => {
    void deps.touchActivity?.(sessionId, atMs, true);
  });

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

  const settleWorker = (owner: OrcaTurnOwner) => {
    const state = owner[workerTerminal];
    if (!state || state.settled) return;
    state.settled = true;
    const team = deps.getOrcaTeam?.();
    if (!team) return;
    const terminal = state.terminal;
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
    capture(session: Session, event: AgentEvent): ProductTurnFailureOwner {
      const owner: OrcaTurnOwner = captureProductTurnFailureOwner(session, event, (event as AgentEvent & { agentMeta?: unknown }).agentMeta);
      const team = deps.getOrcaTeam?.();
      if (team && isKnownOrcaWorkerSession(session.id)) {
        const body = event.data as { result?: unknown; message?: unknown; isError?: boolean } | undefined;
        const failed = event.type === 'error' || (event.data as { is_error?: boolean })?.is_error === true;
        owner[workerTerminal] = { settled: false, terminal: {
          sessionId: session.id,
          status: failed ? 'error' : 'done',
          finalText: typeof body?.result === 'string' ? body.result : '',
          diagnostic: typeof body?.message === 'string' ? body.message : undefined,
          capture: team.captureWorkerTerminalTurn(session.id),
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
    revokeOutOfTurnTarget: (owner: ProductTurnFailureOwner): void => {
      const state = (owner as OrcaTurnOwner)[workerTerminal];
      if (!state) return;
      deps.getOrcaTeam?.()?.revokeOutOfTurnWorkerTarget(
        state.terminal.sessionId,
        state.terminal.capture,
      );
    },
    restoreOutOfTurnTarget: (owner: ProductTurnFailureOwner): void => {
      const state = (owner as OrcaTurnOwner)[workerTerminal];
      if (!state) return;
      deps.getOrcaTeam?.()?.restoreOutOfTurnWorkerTarget(state.terminal.capture);
    },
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
