import { randomUUID } from 'node:crypto';
import { MODEL_REQUEST_CONTROL, type Maker, type SendOrigin, type SessionSendOptions } from '@cindy/maker-core';
import type { createMessage as createDbMessageType } from '../localDb/ipc/messages.js';
import { toDesktopSessionDispatchOutcome } from '../maker-host/send-outcome.js';
import { blockSharedGuestMemoryForTurn } from '../maker-host/sharedGuestMemoryGuard.js';
import { continueSharedGuestTurn } from '../maker-host/sharedGuestTurnRegistry.js';
import { peerInboxSilentStopContinuation } from '../peer-inbox/peerInboxTurn.js';
import { continuePiModelRequestControl } from './piContinuationModelRequestControl.js';
import { withImTurnPermissions } from './telegramQuestionReply.js';
import type { AgentInputCoordinator } from './agent-input-coordinator.js';
import { bindSilentStopContinuationGeneration } from './silentStopContinuationBinding.js';
import { SILENT_STOP_RESUME_PROMPT, type SilentStopAutoResumeGuard } from './silentStopAutoResume.js';
import type { SilentStopTurnLeaseGate } from './sessionTurnLease.js';
import type { SessionListActivityTracker } from './sessionTurnActivityTracker.js';
import type { ProductTurnWallClockTracker } from './turnWallClock.js';
import type { SilentStopFailureCause } from './silentStopFailure.js';

type SilentStopSession = NonNullable<ReturnType<Maker['getSession']>>;

export interface SilentStopTurnEndPorts {
  sleepInterrupted?: boolean;
  silentStopTurnLeaseGate: Pick<SilentStopTurnLeaseGate, 'claim'>;
  agentInputCoordinatorHolder: Pick<
    AgentInputCoordinator,
    'hasPendingQueuedWork' | 'noteHostTurnContinuation' | 'noteHostTurnContinuationFailed'
  > | null | undefined;
  silentStopAutoResumeGuard: Pick<SilentStopAutoResumeGuard, 'onSilentStop' | 'noteResumeSendFailed' | 'isBreakerWarned'>;
  sessionListActivityTracker: Pick<SessionListActivityTracker, 'captureContinuation'>;
  productTurnWallClockTracker: Pick<ProductTurnWallClockTracker, 'preserveForContinuation'>;
  advanceRuntimeRecoveryNotice(session: SilentStopSession): void;
  createDbMessage: typeof createDbMessageType;
  settleSilentStopDone(
    sessionId: string,
    outcome: 'skip' | 'exhausted',
    turnLeaseId: string,
    session: SilentStopSession,
    generation: number,
  ): Promise<void>;
  surfaceSilentStopExhaustedBanner(sessionId: string, cause: SilentStopFailureCause): Promise<void>;
  log: {
    debug(message: string, meta?: Record<string, unknown>): void;
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export async function handleSilentStopTurnEndWithPorts(
  session: SilentStopSession,
  doneAt: number,
  turnLeaseId: string,
  turnOrigin: SendOrigin | undefined,
  {
    silentStopTurnLeaseGate, agentInputCoordinatorHolder, silentStopAutoResumeGuard, sessionListActivityTracker,
    productTurnWallClockTracker, advanceRuntimeRecoveryNotice, createDbMessage, settleSilentStopDone,
    surfaceSilentStopExhaustedBanner, sleepInterrupted, log,
  }: SilentStopTurnEndPorts,
  startContinuationMarker?: (generation: number, signal?: AbortSignal) => Promise<(() => void) | undefined>,
): Promise<void> {
  const generation = session.getTurnGeneration();
  if (!silentStopTurnLeaseGate.claim(session.id, turnLeaseId)) {
    log.debug('ignored superseded silent-stop decision timer', {
      sessionId: session.id,
      turnLeaseId,
    });
    return;
  }
  if (agentInputCoordinatorHolder?.hasPendingQueuedWork(session.id)) {
    log.debug('silent-stop auto-resume skipped — coordinator has queued work', {
      sessionId: session.id,
    });
    await settleSilentStopDone(session.id, 'skip', turnLeaseId, session, generation);
    return;
  }
  const breakerAlreadyWarned = silentStopAutoResumeGuard.isBreakerWarned(session.id);
  const decision = silentStopAutoResumeGuard.onSilentStop(session.id, doneAt, ...(sleepInterrupted ? [true] as const : []));
  if (decision.action === 'resume') {
    const discardEndedActivity = sessionListActivityTracker.captureContinuation(session.id);
    const binding = bindSilentStopContinuationGeneration(session.id, {
      noteHostTurnContinuation: (bindingSessionId, generation) =>
        agentInputCoordinatorHolder?.noteHostTurnContinuation(bindingSessionId, generation),
      noteHostTurnContinuationFailed: (bindingSessionId, adoptedGeneration) =>
        agentInputCoordinatorHolder?.noteHostTurnContinuationFailed(
          bindingSessionId,
          adoptedGeneration,
        ),
    });
    let undoMarker: (() => void) | undefined;
    let reservedGeneration: number | undefined;
    const guestTurn = continueSharedGuestTurn(session, generation);
    const modelControl = continuePiModelRequestControl(session, generation);
    try {
      productTurnWallClockTracker.preserveForContinuation(session.id);
      const clientId = randomUUID();
      const peerTurn = peerInboxSilentStopContinuation(session, generation);
      const send = async (permissions: Partial<SessionSendOptions>) => {
        const result = await session.sendHostTurnContinuation(
          { type: 'user', content: SILENT_STOP_RESUME_PROMPT },
          {
            ...permissions,
            ...(modelControl ? { [MODEL_REQUEST_CONTROL]: modelControl.control } : {}),
            origin: turnOrigin,
            onDispatching: () => advanceRuntimeRecoveryNotice(session),
            ...(guestTurn && {
              afterTurnReserved: async () => {
                guestTurn();
                blockSharedGuestMemoryForTurn(session);
                await permissions.afterTurnReserved?.();
              },
            }),
            onTurnReserved: (reserved: number) => {
              binding.sendOpts.onTurnReserved(reserved);
              peerTurn?.adopt(reserved);
              modelControl?.adopt(reserved);
              if (startContinuationMarker) reservedGeneration = reserved;
            },
            onAccepted: async (signal) => {
              await createDbMessage(session.id, {
                clientId,
                role: 'user',
                content: SILENT_STOP_RESUME_PROMPT,
                agentMeta: {
                  delivery: 'turn',
                  autoResume: true,
                  ...(turnOrigin?.kind === 'scheduler' && turnOrigin.scheduleId
                    ? {
                        origin: {
                          kind: 'scheduler' as const,
                          scheduleId: turnOrigin.scheduleId,
                          ...(turnOrigin.scheduleName
                            ? { scheduleName: turnOrigin.scheduleName }
                            : {}),
                          ...(turnOrigin.runId ? { runId: turnOrigin.runId } : {}),
                        },
                      }
                    : {}),
                },
              });
              if (reservedGeneration !== undefined && !signal?.aborted) {
                undoMarker = await startContinuationMarker?.(reservedGeneration, signal);
              }
            },
          },
        );
        const outcome = toDesktopSessionDispatchOutcome(result, {
          source: 'silent-stop-auto-resume',
          context: `maker-ipc.silent-stop.auto-resume sessionId=${session.id}`,
        });
        return { ...result, outcome };
      };
      const { outcome } = peerTurn
        ? await withImTurnPermissions({ session, policy: peerTurn.policy }, send)
        : await send({});
      if (!outcome.dispatched) {
        silentStopAutoResumeGuard.noteResumeSendFailed(session.id);
        binding.rollbackBinding();
        modelControl?.rollback();
        undoMarker?.();
        log.warn('silent-stop auto-resume send not accepted', {
          sessionId: session.id,
          reason: outcome.reason,
        });
        await surfaceSilentStopExhaustedBanner(session.id, 'dispatch-not-accepted');
        await settleSilentStopDone(session.id, 'exhausted', turnLeaseId, session, generation);
      } else {
        discardEndedActivity();
        log.info('silent-stop auto-resume dispatched', { sessionId: session.id });
      }
    } catch (err) {
      silentStopAutoResumeGuard.noteResumeSendFailed(session.id);
      binding.rollbackBinding();
      modelControl?.rollback();
      undoMarker?.();
      log.warn('silent-stop auto-resume send failed', {
        sessionId: session.id,
        error: err instanceof Error ? err.message : String(err),
      });
      await surfaceSilentStopExhaustedBanner(session.id, 'dispatch-error');
      await settleSilentStopDone(session.id, 'exhausted', turnLeaseId, session, generation);
    }
    return;
  }
  if (decision.action === 'exhausted') {
    if (decision.cause !== 'session-breaker' || !breakerAlreadyWarned) {
      await surfaceSilentStopExhaustedBanner(session.id, decision.cause);
    } else {
      log.debug('silent-stop breaker already surfaced — suppressing repeat banner', {
        sessionId: session.id,
        cause: decision.cause,
      });
    }
    await settleSilentStopDone(session.id, 'exhausted', turnLeaseId, session, generation);
  }
  if (decision.action === 'skip') {
    await settleSilentStopDone(session.id, 'skip', turnLeaseId, session, generation);
  }
}
