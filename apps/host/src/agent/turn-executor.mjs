import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { checkSshDispatch, requireSshTaskDispatch } from '../ssh/task-dispatch.ts';
import { getManagedWorktreeBasePath } from '../../../desktop/src/shared/managedWorktreePaths.ts';
import { createExclusiveTurnReceipt } from './exclusive-turn-dispatch.js';
import { EventEmitter, addAbortListener } from 'node:events';
import { TurnDispatchRejectedError, TurnDispatchUnconfirmedError, TurnPermissionPolicyUnsupportedError } from '@cindy/maker-core';
import { activeOwnerScopeKey, getActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import { isProviderShareAgentDeviceId } from '../../../desktop/src/shared/providerShare.ts';
import { modelGroupCandidateAccountId } from '../../../desktop/src/shared/modelGroups.ts';
import { peekModelGroupSessionBinding } from '../../../desktop/src/main/model-groups/sessionBindings.ts';
import { clearRouteSourceFailure } from '../../../desktop/src/main/model-groups/sourceCooldown.ts';
import { peekSessionSubscriptionPoolAccountId } from '../../../desktop/src/main/subscription-accounts/session.ts';
import { readSessionBoundSubscriptionAccount } from '../../../desktop/src/main/subscription-accounts/taskAccount.ts';
import { createMakerSteerTransaction } from '../../../desktop/src/main/maker-ipc/makerSteerTransaction.ts';
import { STEER_HANDOFF_PHASE } from '../../../desktop/src/main/maker-ipc/steerDeliveryCore.ts';
import { AUTO_REVIEW_DELEGATED_CONTINUATION } from '../../../desktop/src/main/maker-ipc/autoReviewUserIntent.ts';
import { readBotDmThreadContextNote } from '../../../desktop/src/main/maker-ipc/botDmThreadContext.ts';
import { readReplyQuoteNote } from '../../../desktop/src/main/maker-ipc/chatReplyQuoteNote.ts';
import { publishUiSessionIntervention } from '../../../desktop/src/main/maker-ipc/uiContinuationSignal.ts';
import { hasPendingSharedRecoveryHandoff } from '../../../desktop/src/main/localDb/agentHandoffPendingQueries.ts';
import { readAutoReviewHistoryPage, readReplayHistoryPage, readWorkerAutoReviewHistoryPage } from '../../../desktop/src/main/localDb/agentHandoffHistory.ts';
import { createSessionOptionsReconciler } from '../../../desktop/src/main/maker-ipc/sessionOptionsReconciler.ts';
import { createMakerSendTransaction, prepareDirectoryGrantsForBootstrap, SESSION_ACTIVE_VERIFIED } from '../../../desktop/src/main/maker-ipc/makerSendTransaction.ts';
import { isUndispatchedRemoteInput } from '../../../desktop/src/main/remote-agent/controller/runClient.ts';
import { createSessionStderrOptions, isSessionRunningError } from '../../../desktop/src/main/maker-ipc/sessionRequest.ts';
import { withSharedSessionResumeRecovery } from '../../../desktop/src/main/maker-ipc/sharedSessionResumeRecovery.ts';
import { QUEUED_TURN_BATCH } from '../../../desktop/src/main/maker-ipc/queuedTurnBatch.ts';
import { withRehydrateCloseSuppressed } from '../../../desktop/src/main/maker-host/rehydrateCloseSuppression.ts';
import { createWireNoteMemory } from '../../../desktop/src/main/maker-ipc/wireNoteMemory.ts';
import { isMobileControllerInvoke, runOutsideSharedTaskInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';
import { createLogger } from '../../../desktop/src/main/logger.ts';
import { setSendToSessionLockStage, withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.ts';
import { resolveAgentSessionReadHint } from '@cindy/maker-shared/agent-input-projection';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { DEFAULT_CLASSICAL_REPLY_STYLE } from '@cindy/maker-shared/classical-reply';
import { assertPublicSessionOptions } from '../create-session-request.ts';
import { assertHostTaskExecutionSupported as assertSupported, isDeviceAgentTask, prepareHostUserMessage } from './send-preflight.ts';
import { createHostLearnInvocationCapture } from './learn-capture.ts';
import { recordRestoredSession } from './sessionRestoreClaimCore.ts';
import { createHostEventPersistence } from './event-persistence.ts';
import { createHostContextRecovery } from './context-recovery.ts';
import { createHostSilentStop } from './silent-stop.ts';
import { surfaceSilentStopFailureWithPorts } from '../../../desktop/src/main/maker-ipc/silentStopFailure.ts';
import { createHostWorkingDirectory } from './working-directory.ts';
import { clearSealedCodexPlanState, readCodexPlanState } from '../../../desktop/src/main/localDb/codexPlanState.ts';
import { buildCompletedPlanGuardNote, buildPlanReconcileNote } from '../../../desktop/src/main/maker-ipc/planReconcile.ts';
import { peekGoalInactiveNote } from '../../../desktop/src/main/goal-host/inactiveNote.ts';
import { createTurnModelAttribution } from '../../../desktop/src/main/maker-ipc/turnModelAttribution.ts';
import { patchMessageAgentMetaWithResultRow } from '../../../desktop/src/main/localDb/messageMutations.ts';
import { getDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { commitContextRebuildWithPorts } from '../../../desktop/src/main/localDb/contextRebuildPersistence.ts';
import { orcaTeamRosterNotes } from '../../../desktop/src/main/localDb/orcaTeamStore.ts';
import { latestVisiblePreview } from '../../../desktop/src/main/localDb/latestMessageText.ts';
import { sessionListPreviewPatch } from '../../../desktop/src/main/sessionTaskSummary.logic.ts';
import { sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { persistAndHydrateSessionProvider } from '../../../desktop/src/main/maker-ipc/sessionProviderBootstrap.ts';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.ts';
import { assertTaskAcceptsInput } from '../../../desktop/src/main/task-migration/moveFence.ts';
import { eq } from 'drizzle-orm';
import { ACP_ACTION_REQUIRED_REASON, redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { isStartupRecoveryRetry } from './wave4/providerGroup/groupSendCore.ts';
import { isPiPromptRpcTimeoutError } from '../../../desktop/src/shared/inputError.ts';
import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';
import { isInterruptedTurnDone, isTerminalTurnErrorEvent } from '../../../desktop/src/main/maker-ipc/sessionTurnActivityTracker.ts';
import { isFencedStaleTerminalEvent } from '../../../desktop/src/main/maker-ipc/fencedStaleTerminal.ts';
import { noteClaudeSessionTurnState } from '../../../desktop/src/main/maker-host/claude-session-background-activity.ts';
import { syncBackgroundCommandWork } from '../../../desktop/src/main/maker-host/claude-background-command-work-sync.ts';
import { clearPendingTurnChangeSets, finalizeTurnChangeSet, noteTurnDiffEvent } from '../../../desktop/src/main/turn-change-set/store.ts';
import { beginTurnChangeSetAtDispatch } from '../../../desktop/src/main/turn-change-set/dispatchBoundary.ts';
import { setSessionProvider, clearSessionProvider, getSessionProvider, hydrateSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.ts';
import { setSessionEffort } from '../../../desktop/src/main/maker-host/session-effort-store.ts';
import { applyQueuedSessionSettings, rememberLiveSessionSettings } from './session-settings.mjs';
import { MCP_APP_MESSAGE_GUARD } from '../../../desktop/src/main/mcp-apps/message.ts';
import { redactEventForRenderer } from '../../../desktop/src/main/maker-ipc/rendererEventRedaction.ts';
import { isQuietScheduledOutput, projectScheduledGroupOutput } from '../../../desktop/src/main/scheduler-host/silent-output.ts';
import { stampTurnCompletionPolicy, isSilencedTurnEvent } from '../../../desktop/src/main/maker-ipc/turnNotificationState.ts';
import { sessionHostProjectKey } from '../../../desktop/src/main/projectNotificationMuteStore.ts';
import { claudeOpusPlanTerminalErrorData, defaultDecisionForPending, handleInteractionDismissedEvent, localizeRuntimeRecoveryEvent, routeStandaloneTextEvent } from '../../../desktop/src/main/maker-ipc/sessionEventPreparationSteps.ts';
import { uiText } from '../../../desktop/src/main/uiText.ts';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.ts';
import { isGatewayProxyTokenRecoveryErrorEventForProvider } from '../../../desktop/src/main/maker-ipc/gatewayProxyTokenRecovery.ts';
import { rememberRotationContext } from '../../../desktop/src/main/maker-ipc/botRotationContext.ts';
import { contextSnapshotForEvent } from '../../../desktop/src/main/maker-ipc/sessionContextSnapshot.ts';
import { recordHostContextSnapshot } from './context-usage.ts';
import { readTerminalTurnErrorSignals } from '../../../desktop/src/main/maker-ipc/terminalTurnErrorSignals.ts';
import { isForegroundRunningStatus, noteAutoResumeProgress, noteForegroundTurnStarted, settleAutoResumeAttemptOnDone,
  settleAutoResumeAttemptOnTerminalError } from '../../../desktop/src/main/maker-ipc/sessionEventAutoResumeSteps.ts';
import { applySessionRuntimeOverrideForStart } from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.ts';
import { isSuccessfulAssistantReplyDoneData } from '../../../desktop/src/main/cindy-brain/assistantReplyHook.ts';
import { HostTurnErrorReceipts, nextHostProjectionVersion } from './turn-error-receipts.ts';
import {
  botGroupRuntimeFailureCode,
  buildBotGroupLocalFailureDiagnostic,
  isReadOnlyEngineUnsupportedError,
} from '../../../desktop/src/main/maker-ipc/botGroupRuntimeFailure.ts';

const makerKind = kind => kind === 'cc' ? 'claude-code' : kind;
const dbKind = kind => kind === 'claude-code' ? 'cc' : kind;
const errorText = error => error instanceof Error ? error.message : String(error);

const RUNTIME_RETIREMENT_FAILED_EN = 'Pi extensions could not be refreshed. Restart Cindy before using Pi again.';
const RUNTIME_RECOVERY_EN = {
  'settings.piPackages.failure.runtimeRetirementFailed': RUNTIME_RETIREMENT_FAILED_EN,
  'chat.errorBanner.codexHelperUnavailable': 'cindy_helper is enabled but unavailable in this session. Session result reporting may be unavailable.',
  'chat.errorBanner.codexHelperUnverified': 'Could not verify cindy_helper for this session. Session result reporting may be unavailable.',
};
const runtimeRecoveryText = key => uiText(key, RUNTIME_RECOVERY_EN[key] ?? RUNTIME_RETIREMENT_FAILED_EN);

export function publishAgentEvent(hub, sessionId, event, fields) {
  const clientEvent = redactEventForRenderer(event);
  hub.publish({ ...clientEvent, sessionId, event: clientEvent, ...fields });
}

const UNSENT_ATTEMPTS_PER_TASK = 64;
const UNSENT_TASKS = 256;

export function createTurnExecutor(deps) {
  const turns = new Map();
  const pendingExclusiveTurns = new Map();

  const histories = new Map();
  const errorReceipts = new HostTurnErrorReceipts();
  const bindings = new Map();
  const liveGroupAccount = new WeakMap();
  const wireNotes = createWireNoteMemory();
  const log = createLogger('host-input');
  const installSessionReadHint = session => {
    const hint = resolveAgentSessionReadHint({
      agentKind: session.agentKind,
      remoteHostId: session.remoteHostId,
      supportsRemote: false,
      supportsTaskDigest: false,
      hasHelperMcp: session.agentKind === 'acp'
        ? session.hasAcceptedMcpServer?.('cindy_helper') === true
        : undefined,
    });
    session.sessionReadHint = hint && {
      ...hint,
      get selfDeviceId() { return deps.getLocalDeviceId?.() ?? undefined; },
    };
  };
  const assertHostTaskExecutionSupported = (facts, stored = facts) => {
    const deviceAgent = (deps.supportsDeviceAgent === true && isDeviceAgentTask(stored))
      || deps.admitsGroupDevice?.(stored.id, stored.agentDeviceId) === true;
    if (deviceAgent && facts.agentDeviceId !== stored.agentDeviceId)
      throwIpcError('PRECONDITION_FAILED', 'The Agent computer changed');
    const ssh = stored.remoteHostId ? requireSshTaskDispatch(stored.id, stored) : checkSshDispatch(stored.id, stored);
    if (ssh && (facts.remoteHostId !== stored.remoteHostId || facts.agentKind !== 'codex'
        || (facts.workDir ?? facts.workingDir) !== ssh.workingDir)) {
      throwIpcError('PRECONDITION_FAILED', 'The stored SSH task route changed');
    }
    assertSupported(ssh ? { ...facts, remoteHostId: null } : facts, Boolean(deps.getOrca?.()),
      facts.companionReady === true || deps.assertGroupLaneAdmission?.(stored.id, facts) === true,
      deviceAgent);
  };
  const assertLocalProvider = (id, facts) => {
    const owned = turns.get(id);
    if (owned?.group && owned.running) return;
    if (!facts.remoteHostId) deps.assertProviderExecutionSupported?.(id, facts.providerId, facts.sdkSessionId, facts.agentDeviceId);
  };
  const recovery = deps.getRecoveryRollover ? createHostContextRecovery({ getRollover: deps.getRecoveryRollover,
    isRecoverable: deps.isContextRecoveryOpen, isErrorSuppressed: deps.isSessionErrorSuppressed,
    publish: (id, event, fields) => publishAgentEvent(deps.hub, id, event, fields), log }) : null;
  const silentStop = deps.silentStopCoordinator ? createHostSilentStop({
    coordinator: deps.silentStopCoordinator,
    guard: () => deps.getAutoResume?.()?.silentStopAutoResumeGuard ?? null,
    listActivity: () => deps.productTurn?.listActivity ?? null,
    isProfileHeld: () => deps.isProfileHeld?.() === true,
    isStopping: () => deps.isStoppingRuntime() === true,
    writeRow: (id, message, options) => behindDurableWrites(id, `silent-stop-row:${id}`, () => deps.persistMessage(id, message, options)),
    surfaceFailure: surfaceSilentStopFailure,
    isTurnCurrent: (id, turn) => turns.get(id) === turn,
    isAwaitingDecision: (id, turn) => turns.get(id) === turn && turn.silentStopPending === true && !turn.terminal,
    adoptGeneration: (turn, generation) => {
      turn.preContinuationGeneration = turn.generation;
      turn.generation = generation;
      turn.continuedSilentStopDoneAt = turn.silentStopDoneAt;
      turn.silentStopDoneAt = undefined;
      turn.silentStopPending = false;
    },
    rollbackGeneration: (turn, generation) => {
      if (turn.generation !== generation) return;
      turn.generation = turn.preContinuationGeneration;
      turn.silentStopDoneAt = turn.continuedSilentStopDoneAt;
      turn.silentStopPending = true;
    },
    finalizeChangeSet: (id, turn) => { if (turn.changeRecordStarted) void finalizeTurnChangeSet(id, null, 'complete'); },
    endTurn: (id, turn, reason) => endSilentStopTurn(id, turn, reason),
    usageTrackers: () => deps.usage ?? null,
    log,
  }) : null;
  const turnStreamFields = turn => ({ inputClientId: turn.clientId, ...(turn.resumeOf ? { autoResumeOf: turn.resumeOf } : {}) });
  function isSilentStopOwnerCurrent(ownerStamp) {
    const active = deps.readOwnerStamp?.();
    return !deps.readOwnerStamp || Boolean(active?.dataOwnerId && matchesHostIpcOwnerStamp(ownerStamp, active));
  }
  async function surfaceSilentStopFailure(id, turn, cause) {
    const session = turn.session;
    const ownerStamp = turn.silentStopOwnerStamp;
    const generation = session?.getTurnGeneration();
    const current = () => deps.isCurrent() && turns.get(id) === turn && !turn.abortRequested
      && deps.getMaker()?.getSession(id) === session && session?.getTurnGeneration() === generation
      && isSilentStopOwnerCurrent(ownerStamp);
    if (!current() || turn.terminal) return;
    const instance = session && ownerStamp?.dataOwnerId ? errorReceipts.observe(session) : undefined;
    const stillCurrent = () => current() && (!instance || errorReceipts.has(session, instance));
    await surfaceSilentStopFailureWithPorts(id, cause, {
      createDbMessage: (_id, row, options) => behindDurableWrites(id, `silent-stop-row:${id}`, () => {
        const canWrite = () => stillCurrent() && !turn.terminal && !deps.isProfileHeld?.() && !deps.isStoppingRuntime();
        if (!canWrite()) return;
        return deps.persistMessage(id, row, { ...options, assertCommit: () => {
          if (!canWrite()) throwIpcError('PRECONDITION_FAILED', 'Silent-stop failure was superseded');
        } });
      }),
      broadcast: (data, persistId) => {
        if (!stillCurrent() || turn.terminal) return;
        turn.publishSilentStopFailure = () => {
          if (!stillCurrent()) return false;
          const committed = instance && persistId && errorReceipts.commit(session, instance, persistId, ownerStamp);
          publishAgentEvent(deps.hub, id, { type: 'error', source: 'claude-code', data: {
            ...data, hostProjectionVersion: nextHostProjectionVersion(), ...(committed ? { errorInstanceId: instance } : {}),
          } }, { ...turnStreamFields(turn), ...(ownerStamp?.dataOwnerId ? { ownerStamp } : {}) });
          return true;
        };
      },
      log,
    });
  }
  const pendingFailedTurnAssistantPersistId = new Map();
  function autoResumeStepDeps() {
    const autoResume = deps.getAutoResume?.();
    return autoResume ? { autoResumeBookkeeping: autoResume.autoResumeBookkeeping, pendingFailedTurnAssistantPersistId,
      silentStopAutoResumeGuard: autoResume.silentStopAutoResumeGuard,
      interruptedTurnAutoResumeGuard: autoResume.interruptedTurnAutoResumeGuard,
      usageLimitAutoResume: typeof autoResume.usageLimitAutoResume?.noteProgress === 'function'
        ? autoResume.usageLimitAutoResume : undefined } : null;
  }
  function historyFor(id) {
    let history = histories.get(id);
    if (!history) {
      history = createHostEventPersistence({ getOwner: deps.getOwner, readOwnerStamp: deps.readOwnerStamp, isCurrent: deps.isCurrent,
        persistMessage: deps.persistMessage, publish: event => deps.hub.publish(event),
        onTurnErrorQueued: (id, persistId, instance) => {
          const ownerStamp = deps.readOwnerStamp?.();
          if (!ownerStamp?.dataOwnerId) return;
          if (!errorReceipts.reserve(deps.getMaker()?.getSession(id), instance, persistId, ownerStamp)) {
            errorReceipts.reserve(histories.get(id), instance, persistId, ownerStamp);
          }
        },
        bindErrorReceipt: (id, instance, persistId, ownerStamp) => {
          if (!deps.isCurrent()) return false;
          if (errorReceipts.commit(deps.getMaker()?.getSession(id), instance, persistId)) return true;
          if (!deps.isCoordinatorErrorCurrent(id, instance) || !errorReceipts.commit(histories.get(id), instance, persistId)) return false;
          deps.publishCoordinatorProjection(id, ownerStamp);
          return true;
        },
        getOrcaTeam: () => deps.getOrca?.()?.team,
        onPersistenceError: error => {
          const turn = turns.get(id);
          if (turn) turn.persistenceError = errorText(error);
          deps.onPersistenceError(id, errorText(error));
        },
      });
      histories.set(id, history);
    }
    return history;
  }

  function assertExclusiveMarkerCanBeReplaced(id) {
    const active = turns.get(id);
    if (active?.exclusiveKind === 'Learn' && active.exclusiveReservation && !active.learnDrainConfirmed) {
      throwIpcError('PRECONDITION_FAILED', 'The previous Learn turn has not drained');
    }
    const turn = pendingExclusiveTurns.get(id);
    if (turn && !turn.exclusiveEndDurable) {
      throwIpcError('PRECONDITION_FAILED', `Resume the task to finish saving the previous ${turn.exclusiveKind} turn`);
    }
  }

  async function retryHistoryWrites(id, history, turn, canRetryPersistence) {
    await history.retryFailedWrites();
    if (turn) turn.persistenceError = null;
    if (!turn?.terminal || turn.endedAt === undefined || turn.interruptedByShutdown) return;
    if (turn.assertMarkerCurrent) {
      if (turn.withdrawnOnBoundary || turn.exclusiveEndDurable || turns.get(id) !== turn || deps.isProfileHeld?.()) return;
      await markExclusiveTurnEnded(id, turn);
    } else {
      deps.assertCurrent();
      await markOrdinaryTurnEnded(id, turn, canRetryPersistence);
    }
  }

  async function markOrdinaryTurnEnded(id, turn, canRetryPersistence, { requireNotStopping = false } = {}) {
    if (turn.endDurable) return;
    const canWriteUndispatched = () => deps.isCurrent() && turns.get(id) === turn
      && (!deps.isProfileHeld?.() || canRetryPersistence?.() === true)
      && (!requireNotStopping || turn.shutdownFailurePersisted || (!deps.isStoppingRuntime() && !turn.interruptedByShutdown));
    if (turn.undispatchedMarkerCleanup && !canWriteUndispatched()) return;
    deps.assertCurrent();
    const assertUndispatchedCurrent = turn.undispatchedMarkerCleanup ? () => {
      if (!canWriteUndispatched()) throw new Error('Undispatched turn marker is no longer writable');
    } : undefined;
    const written = await deps.markEnded?.(id, turn.endedAt, undefined, assertUndispatchedCurrent);
    turn.endDurable = Boolean(deps.markEnded) && written !== false;
    if (turn.endDurable) turn.learnEnd?.resolve(true);
  }

  function closeOrdinaryMarkerWithoutFinish(id, turn, onFailure, beforeClose, {
    requireNotStopping = false,
    onStopOrHoldAbort,
  } = {}) {
    if (!beforeClose) {
      turn.undispatchedMarkerCleanup = true;
      turn.endedAt ??= Date.now();
    }
    const run = async () => {
      if (beforeClose) {
        if (!(await beforeClose())) return;
        turn.undispatchedMarkerCleanup = true;
        turn.endedAt ??= Date.now();
      }
      try {
        await markOrdinaryTurnEnded(id, turn, undefined, { requireNotStopping });
      } catch (failure) {
        if (onStopOrHoldAbort && await onStopOrHoldAbort()) return;
        throw failure;
      }
      if (onStopOrHoldAbort && !turn.endDurable) await onStopOrHoldAbort();
    };
    const next = Promise.allSettled([turn.settlement, turn.markerClose]).then(run).catch(onFailure);
    turn.markerClose = next;
    return next;
  }

  function matchesLearnRevision(session, event, turn) {
    return turn?.session === session && !turn.assertMarkerCurrent && deps.isCurrent()
      && event.turnScope !== 'background' && !event.hostProjection
      && event.sessionInstanceId === session.instanceId
      && typeof turn.generation === 'number' && event.sessionTurnGeneration === turn.generation;
  }

  async function markExclusiveTurnEnded(id, turn) {
    const check = () => {
      turn.assertMarkerCurrent();
      if (turns.get(id) !== turn || pendingExclusiveTurns.get(id) !== turn) throw new Error(`${turn.exclusiveKind} turn marker was replaced`);
    };
    if (turn.exclusiveKind !== 'Review') {
      check();
      await deps.markEnded(id, turn.endedAt, check);
    }
    turn.exclusiveEndDurable = true;
  }

  function settleGitBaseline(sessionId, turn, kind) {
    const git = turn.gitBaseline;
    if (!git) return;
    const snapshot = deps.getGitSnapshot?.();
    if (kind === 'end') {
      if (git.ended) return;
      git.ended = true;
      void snapshot?.onTurnEnd(sessionId, turn.session, turn.generation);
    } else if (kind === 'abort' || kind === 'discard') {
      if (git.ended) return;
      if (kind === 'discard') git.ended = true;
      if (git.aborted) return;
      git.aborted = true;
      snapshot?.onTurnAbort(sessionId);
    } else {
      if (!git.aborted && !git.ended) void snapshot?.onTurnEnd(sessionId);
      git.aborted = git.ended = true;
    }
  }

  function startGitBaseline(sessionId, signal, prepareSnapshot, options) {
    const turn = turns.get(sessionId);
    const snapshot = deps.getGitSnapshot?.();
    if (!turn || !snapshot) return;
    turn.gitBaseline = { aborted: false, ended: false };
    return prepareSnapshot
      ? prepareSnapshot(snapshot)
      : options
        ? snapshot.onTurnStart(sessionId, signal, options)
        : snapshot.onTurnStart(sessionId, signal);
  }

  async function refreshListPreview(sessionId) {
    const owner = deps.getOwner?.();
    try {
      const preview = await latestVisiblePreview(sessionId);
      if (!deps.isCurrent() || (deps.getOwner && deps.getOwner() !== owner)) return;
      deps.hub.publish({ type: 'session_changed', sessionId, patch: sessionListPreviewPatch(preview) });
    } catch (error) {
      log.warn('refresh session list preview failed (swallowed)', { sessionId, error: String(error) });
    }
  }

  async function settleDoneTurn(sessionId) {
    await refreshListPreview(sessionId);
    if (!deps.isCurrent()) return;
    try {
      void Promise.resolve(deps.onTurnDone(sessionId)).catch(error =>
        log.warn('turn-done follow-up failed (swallowed)', { sessionId, error: String(error) }));
    } catch (error) {
      log.warn('turn-done follow-up failed (swallowed)', { sessionId, error: String(error) });
    }
  }

  function sealLastReply(sessionId, history, failed, event) {
    const sealId = history.consumeLastTopLevelAssistantPersistId(sessionId);
    if (!sealId || (!failed && !event)) return;
    const succeeded = !failed && event?.type === 'done'
      && isSuccessfulAssistantReplyDoneData(event.data)
      && (event.source !== 'codex' || history.isSuccessfulCodexDoneEventData(event.data));
    const nativeForkAnchor = succeeded ? event.agentMeta?.nativeForkAnchor : undefined;
    void (succeeded
      ? history.markAssistantTurnCompleted(sessionId, sealId, nativeForkAnchor ? { nativeForkAnchor } : undefined)
      : history.markAssistantTurnFailed(sessionId, sealId)).catch(() => {});
  }

  function offerReplyToPlugins(sessionId, model, event, clientId, history) {
    const text = event?.type === 'done' && isSuccessfulAssistantReplyDoneData(event.data) ? event.data?.result : undefined;
    if (!clientId || typeof text !== 'string' || !text || history.hasFailedWrites()) return;
    deps.getTaskRuntimePlugins?.()?.replyFinished?.({ sessionId, clientId, text, model,
      save: (content, guard) => history.updateMessageContent(sessionId, clientId, content, undefined, guard, true) });
  }

  function settleTurnBoundary(sessionId, history, event, usageSlot = null) {
    const agentMeta = event.agentMeta ?? null;
    history.flushAssistantBlock(sessionId, agentMeta);
    const consumed = history.consumeLastAssistantPersistId(sessionId);
    if (usageSlot) usageSlot.consumed = consumed;
    if (event.turnScope !== 'background') {
      const boundSession = bindings.get(sessionId)?.session;
      if (boundSession) deps.memoryReceipts?.sealTurn(boundSession, event, consumed);
    }
    history.flushOrphanToolResults(sessionId, agentMeta);
    sealLastReply(sessionId, history, event.type !== 'done', event);
    history.preserveTurnPersistStateForBackground(sessionId);
    history.resetTurnPersistState(sessionId);
    if (event.type === 'done' && !isTurnContinuationBoundaryEvent(event)) {
      const model = bindings.get(sessionId)?.session.model;
      void history.drain().then(() => {
        if (!deps.isCurrent()) return;
        offerReplyToPlugins(sessionId, model, event, consumed, history);
        return settleDoneTurn(sessionId);
      }, () => {});
    }
  }

  function groupClientIdFor(turn) {
    return turn.groupInputId ?? (deps.groupCardsActive?.() ? turn.clientId : undefined);
  }

  function finish(sessionId, turn, error, event, recoveryOwnsError = false, usageSlot = null, productOwner = null) {
    if (turn.terminal) return turn.settlement;
    turn.terminal = true;
    if (!event && turn.silentStopDoneAt !== undefined && turn.exclusiveSilentStop
      && !turn.abortRequested && !deps.isStoppingRuntime()) {
      turn.observeExclusiveEvent?.(turn.exclusiveSilentStop, 'settled-segment');
      settleGitBaseline(sessionId, turn, 'end');
    }
    if (!event && !error && turn.abortRequested && !deps.isStoppingRuntime()) {
      settleGitBaseline(sessionId, turn, turn.assertMarkerCurrent && !turn.exclusiveReservation ? 'discard' : 'stopped');
    }
    turn.endedAt = turn.silentStopDoneAt ?? Date.now();
    const lostWhileStopping = Boolean(error && turn.session?.agentDeviceId && deps.isOwnerStopping?.());
    turn.interruptedByShutdown = lostWhileStopping || deps.isStoppingRuntime();
    const history = historyFor(sessionId);
    history.flushAssistantBlock(sessionId);
    const consumed = history.consumeLastAssistantPersistId(sessionId);
    if (usageSlot) usageSlot.consumed = consumed;
    if (turn.session) deps.memoryReceipts?.sealTurn(turn.session, event, consumed);
    history.flushOrphanToolResults(sessionId, event?.agentMeta ?? null);
    sealLastReply(sessionId, history, Boolean(error), event);
    if (error && !recoveryOwnsError && !lostWhileStopping) {
      if (event && deps.isSessionErrorSuppressed?.(sessionId, event) === true && deps.holdSuppressedError) {
        history.saveTurnStartedAtForDeferred(sessionId);
        const orcaTerminal = productOwner && isTerminalTurnErrorEvent(event)
          ? deps.productTurn?.peekWorkerTerminal?.(productOwner) ?? null
          : null;
        if (deps.holdSuppressedError(sessionId, { ...event.data, message: error }, orcaTerminal) === true && productOwner && orcaTerminal) {
          deps.productTurn?.markWorkerTerminalSettled?.(productOwner);
        }
      } else {
        history.onTurnErrorEvent(sessionId, { ...event?.data, message: error }, event?.agentMeta ?? null);
        if (event && isTerminalTurnErrorEvent(event)) autoResumeStepDeps()?.autoResumeBookkeeping.discardReplacementProvenByProviderEvent(sessionId);
      }
    }
    if (turn.dbKind === 'acp') {
      if (event) history.persistAcpPlanTerminal(sessionId, event);
    } else if (error) history.persistCodexPlanOnTerminalError(sessionId);
    else if (event) history.persistCodexPlanOnDone(sessionId, event.data);
    history.preserveTurnPersistStateForBackground(sessionId);
    history.resetTurnPersistState(sessionId);
    const priorMarkerClose = turn.markerClose;
    turn.settlement = Promise.resolve(priorMarkerClose).catch(() => {}).then(() => history.drain()).then(async () => {
      if (!history.hasFailedWrites() && !turn.persistenceError && !turn.interruptedByShutdown
        && !turn.withdrawnOnBoundary && deps.isCurrent()
        && (!turn.assertMarkerCurrent || !deps.isProfileHeld?.())) {
        try {
          if (turn.assertMarkerCurrent) await markExclusiveTurnEnded(sessionId, turn);
          else {
            await markOrdinaryTurnEnded(sessionId, turn);
            if (turn.userAbortSettled && deps.markEnded && !turn.endDurable && !turn.undispatchedMarkerCleanup) {
              turn.undispatchedMarkerCleanup = true;
              await markOrdinaryTurnEnded(sessionId, turn);
            }
          }
        }
        catch (failure) {
          if (!turn.assertMarkerCurrent || (!deps.isProfileHeld?.() && deps.isCurrent() && !deps.isStoppingRuntime())) {
            turn.persistenceError = errorText(failure);
            deps.onPersistenceError(sessionId, turn.persistenceError);
          }
        }
      }
      if (event?.type === 'done' && deps.isCurrent()) {
        offerReplyToPlugins(sessionId, turn.session?.model, event, consumed, history);
        void settleDoneTurn(sessionId);
      }
      turn.running = false;
      if (turns.get(sessionId) === turn) {
        if (!event && turn.abortRequested && typeof turn.clientId === 'string'
          && !turn.interruptedByShutdown && deps.isCurrent()) {
          deps.hub.publish({ type: 'input_receipt', sessionId, inputClientId: turn.clientId,
            clientId: turn.clientId, status: 'interrupted' });
        }
        const failure = event?.data ?? error;
        const groupClientId = groupClientIdFor(turn);
        const groupHeld = turn.groupInputId && (recoveryOwnsError || turn.groupResumeHeld);
        const groupTerminal = groupClientId && !groupHeld && !turn.interruptedByShutdown && deps.isCurrent() ? {
          sessionId, activeInputClientId: groupClientId, outcome: error ? 'error' : 'done',
          ...(!error && (event ? isInterruptedTurnDone(event) : turn.abortRequested) ? { resultText: '', interrupted: true } : {
            resultText: typeof event?.data?.result === 'string' ? event.data.result : '',
            resultMessageClientId: consumed,
          }),
          ...(error ? { failureCode: botGroupRuntimeFailureCode(failure),
            failureDiagnostic: buildBotGroupLocalFailureDiagnostic(failure, 'runtime', sessionId),
            readOnlyEngineUnsupported: isReadOnlyEngineUnsupportedError(failure) } : {}),
        } : undefined;
        if (turn.session?.instanceId && typeof turn.generation === 'number' && deps.isCurrent()
          && !recoveryOwnsError && !turn.interruptedByShutdown && (event || turn.abortRequested)) {
          deps.onPluginTerminal?.(sessionId, { instanceId: turn.session.instanceId, generation: turn.generation },
            event, error, consumed ?? undefined);
        }
        deps.onTerminal(sessionId, error ? 'error' : 'done', error, turn.terminalMeta, turn.direct === true,
          turn.terminalHandedOver === true, groupTerminal);
      }
    });
    turn.learnTerminal?.resolve(true);
    if (turn.exclusiveKind === 'Learn') {
      const checkDrain = () => confirmLearnDrain(turn, turn.session, history);
      void turn.settlement.then(checkDrain, checkDrain);
    } else if (turn.confirmExclusiveDrain) {
      void turn.settlement.then(turn.confirmExclusiveDrain, turn.confirmExclusiveDrain);
    }
    return turn.settlement;
  }

  function confirmLearnDrain(turn, session, history, source = 'idle') {
    if (turn?.exclusiveKind !== 'Learn' || turn.session !== session || !turn.exclusiveReservation || turn.learnDrainConfirmed) return;
    if (source === 'closed') turn.learnEnd?.resolve(false);
    const confirm = () => {
      if (turn.learnDrainConfirmed) return;
      if (source !== 'closed') {
        const generation = session.getTurnGeneration?.();
        if (!turn.terminal || turns.get(session.id) !== turn || deps.getMaker()?.getSession(session.id) !== session
          || session.hasStartedClosing?.() || session.isTurnRunning?.() !== false
          || (generation !== turn.generation && !(source === 'abandoned' && generation < turn.generation))) return;
      }
      turn.learnDrainConfirmed = true;
      turn.running = false;
      turn.confirmExclusiveDrain();
    };
    void Promise.resolve(turn.settlement ?? history?.drain()).then(confirm, confirm);
  }

  function releaseBinding(sessionId) {
    if (!bindings.has(sessionId)) return;
    deps.getGitSnapshot?.()?.onSessionClosed(sessionId);
    clearPendingTurnChangeSets(sessionId);
    deps.productTurn?.closed(sessionId, bindings.get(sessionId).session);
    listActivityInTurn.delete(sessionId);
    deps.usage?.clear(sessionId);
    pendingFailedTurnAssistantPersistId.delete(sessionId);
    const { session: bound, stopPluginEvents } = bindings.get(sessionId);
    stopPluginEvents?.();
    silentStop?.released(sessionId, bound.instanceId);
    const turn = turns.get(sessionId);
    if (turn?.silentStopPending && !turn.terminal && turn.session === bound) {
      turn.silentStopPending = false;
      void finish(sessionId, turn);
    }
    if (turn?.session === bound) {
      turn.learnTerminal?.resolve(false);
      turn.learnEnd?.resolve(false);
    }
  }

  function settleSilentStopSegment(sessionId, turn, session, history, event, usageSlot = null) {
    turn.silentStopOwnerStamp = deps.readOwnerStamp?.();
    turn.silentStopPending = true;
    turn.silentStopDoneAt = Date.now();
    settleTurnBoundary(sessionId, history, event, usageSlot);
    silentStop.decideLater(session, turn, event);
  }

  const silentStopSettled = new EventEmitter();
  function endSilentStopTurn(sessionId, turn, reason) {
    const ownerStamp = turn.silentStopOwnerStamp;
    turn.silentStopPending = false;
    if (turn.resumeOf !== undefined) deps.resumeAnswered?.(sessionId, turn.resumeOf);
    void finish(sessionId, turn).then(() => {
      const publishFailure = turn.publishSilentStopFailure;
      turn.publishSilentStopFailure = undefined;
      let surfaced = false;
      if (reason === 'exhausted' && publishFailure) {
        try { surfaced = publishFailure(); }
        catch { log.warn('Silent-stop failure publication failed'); }
      }
      if (deps.isCurrent()) {
        for (const listener of silentStopSettled.listeners('task:' + sessionId)) {
          try {
            listener.call(silentStopSettled, sessionId, reason);
          } catch {
            log.warn('Silent-stop settlement listener failed');
          }
        }
      }
      if (surfaced || turn.abortRequested || turn.interruptedByShutdown
        || typeof turn.clientId !== 'string' || !deps.isCurrent() || !isSilentStopOwnerCurrent(ownerStamp)) return;
      deps.hub.publish({ type: 'input_receipt', sessionId, ...turnStreamFields(turn), clientId: turn.clientId, status: 'recorded' });
    }, () => {});
  }

  const listActivityInTurn = new Set();
  const activityIdentity = (session, event) => event.sessionTurnGeneration === undefined ? undefined
    : `${event.sessionInstanceId ?? session.instanceId}:${event.sessionTurnGeneration}`;

  function noteBackgroundActivity(session, event) {
    if (silentStop?.isScheduled(event)) {
      noteClaudeSessionTurnState(session.id, true);
      return;
    }
    const continuation = isTurnContinuationBoundaryEvent(event);
    if (event.type === 'status' && event.data?.isRunning === true && event.turnScope !== 'background') {
      noteClaudeSessionTurnState(session.id, true);
    } else if ((event.type === 'done' && !continuation) || isTerminalTurnErrorEvent(event)
      || (event.type === 'status' && event.data?.isRunning === false && !continuation && event.turnScope !== 'background')) {
      syncBackgroundCommandWork(session);
      noteClaudeSessionTurnState(session.id, false);
    } else if (event.type === 'agent_task_update') {
      syncBackgroundCommandWork(session);
    }
  }

  function handTerminalToCoordinator(sessionId, event, session) {
    if (!deps.handTerminal) return false;
    const meta = { sessionTurnGeneration: event.sessionTurnGeneration, sessionInstanceId: event.sessionInstanceId };
    if (event.type === 'done') {
      if (isTurnContinuationBoundaryEvent(event) || event.data?.silentStop === true) return false;
      deps.handTerminal(sessionId, 'done', undefined, undefined, meta);
      return true;
    }
    if (!isTerminalTurnErrorEvent(event)) return false;
    const { message, signals } = readTerminalTurnErrorSignals(event, redactEventForRenderer(event), {
      providerId: getSessionProvider(sessionId),
      hasRecoverableSessionContext:
        session?.resumedFromNativeSession === true ||
        autoResumeStepDeps()?.interruptedTurnAutoResumeGuard.hasObservedProgress?.(sessionId) === true,
    });
    deps.handTerminal(sessionId, 'error', message, { ...signals, errorInstanceId: event.data?.errorInstanceId }, meta);
    return true;
  }

  function noteAutoResumeEventBeforeTerminal(session, event) {
    const steps = autoResumeStepDeps();
    if (!steps) return;
    if (typeof event.turnAttemptToken === 'number') steps.interruptedTurnAutoResumeGuard.noteAttemptEvent(session.id, event.turnAttemptToken);
    if (event.type === 'status' && event.data && isForegroundRunningStatus(event.data, event)) {
      noteForegroundTurnStarted(steps, session, event, { noteTurnStarted: () => {}, noteSubagentObservationTurnStarted: () => {} });
    }
    if (event.type === 'done') settleAutoResumeAttemptOnDone(steps, session, event, isTurnContinuationBoundaryEvent(event));
    if (isTerminalTurnErrorEvent(event)) settleAutoResumeAttemptOnTerminalError(steps, session, event);
  }

  function standaloneTextPorts(session) {
    return { redactEventForRenderer, agentInputCoordinatorHolder: {
      getActiveInputClientId(id, generation) {
        const turn = turns.get(id);
        if (!turn || turn.session !== session || turn.terminal || !turn.clientId) return null;
        return typeof generation === 'number' && typeof turn.generation === 'number' && generation !== turn.generation
          ? null : turn.clientId;
      },
      getAcceptedInputProvenance: () => null,
    } };
  }
  function interactionDismissedPorts(sessionId, history) {
    return {
      handleAgentIslandInteractionDismissed: () => {},
      clearPendingInteraction: requestId => deps.interactions?.clearPending(requestId, sessionId) ?? null,
      defaultDecisionForPending,
      persistInteractionDecision: (id, persistId, kind, request, decision) => {
        if (kind === 'ask_user_question' || kind === 'plan_review') history.onInteractionResolved(id, persistId, kind, request, decision);
      },
      broadcastToAllWindows: (channel, payload) => {
        if (channel === MAKER_PUSH.INTERACTION_DISMISSED) deps.hub.publish({ type: 'interaction_dismissed', ...payload });
      },
    };
  }

  function guardProductTurn(sessionId, step) {
    try {
      return step() ?? null;
    } catch (error) {
      (deps.productTurnLog ?? log).warn('product turn bookkeeping failed', { sessionId, error: error instanceof Error ? error.name : typeof error });
      return null;
    }
  }

  function settleProductTurn(session, event, owner, claim) {
    const sessionId = session.id;
    const productTurn = deps.productTurn;
    const suppressed = deps.isSessionErrorSuppressed?.(sessionId, event) === true;
    const recoveryOwns = claim !== 'idle';
    if (suppressed) productTurn.defer(owner);
    listActivityInTurn.delete(sessionId);
    const resumeHeld = deps.isAutoResumeHeld?.(sessionId) === true;
    if (event.turnOrigin?.kind !== 'goal') {
      if (event.type === 'done' && !isTerminalTurnErrorEvent(event) && isSilencedTurnEvent(sessionId, event)) {
        productTurn.listActivity.deleteSession(sessionId);
      } else {
        productTurn.listActivity.end(sessionId, { identity: activityIdentity(session, event),
          hold: suppressed || recoveryOwns || resumeHeld || silentStop?.isScheduled(event) === true });
      }
    }
    const successfulReply = event.type === 'done' && isSuccessfulAssistantReplyDoneData(event.data);
    if (successfulReply && !recoveryOwns && !resumeHeld
      && deps.getAutoResume?.()?.autoResumeBookkeeping.hasSuppressedError(sessionId) !== true) {
      if (event.turnScope !== 'background' && event.data?.silentStop !== true
        && (event.source !== 'codex' || historyFor(sessionId).isSuccessfulCodexDoneEventData(event.data))
        && typeof event.data?.result === 'string' && event.data.result.trim()) {
        deps.getAutoResume?.()?.silentStopAutoResumeGuard?.noteProgress(sessionId);
      }
      productTurn.finish(owner);
    }
    if (!successfulReply && !recoveryOwns && !suppressed) productTurn.interrupt(sessionId, owner);
  }

  function recordTurnUsage(session, event, history, consumed) {
    const usage = deps.usage;
    if (!usage) return;
    const terminalError = isTerminalTurnErrorEvent(event);
    const target = event.type === 'done' || terminalError
      ? usage.usageTarget(session.id, event, consumed, pendingFailedTurnAssistantPersistId, terminalError) : undefined;
    usage.record(session, event, target, history, deps.runtimeOwner?.());
  }
  function noteUsageTurnState(session, event) {
    const usage = deps.usage;
    if (!usage || event.turnScope === 'background') return;
    const boundary = isTurnContinuationBoundaryEvent(event);
    if (event.type === 'status' && event.data && isForegroundRunningStatus(event.data, event)) usage.noteRunningStatus(session, event);
    else if (event.type === 'status' && event.data?.isRunning === false && !boundary) usage.noteTurnEnded(session.id);
    if (isTerminalTurnErrorEvent(event)) {
      usage.noteTerminalError(event, session.id);
      usage.noteTurnEnded(session.id);
    } else if (event.type === 'done' && !boundary && event.data?.silentStop !== true) usage.noteTurnEnded(session.id);
  }

  function listen(sessionId, session) {
    if (bindings.get(sessionId)?.session === session) return;
    if (bindings.has(sessionId)) clearPendingTurnChangeSets(sessionId);
    bindings.get(sessionId)?.unsubscribe();
    const history = historyFor(sessionId);
    const standalonePorts = standaloneTextPorts(session);
    const dismissedPorts = interactionDismissedPorts(sessionId, history);
    history.noteSessionAgentKind(sessionId, dbKind(session.agentKind ?? turns.get(sessionId)?.dbKind));
    deps.interactions?.attach(session, sessionId, { history, isCurrent: deps.isCurrent,
      isPaused: () => deps.isExecutionPaused?.(sessionId) === true });
    deps.bindAsyncQuestionDispatcher?.(session);
    const ownerDb = deps.getOwner?.() ?? null;
    let receivedTerminalError = null;
    const handleEvent = event => {
      const learnTurn = turns.get(sessionId);
      if (learnTurn?.exclusiveKind === 'Learn' && learnTurn.running && learnTurn.exclusiveReservation
        && event.turnScope !== 'background' && event.sessionInstanceId !== session.instanceId) return;
      if (event.type === 'plan_mode_changed') {
        deps.persistAgentPlanModeChange?.({ ownerDb, sessionBindings: { getSession: id => bindings.get(id)?.session } }, session, event);
        return;
      }
      const prepared = !event.hostProjection && deps.isCurrent();
      if (prepared) {
        event = localizeRuntimeRecoveryEvent(event, runtimeRecoveryText);
        if (routeStandaloneTextEvent(standalonePorts, session, event, history.onStandaloneTextEvent)) return;
        const opusPlanErrorData = claudeOpusPlanTerminalErrorData({ log }, session, event);
        if (opusPlanErrorData) event = { ...event, data: opusPlanErrorData };
      }
      const currentGeneration = event.sessionTurnGeneration === undefined ||
        event.sessionTurnGeneration === session.getTurnGeneration();
      if (prepared && event.turnScope !== 'background' && isTerminalTurnErrorEvent(event)) {
        const generation = event.sessionTurnGeneration ?? learnTurn?.generation ?? learnTurn?.previousGeneration;
        const revision = session.getProviderInitiatedTurnRevision?.() ?? 0;
        if (!currentGeneration || (receivedTerminalError?.generation === generation && receivedTerminalError?.revision === revision)) {
          if (learnTurn?.session === session) recordTurnUsage(session, event, history, undefined);
          return;
        }
        receivedTerminalError = { generation, revision };
        const data = typeof event.data === 'object' && event.data ? event.data : { message: event.message ?? event.data };
        event = { ...event, data: { ...data, errorInstanceId: errorReceipts.observe(session), hostProjectionVersion: nextHostProjectionVersion() } };
      } else if (prepared && currentGeneration && event.type === 'status' && isForegroundRunningStatus(event.data, event)) {
        errorReceipts.clear(session);
      }
      if (prepared) noteAutoResumeEventBeforeTerminal(session, event);
      if (
        prepared
        && event.type === 'status'
        && event.data
        && turns.get(sessionId)?.running !== true
        && (isForegroundRunningStatus(event.data, event)
          || (event.data.isRunning === false && event.turnScope !== 'background'))
      ) {
        deps.onForegroundRunning?.(sessionId);
      }
      let preTerminalDeliveredTurn;
      if (
        prepared
        && deps.productTurn
        && deps.captureDeliveredTurn
        && (event.type === 'done' || isTerminalTurnErrorEvent(event))
        && event.turnScope !== 'background'
        && !isTurnContinuationBoundaryEvent(event)
      ) {
        try {
          preTerminalDeliveredTurn = deps.captureDeliveredTurn(sessionId, {
            vendorTurnGeneration: event.sessionTurnGeneration ?? session.getTurnGeneration?.(),
            sessionInstanceId: event.sessionInstanceId ?? session.instanceId,
          });
        } catch {
          preTerminalDeliveredTurn = undefined;
        }
      }
      const turnInputClientIds = event.type === 'done' ? deps.activeInputClientIds?.(sessionId) ?? [] : [];
      const captureHandoff = prepared && event.type === 'done' && event.turnScope !== 'background'
        && !isTurnContinuationBoundaryEvent(event) && event.data?.silentStop !== true;
      const deliveredInputs = captureHandoff
        ? deps.getActiveTurnDeliveredInputs?.(sessionId, {
          vendorTurnGeneration: event.sessionTurnGeneration,
          sessionInstanceId: event.sessionInstanceId ?? session.instanceId,
        })?.inputs : undefined;
      const pendingSilentHandoff = captureHandoff && !deliveredInputs
        ? deps.capturePendingSilentHandoff?.(sessionId, {
          sessionTurnGeneration: event.sessionTurnGeneration,
          sessionInstanceId: event.sessionInstanceId ?? session.instanceId,
        }) : undefined;
      const handedOver = prepared && handTerminalToCoordinator(sessionId, event, session);
      if (prepared) {
        if (handleInteractionDismissedEvent(dismissedPorts, session, event)) return;
        if (event.type === 'image' && event.source === 'codex' && deps.deliverCodexGeneratedImage) {
          if (!isQuietScheduledOutput(event)) session.holdEventStream(deps.deliverCodexGeneratedImage(sessionId, event));
          return;
        }
      }
      const turn = turns.get(sessionId);
      if (!turn || turn.session !== session || !deps.isCurrent()) return;
      const contextSnapshot = contextSnapshotForEvent(session, event);
      const recordContextSnapshot = () => {
        if (!contextSnapshot) return;
        rememberRotationContext(session, event, contextSnapshot.contextTokens);
        void recordHostContextSnapshot(sessionId, contextSnapshot.contextTokens, contextSnapshot.contextWindow);
      };
      if (event.turnScope !== 'background') {
        if (event.hostProjection) return;
        if (typeof event.sessionTurnGeneration === 'number' && (typeof turn.generation === 'number'
          ? event.sessionTurnGeneration !== turn.generation : event.sessionTurnGeneration === turn.previousGeneration)) {
          recordTurnUsage(session, event, history, undefined);
          return;
        }
        if (turn.assertMarkerCurrent && !turn.exclusiveReservation) return;
        if (turn.exclusiveKind === 'Learn' && turn.terminal && !isTurnContinuationBoundaryEvent(event)
          && (event.type === 'done' || isTerminalTurnErrorEvent(event) || (event.type === 'status' && event.data?.isRunning === false))
          && event.sessionInstanceId === session.instanceId && event.sessionTurnGeneration === turn.generation) {
          confirmLearnDrain(turn, session, history);
        }
        if (!turn.terminal && silentStop?.schedule(session, event) === 'duplicate') return;
        noteBackgroundActivity(session, event);
        noteUsageTurnState(session, event);
        if (deps.productTurn && event.type === 'status' && event.data && isForegroundRunningStatus(event.data, event)) {
          const isNewForegroundTurn = !listActivityInTurn.has(sessionId);
          if (isNewForegroundTurn || event.sessionTurnGeneration !== undefined) {
            deps.productTurn.listActivity.start(sessionId, activityIdentity(session, event));
          }
          if (isNewForegroundTurn) {
            deps.productTurn.noteWorkerTurnStarted?.(sessionId);
          }
          listActivityInTurn.add(sessionId);
        }
        if (event.type === 'status' && event.data?.isRunning === true
          && !(event.source === 'codex' && event.data?.manualCompact === true)) {
          deps.memoryReceipts?.observeTurn(session, event.sessionTurnGeneration, history);
          deps.turnNotificationRegistry?.bindProjectKey?.(
            sessionId,
            sessionHostProjectKey({
              workingDir: session.workDir,
              projectDir: session.projectDir,
              workspaceKind: session.workspaceKind,
              remoteHostId: session.remoteHostId,
            }),
          );
          if (typeof event.sessionTurnGeneration === 'number') {
            deps.turnNotificationRegistry?.bindTurnGeneration(sessionId, event.sessionTurnGeneration);
          }
        }
        if (turn.terminal) {
          if (event.type === 'status') recordContextSnapshot();
          if (event.type === 'done' && !isTurnContinuationBoundaryEvent(event)) settleGitBaseline(sessionId, turn, 'end');
          else if (isTerminalTurnErrorEvent(event)) settleGitBaseline(sessionId, turn, 'abort');
          recordTurnUsage(session, event, history, undefined);
          return;
        }
        if (turn.observeExclusiveEvent && event.sessionInstanceId === session.instanceId
          && event.sessionTurnGeneration === turn.generation) {
          if (silentStop?.isScheduled(event)) {
            turn.exclusiveSilentStop = event;
            turn.observeExclusiveEvent(event, 'segment');
          } else {
            turn.observeExclusiveEvent(event);
          }
        }
      }
      if (event.turnScope === 'background') noteBackgroundActivity(session, event);
      if (event.type === 'compact_boundary') wireNotes.compact(sessionId);
      noteTurnDiffEvent(sessionId, event, session.remoteHostId !== null);
      if (event.type === 'turn_diff') return;
      if (turn.changeRecordStarted && event.type === 'done' && !isTurnContinuationBoundaryEvent(event)) {
        const rawTurn = event.data?.raw;
        if (event.data?.silentStop === true) { if (!silentStop?.isScheduled(event)) void finalizeTurnChangeSet(sessionId, null, 'complete'); }
        else void finalizeTurnChangeSet(sessionId, typeof rawTurn?.id === 'string' ? rawTurn.id : null,
          rawTurn && rawTurn.status !== 'completed' ? 'partial' : 'complete');
      }
      if (turn.changeRecordStarted && isTerminalTurnErrorEvent(event)) void finalizeTurnChangeSet(sessionId, null, 'partial');
      deps.memoryReceipts?.observeEvent(session, event, history);
      const stream = history.event(session, event);
      const steps = autoResumeStepDeps();
      if (steps) noteAutoResumeProgress(steps, session, event);
      deps.observeTurnEvent?.(session, event);
      const gatewayKeyRejected = isGatewayProxyTokenRecoveryErrorEventForProvider(getSessionProvider(sessionId), event);
      if (gatewayKeyRejected) deps.reportAgentCindyGatewayKeyRejected?.();
      const fields = { ...stream, ...turnStreamFields(turn) };
      if (silentStop?.isScheduled(event)) fields.silentStopPending = true;
      if (handedOver && event.turnScope !== 'background' && isTerminalTurnErrorEvent(event)) {
        const pending = deps.autoResumePendingOf?.(sessionId, turn.resumeOf ?? turn.clientId);
        if (pending) {
          fields.autoResumePending = pending;
          turn.groupResumeHeld = true;
        }
      }
      const productOwner = deps.productTurn && (event.type === 'done' || isTerminalTurnErrorEvent(event))
        && event.turnScope !== 'background' && !isTurnContinuationBoundaryEvent(event)
        ? guardProductTurn(sessionId, () => deps.productTurn.capture(session, event, preTerminalDeliveredTurn)) : null;
      const recoveryTerminal = recovery && !turn.assertMarkerCurrent && event.type === 'error' && isTerminalTurnErrorEvent(event)
        && event.turnScope !== 'background'
        ? { session, event, history, fields, isStopping: deps.isStoppingRuntime(), isGatewayProxyTokenRecovery: gatewayKeyRejected,
          deferProductTurn: () => { if (productOwner) deps.productTurn.defer(productOwner); },
          notifyProductTurn: () => {
            if (productOwner) deps.productTurn.interrupt(sessionId, productOwner);
            if (turn.groupInputId && !turn.interruptedByShutdown && deps.isCurrent()) {
              void history.drain().then(() => {
                if (history.hasFailedWrites() || !deps.isCurrent()) return;
                deps.onGroupRecoveryFailed?.({ sessionId, activeInputClientId: turn.groupInputId, outcome: 'error', resultText: '',
                  failureCode: botGroupRuntimeFailureCode(event.data),
                  failureDiagnostic: buildBotGroupLocalFailureDiagnostic(event.data, 'runtime', sessionId),
                  readOnlyEngineUnsupported: isReadOnlyEngineUnsupportedError(event.data) });
              });
            }
          } }
        : null;
      const isSuccessfulForegroundDoneForSilence =
        event.type === 'done' &&
        event.turnScope !== 'background' &&
        !isTurnContinuationBoundaryEvent(event) &&
        !isTerminalTurnErrorEvent(event) &&
        !silentStop?.isScheduled(event) &&
        isSuccessfulAssistantReplyDoneData(event.data) &&
        (event.source !== 'codex' || history.isSuccessfulCodexDoneEventData(event.data));
      if (isSuccessfulForegroundDoneForSilence) {
        event = stampTurnCompletionPolicy(deps.turnNotificationRegistry, sessionId, event);
        if (!session.remoteHostId && !event.runtimeRecovery) {
          const providerId = getSessionProvider(sessionId);
          if (providerId && session.model) {
            const binding = session.agentDeviceId ? null : peekModelGroupSessionBinding(sessionId);
            const bindingAccountId = binding && binding.pickedKey.split('\u0000')[1] === providerId
              ? modelGroupCandidateAccountId(binding.pickedKey)
              : undefined;
            const accountId = session.agentDeviceId
              ? undefined
              : peekSessionSubscriptionPoolAccountId(sessionId)
                ?? readSessionBoundSubscriptionAccount(sessionId, providerId)
                ?? bindingAccountId;
            clearRouteSourceFailure(activeOwnerScopeKey(), {
              agentKind: dbKind(session.agentKind),
              providerId,
              model: session.model,
              ...(session.agentDeviceId ? { agentDeviceId: session.agentDeviceId } : {}),
              ...(accountId ? { accountId } : {}),
            });
          }
        }
      }
      const claim = recoveryTerminal ? recovery.claim(recoveryTerminal) : 'idle';
      if (claim === 'idle') publishAgentEvent(deps.hub, sessionId, event, fields);
      recordContextSnapshot();
      if (deps.productTurn && event.type === 'status' && event.data?.isRunning === false && event.turnScope !== 'background'
        && !isTurnContinuationBoundaryEvent(event) && listActivityInTurn.delete(sessionId)
        && event.turnOrigin?.kind !== 'goal' && !isSilencedTurnEvent(sessionId, event)) {
        deps.productTurn.listActivity.end(sessionId, { identity: activityIdentity(session, event), statusOnly: true,
          hold: deps.isAutoResumeHeld?.(sessionId) === true });
      }
      if (event.type === 'done' && !isTurnContinuationBoundaryEvent(event)
        && (!turn.exclusiveReservation || !silentStop?.isScheduled(event))) settleGitBaseline(sessionId, turn, 'end');
      if (isTerminalTurnErrorEvent(event)) settleGitBaseline(sessionId, turn, 'abort');
      const usageSlot = { consumed: undefined };
      if ((event.type === 'done' || isTerminalTurnErrorEvent(event))
        && (event.turnScope === 'background' || isTurnContinuationBoundaryEvent(event))) settleTurnBoundary(sessionId, history, event, usageSlot);
      if (event.type === 'done' && isTurnContinuationBoundaryEvent(event)) deps.onContinuationBoundary?.(sessionId);
      if ((event.type === 'done' || isTerminalTurnErrorEvent(event))
        && event.turnScope !== 'background' && !isTurnContinuationBoundaryEvent(event)) {
        if (silentStop?.isScheduled(event)) {
          if (productOwner) guardProductTurn(sessionId, () => settleProductTurn(session, event, productOwner, claim));
          settleSilentStopSegment(sessionId, turn, session, history, event, usageSlot);
          recordTurnUsage(session, event, history, usageSlot.consumed);
          return;
        }
        silentStop?.supersede(sessionId);
        deps.recordTurnInboxPolicy?.(sessionId, event.agentMeta?.turnInboxPolicy);
        turn.terminalMeta = { sessionTurnGeneration: event.sessionTurnGeneration,
          sessionInstanceId: event.sessionInstanceId };
        if (turn.resumeOf !== undefined && !fields.autoResumePending) deps.resumeAnswered?.(sessionId, turn.resumeOf);
        const error = event.type === 'error'
          ? event.data?.message || event.message || (typeof event.data === 'string' ? event.data : 'Agent error')
          : undefined;
        if (handedOver) turn.terminalHandedOver = true;
        if (productOwner) guardProductTurn(sessionId, () => settleProductTurn(session, event, productOwner, claim));
        if (isSuccessfulForegroundDoneForSilence && event.agentMeta?.silentCompletion === true &&
          !event.agentMeta.quietArchivePending && claim === 'idle' && !deps.isAutoResumeHeld?.(sessionId) &&
          !turn.abortRequested && !deps.isStoppingRuntime()) {
          const completedAt = Date.now();
          pendingSilentHandoff?.(clientId => history.markSilentHandoffCompleted(sessionId, clientId, completedAt));
          for (const input of deliveredInputs ?? []) {
            if (input.sourceKind === 'session') {
              history.markSilentHandoffCompleted(sessionId, input.clientId, completedAt);
            }
          }
        }
        void finish(sessionId, turn, error, event, claim !== 'idle', usageSlot, productOwner);
        if (claim === 'idle' && !deps.isAutoResumeHeld?.(sessionId) && deps.turnNotificationRegistry) {
          const silencedOnPurpose =
            deps.turnNotificationRegistry.getActiveRecord(sessionId)?.explicitOverride === 'silent';
          const settled = deps.turnNotificationRegistry.settleTurn(
            sessionId,
            isSuccessfulForegroundDoneForSilence ? 'done' : 'error',
            event.sessionTurnGeneration,
          );
          const { quietArchive, turnToken, quietArchiveAttempt } = settled;
          if (settled.silenced && silencedOnPurpose && turnInputClientIds.length) {
            void history.markTurnTriggersSilenced(sessionId, turnInputClientIds);
          }
          if (settled.silenced && quietArchive && turnToken && deps.onQuietSilentTurnArchive) {
            const excludeRunId = event.turnOrigin?.kind === 'scheduler' ? event.turnOrigin.runId : undefined;
            void turn.settlement.then(() => {
              if (deps.isCurrent()) {
                deps.onQuietSilentTurnArchive(sessionId, quietArchive, turnToken, excludeRunId, quietArchiveAttempt);
              } else {
                quietArchiveAttempt?.finish();
              }
            }, () => {
              quietArchiveAttempt?.finish();
              deps.onSilentTurnSettled?.(sessionId, turnToken);
            });
          } else {
            quietArchiveAttempt?.finish();
            if (!settled.silenced && settled.presetSilent) {
              deps.onPresetSilentTurnNotified?.(sessionId);
            }
            if (settled.turnToken) {
              deps.onSilentTurnSettled?.(sessionId, settled.turnToken);
            }
          }
        }
        if (claim !== 'idle') recovery.settle(recoveryTerminal, claim, () => turn.settlement);
      }
      recordTurnUsage(session, event, history, usageSlot.consumed);
    };
    const stopPluginEvents = deps.getTaskRuntimePlugins?.()?.observeSession?.(session, {
      isStaleTerminal: event => isFencedStaleTerminalEvent(deps.staleTerminals, sessionId, event),
      hasPendingQueuedWork: deps.silentStopCoordinator?.hasPendingQueuedWork });
    const unsubscribe = session.onEvent(event => {
      deps.noteTurnEvidence?.(session, event);
      const projected = projectScheduledGroupOutput(event, handleEvent);
      if (projected) handleEvent(projected);
    });
    const unsubscribeStatus = session.onStatusChange?.(status => {
      if (status === 'closed' && bindings.get(sessionId)?.session === session) {
        releaseBinding(sessionId);
        confirmLearnDrain(turns.get(sessionId), session, history, 'closed');
        deps.onSessionClosed?.(sessionId);
      }
    });
    const unsubscribeRecovery = session.onRuntimeRecovery?.(event => {
      if (!deps.isCurrent() || bindings.get(sessionId)?.session !== session) return;
      const localized = localizeRuntimeRecoveryEvent(event, runtimeRecoveryText);
      const stream = history.event(session, localized);
      publishAgentEvent(deps.hub, sessionId, localized, stream);
    });
    bindings.set(sessionId, { session, stopPluginEvents,
      unsubscribe: () => { stopPluginEvents?.(); unsubscribe(); unsubscribeStatus?.(); unsubscribeRecovery?.(); } });
    deps.productTurn?.rebind(sessionId, session);
  }

  async function readExecutionSession(id) {
    return (await readSelectedExecutionSession(id)).row;
  }

  async function readSelectedExecutionSession(id) {
    deps.assertCurrent();
    const row = await deps.readSession(id);
    deps.assertCurrent();
    const group = deps.providerGroupSend?.claim(id, row) ?? null;
    assertHostTaskExecutionSupported(group && row.agentDeviceId && !deps.admitsGroupDevice?.(id, row.agentDeviceId)
      ? { ...row, id, agentDeviceId: null } : { ...row, id });
    await deps.getOrca?.()?.assertLocalExecution(id, row);
    deps.assertCurrent();
    if (!group) assertLocalProvider(id, row);
    return { row, group };
  }

  async function assertPiSkillPreparationReady(id, dir, assertCurrent, maySwitchHarness = false) {
    assertCurrent();
    const row = await deps.readSession(id);
    assertCurrent();
    if (row.source === 'review' || row.workingDir !== dir || row.remoteHostId || row.agentDeviceId || row.orcaRole ||
        (!maySwitchHarness && makerKind(row.agentKind) !== 'pi') ||
        turns.get(id)?.running || deps.getMaker()?.getSession(id)?.isTurnRunning?.()) {
      throwIpcError('PRECONDITION_FAILED', maySwitchHarness ? 'The selected Pi route is not ready' : 'Pi session is unavailable');
    }
    assertHostTaskExecutionSupported(row);
    assertLocalProvider(id, row);
  }

  async function persistStartedSessionProvider(session, opts, assertAccess, runtimeOverride = null, settleAccess) {
    let accessSettled = false;
    try {
      await settleAccess?.();
      accessSettled = true;
      const db = getDbClient().drizzle;
      await persistAndHydrateSessionProvider({
        sessionId: session.id,
        providerId: runtimeOverride ? undefined : opts.providerId,
        updateProviderId: async (targetSessionId, providerId) => {
          deps.assertCurrent();
          const update = db.update(sessions).set({ providerId }).where(eq(sessions.id, targetSessionId));
          assertAccess?.();
          update.run();
        },
        readProviderId: async (targetSessionId) => {
          const [pRow] = await db
            .select({ providerId: sessions.providerId })
            .from(sessions)
            .where(eq(sessions.id, targetSessionId))
            .limit(1);
          return pRow?.providerId;
        },
        hydrateSessionProvider: (...args) => { assertAccess?.(); hydrateSessionProvider(...args); },
      });
    } catch (err) {
      log.warn('session provider persistence failed; refusing task startup', {
        sessionId: session.id,
        error: err instanceof Error ? err.message : String(err),
      });
      await deps.getMaker().closeSessionIfCurrent(session, 'requested', { onlyIfIdle: true }).catch((closeError) => {
        log.warn('failed to close task after provider persistence failure', {
          sessionId: session.id, error: String(closeError),
        });
      });
      if (!accessSettled) throw err;
      throwIpcError('PRECONDITION_FAILED', 'Could not save the selected model provider. Retry the task.');
    }
  }

  async function readAutoReviewHistory(id) {
    deps.assertCurrent();
    await historyFor(id).drain();
    deps.assertCurrent();
    const owner = deps.getOwner?.();
    const session = deps.getMaker()?.getSession(id);
    const rows = await (deps.readAuthorizationHistory
      ? deps.readAuthorizationHistory(id)
      : owner && session?.stablePermissionModeState?.mode === 'auto' && !session.remoteHostId && !session.agentDeviceId
        ? readWorkerAutoReviewHistoryPage(id, owner, null)
        : readAutoReviewHistoryPage(id, null));
    deps.assertCurrent();
    return rows;
  }

  function releaseRuntimeBinding(id) {
    deps.interactions?.detach(id);
    releaseBinding(id);
    bindings.get(id)?.unsubscribe();
    bindings.delete(id);
    wireNotes.reset(id);
  }

  async function closeRuntime(id, onlyIfCurrent = false, reason = 'requested') {
    const maker = deps.getMaker();
    const session = maker.getSession(id);
    const turn = turns.get(id);
    const archiveClose = reason === 'orca-archive' ? maker.closeSession(id, reason) : undefined;
    releaseRuntimeBinding(id);
    if (archiveClose) await archiveClose;
    else if (onlyIfCurrent && session) await maker.closeSessionIfCurrent(session, 'runtime-refresh');
    else await maker.closeSession(id);
    await histories.get(id)?.drain();
    if (session) confirmLearnDrain(turn, session, histories.get(id), 'closed');
  }

  async function refreshRuntimeIfIdle(id) {
    const maker = deps.getMaker();
    const session = maker.getSession(id);
    if (!session) return true;
    if (session.hasStartedClosing() || (deps.interactions?.pending(id)?.length ?? 0) > 0) return false;
    const turn = turns.get(id);
    const closing = maker.closeSessionIfCurrent(session, 'runtime-refresh', { onlyIfIdle: true });
    if (!session.hasStartedClosing()) {
      await closing;
      return false;
    }
    releaseRuntimeBinding(id);
    await closing;
    await histories.get(id)?.drain();
    confirmLearnDrain(turn, session, histories.get(id), 'closed');
    return true;
  }

  function bindTurnSession(id, session) {
    const turn = turns.get(id);
    turn?.check();
    if (turn) { turn.session = session; turn.dbKind = dbKind(session.agentKind); }
    listen(id, session);
  }

  function behindDurableWrites(id, label, fn) {
    return historyFor(id).enqueueDurableWrite(label, () => Promise.resolve().then(fn)
      .then(value => ({ value }), error => ({ error })))
      .then(result => { if ('error' in result) throw result.error; return result.value; });
  }

  const reconcileCreateOptsWithDb = createSessionOptionsReconciler({ log, readSession: readExecutionSession });
  const workingDirectory = createHostWorkingDirectory({
    stat: deps.statDirectory,
    readBoundWorkingDir: async id => [deps.getMaker().getSession(id)?.workDir || null,
      await readExecutionSession(id).then(row => row.workingDir ?? null, () => null)],
    readSessionWorktreeMeta: async id => {
      const row = await deps.readSession(id);
      return row ? { worktreePath: row.worktreePath ?? null, projectDir: row.projectDir ?? null } : null;
    },
    listActiveSessions: () => deps.getMaker().listActiveSessions?.() ?? [],
    isCurrent: () => deps.isCurrent?.() !== false && !deps.isStoppingRuntime?.(),
    isProfileHeld: deps.isProfileHeld,
    restoreManagedWorktree: deps.restoreManagedWorktree,
    ensureAttachedWorktreeReady: async (id, dir) => {
      if (deps.ensureAttachedWorktreeReady) {
        return deps.ensureAttachedWorktreeReady(id, dir);
      }
      const row = await readExecutionSession(id).catch(() => null);
      if (!row?.worktreePath || !getManagedWorktreeBasePath(path.resolve(row.worktreePath).replace(/\\/g, '/'))) {
        return { status: 'ready' };
      }
      return { status: 'retry', worktreePath: row.worktreePath };
    },
    log,
  });
  const statDirectory = workingDirectory.statDirectory;
  const undispatchedInputs = new Map();
  const undeliveredSharedHandoffs = new Map();
  const holdsRestoredInputs = async sessionId => Boolean(deps.getOwner?.()) && hasPendingSharedRecoveryHandoff(sessionId);
  const noteInputDispatch = (sessionId, turn, outcome) => {
    if (outcome === 'accepted') {
      undeliveredSharedHandoffs.delete(sessionId);
      undispatchedInputs.delete(sessionId);
      return;
    }
    const ownIds = [turn.clientId, turn.sendOpts.persistUserMessage?.clientId,
      ...(turn.sendOpts[QUEUED_TURN_BATCH] ?? []).map(row => row?.clientId)].filter(Boolean);
    const record = undispatchedInputs.get(sessionId) ?? { attempts: new Map(), maybeSent: new Set() };
    const lineage = new Set(outcome === 'unsent' ? ownIds : []);
    for (const id of [...ownIds, ...deps.activeInputClientIds?.(sessionId) ?? []]) {
      for (const earlier of record.attempts.get(id) ?? []) lineage.add(earlier);
    }
    for (const id of ownIds) {
      record.attempts.set(id, lineage);
      if (outcome === 'unknown') record.maybeSent.add(id);
    }
    undispatchedInputs.delete(sessionId);
    if (record.attempts.size > UNSENT_ATTEMPTS_PER_TASK) return;
    undispatchedInputs.set(sessionId, record);
    if (undispatchedInputs.size > UNSENT_TASKS) undispatchedInputs.delete(undispatchedInputs.keys().next().value);
  };
  const withoutUndispatchedInput = (sessionId, page) => {
    const record = undispatchedInputs.get(sessionId);
    if (!record) return page;
    const excluded = new Set((deps.activeInputClientIds?.(sessionId) ?? [])
      .flatMap(id => [...record.attempts.get(id) ?? []])
      .filter(id => !record.maybeSent.has(id)));
    return { ...page, messages: page.messages.filter(message =>
      !(message.role === 'user' && message.clientId && excluded.has(message.clientId))) };
  };
  const releaseStaleRebuiltSession = async ({ grant, session }) => {
    try {
      grant.assertCurrent();
    } catch (error) {
      await withRehydrateCloseSuppressed(session.id, () => deps.getMaker().closeSessionIfCurrent(session, 'runtime-refresh'));
      throw error;
    }
  };
  const captureSharedGrant = agentDeviceId => {
    try {
      const assertCaptured = deps.captureSharedAccess(agentDeviceId);
      return { agentDeviceId, assertCurrent: () => {
        try {
          assertCaptured();
        } catch {
          throwIpcError('PRECONDITION_FAILED', 'Shared access changed while this message was being prepared; send it again');
        }
      } };
    } catch (error) {
      return { agentDeviceId, assertCurrent: () => { throw error; } };
    }
  };
  const sharedResumeRecoveryDeps = (assertStartCurrent, expectedRoute, onCommitted) => {
    const owner = deps.getOwner();
    const assertCurrent = () => {
      assertStartCurrent();
      if (!owner || deps.getOwner() !== owner) throw new Error('Host account changed during resume recovery');
    };
    return {
      assertCurrent,
      readGeneration: id => deps.pendingHandoff.readGeneration(id),
      getSessionRow: async id => {
        await histories.get(id)?.drain();
        assertCurrent();
        const [row] = await owner.client.drizzle.select().from(sessions).where(eq(sessions.id, id)).limit(1);
        return row;
      },
      listMessages: async id => withoutUndispatchedInput(id, await readReplayHistoryPage(id)),
      resolveHandoffWindow: (id, route) => deps.resolveSharedHandoffWindow?.(id, route) ?? null,
      commit: async (id, handoff, meta) => {
        const committed = await commitContextRebuildWithPorts({
          now: Date.now,
          createId: randomUUID,
          tx: (name, args) => {
            assertCurrent();
            return owner.client.tx(name, args);
          },
        }, id, handoff, { ...meta, expectedRoute });
        onCommitted();
        deps.pendingHandoff.reload(id);
        return committed;
      },
      setPending: (id, handoff, generation) => deps.pendingHandoff.set(id, handoff, generation),
      publish: id => deps.hub.publish({ type: 'session_changed', sessionId: id, patch: { sdkSessionId: null, contextTokens: 0 } }),
    };
  };
  const transactionDeps = {
    planOrcaRosterNote: id => orcaTeamRosterNotes.plan(id),
    applyPendingAgentSwitch: deps.applyPendingAgentSwitch,
    prepareCleanSafetyRebuild: deps.prepareCleanSafetyRebuild,
    readDispatchRoute: deps.readDispatchRoute,
    prepareUnhealthySession: deps.prepareUnhealthySession,
    prepareRuntimeTurn(id, message, signal) {
      const turn = turns.get(id);
      if (!turn) return;
      return deps.getTaskRuntimePlugins?.()?.prepareRuntimeTurn(id, message, signal, turn.check);
    },
    prepareRuntimePrompt: id => deps.getTaskRuntimePlugins?.()?.prepareTaskPromptForSend(id),
    composeRuntimeContext: (id, text, signal) => deps.getTaskRuntimePlugins?.()?.composeRuntimeContext(id, text, signal),
    getResolvedMainLocale: deps.getResolvedMainLocale ?? (() => null),
    getMainClassicalStyle: deps.getMainClassicalStyle ?? (() => DEFAULT_CLASSICAL_REPLY_STYLE),
    readAutoReviewHistory,
    readMcpAppModelContext: deps.readMcpAppModelContext ?? (async () => ({ text: '', async assertCurrent() {}, consume() {} })),
    getSession: id => deps.getMaker().getSession(id),
    closeSession: id => closeRuntime(id),
    closeSessionIfCurrent: id => closeRuntime(id, true),
    preflightBotRuntimeResources: async opts => { await readExecutionSession(opts.id); },
    getSessionMeta: id => deps.getMaker().getSessionMeta(id),
    ensureRemoteReadyForSessionStart: async ({ session, createOpts }) => {
      const deviceId = session?.agentDeviceId ?? createOpts?.agentDeviceId;
      const stored = deviceId || session?.remoteHostId || createOpts?.remoteHostId
        ? await readExecutionSession(session?.id ?? createOpts?.id) : undefined;
      if (session) assertHostTaskExecutionSupported(session, stored ?? session);
      if (createOpts) assertHostTaskExecutionSupported(stored && !turns.get(createOpts.id)?.group
        ? { ...createOpts, agentDeviceId: stored.agentDeviceId } : createOpts, stored ?? createOpts);
    },
    checkWorkDirExists: async (id, workingDir, agentKind, remoteHostId, options) => {
      const row = await readExecutionSession(id);
      if (row.remoteHostId) {
        assertHostTaskExecutionSupported({ remoteHostId, agentKind, workingDir }, row);
        return true;
      }
      return workingDirectory.checkWorkDirExists(id, workingDir, agentKind, remoteHostId, options);
    },
    resolveRecoveredWorkingDir: workingDirectory.resolveRecoveredWorkingDir,
    isPersistedWorktreeFallback: workingDirectory.isPersistedWorktreeFallback,
    peekWorkingDirectoryRecoveryNote: workingDirectory.peekWorkingDirectoryRecoveryNote,
    consumeWorkingDirectoryRecoveryNote: workingDirectory.consumeWorkingDirectoryRecoveryNote,
    statDirectory,
    readSessionWorkingDirFromDb: async id => (await readExecutionSession(id)).workingDir ?? null,
    readSessionWorkingDirState: async id => ({ exists: true, workingDir: (await readExecutionSession(id)).workingDir ?? null }),
    isOrcaMcpHydrated: id => deps.getOrca?.()?.isHydrated(id) ?? true,
    synthesizeOrcaVendorOptionsFromDb: async (id, opts) => {
      const row = await readExecutionSession(id);
      assertHostTaskExecutionSupported(opts, row);
      return deps.getOrca?.()?.synthesize(id, opts, row) ?? false;
    },
    markOrcaRoleIfNeeded: async (id, role) => {
      if (role && (await readExecutionSession(id)).orcaRole !== role)
        throwIpcError('PERMISSION_DENIED', 'Task collaboration role changed');
    },
    buildCreateOptsWithStderr: createSessionStderrOptions(log),
    readSessionExtraDirsFromDb: deps.readSessionExtraDirs ?? (async () => []),
    readSessionWritableDirsFromDb: deps.readSessionWritableDirs ?? (async () => []),
    withRehydrateCloseSuppressed,
    bootstrapSession: async (opts, assertAccess, nativeHistoryResume = false, routeStartupSignal) => {
      const previous = turns.get(opts.id);
      const turn = previous?.running ? previous : undefined;
      turn?.check();
      assertAccess?.();
      turn?.rebuiltGrant?.assertCurrent();
      if (nativeHistoryResume) opts.vendorOptions = { ...opts.vendorOptions, _cindyRequireNativeResume: true };
      const preparing = (async () => {
        const stored = await readExecutionSession(opts.id);
        if (opts.agentDeviceId === undefined && isDeviceAgentTask(stored)) opts.agentDeviceId = stored.agentDeviceId;
        assertHostTaskExecutionSupported(opts, stored);
        if (!stored.remoteHostId) await prepareDirectoryGrantsForBootstrap(opts, {
          preservePersistedGrants: true,
          statDirectory,
          readPersistedWritableDirs: deps.readSessionWritableDirs ?? (async () => []),
          persistExistingSession: async () => { throw new Error('Host must not rewrite directory grants at startup'); },
        });
        deps.assertCurrent();
        assertAccess?.();
        turn?.check();
        opts.resumeSessionId = opts.resumeSessionId ?? (opts.agentKind === makerKind(stored.agentKind) ? stored.sdkSessionId || undefined : undefined);
        const runtimeOverride = applySessionRuntimeOverrideForStart(opts, false);
        if (!opts.agentDeviceId && !opts.remoteHostId) await deps.admitLocalRoute(opts);
        assertAccess?.();
        turn?.check();
        const turnSignal = turn?.sendOpts.signal;
        const signal = routeStartupSignal && turnSignal ? AbortSignal.any([routeStartupSignal, turnSignal])
          : routeStartupSignal ?? turnSignal;
        const taskPlugins = deps.getTaskRuntimePlugins?.();
        const startOpts = { ...opts };
        if (isProviderShareAgentDeviceId(startOpts.agentDeviceId) && await holdsRestoredInputs(opts.id)) {
          undeliveredSharedHandoffs.set(opts.id, undeliveredSharedHandoffs.get(opts.id) ?? new Set());
        }
        undeliveredSharedHandoffs.get(opts.id)?.add(turn?.clientId);
        const start = async () => {
          if (undeliveredSharedHandoffs.has(opts.id)) await deps.persistInputHold?.(opts.id);
          return runOutsideSharedTaskInvokeContext(() => taskPlugins
            ? taskPlugins.createSessionWithRuntimePlugins({ ...startOpts }, signal)
            : deps.getMaker().createSession({ ...startOpts }, signal));
        };
        const recoversSharedResume = startOpts.agentKind === 'codex'
          && isProviderShareAgentDeviceId(startOpts.agentDeviceId)
          && !nativeHistoryResume && !turn?.group && !stored.botId && !stored.orcaRole
          && Boolean(startOpts.resumeSessionId && deps.pendingHandoff && deps.getOwner && deps.captureSharedAccess);
        let rebuiltGrant;
        const grant = recoversSharedResume ? turn?.sharedGrant ?? captureSharedGrant(startOpts.agentDeviceId) : null;
        const session = await (recoversSharedResume
          ? withSharedSessionResumeRecovery(startOpts, start, sharedResumeRecoveryDeps(() => {
            deps.assertCurrent();
            assertAccess?.();
            turn?.check();
            signal?.throwIfAborted();
            if (grant.agentDeviceId !== startOpts.agentDeviceId) throw new Error('Task computer changed during resume recovery');
            grant.assertCurrent();
          }, {
            agentKind: 'codex',
            agentDeviceId: startOpts.agentDeviceId,
            providerId: startOpts.providerId ?? null,
            model: startOpts.model,
          }, () => {
            undeliveredSharedHandoffs.set(opts.id, new Set([turn?.clientId]));
            rebuiltGrant = grant;
            if (turn) turn.rebuiltGrant = grant;
          }))
          : start()).catch(error => {
            (turn?.rebuiltGrant ?? grant)?.assertCurrent();
            throw error;
          });
        const boundGrant = turn?.rebuiltGrant ?? rebuiltGrant;
        if (boundGrant) {
          const rebuilt = { grant: boundGrant, session };
          await releaseStaleRebuiltSession(rebuilt);
          if (turn) turn.rebuilt = rebuilt;
        }
        opts.resumeSessionId = startOpts.resumeSessionId;
        opts.vendorOptions = startOpts.vendorOptions;
        if (turn?.groupAccountKey) liveGroupAccount.set(session, turn.groupAccountKey);
        deps.assertCurrent();
        turn?.check();
        if (opts.requireRemoteRuntimeSelection) assertAccess?.();
        else await persistStartedSessionProvider(session, opts, assertAccess, runtimeOverride);
        if (typeof opts.modelGroupStartToken === 'string' && opts.modelGroupStartToken) {
          deps.onModelGroupSessionAttached?.(opts.id, opts.modelGroupStartToken);
        }
        turn?.check();
        rememberLiveSessionSettings(session, opts);
        installSessionReadHint(session);
        setSessionProvider(opts.id, opts.providerId ?? null);
        wireNotes.reset(opts.id);
        if (turn) bindTurnSession(opts.id, session);
        else listen(opts.id, session);
        return { session, didInjectOrcaInstructions: false, didInjectProjectContext: false };
      })();
      if (turn) {
        turn.preparing = preparing;
        if (turn.group) preparing.catch(error => turn.reportStartFailure?.(error));
      }
      return preparing;
    },
    broadcastSessionCreated: id => deps.hub.publish({ type: 'session_changed', sessionId: id }),
    readReplyQuoteNote,
    readBotThreadNote: readBotDmThreadContextNote,
    prepareSendUserMessage: deps.prepareUserMessage ?? prepareHostUserMessage,
    ...(deps.materializeDirectSendOssAttachments
      ? { materializeDirectSendOssAttachments: deps.materializeDirectSendOssAttachments }
      : {}),
    captureCindyLearnInvocation: deps.captureCindyLearnInvocation ?? createHostLearnInvocationCapture({ getMaker: deps.getMaker }),
    createDbMessage: async (id, message, options) => {
      const turn = turns.get(id);
      turn?.check();
      const autoResume = deps.getAutoResume?.();
      if (!autoResume) throw new Error('user row write requires the auto-resume runtime (input-queue.mjs)');
      const created = await autoResume.createUserMessage(id, { ...message, agentKind: turn?.dbKind }, options);
      if (turn && message?.role === 'user' && turn.sendOpts?.persistUserMessage?.autoResume !== true) {
        turn.userMessagePersisted = true;
      }
      return created;
    },
    isSessionRunningError,
    reconcileCreateOptsWithDb,
    readWorkingDirectoryRecoveryCreateOpts: async id => {
      const stored = await readExecutionSession(id);
      const turn = turns.get(id);
      if (!turn?.running || !turn.createOpts) return deps.storedSessionOptions(stored);
      return { ...turn.createOpts, workingDir: stored.workingDir,
        resumeSessionId: turn.createOpts.agentKind === makerKind(stored.agentKind) ? stored.sdkSessionId || undefined : undefined };
    },
    readScheduledPermissions: async id => {
      const row = await readExecutionSession(id);
      return { permissionMode: row.permissionMode, planModeEnabled: row.planModeEnabled };
    },
    assertScheduledDispatchRoute: async id => { await readExecutionSession(id); },
    beforeProviderStart: async id => {
      assertTaskAcceptsInput(id);
      deps.getTaskRuntimePlugins?.()?.assertTaskPromptCurrent(id);
      const turn = turns.get(id);
      turn.check();
      turn.rebuiltGrant?.assertCurrent();
      await turn.sendOpts.beforeProviderStart?.();
      const stored = await readExecutionSession(id);
      assertLocalProvider(id, turn.createOpts);
      turn.check();
      historyFor(id).noteTurnStarted(id);
      const reopensInterruptedTurn = !turn.carriesUnclosedUndispatchedMarker
        && typeof stored?.activeTurnStartedAt === 'number'
        && stored.activeTurnStartedAt > (stored.lastTurnEndedAt ?? 0);
      await deps.markStarted?.(id);
      if (deps.markStarted && !turn.markerWritten) {
        turn.markerWritten = true;
        turn.reopensInterruptedTurn = reopensInterruptedTurn;
      }
      turn.check();
    },
    assertBeforeVendorDispatch: id => {
      assertTaskAcceptsInput(id);
      const turn = turns.get(id);
      turn.check();
      turn.rebuiltGrant?.assertCurrent();
      assertLocalProvider(id, turn.createOpts);
    },
    onProviderDispatch: id => {
      const turn = turns.get(id);
      if (turn?.running) {
        turn.vendorDispatchStarted = true;
        turn.providerDispatchRejected = false;
        turn.providerDispatchRejectionMessage = undefined;
      }
    },
    onProviderDispatchRejected: (id, message) => {
      const turn = turns.get(id);
      if (turn?.vendorDispatchStarted) {
        turn.providerDispatchRejected = true;
        if (typeof message === 'string' && message.trim()) turn.providerDispatchRejectionMessage = message.trim();
      }
    },
    ackInterruptedTurnDispatched: deps.ackInterruptedTurnDispatched,
    peekPendingHandoff: deps.pendingHandoff
      ? (id, retryClientId) => deps.pendingHandoff.peek(id, retryClientId)
      : undefined,
    consumePendingHandoff: deps.pendingHandoff ? id => deps.pendingHandoff.consume(id) : undefined,
    isClearBoundaryCurrent: deps.isClearBoundaryCurrent,
    rewindPersistedUserMessageAfterClear: deps.rewindPersistedUserMessageAfterClear
      ? async (id, clientId) => {
        await deps.rewindPersistedUserMessageAfterClear(id, clientId);
        const turn = turns.get(id);
        if (turn && (!turn.clientId || turn.clientId === clientId)) turn.userMessagePersisted = false;
      }
      : undefined,
    readPiUserEntry: deps.readPiUserEntry ? async (id, clientId) => {
      deps.assertCurrent();
      const entry = await deps.readPiUserEntry(id, clientId);
      deps.assertCurrent();
      return entry;
    } : undefined,
    linkPiUserEntry: deps.linkPiUserEntry ? (id, clientId, entryId) =>
      historyFor(id).enqueueDurableWrite(`pi-entry-link:${id}:${clientId}`, async () => {
        deps.assertCurrent();
        try {
          return await deps.linkPiUserEntry(id, clientId, entryId);
        } catch (error) {
          log.warn('send: Pi transcript entry link failed (non-fatal)', {
            sessionId: id, clientId, err: errorText(error),
          });
        }
      }) : undefined,
    readTaskSource: async id => (await readExecutionSession(id)).source ?? null,
    restoreArchivedSessionForSend: deps.restoreArchivedSessionForSend,
    assertSessionActiveForSend: async id => {
      const row = await deps.readSession(id);
      if (row?.status === 'deleted') {
        throwIpcError('NOT_FOUND', 'Session does not exist');
      }
      if (row?.status && row.status !== 'active') {
        throwIpcError('PRECONDITION_FAILED', 'Task is archived and cannot execute');
      }
    },
    promoteProjectQuery: deps.promoteProjectQuery,
    beforeDispatchDirectUserTurn: startGitBaseline,
    onUndispatchedDirectUserTurn: id => { const turn = turns.get(id); if (turn) settleGitBaseline(id, turn, 'abort'); },
    readHostDeviceIdentity: deps.readHostDeviceIdentity,
    isMobileClientInvoke: isMobileControllerInvoke,
    planRepeatableWireNotes: wireNotes.reserve,
    peekPlanReconcileNote: async id => {
      const snapshot = await behindDurableWrites(id, `plan-reconcile-read:${id}`, () => readCodexPlanState(id));
      if (!snapshot) return null;
      if (snapshot.state === 'sealed') {
        return snapshot.plan.every(item => item.status === 'completed')
          ? { note: buildCompletedPlanGuardNote(), sealedTurnId: snapshot.turnId } : null;
      }
      const openSteps = snapshot.plan.filter(item => item.status !== 'completed').map(item => item.step);
      if (openSteps.length === 0 && snapshot.state !== 'interrupted') return null;
      return { note: buildPlanReconcileNote({ openSteps, totalSteps: snapshot.plan.length }) };
    },
    consumeSealedPlanReconcileNote: (id, turnId) =>
      behindDurableWrites(id, `plan-seal-consume:${id}:${turnId}`, () => clearSealedCodexPlanState(id, turnId)),
    peekGoalInactiveNote: id => behindDurableWrites(id, `goal-inactive-read:${id}`, () => peekGoalInactiveNote(id)),
    onModelDispatched: (id, clientId) => {
      deps.onModelGroupDispatched?.(id, clientId);
      createTurnModelAttribution({
        maker: deps.getMaker(), getSessionProvider, getLocalDeviceId: () => deps.getLocalDeviceId?.() ?? null,
        captureDataOwnerBroadcastScope: () => deps.getOwner?.() ?? null,
        isDataOwnerBroadcastScopeCurrent: owner => (deps.getOwner?.() ?? null) === owner && deps.isCurrent(),
        enqueueDurableWrite: (label, write) => behindDurableWrites(id, label, write),
        patchMessageAgentMeta: async (sessionId, messageClientId, patch) =>
          (await patchMessageAgentMetaWithResultRow(getDbClient(), sessionId, messageClientId, patch)) !== null,
        createDbMessage: (sessionId, body) => deps.persistMessage(sessionId, body),
        log,
      })(id, clientId);
    },
    log,
  };
  const transaction = createMakerSendTransaction(transactionDeps);

  function assertSteerCurrent(id, opts) {
    deps.assertCurrent();
    opts.signal?.throwIfAborted();
    if (opts.expectedClearBoundaryMs !== undefined
      && !deps.isClearBoundaryCurrent(id, opts.expectedClearBoundaryMs, opts.expectedInputGeneration)) {
      throw new Error('[STALE_INPUT] Task history changed before steer delivery');
    }
    if (opts.expectedInputGeneration !== undefined
      && !deps.isInputGenerationCurrent(id, opts.expectedInputGeneration)) {
      throw new Error('[STALE_INPUT] Input generation changed before steer delivery');
    }
  }

  const steerTransaction = createMakerSteerTransaction({
    maker: {
      getSession: id => deps.getMaker().getSession(id),
      getSessionMeta: id => deps.getMaker().getSessionMeta(id),
    },
    assertInputAllowed: async id => { await readExecutionSession(id); },
    assertInputCurrent: assertSteerCurrent,
    prepareUserMessageForAgent: deps.prepareUserMessage ?? prepareHostUserMessage,
    readReplyQuoteNote,
    readAutoReviewHistory,
    readSessionSource: async id => (await readExecutionSession(id)).source ?? null,
    getHostSourceDevice: () => deps.readHostDeviceIdentity?.(),
    getResolvedMainLocale: deps.getResolvedMainLocale ?? (() => null),
    getMainClassicalStyle: deps.getMainClassicalStyle ?? (() => DEFAULT_CLASSICAL_REPLY_STYLE),
    wireNoteMemory: wireNotes,
    inputHandoffSteerNote: () => null,
    inputHandoffNoteDelivered: () => {},
    mcpAppModelContext: deps.readMcpAppModelContext ?? (async () => ({ text: '', async assertCurrent() {}, consume() {} })),
    publishUiSessionIntervention,
    log,
  });

  async function steer(id, message, opts) {
    if (opts?.[STEER_HANDOFF_PHASE]) opts[STEER_HANDOFF_PHASE].transactionEntered = true;
    opts.signal?.throwIfAborted();
    await opts[MCP_APP_MESSAGE_GUARD]?.();
    await opts.beforeProviderStart?.();
    assertSteerCurrent(id, opts);
    const session = deps.getMaker().getSession(id);
    if (!session) throw new Error('NO_ACTIVE_TURN');
    const generation = session.getTurnGeneration();
    const assertTurnCurrent = () => {
      assertSteerCurrent(id, opts);
      if (deps.getMaker().getSession(id) !== session || session.getTurnGeneration() !== generation) {
        throw new Error('[STALE_TURN] Session changed turns before steer delivery');
      }
    };
    await steerTransaction(id, message, { ...opts,
      expectedTurnSession: opts.expectedTurnSession ?? session,
      expectedTurnGeneration: opts.expectedTurnGeneration ?? generation,
      [AUTO_REVIEW_DELEGATED_CONTINUATION]: opts[AUTO_REVIEW_DELEGATED_CONTINUATION] === true
        || typeof opts[MCP_APP_MESSAGE_GUARD] === 'function' ? true : undefined,
      beforeProviderStart: async () => {
        await opts.beforeProviderStart?.();
        assertTurnCurrent();
      },
    });
  }

  function openTurn(sessionId, createOpts, sendOpts, clientId) {
    assertExclusiveMarkerCanBeReplaced(sessionId);
    const group = deps.groupInput?.(sessionId);
    const previous = turns.get(sessionId);
    const carriesUnclosedUndispatchedMarker = Boolean(
      previous && !previous.assertMarkerCurrent && previous.undispatchedMarkerCleanup && !previous.endDurable,
    );
    const turn = { running: true, terminal: false, dbKind: dbKind(createOpts.agentKind),
      createOpts, sendOpts: group?.toolsDisabled ? { ...sendOpts, toolsDisabled: true } : sendOpts,
      clientId, groupInputId: group?.clientId,
      previousGeneration: previous?.generation,
      carriesUnclosedUndispatchedMarker };
    previous?.learnTerminal?.resolve(false);
    previous?.learnEnd?.resolve(false);
    turns.set(sessionId, turn);
    const ownerGeneration = getActiveAppSession().generation;
    turn.check = () => {
      if (getActiveAppSession().generation !== ownerGeneration) throw new Error('input runtime owner changed');
      deps.assertCurrent();
      checkSshDispatch(sessionId, createOpts);
      group?.assertCurrent();
      sendOpts.signal?.throwIfAborted();
      sendOpts.assertOrcaAuthority?.();
      if (turns.get(sessionId) !== turn) throw new Error('input runtime was replaced');
    };
    return turn;
  }

  async function dispatchTurn(sessionId, turn, message, dispatch, onReserved, onRetry) {
    await turn.preparing;
    turn.check();
    return await dispatch(sessionId, message, turn.createOpts, {
      ...turn.sendOpts,
      onUndispatchedRetry: () => {
        turn.vendorDispatchStarted = false;
        turn.providerDispatchRejected = false;
        turn.providerDispatchRejectionMessage = undefined;
        onRetry?.();
        turn.sendOpts.onUndispatchedRetry?.();
      },
      onVendorTurnReserved: generation => {
        onReserved?.();
        turn.check();
        bindTurnSession(sessionId, deps.getMaker().getSession(sessionId));
        silentStop?.supersede(sessionId);
        turn.generation = generation;
        turn.sendOpts.onVendorTurnReserved?.(generation);
      },
    });
  }

  async function dispatchSelected(sessionId, turn, message, sendOpts) {
    try {
      return await dispatchSelectedRoute(sessionId, turn, message, sendOpts);
    } catch (error) {
      turn.running = false;
      noteInputDispatch(sessionId, turn, isConfirmedUndispatched(turn, error) ? 'unsent' : 'unknown');
      if (turn.rebuilt) await releaseStaleRebuiltSession(turn.rebuilt).catch(() => {});
      await settleUndispatchedMarker(sessionId, turn, error);
      throw error;
    }
  }

  async function renewSharedModelTask(sessionId, turn, signal) {
    const row = await readExecutionSession(sessionId);
    turn.check();
    if (!isProviderShareAgentDeviceId(row.agentDeviceId)) return true;
    if (!deps.renewSharedModelTask) throwIpcError('REMOTE_AGENT_SHARE_UNAVAILABLE', 'Shared providers are unavailable on this Host');
    return deps.renewSharedModelTask({
      sessionId, agentDeviceId: row.agentDeviceId, providerId: row.providerId, model: row.model,
      agentKind: row.agentKind === 'cc' ? 'claude-code' : row.agentKind,
    }, { signal, check: () => turn.check() });
  }

  async function dispatchSelectedRoute(sessionId, turn, message, sendOpts) {
    const dispatch = (...args) => transaction.sendToAgentAccepted(...args);
    await turn.preparing;
    if (!turn.group) {
      const live = deps.getMaker().getSession(sessionId);
      let rebuild = Boolean(live && liveGroupAccount.has(live));
      if (live && !rebuild && isProviderShareAgentDeviceId(live.agentDeviceId)) {
        rebuild = await renewSharedModelTask(sessionId, turn, sendOpts.signal);
        turn.check();
      }
      if (rebuild) {
        await closeRuntime(sessionId);
        turn.check();
      }
      return dispatchTurn(sessionId, turn, message, dispatch);
    }
    let committed = false;
    const checkGroupSend = () => {
      turn.check();
      if (turn.abortRequested) throwIpcError('PRECONDITION_FAILED', 'Host turn was stopped');
      if (!committed && turn.terminal) throwIpcError('PRECONDITION_FAILED', 'Host turn was stopped');
      if (!committed && deps.isProfileHeld?.()) throwIpcError('PRECONDITION_FAILED', 'Desktop is using the profile');
      if (!committed && deps.isStoppingRuntime?.()) throwIpcError('PRECONDITION_FAILED', 'The service is stopping');
    };
    return deps.providerGroupSend.run(turn.group, {
      sessionId, signal: sendOpts.signal, recovery: isStartupRecoveryRetry(sendOpts), check: checkGroupSend,
      async send(route, hooks) {
        checkGroupSend();
        turn.vendorDispatchStarted = false;
        turn.providerDispatchRejected = false;
        turn.providerDispatchRejectionMessage = undefined;
        turn.preparing = undefined;
        turn.reportStartFailure = hooks.failedStart;
        turn.createOpts.providerId = route.providerId;
        turn.createOpts.agentDeviceId = route.agentDeviceId ?? undefined;
        const accountKey = !route.agentDeviceId && (route.accountId !== undefined || route.apiConnectionId !== undefined)
          ? JSON.stringify([route.accountId ?? null, route.apiConnectionId ?? null]) : null;
        turn.groupAccountKey = accountKey;
        const live = deps.getMaker().getSession(sessionId);
        if (live && ((live.agentDeviceId ?? null) !== route.agentDeviceId
          || (live.providerId ?? null) !== route.providerId
          || (liveGroupAccount.get(live) ?? null) !== accountKey)) {
          await closeRuntime(sessionId);
          checkGroupSend();
        }
        const current = await readSelectedExecutionSession(sessionId);
        if (!current.group) throw new Error('[UNSUPPORTED_CAPABILITY] Provider execution authority unavailable');
        assertHostTaskExecutionSupported(turn.createOpts, current.row);
        checkGroupSend();
        setSessionProvider(sessionId, route.providerId);
        const result = await dispatchTurn(sessionId, turn, message, dispatch, () => {
          committed = false;
          checkGroupSend();
          hooks.beforeSend();
          hooks.reserved();
          committed = true;
        }, () => {
          committed = false;
        });
        if (result?.accepted) committed = true;
        return result;
      },
    });
  }

  function isConfirmedUndispatched(turn, error, rejectedBeforeDispatch = false) {
    return !(error instanceof TurnDispatchUnconfirmedError) && (!turn.vendorDispatchStarted
      || turn.providerDispatchRejected
      || rejectedBeforeDispatch
      || error instanceof TurnDispatchRejectedError
      || error instanceof TurnPermissionPolicyUnsupportedError
      || isUndispatchedRemoteInput(error));
  }

  async function settleUndispatchedMarker(sessionId, turn, error, rejectedBeforeDispatch = false) {
    if (turns.get(sessionId) === turn && turn.userAbortSettled && turn.abortRequested && !deps.isStoppingRuntime()
      && !turn.terminal && deps.getMaker()?.getSession(sessionId)?.isTurnRunning?.() !== true) {
      await finish(sessionId, turn);
      return;
    }
    const confirmedUndispatched = isConfirmedUndispatched(turn, error, rejectedBeforeDispatch);
    if (turns.get(sessionId) !== turn || (turn.terminal && !turn.interruptedByShutdown)
      || !(turn.markerWritten || turn.carriesUnclosedUndispatchedMarker) || !confirmedUndispatched
      || error instanceof TurnDispatchUnconfirmedError || turn.reopensInterruptedTurn) return;
    const isShutdown = () => deps.isStoppingRuntime() || turn.interruptedByShutdown;
    const needsErrorRowOnShutdownOrHold = turn.userMessagePersisted && !turn.userAbortSettled && !turn.shutdownFailurePersisted;
    if (needsErrorRowOnShutdownOrHold && !isShutdown() && deps.isProfileHeld?.()) return;
    const persistShutdownFailureRow = async () => {
      const canWriteFailure = () => deps.isCurrent() && turns.get(sessionId) === turn && !deps.isProfileHeld?.();
      if (!deps.persistMessage || !canWriteFailure()) return false;
      const rawMessage = error
        ? errorText(error)
        : (turn.providerDispatchRejectionMessage
          || (rejectedBeforeDispatch ? 'Provider rejected message before dispatch' : 'Message was cancelled before dispatch'));
      const message = redactSensitiveText(rawMessage).trim() || 'Message was cancelled before dispatch';
      const providerId = getSessionProvider(sessionId);
      const row = {
        clientId: `shutdown-send-error:${turn.clientId || randomUUID()}`,
        role: 'error',
        content: { message, occurredAtMs: Date.now(), ...(providerId ? { providerId } : {}) },
        agentKind: turn.dbKind,
      };
      try {
        await behindDurableWrites(sessionId, `shutdown-undispatched-error:${sessionId}`, () => {
          if (!canWriteFailure()) throw new Error('Shutdown send failure row is no longer writable');
          return deps.persistMessage(sessionId, row, {
            assertCommit: () => {
              if (!canWriteFailure()) throw new Error('Shutdown send failure row is no longer writable');
            },
          });
        });
        turn.shutdownFailurePersisted = true;
        return true;
      } catch (failure) {
        log.warn('shutdown undispatched failure row persist failed; keeping turn marker open', {
          sessionId, error: errorText(failure),
        });
        return false;
      }
    };
    const beforeClose = needsErrorRowOnShutdownOrHold
      ? (isShutdown()
        ? persistShutdownFailureRow
        : async () => {
          if (deps.isProfileHeld?.()) return false;
          if (isShutdown()) return await persistShutdownFailureRow();
          return true;
        })
      : undefined;
    const onStopOrHoldAbort = needsErrorRowOnShutdownOrHold && !isShutdown() ? async () => {
      if (turn.endDurable || turn.shutdownFailurePersisted) return false;
      if (deps.isProfileHeld?.()) {
        turn.undispatchedMarkerCleanup = false;
        return true;
      }
      if (isShutdown()) {
        turn.undispatchedMarkerCleanup = false;
        if (!(await persistShutdownFailureRow())) return true;
        turn.undispatchedMarkerCleanup = true;
        turn.endedAt ??= Date.now();
        await markOrdinaryTurnEnded(sessionId, turn);
        return true;
      }
      return false;
    } : undefined;
    await closeOrdinaryMarkerWithoutFinish(sessionId, turn, failure => {
      log.warn('undispatched turn marker end failed', { sessionId, error: errorText(failure) });
    }, beforeClose, {
      requireNotStopping: needsErrorRowOnShutdownOrHold && !isShutdown(),
      onStopOrHoldAbort,
    });
  }

  function send(sessionId, message, createOpts, sendOpts, lockSignal, checkNew) {
    return withSendToSessionLock(sessionId, () => {
      checkNew?.();
      return sendUnlocked(sessionId, message, createOpts, sendOpts);
    },
      () => 'host-send-prepare', lockSignal);
  }

  async function sendUnlocked(sessionId, message, createOpts, sendOpts) {
    assertPublicSessionOptions(createOpts);
    createOpts = { ...createOpts, id: sessionId };
    sendOpts = sendOpts ?? {};
    if (deps.isStoppingRuntime?.()) throwIpcError('PRECONDITION_FAILED', 'The service is stopping');
    const turn = openTurn(sessionId, createOpts, sendOpts, sendOpts.persistUserMessage?.clientId);
    if (sendOpts.persistUserMessage?.autoResume === true) turn.resumeOf = deps.resumeOriginOf?.(sessionId);
    const check = turn.check;
    turn.preparing = (async () => {
      await sendOpts[MCP_APP_MESSAGE_GUARD]?.();
      check();
      setSendToSessionLockStage(sessionId, 'host-read-execution-session');
      const { row: stored, group } = await readSelectedExecutionSession(sessionId);
      if (stored.status === 'active') {
        turn.sendOpts = { ...turn.sendOpts, [SESSION_ACTIVE_VERIFIED]: true };
      } else if (stored.status && sendOpts.skipArchivedRestore === true) {
        throwIpcError(
          stored.status === 'deleted' ? 'NOT_FOUND' : 'PRECONDITION_FAILED',
          stored.status === 'deleted' ? 'Session does not exist' : 'Task is archived and cannot execute',
        );
      }
      turn.group = group;
      const queuedPlan = createOpts.planMode;
      setSendToSessionLockStage(sessionId, 'host-reconcile-create-opts');
      await reconcileCreateOptsWithDb(sessionId, createOpts);
      createOpts.planMode = queuedPlan;
      createOpts.workingDir = stored.workingDir || '';
      turn.dbKind = dbKind(createOpts.agentKind);
      applySessionRuntimeOverrideForStart(createOpts, Boolean(turn.group));
      check();
      if (createOpts.agentKind === 'codex' && isProviderShareAgentDeviceId(createOpts.agentDeviceId) && deps.captureSharedAccess) {
        turn.sharedGrant = captureSharedGrant(createOpts.agentDeviceId);
        if (!turn.group && !stored.botId && !stored.orcaRole && await holdsRestoredInputs(sessionId)) {
          turn.rebuiltGrant = turn.sharedGrant;
        }
      }
      if (turn.group) assertHostTaskExecutionSupported({ ...createOpts, agentDeviceId: null }, { ...stored, agentDeviceId: null });
      else {
        assertHostTaskExecutionSupported(createOpts, stored);
        assertLocalProvider(sessionId, createOpts);
      }
      check();
      let session = deps.getMaker().getSession(sessionId);
      if (session?.agentKind && session.agentKind !== createOpts.agentKind) {
        await closeRuntime(sessionId);
        check();
        session = null;
      }
      if (session) {
        if (stored.remoteHostId || session.remoteHostId) assertHostTaskExecutionSupported(session, stored);
        setSendToSessionLockStage(sessionId, 'host-apply-queued-settings');
        const settingsOutcome = await applyQueuedSessionSettings(session, createOpts, stored, {
          allowRebuild: session.isTurnRunning?.() !== true,
        });
        check();
        if (settingsOutcome === 'rebuild-required') {
          if (deps.getMaker().getSession(sessionId) === session && session.isTurnRunning?.() !== true) {
            await closeRuntime(sessionId, true);
            check();
            session = null;
          } else if (deps.getMaker().getSession(sessionId) === session) {
            bindTurnSession(sessionId, session);
          }
        } else {
          bindTurnSession(sessionId, session);
        }
      }
      if (session && turn.rebuiltGrant) turn.rebuilt = { grant: turn.rebuiltGrant, session };
      setSessionProvider(sessionId, createOpts.providerId ?? null);
    })();
    setSendToSessionLockStage(sessionId, 'host-dispatch-turn');
    const result = await dispatchSelected(sessionId, turn, message, sendOpts);
    try {
      noteInputDispatch(sessionId, turn, result.accepted ? 'accepted'
        : isConfirmedUndispatched(turn, null, result.reason === 'provider-rejected-before-dispatch') ? 'unsent' : 'unknown');
      if (!result.accepted) {
        turn.running = false;
        if (turn.rebuilt) await releaseStaleRebuiltSession(turn.rebuilt).catch(() => {});
        await settleUndispatchedMarker(sessionId, turn, null, result.reason === 'provider-rejected-before-dispatch');
      } else if (deps.isCurrent() && deps.sent) {
        await historyFor(sessionId).enqueueDurableWrite(`draft-commit:${sessionId}`,
          () => deps.sent(sessionId)).catch(() => {});
      }
      return result.outcome;
    } catch (error) {
      turn.running = false;
      throw error;
    }
  }

  async function replay(sessionId, message, createOpts, sendOpts = {}) {
    if (turns.get(sessionId)?.running || deps.getMaker().getSession(sessionId)) return { accepted: false };
    createOpts = { ...createOpts, id: sessionId };
    const turn = openTurn(sessionId, createOpts, sendOpts, recovery?.replayClientId(sessionId));
    turn.preparing = (async () => {
      const stored = await readExecutionSession(sessionId);
      assertHostTaskExecutionSupported(createOpts, stored);
      assertLocalProvider(sessionId, createOpts);
      turn.check();
    })();
    const result = await dispatchTurn(sessionId, turn, message, (...args) => transaction.sendToAgentAccepted(...args))
      .catch(async error => {
        turn.running = false;
        await settleUndispatchedMarker(sessionId, turn, error);
        throw error;
      });
    if (!result.accepted) {
      turn.running = false;
      await settleUndispatchedMarker(sessionId, turn, null, result.reason === 'provider-rejected-before-dispatch');
    }
    return result;
  }

  return {
    send,
    requiresExplicitResend: (sessionId, clientId) => clientId === undefined
      ? undeliveredSharedHandoffs.has(sessionId)
      : undeliveredSharedHandoffs.get(sessionId)?.has(clientId) === true,
    holdsRestoredInputs,
    noteSessionCleared: sessionId => { undeliveredSharedHandoffs.delete(sessionId); },
    startPorts: {
      buildCreateOptsWithStderr: transactionDeps.buildCreateOptsWithStderr,
      checkWorkDirExists: transactionDeps.checkWorkDirExists,
      synthesizeOrcaVendorOptionsFromDb: transactionDeps.synthesizeOrcaVendorOptionsFromDb,
      readSessionExtraDirsFromDb: transactionDeps.readSessionExtraDirsFromDb,
      readSessionWritableDirsFromDb: transactionDeps.readSessionWritableDirsFromDb,
      ensureRemoteReadyForSessionStart: transactionDeps.ensureRemoteReadyForSessionStart,
      bootstrapSession: transactionDeps.bootstrapSession,
      bindSession: listen,
      broadcastSessionCreated: transactionDeps.broadcastSessionCreated,
    },
    discardWorkingDirectoryRecovery: id => workingDirectory.discardWorkingDirectoryRecovery(id),
    workingDirectoryRecovery: workingDirectory,
    sessionDbAgentKind: id => histories.get(id)?.getSessionDbAgentKind(id) ?? null,
    liveHistory: id => histories.get(id)?.getSessionThinkingSnapshots(id) ?? [],
    liveTextSnapshot: id => histories.get(id)?.getSessionTextSnapshot(id) ?? null,
    drainRecoveriesForShutdown: () => recovery?.drainForShutdown(),
    noteRecoveryRebuilt: id => recovery?.noteRebuilt(id),
    replay,
    async drainHistories() { await Promise.all([...histories.values()].map(history => history.drain())); },
    drainHistory(id) { return histories.get(id)?.drain(); },
    resetWireNotes: wireNotes.reset,
    noteRewound(id) {
      wireNotes.markDeviceForReassertion(id);
      orcaTeamRosterNotes.forgetLeadContext(id);
    },
    closeRuntime(id, expected, opts) {
      if (expected === undefined) return closeRuntime(id);
      const maker = deps.getMaker();
      if (maker.getSession(id) !== expected) return Promise.resolve('replaced');
      const closing = maker.closeSessionIfCurrent(expected, 'runtime-refresh',
        opts?.retryFailedClose ? undefined : { onlyIfIdle: true });
      const live = maker.getSession(id);
      if (expected.hasStartedClosing?.() && (!live || live === expected)) releaseRuntimeBinding(id);
      return closing;
    },
    sessionBinding: id => bindings.get(id),
    async archiveWorkerRuntime(id, origin, assertAuthority) {
      const turn = turns.get(id);
      deps.interactions?.cancelHostWaits?.(id);
      await turn?.preparing?.catch(() => {});
      assertAuthority();
      await closeRuntime(id, false, origin);
    },
    refreshRuntimeIfIdle,
    boundSession: id => bindings.get(id)?.session,
    startGitBaseline,
    async beforeDispatchUserTurn(id, item, signal, prepareSnapshot) {
      const turn = turns.get(id);
      const live = deps.getMaker()?.getSession(id);
      if (live) {
        await beginTurnChangeSetAtDispatch(live, item.clientId);
        turn.changeRecordStarted = true;
      }
      turn.check();
      await startGitBaseline(
        id,
        signal,
        prepareSnapshot,
        typeof item?.clientId === 'string' && item.clientId.length > 0 ? { anchor: item.clientId } : undefined,
      );
    },
    onUndispatchedUserTurn(id) {
      const turn = turns.get(id);
      if (!turn) return;
      if (turn.changeRecordStarted) clearPendingTurnChangeSets(id);
      settleGitBaseline(id, turn, 'abort');
    },
    wireHostSession(session) {
      deps.assertCurrent();
      if (deps.getMaker()?.getSession(session.id) !== session) throw new Error('Host Session was replaced');
      listen(session.id, session);
    },
    noteSilentStopUserSend(id) {
      deps.getAutoResume?.()?.silentStopAutoResumeGuard.noteUserSend(id);
    },
    onSilentStopSettled(id, listener) {
      const event = 'task:' + id;
      silentStopSettled.on(event, listener);
      return () => silentStopSettled.off(event, listener);
    },
    async cancelUndispatchedHostTurn(id) {
      const turn = turns.get(id);
      if (turn?.direct && turn.running) await finish(id, turn);
    },
    reserveExclusiveTurn(id, session, generation, observe, kind) {
      const turn = turns.get(id);
      if (!turn?.direct || turn.session !== session || !turn.running || turn.terminal) {
        throw new Error(`${kind} turn reservation is no longer current`);
      }
      turn.generation = generation;
      const { reservation, confirm, confirmDrained } = createExclusiveTurnReceipt(session, () => turn.generation);
      turn.exclusiveReservation = reservation;
      turn.observeExclusiveEvent = observe;
      turn.confirmExclusiveSettlement = confirm;
      turn.confirmExclusiveDrain = confirmDrained;
      return reservation;
    },
    recheckLearnDrain(id, reservation) {
      const turn = turns.get(id);
      if (turn?.exclusiveReservation === reservation && turn?.terminal) {
        confirmLearnDrain(turn, reservation.session, histories.get(id));
      }
    },
    pendingExclusiveSettlement(id) {
      const turn = pendingExclusiveTurns.get(id);
      return turn?.terminal && !turn.running ? turn : undefined;
    },
    confirmExclusiveSettlement(id, turn) {
      if (pendingExclusiveTurns.get(id) !== turn || !turn.exclusiveEndDurable) return;
      pendingExclusiveTurns.delete(id);
      turn.confirmExclusiveSettlement?.();
    },
    async beginHostTurn(id, assertAdmission, assertMarkerCurrent, exclusiveKind, markerWritten, failOnWriterLock) {
      deps.assertCurrent();
      assertTaskAcceptsInput(id);
      const session = deps.getMaker()?.getSession(id);
      if (!session) throw new Error('Host Session is unavailable');
      assertExclusiveMarkerCanBeReplaced(id);
      const previous = turns.get(id);
      const generation = session.getTurnGeneration?.();
      if (previous?.running) {
        if (exclusiveKind !== 'Review' && previous.session === session && previous.generation === generation) return;
        throw new Error('Host turn is already running');
      }
      const carriesUnclosedUndispatchedMarker = Boolean(
        !assertMarkerCurrent && previous && !previous.assertMarkerCurrent
        && previous.undispatchedMarkerCleanup && !previous.endDurable,
      );
      const turn = { session, generation, direct: true, running: true, terminal: false,
        dbKind: dbKind(session.agentKind), assertMarkerCurrent, exclusiveKind,
        carriesUnclosedUndispatchedMarker };
      turns.get(id)?.learnTerminal?.resolve(false);
      turns.get(id)?.learnEnd?.resolve(false);
      turns.set(id, turn);
      const releaseUndispatched = () => {
        const history = historyFor(id);
        history.preserveTurnPersistStateForBackground(id);
        history.resetTurnPersistState(id);
        turn.running = false;
        turn.terminal = true;
      };
      const abandon = async (dispatched = false) => {
        if (turns.get(id) !== turn || turn.session !== session
          || (!assertAdmission && turn.generation !== generation)) return;
        const live = deps.getMaker()?.getSession(id);
        if (!assertMarkerCurrent && live && live !== session) return;
        if (assertMarkerCurrent) settleGitBaseline(id, turn, 'discard');
        if (!turn.running || turn.terminal) {
          confirmLearnDrain(turn, session, histories.get(id), 'abandoned');
          return;
        }
        if (markerWritten && !dispatched) {
          releaseUndispatched();
          deps.onImReservationReleased?.(id);
          return;
        }
        try { (assertMarkerCurrent ?? assertAdmission)?.(); }
        catch {
          turn.withdrawnOnBoundary = true;
          if (pendingExclusiveTurns.get(id) === turn) pendingExclusiveTurns.delete(id);
        }
        await finish(id, turn);
        confirmLearnDrain(turn, session, histories.get(id), 'abandoned');
      };
      let ordinaryMarkerCommitted = false;
      turn.preparing = (async () => {
        listen(id, session);
        historyFor(id).noteTurnStarted(id);
        if (exclusiveKind !== 'Review' && deps.markStarted) {
          await deps.markStarted(id, assertAdmission, markerWritten, Boolean(markerWritten), failOnWriterLock);
          ordinaryMarkerCommitted = !markerWritten;
        }
        if (turns.get(id) !== turn) throw new Error('Host turn was replaced');
        if (assertMarkerCurrent) pendingExclusiveTurns.set(id, turn);
        deps.assertCurrent();
        if (deps.getMaker()?.getSession(id) !== session) throw new Error('Host Session was replaced');
      })();
      try { await turn.preparing; }
      catch (error) {
        if (pendingExclusiveTurns.get(id) === turn) await abandon();
        else if (turns.get(id) === turn) {
          releaseUndispatched();
          if (ordinaryMarkerCommitted || carriesUnclosedUndispatchedMarker) {
            await closeOrdinaryMarkerWithoutFinish(id, turn, failure => {
              turn.persistenceError = errorText(failure);
              if (deps.isCurrent()) deps.onPersistenceError(id, failure);
            });
          }
        }
        throw error;
      }
      return abandon;
    },
    steer,
    readExecutionSession,
    readAutoReviewHistory,
    assertPiSkillPreparationReady,
    async preparePiSkillRuntime(id, dir, preferences, assertStartupCurrent) {
      await assertPiSkillPreparationReady(id, dir, assertStartupCurrent);
      assertStartupCurrent();
      const maker = deps.getMaker();
      const initial = maker.getSession(id);
      try {
        await transaction.preparePiSkillRuntime(id, dir, preferences, assertStartupCurrent);
        assertStartupCurrent();
      } catch (error) {
        try { assertStartupCurrent(); }
        catch (admissionError) {
          const started = maker.getSession(id);
          if (started && started !== initial) await maker.closeSessionIfCurrent(started, 'runtime-refresh', { onlyIfIdle: true });
          throw admissionError;
        }
        throw error;
      }
    },
    async restoreSession(id, options, assertCurrent, observer = undefined) {
      deps.assertCurrent(); await assertCurrent();
      const stored = await readExecutionSession(id);
      assertHostTaskExecutionSupported(options, stored);
      assertLocalProvider(id, options);
      await assertCurrent();
      const maker = deps.getMaker();
      let session = maker.getSession(id);
      if (!session) {
        const start = { ...options, id };
        const runtimeOverride = applySessionRuntimeOverrideForStart(start, false);
        if (!start.agentDeviceId) await deps.admitLocalRoute(start);
        deps.assertCurrent();
        const settling = assertCurrent();
        await settling;
        session = await runOutsideSharedTaskInvokeContext(() => maker.createSession({ ...start }, undefined, observer));
        recordRestoredSession(session);
        await persistStartedSessionProvider(session, start, settling ? deps.assertCurrent : assertCurrent, runtimeOverride,
          settling ? assertCurrent : undefined);
        rememberLiveSessionSettings(session, start);
        installSessionReadHint(session);
      }
      deps.assertCurrent(); await assertCurrent();
      observer?.beforeListen(session);
      listen(id, session);
      observer?.afterListen();
      return session;
    },
    behindDurableWrites,
    enqueueDurableWrite(id, label, fn) { return historyFor(id).enqueueDurableWrite(label, fn); },
    autoResumeHistory: id => historyFor(id),
    isCoordinatorErrorReceipt: (id, instance) => errorReceipts.has(histories.get(id), instance),
    reservedErrorRow: (id, instance, ownerStamp) => errorReceipts.reservedRow(deps.getMaker()?.getSession(id), instance, ownerStamp)
      ?? errorReceipts.reservedRow(histories.get(id), instance, ownerStamp),
    readErrorBinding(id, instance) {
      if (!deps.isCurrent() || !instance) return undefined;
      return errorReceipts.read(deps.getMaker()?.getSession(id), instance, deps.readOwnerStamp?.()) ??
        (deps.isCoordinatorErrorCurrent(id, instance) ? errorReceipts.read(histories.get(id), instance) : undefined);
    },
    persistTerminalSendError(id, message, inputClientId, actionRequired) {
      const turn = turns.get(id);
      if (deps.isProfileHeld?.() || turn?.shutdownFailurePersisted) return;
      const alreadyClosedUndispatched = Boolean(
        turn?.undispatchedMarkerCleanup && turn.endDurable && turn.userMessagePersisted && !turn.userAbortSettled,
      );
      if ((deps.isStoppingRuntime?.() || turn?.interruptedByShutdown) && !alreadyClosedUndispatched) return;
      const history = historyFor(id);
      const data = actionRequired
        ? { message, reason: ACP_ACTION_REQUIRED_REASON, actionRequired }
        : { message, ...(isPiPromptRpcTimeoutError({ message }) ? { reason: 'pi-prompt-timeout' } : {}) };
      const persistId = history.reserveTurnErrorPersistId(id, data);
      const errorInstanceId = persistId ? errorReceipts.observe(history) : undefined;
      if (persistId && errorInstanceId) history.onTurnErrorEvent(id, { ...data, errorInstanceId }, null, persistId);
      if (typeof inputClientId === 'string') {
        void history.drain().then(() => {
          if (history.hasFailedWrites() || !deps.isCurrent()) return;
          deps.hub.publish({ type: 'input_receipt', sessionId: id, inputClientId, clientId: inputClientId, status: 'interrupted' });
        });
      }
      if (persistId && errorInstanceId) return { persistId, errorInstanceId };
    },
    onPersistedSendRejected(id, message) {
      if (!isPiPromptRpcTimeoutError({ message })) return;
      void closeRuntime(id).catch(error => {
        log.warn('failed to close unhealthy PI session after prompt timeout', { sessionId: id, error: errorText(error) });
      });
    },
    recordRuntimeControlError(id, data) { historyFor(id).onTurnErrorEvent(id, data, null); },
    recordStartupError(id, message, requestId, category) { historyFor(id).recordStartupError(id, message, requestId, category); },
    isRunning(id) { return turns.get(id)?.running === true; },
    isSettling(id) { const turn = turns.get(id); return turn?.terminal === true && turn.running === true; },
    isInputRunning(id, clientId) {
      const turn = turns.get(id);
      return turn?.running && (turn.clientId === clientId || turn.groupInputId === clientId);
    },
    isInputRecovering(id, clientId) {
      return recovery?.replayClientId(id) === clientId
        || (recovery?.isRecovering(id) === true && turns.get(id)?.groupInputId === clientId);
    },
    recoveryGroupInputId(id) { return recovery?.isRecovering(id) ? turns.get(id)?.groupInputId : undefined; },
    isRecovering(id) { return recovery?.isRecovering(id) === true; },
    reconcileIdle(id) {
      const turn = turns.get(id);
      if (!turn || turn.terminal || turn.session?.isTurnRunning?.() !== false) return false;
      if (turn.abortRequested && !turn.userAbortSettled && groupClientIdFor(turn) && !deps.isStoppingRuntime()) return false;
      if (!turn.abortRequested) {
        const session = turn.session;
        if (!turn.running || !deps.isCurrent() || deps.isStoppingRuntime() || deps.isProfileHeld?.()
          || turn.assertMarkerCurrent || turn.exclusiveReservation || turn.silentStopPending
          || recovery?.isRecovering(id) || deps.isAutoResumeHeld?.(id)
          || deps.getMaker()?.getSession(id) !== session || bindings.get(id)?.session !== session
          || session.hasStartedClosing?.() || typeof turn.generation !== 'number'
          || session.getTurnGeneration() !== turn.generation) return false;
        const observed = session.getObservedCurrentTurnTerminal?.();
        if (observed?.kind !== 'done' || observed.generation !== turn.generation) return false;
        try { turn.check(); } catch { return false; }
        turn.terminalMeta = { sessionInstanceId: session.instanceId, sessionTurnGeneration: turn.generation };
        if (turn.changeRecordStarted) void finalizeTurnChangeSet(id, null, 'partial');
        settleGitBaseline(id, turn, 'end');
        noteClaudeSessionTurnState(id, false);
        deps.usage?.noteTurnEnded(id);
        listActivityInTurn.delete(id);
        deps.productTurn?.listActivity.deleteSession(id);
        deps.turnNotificationRegistry?.clearSession(id);
      }
      void finish(id, turn);
      return false;
    },
    async abort(id, exclusiveReservation, allowProfileHold = false, checkRevision) {
      checkRevision?.();
      const turn = turns.get(id);
      const ownsReservation = () => turns.get(id) === turn && turn?.exclusiveReservation === exclusiveReservation
        && deps.isCurrent() && (allowProfileHold || !deps.isProfileHeld?.())
        && deps.getMaker()?.getSession(id) === exclusiveReservation.session
        && exclusiveReservation.session.getTurnGeneration?.() === exclusiveReservation.generation;
      const ownsExclusiveTurn = () => ownsReservation() && (turn.exclusiveKind === 'Learn'
        ? !turn.learnDrainConfirmed : turn.running && !turn.terminal);
      if (exclusiveReservation && !ownsReservation()) return;
      const learn = turn?.exclusiveKind === 'Learn' && turn.exclusiveReservation;
      if (learn && turn.learnStop) return turn.learnStop;
      if (exclusiveReservation && (!ownsExclusiveTurn() || (!learn && turn.abortRequested))) return;
      const stop = async () => {
        if (exclusiveReservation && !ownsExclusiveTurn()) return;
        if (turn) turn.abortRequested = true;
        deps.hub.publish({ type: 'turn_stop_requested', sessionId: id });
        deps.interactions?.cancelHostWaits?.(id);
        await turn?.preparing?.catch(() => {});
        if (exclusiveReservation && !ownsExclusiveTurn()) return;
        try { checkRevision?.(); }
        catch (error) { if (turn && !turn.userAbortSettled) turn.abortRequested = false; throw error; }
        const session = deps.getMaker()?.getSession(id);
        try {
          if (session && !(exclusiveReservation && learn && session.hasStartedClosing?.())) await session.abort();
          if (turn && !turn.terminal && !turn.exclusiveReservation && turns.get(id) === turn
              && groupClientIdFor(turn) && session?.wasStopRejected?.() === true) throw new Error('Stop request was rejected');
          if (exclusiveReservation && learn && ownsExclusiveTurn() && !deps.isStoppingRuntime()
              && (session.hasStartedClosing?.() || session.isTurnRunning?.() !== false)) {
            const closed = await deps.getMaker().closeSessionIfCurrent(session);
            if (closed === 'closed') {
              if (turns.get(id) === turn) await finish(id, turn);
              confirmLearnDrain(turn, session, histories.get(id), 'closed');
            }
          }
        } catch (error) {
          if (turn && !turn.userAbortSettled) turn.abortRequested = false;
          deps.hub.publish({ type: 'turn_stop_failed', sessionId: id });
          throw error;
        }
        deps.hub.publish({ type: 'turn_stopped', sessionId: id });
        if (turn && !deps.isStoppingRuntime()) turn.userAbortSettled = turn.abortRequested = true;
        const canCloseStoppedMarker = () => turn?.userAbortSettled && (turn.markerWritten || turn.carriesUnclosedUndispatchedMarker)
          && !turn.endDurable && !turn.assertMarkerCurrent && turns.get(id) === turn && deps.isCurrent();
        const closeStoppedMarker = beforeClose => closeOrdinaryMarkerWithoutFinish(id, turn, failure => {
          log.warn('stopped turn marker end failed', { sessionId: id, error: errorText(failure) });
        }, beforeClose);
        if (turn?.running && !turn.terminal && turn.markerWritten && groupClientIdFor(turn)) {
          const arrivedEvents = new Promise(resolve => setImmediate(resolve));
          if (canCloseStoppedMarker()) {
            void closeStoppedMarker(session?.isTurnRunning?.() === true
              ? undefined
              : () => arrivedEvents.then(() => deps.isStoppingRuntime()));
          }
          await arrivedEvents;
        }
        if (turn && session?.isTurnRunning?.() !== true &&
            !(turn.exclusiveKind === 'Learn' && session?.hasStartedClosing?.())) await finish(id, turn);
        else if (canCloseStoppedMarker() && !turn.terminal) await closeStoppedMarker();
        if (session) confirmLearnDrain(turn, session, histories.get(id));
      };
      if (!learn) return stop();
      turn.learnStop = Promise.resolve().then(stop);
      try { await turn.learnStop; }
      finally { turn.learnStop = undefined; }
    },
    learnRevisionActive(session, event) {
      const turn = turns.get(session.id);
      return turn?.running === true && !turn.terminal && matchesLearnRevision(session, event, turn);
    },
    async learnRevisionSettled(session, event) {
      await Promise.resolve();
      const turn = turns.get(session.id);
      if (!matchesLearnRevision(session, event, turn) || !turn.settlement) return false;
      await turn.settlement;
      if (turns.get(session.id) !== turn || !deps.isCurrent()) return false;
      if (turn.endDurable) return true;
      if (turn.interruptedByShutdown) return false;
      turn.learnEnd ??= Promise.withResolvers();
      return turn.learnEnd.promise;
    },
    async drainLearnRevision(session, signal, assertAuthority) {
      const id = session.id;
      const turn = turns.get(id);
      const generation = session.getTurnGeneration();
      const check = () => {
        assertAuthority();
        if (turns.get(id) !== turn || deps.getMaker()?.getSession(id) !== session
          || session.getTurnGeneration() !== generation || (turn && turn.session !== session)) {
          throwIpcError('PRECONDITION_FAILED', 'Learn revision was replaced');
        }
      };
      check();
      if (turn?.running && !turn.terminal) {
        const terminal = turn.learnTerminal ??= Promise.withResolvers();
        await this.abort(id, undefined, false, check);
        check();
        if (!turn.settlement) {
          const cancelled = Promise.withResolvers();
          const listener = addAbortListener(signal, () => cancelled.resolve(false));
          try {
            if (!await Promise.race([terminal.promise, cancelled.promise])) {
              check();
              throwIpcError('PRECONDITION_FAILED', 'Learn revision stopped without a terminal receipt');
            }
          } finally {
            listener[Symbol.dispose]();
          }
        }
      }
      await turn?.settlement;
      await histories.get(id)?.drain();
      check();
      if (session.isTurnRunning()) throwIpcError('PRECONDITION_FAILED', 'Learn revision is still running');
      if (turn && !turn.exclusiveEndDurable && !turn.endDurable) {
        throwIpcError('PRECONDITION_FAILED', 'Resume the task to finish saving the Learn revision');
      }
    },
    whenTurnErrorPersisted(id, persistId) {
      return histories.get(id)?.whenTurnErrorPersisted(id, persistId) ?? Promise.resolve();
    },
    reconcileAsyncQuestionNotPending(id, requestId) {
      historyFor(id).reconcileAsyncQuestionNotPending(id, requestId);
    },
    getHistoryToolName(id, toolUseId) {
      return histories.get(id)?.getHistoryToolName(id, toolUseId) ?? '';
    },
    async retryPersistence(id) {
      const turn = turns.get(id);
      if (!turn) return;
      if (turn.assertMarkerCurrent) await turn.settlement;
      const history = historyFor(id);
      await history.drain();
      await retryHistoryWrites(id, history, turn);
    },
    async close(id, canRetryPersistence, { deleted = false, canRetryUndispatchedMarker = canRetryPersistence } = {}) {
      deps.interactions?.detach(id);
      const turn = turns.get(id);
      const history = histories.get(id);
      if (!deleted) {
        let settlementError;
        await turn?.settlement?.catch?.(error => { settlementError = error; });
        await turn?.markerClose;
        await history?.drain();
        if (history && (history.hasFailedWrites() || (canRetryPersistence && turn?.persistenceError))) {
          if (!canRetryPersistence?.()) throw new Error(turn?.persistenceError || 'Reply persistence is incomplete');
          deps.assertCurrent();
          try { await retryHistoryWrites(id, history, turn, canRetryPersistence); }
          catch (error) {
            if (turn) turn.persistenceError = errorText(error);
            deps.onPersistenceError(id, error);
            throw error;
          }
        }
        if (turn?.undispatchedMarkerCleanup) {
          await markOrdinaryTurnEnded(id, turn, canRetryUndispatchedMarker);
        }
        if (settlementError !== undefined) throw settlementError;
      }
      releaseBinding(id);
      bindings.get(id)?.unsubscribe();
      bindings.delete(id);
      history?.clearSessionPersistState(id);
      histories.delete(id);
      wireNotes.reset(id);
      clearSessionProvider(id);
      setSessionEffort(id, null);
      const maker = deps.getMaker();
      const session = turn?.exclusiveKind === 'Learn' ? maker?.getSession(id) : null;
      await maker?.closeSession?.(id);
      if (session) confirmLearnDrain(turn, session, history, 'closed');
      turn?.learnEnd?.resolve(false);
      const keepUndispatchedMarker = !deleted && turn?.undispatchedMarkerCleanup && !turn.endDurable
        && canRetryUndispatchedMarker && !canRetryUndispatchedMarker()
        && deps.isCurrent() && turns.get(id) === turn;
      if (!keepUndispatchedMarker) turns.delete(id);
      pendingExclusiveTurns.delete(id);
    },
  };
}
