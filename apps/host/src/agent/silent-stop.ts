import type { AgentEvent, Session } from '@cindy/maker-core';
import { SilentStopTurnLeaseGate } from '../../../desktop/src/main/maker-ipc/sessionTurnLease.ts';
import { handleSilentStopTurnEndWithPorts, type SilentStopTurnEndPorts } from '../../../desktop/src/main/maker-ipc/silentStopTurnEnd.ts';
import {
  settleSilentStopDoneWithPorts,
  type SilentStopSettlePorts,
  type SilentStopSettleReason,
} from '../../../desktop/src/main/maker-ipc/silentStopSettle.ts';
import { surfaceSilentStopFailureWithPorts } from '../../../desktop/src/main/maker-ipc/silentStopFailure.ts';
import { SILENT_STOP_DECISION_DELAY_MS, type SilentStopAutoResumeGuard } from '../../../desktop/src/main/maker-ipc/silentStopAutoResume.ts';
import type { SessionListActivityTracker } from '../../../desktop/src/main/maker-ipc/sessionTurnActivityTracker.ts';
import { noteClaudeSessionTurnState } from '../../../desktop/src/main/maker-host/claude-session-background-activity.ts';
import { explicitPorts } from './explicit-ports.ts';
import type { HostUsageRecording } from './usage-recording.ts';

export interface HostSilentStopPorts<Turn> {
  coordinator: {
    hasPendingQueuedWork(sessionId: string): boolean;
    noteHostTurnContinuation(sessionId: string, vendorTurnGeneration: number): void;
    noteHostTurnContinuationFailed(sessionId: string, adoptedVendorTurnGeneration: number): void;
  };
  guard(): SilentStopAutoResumeGuard | null;
  listActivity(): Pick<SessionListActivityTracker, 'captureContinuation' | 'commit'> | null;
  isProfileHeld(): boolean;
  isStopping(): boolean;
  writeRow: SilentStopTurnEndPorts['createDbMessage'];
  publishFailure(sessionId: string, turn: Turn, data: object): void;
  isTurnCurrent(sessionId: string, turn: Turn): boolean;
  isAwaitingDecision(sessionId: string, turn: Turn): boolean;
  adoptGeneration(turn: Turn, generation: number): void;
  rollbackGeneration(turn: Turn, generation: number): void;
  finalizeChangeSet(sessionId: string, turn: Turn): void;
  endTurn(sessionId: string, turn: Turn, reason: SilentStopSettleReason, error?: string): void;
  usageTrackers(): Pick<HostUsageRecording, 'productTurnWallClockTracker' | 'productTurnUsageTargetTracker'> | null;
  log: SilentStopTurnEndPorts['log'];
}

export function createHostSilentStop<Turn>(ports: HostSilentStopPorts<Turn>) {
  const gate = new SilentStopTurnLeaseGate();

  function settlePorts(sessionId: string, turn: Turn, reason: SilentStopSettleReason): SilentStopSettlePorts {
    return explicitPorts<SilentStopSettlePorts>({
      silentStopTurnLeaseGate: gate,
      sessionTurnLeaseTracker: {
        markTurnEndedAndCheckIdle: async (_sessionId, _turnLeaseId, onSettled) => {
          try {
            return ports.isTurnCurrent(sessionId, turn);
          } finally {
            onSettled?.();
          }
        },
      },
      finalizeTurnChangeSet: async () => { ports.finalizeChangeSet(sessionId, turn); },
      sessionListActivityTracker: { commit: id => ports.listActivity()?.commit(id) },
      productTurnWallClockTracker: { clear: id => ports.usageTrackers()?.productTurnWallClockTracker.clear(id) },
      productTurnUsageTargetTracker: { clear: id => ports.usageTrackers()?.productTurnUsageTargetTracker.clear(id) },
      sessionTurnActivityTracker: { scheduleIdleAfterTerminalBroadcast: () => {} },
      noteClaudeSessionTurnState,
      agentInputCoordinatorHolder: {
        onTurnEvent: (_id, _type, error) => ports.endTurn(sessionId, turn, reason, error),
        onExternalTurnSettled: () => {},
      },
      settlePendingCredentialSwitch: () => {},
      settlePendingSessionRuntimeControlHolder: undefined,
      deferredCodexRestartHolder: undefined,
      gatewayCodexRestartHolder: undefined,
      refreshRemoteCodexMcpOnTurnSettledHolder: undefined,
      fireSilentStopSettled: () => {},
      log: ports.log,
    });
  }

  function turnEndPorts(sessionId: string, turn: Turn, guard: SilentStopAutoResumeGuard): SilentStopTurnEndPorts {
    return explicitPorts<SilentStopTurnEndPorts>({
      silentStopTurnLeaseGate: gate,
      agentInputCoordinatorHolder: {
        hasPendingQueuedWork: id => ports.isProfileHeld() || ports.isStopping() || ports.coordinator.hasPendingQueuedWork(id),
        noteHostTurnContinuation: (id, generation) => {
          ports.adoptGeneration(turn, generation);
          ports.coordinator.noteHostTurnContinuation(id, generation);
        },
        noteHostTurnContinuationFailed: (id, generation) => {
          ports.rollbackGeneration(turn, generation);
          ports.coordinator.noteHostTurnContinuationFailed(id, generation);
        },
      },
      silentStopAutoResumeGuard: guard,
      sessionListActivityTracker: {
        captureContinuation: id => ports.listActivity()?.captureContinuation(id) ?? (() => {}),
      },
      productTurnWallClockTracker: {
        preserveForContinuation: id => ports.usageTrackers()?.productTurnWallClockTracker.preserveForContinuation(id),
      },
      advanceRuntimeRecoveryNotice: () => {},
      createDbMessage: ports.writeRow,
      settleSilentStopDone: (id, reason, turnLeaseId, runtime, generation) =>
        settleSilentStopDoneWithPorts(id, reason, turnLeaseId, runtime, generation, settlePorts(sessionId, turn, reason)),
      surfaceSilentStopExhaustedBanner: (id, cause) => surfaceSilentStopFailureWithPorts(id, cause, {
        createDbMessage: ports.writeRow,
        broadcast: data => ports.publishFailure(id, turn, data),
        log: ports.log,
      }),
      log: ports.log,
    });
  }

  function failClosed(session: Session, turn: Turn, turnLeaseId: string, generation: number): void {
    if (!ports.isAwaitingDecision(session.id, turn)) return;
    gate.settle(session.id, turnLeaseId);
    const steps = [
      () => session.settleHostTurnContinuation(generation),
      () => ports.finalizeChangeSet(session.id, turn),
      () => ports.listActivity()?.commit(session.id),
      () => noteClaudeSessionTurnState(session.id, false),
      () => ports.endTurn(session.id, turn, 'send-failed'),
    ];
    for (const step of steps) {
      try {
        step();
      } catch (error) {
        ports.log.warn('silent-stop fail-closed step failed', {
          sessionId: session.id, error: error instanceof Error ? error.name : typeof error,
        });
      }
    }
  }

  return {
    schedule(session: Session, event: AgentEvent): 'scheduled' | 'duplicate' | null {
      if (event.type !== 'done' || (event.data as { silentStop?: unknown } | null | undefined)?.silentStop !== true
        || !ports.guard()) return null;
      const generation = typeof event.sessionTurnGeneration === 'number' ? event.sessionTurnGeneration : session.getTurnGeneration();
      if (!gate.schedule(session.id, event, `${session.instanceId}:${generation}`)) return 'duplicate';
      session.claimHostTurnContinuation(generation);
      return 'scheduled';
    },
    isScheduled: (event: AgentEvent) => gate.turnLeaseIdForEvent(event) !== undefined,
    decideLater(session: Session, turn: Turn, event: AgentEvent): void {
      const turnLeaseId = gate.turnLeaseIdForEvent(event);
      const guard = ports.guard();
      if (!turnLeaseId || !guard) return;
      const doneAt = Date.now();
      const turnOrigin = event.turnOrigin;
      const generation = typeof event.sessionTurnGeneration === 'number' ? event.sessionTurnGeneration : session.getTurnGeneration();
      setTimeout(() => {
        void handleSilentStopTurnEndWithPorts(session, doneAt, turnLeaseId, turnOrigin, turnEndPorts(session.id, turn, guard))
          .catch(error => {
            ports.log.warn('silent-stop decision failed', {
              sessionId: session.id, error: error instanceof Error ? error.name : typeof error,
            });
            failClosed(session, turn, turnLeaseId, generation);
          });
      }, SILENT_STOP_DECISION_DELAY_MS);
    },
    supersede: (sessionId: string) => gate.supersede(sessionId),
    released: (sessionId: string, instanceId: string) => gate.supersedeOwnedBy(sessionId, `${instanceId}:`),
  };
}
