import { claimContextRecoveryTerminal, deferContextRecoveryTerminal, settleContextRecoveryTerminal, type ContextRecoveryTerminalPorts } from './contextRecoveryTerminal.js';
import { botLearningTracker } from './botLearningTracker.js';
import { learningTurnIdentity } from './botLearningFeedback.js';
import { settleBotGroupLaneTerminal, type BotGroupChatService, type BotGroupLaneTerminal } from './botGroupChatService.js';
import type { AgentEvent, Session } from '@cindy/maker-core';

import {
  maybeGenerateSessionTaskSummary,
  refreshSessionListPreview,
} from '../sessionTaskSummary.js';

import { PROVIDER_SAFETY_REFUSAL_REASON } from '@cindy/maker-shared/error-redaction';
import { createLogger } from '../logger.js';
import {
  consumeLastAssistantPersistId,
  consumeLastTopLevelAssistantPersistId,
  drainPersistQueue,
  flushAssistantBlock,
  flushOrphanToolResults,
  isSuccessfulCodexDoneEventData,
  markAssistantTurnCompleted,
  markAssistantTurnFailed,
  markSilentHandoffCompleted,
  markTurnTriggersSilenced,
  clearCodexPlanRowsForSession,
  persistAcpPlanTerminal,
  persistCodexPlanOnDone,
  persistCodexPlanOnTerminalError,
  preserveTurnPersistStateForBackground,
  onTurnErrorEvent,
  releaseReservedTurnErrorPersistId,
  reserveTurnErrorPersistId,
  resetTurnPersistState,
  saveTurnStartedAtForDeferred,
} from '../messagePersistBroadcaster.desktop.js';
import { AgentInputCoordinator } from './agent-input-coordinator.desktop.js';
import { MAKER_PUSH } from './channels.js';
import { type OrcaTeamService } from './orcaTeamService.js';
import {
  createContextOverflowRollover,
  isContextOverflowErrorData,
  isOversizedHistoryErrorData,
  isUnsupportedRequestOptionErrorData,
} from './contextOverflowRollover.js';
import {
  isInterruptedTurnDone,
  isTerminalTurnErrorEvent,
  resolveProductTerminalOutcome,
  resolveWorkerTerminalOutcome,
  type SessionListActivityTracker,
} from './sessionTurnActivityTracker.js';
import {
  botGroupRuntimeFailureCode,
  buildBotGroupLocalFailureDiagnostic,
  isReadOnlyEngineUnsupportedError,
} from './botGroupRuntimeFailure.js';
import { ProductTurnUsageTargetTracker } from './turnWallClock.js';
import { createWorkerTurnStartSequencer } from './workerTurnStartSequencer.js';
import {
  AutoResumeBookkeeping,
  shouldSkipOrcaWorkerTerminal,
  type OrcaSuppressedTerminal,
} from './autoResumeBookkeeping.js';
import { isSuccessfulAssistantReplyDoneData } from '../cindy-brain/assistantReplyHook.js';
import { hasEnabledGhostAssistantHook, runGhostAssistantReplyHook } from '../cindy-brain/index.js';
import { withGhostAssistantHookModel } from '../cindy-brain/subscriptionGateway.js';
import type { QuietArchiveAttempt } from '../scheduler-host/quietRunArchiveCore.js';
import type { PreparedSessionEvent } from './sessionEventPreparation.js';
import type { SessionDeliveryResult } from './sessionEventDelivery.js';
import { isSessionErrorSuppressed } from './sessionErrorSuppression.js';
import {
  isEventMarkedSilentCompletion,
  type QuietTurnArchivePolicy,
  type TurnNotificationRegistry,
} from './turnNotificationState.js';
import {
  captureProductTurnFailureOwner,
  type ProductTurnFailureOwner,
} from './productTurnFailureOwner.js';
import { classifyChildTaskTerminalEventFailure } from './childTaskFailureReceiptCore.js';
export interface FinishSessionTerminalEventDeps {
  readonly silentStopAutoResumeGuard: { noteProgress(sessionId: string): void };
  readonly saveRemoteNativeHistory?: (sessionId: string, data: unknown, anchor: string, persisted: Promise<unknown>) => void;
  readonly sessionListActivityTracker: SessionListActivityTracker;
  readonly onTeammateTaskRefused?: (owner: ProductTurnFailureOwner) => Promise<void>;
  readonly onPluginTaskTerminal?: (sessionId: string, execution: { instanceId: string; generation: number }, outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted', outputMessageId?: string, inputClientIds?: string[]) => void;
  readonly onSuccessfulProductTurn?: (
    sessionId: string,
    owner?: ProductTurnFailureOwner,
  ) => Promise<void>;
  readonly onUnsuccessfulProductTurn?: (
    sessionId: string,
    owner?: ProductTurnFailureOwner,
  ) => Promise<void>;
  readonly deferUnsuccessfulProductTurn?: (owner: ProductTurnFailureOwner) => void;
  readonly botGroupChatServiceHolder?: Pick<BotGroupChatService, 'settleLaneTurn'> | null;
  readonly pendingFailedTurnAssistantPersistId: Map<string, string>;
  readonly autoResumeBookkeeping: Pick<
    AutoResumeBookkeeping,
    | 'noteFailedTurnCompletionTail'
    | 'stashSuppressedError'
    | 'stashOrcaSuppressedTerminal'
    | 'stashBotGroupSuppressedTerminal'
    | 'discardReplacementProvenByProviderEvent'
    | 'consumeFailedTurnCompletionTail'
    | 'hasSuppressedError'
  >;
  readonly stashProviderGroupHeldError?: (
    sessionId: string,
    holdId: number,
    data: unknown,
    agentMeta: unknown,
  ) => boolean;
  readonly stashProviderGroupHeldWorkerTerminal?: (
    sessionId: string,
    holdId: number,
    terminal: OrcaSuppressedTerminal,
    groupTerminal?: BotGroupLaneTerminal | null,
  ) => void;
  readonly productTurnUsageTargetTracker: Pick<
    ProductTurnUsageTargetTracker,
    'remember' | 'finish'
  >;
  readonly agentInputCoordinatorHolder: (Pick<
    AgentInputCoordinator,
    | 'getQueueControlSnapshot'
    | 'getAutoResumeAttemptToken'
    | 'getAutoResumeDeferredOwner'
    | 'isAutoResumePending'
    | 'isAutoResumeDeferred'
    | 'getActiveInputClientId'
    | 'getProviderGroupSwitchHoldId'
  > & Partial<Pick<AgentInputCoordinator, 'isExecutionPaused'>>) | null;
  readonly contextOverflowRolloverHolder: Pick<
    ReturnType<typeof createContextOverflowRollover>,
    'claim' | 'tryRecover'
  > | null;
  readonly overflowSuppressedBroadcasts: Map<
    string,
    { sessionId: string; event: AgentEvent; persistId?: string; resolvedContent?: unknown; toolResultIsError?: boolean }
  >;
  readonly broadcastToAllWindows: (channel: string, payload: unknown) => void;
  readonly handleAgentIslandEventAfterBroadcast: (
    session: {
      id: string;
      agentKind?: unknown;
      workDir?: unknown;
      workspaceKind?: unknown;
      remoteHostId?: unknown;
    },
    event: AgentEvent,
  ) => void;
  readonly log: Pick<ReturnType<typeof createLogger>, 'warn'>;
  readonly markTurnEndedAfterPersistDrain: (sessionId: string, event: AgentEvent) => void;
  readonly hasPendingInMemoryAutoResumeRecovery?: (sessionId: string) => boolean;
  readonly noteTurnEndHeldForAutoResume?: (sessionId: string, event: AgentEvent) => void;
  readonly clearHeldTurnEndForAutoResume?: (sessionId: string) => void;
  readonly turnModelPromiseBySession: Map<string, Promise<string>>;
  readonly workerTurnStartSequencer: Pick<
    ReturnType<typeof createWorkerTurnStartSequencer>,
    'waitForStart'
  >;
  readonly turnNotificationRegistry?: (Pick<TurnNotificationRegistry, 'isSilenced' | 'settleTurn'>
    & Partial<Pick<TurnNotificationRegistry, 'getActiveRecord'>>) | null;
  readonly onQuietSilentTurnArchive?: (
    sessionId: string,
    policy: QuietTurnArchivePolicy,
    turnToken: string,
    excludeRunId?: string,
    attempt?: QuietArchiveAttempt,
  ) => void;
  readonly onPresetSilentTurnNotified?: (sessionId: string) => void;
  readonly onSilentTurnSettled?: (sessionId: string, turnToken: string) => void;
  readonly orcaTeamServiceForEvents: Pick<OrcaTeamService, 'handleWorkerTerminalTurn' | 'noteWorkerProductTerminal'> | null;
}

export function finishSessionTerminalEvent(
  deps: FinishSessionTerminalEventDeps,
  session: Session,
  prepared: PreparedSessionEvent,
  delivery: SessionDeliveryResult,
) {
  const {
    event,
    attributedEvent,
    broadcastEvent,
    eventAgentMeta,
    isContinuationBoundary,
    isPlannedUpgradeClose,
    isRemoteAuthRetry,
    isGatewayProxyTokenRecovery,
    groupLaneInputClientId,
    groupLaneInputClientIds,
    stoppedTurnSettled,
  } = prepared;
  const { persistId, workerTerminalCapture, providerGroupHoldId } = delivery;
  const childTaskFailureKind =
    (event.type === 'done' || isTerminalTurnErrorEvent(event)) &&
    event.turnScope !== 'background' &&
    !eventAgentMeta?.parentUuid
      ? classifyChildTaskTerminalEventFailure(event)
      : null;
  const terminalOwner =
    event.type === 'done' || isTerminalTurnErrorEvent(event)
      ? captureProductTurnFailureOwner(
          session,
          event,
          eventAgentMeta,
          prepared.pluginTargetInputIds,
          childTaskFailureKind ? { kind: childTaskFailureKind } : undefined,
        )
      : undefined;
  let turnAssistantPersistId: string | undefined;
  let turnBoundaryAssistantPersistId: string | undefined;
  let isPairedFailedTurnDone = false;
  if (event.type === 'done' || isTerminalTurnErrorEvent(event)) {
    flushAssistantBlock(session.id, eventAgentMeta);
    turnAssistantPersistId = consumeLastAssistantPersistId(session.id);
    turnBoundaryAssistantPersistId = consumeLastTopLevelAssistantPersistId(session.id);
    if (isTerminalTurnErrorEvent(event) && event.type !== 'done') {
      if (turnAssistantPersistId) {
        deps.pendingFailedTurnAssistantPersistId.set(session.id, turnAssistantPersistId);
      }
      if (!isContinuationBoundary && typeof event.sessionTurnGeneration === 'number') {
        deps.autoResumeBookkeeping.noteFailedTurnCompletionTail(
          session.id,
          event.sessionTurnGeneration,
        );
      }
    } else {
      const pendingFailedPersistId = deps.pendingFailedTurnAssistantPersistId.get(session.id);
      if (!turnAssistantPersistId && pendingFailedPersistId) {
        turnAssistantPersistId = pendingFailedPersistId;
        isPairedFailedTurnDone = true;
      }
      deps.pendingFailedTurnAssistantPersistId.delete(session.id);
    }
    if (event.type === 'done' && event.source === 'claude-code') {
      if (isContinuationBoundary) {
        deps.productTurnUsageTargetTracker.remember(session.id, turnAssistantPersistId);
      } else {
        turnAssistantPersistId = deps.productTurnUsageTargetTracker.finish(
          session.id,
          turnAssistantPersistId,
        );
      }
    }
    flushOrphanToolResults(session.id, eventAgentMeta);
    if (turnBoundaryAssistantPersistId) {
      const isSuccessfulDone =
        event.type === 'done' &&
        isSuccessfulAssistantReplyDoneData(event.data) &&
        (event.source !== 'codex' || isSuccessfulCodexDoneEventData(event.data));
      if (!isSuccessfulDone) {
        void markAssistantTurnFailed(session.id, turnBoundaryAssistantPersistId);
      } else if (!isPairedFailedTurnDone) {
        const nativeForkAnchor = eventAgentMeta?.nativeForkAnchor;
        void markAssistantTurnCompleted(
          session.id,
          turnBoundaryAssistantPersistId,
          nativeForkAnchor ? { nativeForkAnchor } : undefined,
          ...(prepared.botTaskResultInputIds?.length ? [prepared.botTaskResultInputIds] : []),
        );
      }
    }
    if (!isContinuationBoundary) {
      botLearningTracker.seal(session.id, learningTurnIdentity(session, event.sessionTurnGeneration), turnBoundaryAssistantPersistId);
    }
    const workerTerminalDoneData = event.data as {
      result?: unknown;
      message?: unknown;
      sdkError?: unknown;
      reason?: unknown;
      status?: unknown;
      replyDelivered?: unknown;
      error?: { message?: unknown };
    } | null;
    const productTerminalOutcome = resolveProductTerminalOutcome(event);
    const workerTerminalOutcome = resolveWorkerTerminalOutcome(event, productTerminalOutcome);
    const workerTerminalStatus = workerTerminalOutcome.status;
    const workerTerminalFinalText = workerTerminalOutcome.finalText;
    const workerTerminalDiagnostic = workerTerminalOutcome.diagnostic;
    const groupTurnInterrupted = !isTerminalTurnErrorEvent(event) && isInterruptedTurnDone(event);
    const groupReplyDelivered = workerTerminalDoneData?.status === 'cancelled' && workerTerminalDoneData.replyDelivered === true;
    const groupOutcome = groupTurnInterrupted || groupReplyDelivered ? 'done' : workerTerminalStatus;
    const groupTerminal: BotGroupLaneTerminal | null = deps.botGroupChatServiceHolder && !stoppedTurnSettled ? {
      sessionId: session.id,
      activeInputClientId: groupLaneInputClientId,
      activeInputClientIds: groupLaneInputClientIds,
      pendingSteerAcceptance: prepared.pendingSteerAcceptance,
      outcome: groupOutcome,
      ...(groupTurnInterrupted
        ? { resultText: '', interrupted: true }
        : { resultText: workerTerminalFinalText, resultMessageClientId: turnAssistantPersistId }),
      ...(groupOutcome === 'error' ? {
        failureCode: botGroupRuntimeFailureCode(event.data),
        failureDiagnostic: buildBotGroupLocalFailureDiagnostic(event.data, 'runtime', session.id),
        readOnlyEngineUnsupported: isReadOnlyEngineUnsupportedError(event.data),
      } : {}),
    } : null;
    const autoResumeSuppressesPersist = isSessionErrorSuppressed(
      deps.agentInputCoordinatorHolder,
      session.id,
      event,
    );
    let deferredOrcaWorkerTerminal = false;
    let providerGroupHeldWorkerTerminal = false;
    const providerGroupDoneHoldId =
      event.type === 'done'
        ? (deps.agentInputCoordinatorHolder?.getProviderGroupSwitchHoldId?.(session.id) ?? null)
        : null;
    const contextRecoveryPorts: ContextRecoveryTerminalPorts = {
      getRollover: () => deps.contextOverflowRolloverHolder,
      getSuppressedBroadcasts: () => deps.overflowSuppressedBroadcasts,
      isTerminalTurnErrorEvent: event => isTerminalTurnErrorEvent(event),
      isContextOverflowErrorData: data => isContextOverflowErrorData(data),
      isOversizedHistoryErrorData: data => isOversizedHistoryErrorData(data),
      isUnsupportedRequestOptionErrorData: data => isUnsupportedRequestOptionErrorData(data),
      reserveTurnErrorPersistId: (...args) => reserveTurnErrorPersistId(...args),
      releaseReservedTurnErrorPersistId: (...args) => releaseReservedTurnErrorPersistId(...args),
      onTurnErrorEvent: (...args) => onTurnErrorEvent(...args),
      broadcastToAllWindows: (...args) => deps.broadcastToAllWindows(...args),
      handleAgentIslandEventAfterBroadcast: (...args) => deps.handleAgentIslandEventAfterBroadcast(...args),
      eventChannel: () => MAKER_PUSH.EVENT,
      log: { warn: (...args) => deps.log.warn(...args) },
    };
    const contextRecoveryInput = {
      session, event, attributedEvent, broadcastEvent, eventAgentMeta,
      isPlannedUpgradeClose, isRemoteAuthRetry, isGatewayProxyTokenRecovery,
      autoResumeSuppressesPersist, persistId, inputClientId: prepared.activeInputId ?? undefined,
    };
    const overflowClaim = claimContextRecoveryTerminal(contextRecoveryPorts, contextRecoveryInput);
    const deferUnsuccessfulProductTurn = (): void => {
      if (terminalOwner) deps.deferUnsuccessfulProductTurn?.(terminalOwner);
    };
    const notifyUnsuccessfulProductTurn = (): void => {
      const callback = deps.onUnsuccessfulProductTurn;
      if (!callback || !terminalOwner) return;
      void callback(session.id, terminalOwner).catch(() =>
        deps.log.warn('Could not interrupt product turn follow-up'),
      );
    };
    let recoveryOwnsUnsuccessfulBoundary = deferContextRecoveryTerminal(
      contextRecoveryPorts, contextRecoveryInput, overflowClaim, deferUnsuccessfulProductTurn,
    );
    if (settleContextRecoveryTerminal(
      contextRecoveryPorts, contextRecoveryInput, overflowClaim, notifyUnsuccessfulProductTurn,
    )) {
    } else if (
      event.type === 'error' &&
      !isPlannedUpgradeClose &&
      !isRemoteAuthRetry &&
      !isGatewayProxyTokenRecovery &&
      !autoResumeSuppressesPersist
    ) {
      const stashed = deps.overflowSuppressedBroadcasts.get(session.id);
      if (stashed) {
        deps.overflowSuppressedBroadcasts.delete(session.id);
        if (stashed.event === broadcastEvent) {
          deps.broadcastToAllWindows(MAKER_PUSH.EVENT, stashed);
          deps.handleAgentIslandEventAfterBroadcast(session, stashed.event);
        }
      }
      if (
        providerGroupHoldId !== null &&
        deps.stashProviderGroupHeldError?.(session.id, providerGroupHoldId, attributedEvent.data, eventAgentMeta) === true
      ) {
        if (persistId) releaseReservedTurnErrorPersistId(session.id, persistId);
        recoveryOwnsUnsuccessfulBoundary = true;
        deferUnsuccessfulProductTurn();
        if (deps.stashProviderGroupHeldWorkerTerminal && isTerminalTurnErrorEvent(event)) {
          deps.stashProviderGroupHeldWorkerTerminal(session.id, providerGroupHoldId, {
            status: 'error',
            finalText: workerTerminalFinalText,
            diagnostic: workerTerminalDiagnostic,
            capture: workerTerminalCapture,
          }, groupTerminal);
          providerGroupHeldWorkerTerminal = true;
        }
      } else {
        onTurnErrorEvent(
          session.id,
          attributedEvent.data as {
            message?: unknown;
            reason?: unknown;
            sdkError?: unknown;
          } | null,
          eventAgentMeta,
          persistId,
        );
      }
    } else if (persistId) {
      releaseReservedTurnErrorPersistId(session.id, persistId);
    }
    if (autoResumeSuppressesPersist) {
      deps.autoResumeBookkeeping.stashSuppressedError(
        session.id,
        attributedEvent.data,
        deps.agentInputCoordinatorHolder?.getAutoResumeAttemptToken(session.id) ?? null,
        deps.agentInputCoordinatorHolder?.getAutoResumeDeferredOwner(session.id) ?? null,
      );
      if (isTerminalTurnErrorEvent(event)) {
        deferredOrcaWorkerTerminal = deps.autoResumeBookkeeping.stashOrcaSuppressedTerminal(
          session.id,
          {
            status: 'error',
            finalText: workerTerminalFinalText,
            diagnostic: workerTerminalDiagnostic,
            capture: workerTerminalCapture,
          },
        );
        if (groupLaneInputClientId || groupLaneInputClientIds?.length) {
          deps.autoResumeBookkeeping.stashBotGroupSuppressedTerminal(session.id, {
            sessionId: session.id, activeInputClientId: groupLaneInputClientId,
            activeInputClientIds: groupLaneInputClientIds,
            pendingSteerAcceptance: prepared.pendingSteerAcceptance,
            outcome: 'error', resultText: '', failureCode: botGroupRuntimeFailureCode(event.data),
            failureDiagnostic: buildBotGroupLocalFailureDiagnostic(event.data, 'runtime', session.id),
            readOnlyEngineUnsupported: isReadOnlyEngineUnsupportedError(event.data),
          });
        }
      }
    } else if (event.type === 'error' && isTerminalTurnErrorEvent(event)) {
      deps.autoResumeBookkeeping.discardReplacementProvenByProviderEvent(session.id);
    }
    if (
      event.type === 'error' &&
      (isRemoteAuthRetry ||
        isGatewayProxyTokenRecovery ||
        autoResumeSuppressesPersist ||
        providerGroupHoldId !== null)
    ) {
      saveTurnStartedAtForDeferred(session.id);
    }
    if (
      !isContinuationBoundary &&
      event.source === 'codex' &&
      event.type !== 'done' &&
      isTerminalTurnErrorEvent(event)
    ) {
      const errorTurnId =
        typeof (event.data as { raw?: { id?: unknown } } | null | undefined)?.raw?.id === 'string'
          ? ((event.data as { raw?: { id?: unknown } }).raw!.id as string)
          : null;
      persistCodexPlanOnTerminalError(session.id, errorTurnId);
    }
    if (!isContinuationBoundary && session.agentKind === 'acp') {
      persistAcpPlanTerminal(session.id, event);
    }
    if (!isContinuationBoundary && event.source === 'codex' && event.type === 'done') {
      persistCodexPlanOnDone(
        session.id,
        event.data as
          { plan?: unknown; raw?: { id?: unknown; status?: unknown } } | null | undefined,
      );
    }
    if (!isContinuationBoundary) {
      const isSilentStopDone =
        event.type === 'done' && (event.data as { silentStop?: boolean } | null)?.silentStop === true;
      const isSuccessfulDone =
        event.type === 'done' &&
        !isPairedFailedTurnDone &&
        !isTerminalTurnErrorEvent(event) &&
        isSuccessfulAssistantReplyDoneData(event.data) &&
        (event.source !== 'codex' || isSuccessfulCodexDoneEventData(event.data));
      const holdTurnEndForAutoResume =
        event.turnScope !== 'background' &&
        (deps.hasPendingInMemoryAutoResumeRecovery
          ? deps.hasPendingInMemoryAutoResumeRecovery(session.id)
          : deps.agentInputCoordinatorHolder?.isExecutionPaused?.(session.id) !== true &&
            (autoResumeSuppressesPersist ||
              deps.agentInputCoordinatorHolder?.isAutoResumePending(session.id) === true ||
              deps.agentInputCoordinatorHolder?.isAutoResumeDeferred(session.id) === true));
      if (holdTurnEndForAutoResume) {
        deps.noteTurnEndHeldForAutoResume?.(session.id, event);
      } else {
        deps.clearHeldTurnEndForAutoResume?.(session.id);
        if (isSuccessfulDone && !isSilentStopDone && !stoppedTurnSettled &&
          !recoveryOwnsUnsuccessfulBoundary && !autoResumeSuppressesPersist &&
          productTerminalOutcome.status === 'done' &&
          eventAgentMeta?.silentCompletion === true && !eventAgentMeta.quietArchivePending) {
          const completedAt = Date.now();
          prepared.pendingSilentHandoff?.(clientId => markSilentHandoffCompleted(session.id, clientId, completedAt));
          for (const input of prepared.terminalDeliveredTurn?.inputs ?? []) {
            if (input.sourceKind === 'session') {
              markSilentHandoffCompleted(session.id, input.clientId, completedAt);
            }
          }
        }
        deps.markTurnEndedAfterPersistDrain(session.id, event);
      }
      if (event.type === 'done' && event.source === 'pi' && turnBoundaryAssistantPersistId) {
        deps.saveRemoteNativeHistory?.(session.id, event.data, turnBoundaryAssistantPersistId, drainPersistQueue());
      }
      if (event.turnScope !== 'background') {
        const holdForResume =
          autoResumeSuppressesPersist ||
          recoveryOwnsUnsuccessfulBoundary ||
          deps.agentInputCoordinatorHolder?.isAutoResumePending(session.id) ||
          deps.agentInputCoordinatorHolder?.isAutoResumeDeferred(session.id) ||
          isSilentStopDone;
        if (event.turnOrigin?.kind !== 'goal') {
          const turnSilenced =
            isSuccessfulDone &&
            (isEventMarkedSilentCompletion(attributedEvent) ||
              deps.turnNotificationRegistry?.isSilenced(session.id, attributedEvent) === true);
          if (turnSilenced) {
            deps.sessionListActivityTracker.deleteSession(session.id);
          } else {
            deps.sessionListActivityTracker.end(session.id, {
              identity: event.sessionTurnGeneration === undefined ? undefined
                : `${event.sessionInstanceId ?? session.instanceId}:${event.sessionTurnGeneration}`,
              hold: holdForResume,
            });
          }
        }
        if (!holdForResume && deps.turnNotificationRegistry) {
          const silencedOnPurpose =
            deps.turnNotificationRegistry.getActiveRecord?.(session.id)?.explicitOverride === 'silent';
          const settled = deps.turnNotificationRegistry.settleTurn(
            session.id,
            isSuccessfulDone ? 'done' : 'error',
            event.sessionTurnGeneration,
          );
          if (settled.silenced && silencedOnPurpose) {
            const triggerIds = [groupLaneInputClientId, ...(groupLaneInputClientIds ?? [])]
              .filter((id): id is string => Boolean(id));
            if (triggerIds.length) void markTurnTriggersSilenced(session.id, triggerIds);
          }
          if (settled.silenced && settled.quietArchive && settled.turnToken && deps.onQuietSilentTurnArchive) {
            const excludeRunId = event.turnOrigin?.kind === 'scheduler' ? event.turnOrigin.runId : undefined;
            deps.onQuietSilentTurnArchive(
              session.id, settled.quietArchive, settled.turnToken, excludeRunId, settled.quietArchiveAttempt,
            );
          } else {
            settled.quietArchiveAttempt?.finish();
            if (!settled.silenced && settled.presetSilent) {
              deps.onPresetSilentTurnNotified?.(session.id);
            }
            if (settled.turnToken) {
              deps.onSilentTurnSettled?.(session.id, settled.turnToken);
            }
          }
        }
      }
      if (session.agentKind !== 'acp') clearCodexPlanRowsForSession(session.id);
    }
    preserveTurnPersistStateForBackground(session.id);
    resetTurnPersistState(session.id);
    if (event.type === 'done' && !isContinuationBoundary) {
      void (async () => {
        await drainPersistQueue();
        await refreshSessionListPreview(session.id);
        await maybeGenerateSessionTaskSummary(session.id, { force: true });
      })();
    }
    if (
      event.type === 'done' &&
      !isContinuationBoundary &&
      !isPairedFailedTurnDone &&
      !isTerminalTurnErrorEvent(event) &&
      isSuccessfulAssistantReplyDoneData(event.data) &&
      turnAssistantPersistId
    ) {
      const doneResult = (event.data as { result?: unknown } | null)?.result;
      const replyText = typeof doneResult === 'string' ? doneResult : '';
      if (replyText.length > 0 && hasEnabledGhostAssistantHook()) {
        const turnModel =
          deps.turnModelPromiseBySession.get(session.id) ??
          Promise.resolve(session.model || 'unknown');
        const assistantPersistId = turnAssistantPersistId;
        withGhostAssistantHookModel(turnModel, () => {
          runGhostAssistantReplyHook(session.id, assistantPersistId, replyText);
        });
      }
    }
    const isFailedTurnCompletionTail =
      event.type === 'done' &&
      !isContinuationBoundary &&
      deps.autoResumeBookkeeping.consumeFailedTurnCompletionTail(
        session.id,
        event.sessionTurnGeneration,
      );
    const skipWorkerTerminal = shouldSkipOrcaWorkerTerminal({
      isContinuationBoundary,
      stashedThisErrorEvent: deferredOrcaWorkerTerminal,
      eventType: event.type,
      isPairedFailedTurnDone,
      isFailedTurnCompletionTail,
      hasSuppressedError: deps.autoResumeBookkeeping.hasSuppressedError(session.id),
      isAutoResumePending:
        deps.agentInputCoordinatorHolder?.isAutoResumePending(session.id) === true,
      isAutoResumeDeferred:
        deps.agentInputCoordinatorHolder?.isAutoResumeDeferred(session.id) === true,
    });
    if (!skipWorkerTerminal && providerGroupDoneHoldId !== null && deps.stashProviderGroupHeldWorkerTerminal) {
      const observed = session.getObservedCurrentTurnTerminal();
      const detail = observed.kind === 'error' && observed.generation === terminalOwner?.generation
        ? observed : {};
      if (deps.stashProviderGroupHeldError?.(session.id, providerGroupDoneHoldId, detail, eventAgentMeta) !== false) {
        deps.stashProviderGroupHeldWorkerTerminal(session.id, providerGroupDoneHoldId, {
          status: workerTerminalStatus, finalText: workerTerminalFinalText,
          diagnostic: workerTerminalDiagnostic, capture: workerTerminalCapture,
        }, groupTerminal);
        providerGroupHeldWorkerTerminal = true;
        recoveryOwnsUnsuccessfulBoundary = true;
        deferUnsuccessfulProductTurn();
      }
    }
    if (
      event.type === 'done' &&
      !isContinuationBoundary &&
      !isPairedFailedTurnDone &&
      !isFailedTurnCompletionTail &&
      !deferredOrcaWorkerTerminal &&
      !recoveryOwnsUnsuccessfulBoundary &&
      !isTerminalTurnErrorEvent(event) &&
      productTerminalOutcome.status !== 'error' &&
      isSuccessfulAssistantReplyDoneData(event.data) &&
      !deps.autoResumeBookkeeping.hasSuppressedError(session.id) &&
      !deps.agentInputCoordinatorHolder?.isAutoResumePending(session.id) &&
      !deps.agentInputCoordinatorHolder?.isAutoResumeDeferred(session.id)
    ) {
      const result = (event.data as { result?: unknown; silentStop?: boolean } | null)?.result;
      if (event.turnScope !== 'background' && typeof result === 'string' && result.trim() &&
          (event.data as { silentStop?: boolean }).silentStop !== true &&
          (event.source !== 'codex' || isSuccessfulCodexDoneEventData(event.data))) {
        deps.silentStopAutoResumeGuard.noteProgress(session.id);
      }
      const callback = deps.onSuccessfulProductTurn;
      if (callback && terminalOwner) {
        void callback(session.id, terminalOwner).catch(() =>
          deps.log.warn('Could not finish product turn follow-up'),
        );
      }
    }
    if (!skipWorkerTerminal) {
      const unsuccessfulBoundary =
        isTerminalTurnErrorEvent(event) ||
        !isSuccessfulAssistantReplyDoneData(event.data) ||
        productTerminalOutcome.status === 'error';
      if (typeof event.sessionTurnGeneration === 'number' && !recoveryOwnsUnsuccessfulBoundary && !autoResumeSuppressesPersist) {
        const nativeStatus = (event.data as { status?: unknown } | null)?.status;
        const outcome = !isTerminalTurnErrorEvent(event)
          && (nativeStatus === 'cancelled' || nativeStatus === 'interrupted')
          ? nativeStatus : unsuccessfulBoundary ? 'failed' : 'completed';
        deps.onPluginTaskTerminal?.(session.id, {
          instanceId: event.sessionInstanceId ?? session.instanceId,
          generation: event.sessionTurnGeneration,
        }, outcome, turnAssistantPersistId ?? undefined, prepared.pluginTargetInputIds.length ? prepared.pluginTargetInputIds : undefined);
      }
      if (
        unsuccessfulBoundary &&
        !recoveryOwnsUnsuccessfulBoundary &&
        !autoResumeSuppressesPersist
      ) {
        if (terminalOwner && isTerminalTurnErrorEvent(event) && event.turnScope !== 'background'
          && !eventAgentMeta?.parentUuid && workerTerminalDoneData?.reason === PROVIDER_SAFETY_REFUSAL_REASON) {
          void deps.onTeammateTaskRefused?.(terminalOwner).catch(() => deps.log.warn('Teammate refusal receipt could not be delivered'));
        }
        notifyUnsuccessfulProductTurn();
      }
      if (
        groupTerminal && deps.botGroupChatServiceHolder &&
        !providerGroupHeldWorkerTerminal
      ) {
        const groupService = deps.botGroupChatServiceHolder;
        void settleBotGroupLaneTerminal(groupService, groupTerminal, drainPersistQueue).catch((error) => {
          deps.log.warn('Bot group lane terminal settlement failed', {
            sessionId: session.id,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
      if (providerGroupHeldWorkerTerminal) {
      } else {
        deps.orcaTeamServiceForEvents?.noteWorkerProductTerminal(workerTerminalCapture);
        void (async () => {
          try {
            await deps.workerTurnStartSequencer.waitForStart(session.id);
            await deps.orcaTeamServiceForEvents?.handleWorkerTerminalTurn({
              sessionId: session.id,
              status: workerTerminalStatus,
              finalText: workerTerminalFinalText,
              diagnostic: workerTerminalDiagnostic,
              capture: workerTerminalCapture,
            });
          } catch {
          }
        })();
      }
    }
  }
  return { turnAssistantPersistId };
}
