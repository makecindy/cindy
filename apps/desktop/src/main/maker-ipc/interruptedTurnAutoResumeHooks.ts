import {
  isNetworkishErrorMessage,
  isOverloadErrorMessage,
  UPSTREAM_OVERLOAD_REASON,
} from '@cindy/maker-core';
import { recordRecoveryStop } from './terminalTurnErrorSignals.js';
import type { AgentInputCoordinatorDeps } from './agent-input-coordinator.js';
import type { AgentInputQueuedMessage, ReconnectHandoff } from '../../shared/agentInputQueue.js';
import { MODEL_GROUP_LIMITS } from '../../shared/modelGroups.js';
import { canRecoverUndeliveredOrcaReport } from '../../shared/sharedTaskRecovery.js';
import type { AutoResumeBookkeeping, SuppressedTurnErrorOwner } from './autoResumeBookkeeping.js';
import {
  ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON,
  acpTransientRebuildMaxAttemptsForReason,
  autoResumeReasonForSignals,
  isContinuationOnlyAutoResumeReason,
  isInterruptedTurnError,
  isUnexpectedWorkerStreamEnd,
  UPSTREAM_SERVER_ERROR_MAX_CONSECUTIVE_ATTEMPTS,
  type InterruptedTurnAutoResumeGuard,
  type InterruptedTurnErrorSignals,
} from './interruptedTurnAutoResume.js';
import {
  MODEL_GROUP_SAME_SOURCE_RETRIES, canResumeAfterRuntimeFallback, isBotCandidateUnavailable,
  isConnectionUnreachableError, isRemoteLocationUnavailableError, isStartupTakeoverReason,
  modelGroupFailureScope, modelGroupSwitchCause, recoveryCandidateFailure, type ModelGroupRecovery, type ModelGroupSwitchCause, type RuntimeFallbackResult,
} from './botCandidateRecovery.js';
import {
  UPSTREAM_SERVER_ERROR_REASON,
  isProviderSafetyRefusalError,
} from '@cindy/maker-shared/error-redaction';
import { isAccountUsageLimitError } from './usageLimitAutoResume.js';
import { sanitizeRouteChangeReason } from './sessionRuntimeControl.js';
import { deriveSafetyRefusalRetryIds } from '../model-groups/switchApplyCore.js';
import type { ObserveSleepDecision, SleepWorkGate } from '../sleepAware.js';

type Hook<K extends keyof AgentInputCoordinatorDeps> = NonNullable<AgentInputCoordinatorDeps[K]>;

export const ACCOUNT_SWITCH_RESUME_DELAY_MS = 500;

export interface InterruptedTurnAutoResumeHookPorts<RuntimeSession extends object> {
  inputCoordinator: {
    isExecutionPaused(sessionId: string): boolean;
    isAutoResumeAttemptCurrent(sessionId: string, attemptToken: number): boolean;
    autoRetryLastError(sessionId: string, attemptToken: number, resumeExtra?: { agentSwitch?: { from: string; to: string; cause: ModelGroupSwitchCause } }): Promise<'resumed' | 'superseded' | 'no-progress'>;
  };
  interruptedTurnAutoResumeGuard: Pick<InterruptedTurnAutoResumeGuard, 'onInterruptedTurn' | 'noteResumeSendFailed' | 'noteSourceSwitched'>;
  rearmScheduledModelPreparation?: (sessionId: string, item: AgentInputQueuedMessage) => void;
  onScheduledStartupRejected?: (sessionId: string, item: AgentInputQueuedMessage, message: string) => void;
  settlePausedResumeIntoHistory?: boolean;
  autoResumeBookkeeping: Pick<
    AutoResumeBookkeeping,
    | 'takeDeferredError' | 'surfaceSuppressedError' | 'flushSuppressedError' | 'beginAttempt' | 'schedule'
    | 'finalizeSuppressedError' | 'abandonUnconfirmedPersistedResume' | 'surfaceSuppressedErrorForRetry'
  > & {
    rescheduleWaitingDelay?: AutoResumeBookkeeping['rescheduleWaitingDelay'];
  };
  resumeQuotaWait?(sessionId: string, item: AgentInputQueuedMessage, signals: InterruptedTurnErrorSignals): void;
  resumeNetworkWait?(sessionId: string, item: AgentInputQueuedMessage, signals: InterruptedTurnErrorSignals): void;
  botFallbackInputs: { has(createOpts: object): boolean };
  modelGroupInputs?: {
    get(createOpts: object): 'enabled' | 'disabled' | undefined;
    isInterruptedTurnAutoResumeEnabled(): boolean;
  };
  workerInputs?: { has(createOpts: object): boolean };
  scheduledQuotaInputs?: { has(createOpts: object): boolean };
  observeSleepDecision?: ObserveSleepDecision;
  sleepGate?: SleepWorkGate;
  isLocalSleepExecution?(item: AgentInputQueuedMessage): boolean;
  canSwitchAccountNow?(sessionId: string): Promise<boolean>;
  saveTurnStartedAtForDeferred(sessionId: string): void;
  beginSchedulerAutoResume(sessionId: string, runId: string, attemptToken: number, error?: string): void;
  getStableSessionForTurnBoundary(sessionId: string): RuntimeSession | null | undefined;
  pendingContinuationOnlyAutoResumeRebuilds: { set(session: RuntimeSession, attemptToken: number): unknown };
  pendingRuntimeRebuildAutoResumes?: { set(session: RuntimeSession, attemptToken: number): unknown };
  closeSessionForRebuild?: (sessionId: string) => Promise<void>;
  maybeApplySessionRuntimeFallback(
    sessionId: string,
    episodeAttempt: number,
    attemptToken: number,
    requireRouteChange: boolean,
    isCurrent: () => boolean,
    groupRecovery?: ModelGroupRecovery,
    fallbackReason?: string,
  ): Promise<RuntimeFallbackResult<RuntimeSession>>;
  pendingSessionRuntimeFallbackRebuilds: {
    set?(session: RuntimeSession, attemptToken: number): unknown;
    delete(session: RuntimeSession): unknown;
  };
  providerGroupHeldErrors: { stash(sessionId: string, holdId: number, detail: unknown): void };
  providerGroupHeldTerminals: { stash(sessionId: string, holdId: number, terminal: unknown): void };
  pendingSchedulerAutoResumeRunBySession: {
    get(sessionId: string): {
      runId: string;
      attemptToken: number;
      usageLimitToken?: number;
      networkRecoveryToken?: number;
      retryClientId?: string;
    } | undefined;
  };
  notifySchedulerAutoResumeFailed(sessionId: string, runId: string, attemptToken?: number): void;
  autoResumeAttemptToken(item: AgentInputQueuedMessage): number | null;
  log: {
    debug(message: string, meta?: Record<string, unknown>): void;
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

type TurnNoEventTimeoutSkipGate =
  | 'not-recoverable'
  | 'execution-paused'
  | 'disabled'
  | 'pending'
  | 'superseded'
  | 'fallback-unavailable'
  | 'completion-superseded'
  | 'not-dispatched-no-progress'
  | 'not-dispatched-superseded';

const TURN_NO_EVENT_TIMEOUT_REASON = 'turn_no_event_timeout';

export function createInterruptedTurnAutoResumeHooks<RuntimeSession extends object>({
  inputCoordinator, interruptedTurnAutoResumeGuard, autoResumeBookkeeping, resumeQuotaWait, resumeNetworkWait, botFallbackInputs, modelGroupInputs, scheduledQuotaInputs, workerInputs,
  canSwitchAccountNow, observeSleepDecision, sleepGate, isLocalSleepExecution,
  settlePausedResumeIntoHistory, rearmScheduledModelPreparation, onScheduledStartupRejected,
  saveTurnStartedAtForDeferred, beginSchedulerAutoResume, getStableSessionForTurnBoundary,
  pendingContinuationOnlyAutoResumeRebuilds, pendingRuntimeRebuildAutoResumes, closeSessionForRebuild,
  maybeApplySessionRuntimeFallback, pendingSessionRuntimeFallbackRebuilds,
  providerGroupHeldErrors, providerGroupHeldTerminals, pendingSchedulerAutoResumeRunBySession,
  notifySchedulerAutoResumeFailed, autoResumeAttemptToken, log,
}: InterruptedTurnAutoResumeHookPorts<RuntimeSession>) {
  const enrichTurnErrorSignals = (
    signals: InterruptedTurnErrorSignals,
    item?: AgentInputQueuedMessage | null,
  ): InterruptedTurnErrorSignals => {
    const providerId = signals.providerId ?? item?.createOpts.providerId;
    const hasRecoverableSessionContext =
      signals.hasRecoverableSessionContext === true ||
      (typeof item?.createOpts.resumeSessionId === 'string' && item.createOpts.resumeSessionId.length > 0)
        ? true
        : signals.hasRecoverableSessionContext;
    if (
      providerId === signals.providerId &&
      hasRecoverableSessionContext === signals.hasRecoverableSessionContext
    ) {
      return signals;
    }
    return {
      ...signals,
      ...(providerId !== undefined ? { providerId } : {}),
      ...(hasRecoverableSessionContext !== undefined ? { hasRecoverableSessionContext } : {}),
    };
  };
  const canRecoverTurn = (rawSignals: InterruptedTurnErrorSignals, item?: AgentInputQueuedMessage | null) => {
    const signals = enrichTurnErrorSignals(rawSignals, item);
    if (isStartupTakeoverReason(signals.reason) && signals.sdkError === 'model_not_found') {
      return !!item && modelGroupInputs?.get(item.createOpts) === 'enabled' && modelGroupFailureScope(signals) === 'model';
    }
    return item && scheduledQuotaInputs?.has(item.createOpts) && isAccountUsageLimitError(signals)
      ? false
      : autoResumeReasonForSignals(signals) === ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON
      ? isInterruptedTurnError(signals)
      : signals.reason === 'scheduler-snapshot-preparation'
      ? item?.origin?.kind === 'scheduler' && !!item.origin.runId
      : signals.reason === 'orca-report-preparation'
      ? !!item?.orcaReportDelivery && item.origin?.kind === 'orca' && canRecoverUndeliveredOrcaReport(signals.message)
      : signals.reason === 'session_event_loop_crashed'
      ? !!item && workerInputs?.has(item.createOpts) === true && isUnexpectedWorkerStreamEnd(signals)
      : item && modelGroupInputs?.get(item.createOpts) === 'enabled'
      ? modelGroupFailureScope(signals) !== null
      : isInterruptedTurnError(signals) ||
        (!!item &&
          modelGroupInputs?.get(item.createOpts) !== 'disabled' &&
          botFallbackInputs.has(item.createOpts) &&
          isBotCandidateUnavailable(signals));
  };
  const logTurnNoEventTimeoutSkipped = (
    sessionId: string,
    signals: InterruptedTurnErrorSignals,
    gate: TurnNoEventTimeoutSkipGate,
  ) => {
    if (signals.reason !== TURN_NO_EVENT_TIMEOUT_REASON) return;
    log.info('interrupted-turn auto-resume skipped', {
      sessionId,
      reason: TURN_NO_EVENT_TIMEOUT_REASON,
      gate,
    });
  };
  const modelGroupEpisodeLimit = MODEL_GROUP_LIMITS.candidates * (MODEL_GROUP_SAME_SOURCE_RETRIES + 1);
  const hooks: {
    onResumableTurnErrorDiscarded: Hook<'onResumableTurnErrorDiscarded'>;
    onResumableTurnError: Hook<'onResumableTurnError'>;
    onUnconfirmedAutoResumeTurn: Hook<'onUnconfirmedAutoResumeTurn'>;
  } = {
    onResumableTurnErrorDiscarded: (
      sessionId: string,
      options: { surfaceError: boolean; owner: SuppressedTurnErrorOwner; reconnectHandoff?: ReconnectHandoff; providerGroupSwitchHoldId?: number },
    ) => {
      if (options.providerGroupSwitchHoldId !== undefined) {
        const deferred = autoResumeBookkeeping.takeDeferredError(sessionId, options.owner);
        if (deferred) {
          providerGroupHeldErrors.stash(sessionId, options.providerGroupSwitchHoldId, deferred.detail);
          if (deferred.orcaTerminal || deferred.groupTerminal) {
            providerGroupHeldTerminals.stash(sessionId, options.providerGroupSwitchHoldId, deferred);
          }
        }
        return;
      }
      if (options.surfaceError) {
        autoResumeBookkeeping.surfaceSuppressedError(sessionId, { deferredOwner: options.owner, ...(options.reconnectHandoff ? { reconnectHandoff: options.reconnectHandoff } : {}) });
      } else {
        autoResumeBookkeeping.flushSuppressedError(sessionId, { deferredOwner: options.owner });
      }
    },
    onResumableTurnError: (
      sessionId: string,
      rawSignals: InterruptedTurnErrorSignals,
      item: AgentInputQueuedMessage,
    ) => {
      const signals = enrichTurnErrorSignals(rawSignals, item);
      if (!canRecoverTurn(signals, item)) {
        logTurnNoEventTimeoutSkipped(sessionId, signals, 'not-recoverable');
        return null;
      }
      if (inputCoordinator.isExecutionPaused(sessionId)) {
        logTurnNoEventTimeoutSkipped(sessionId, signals, 'execution-paused');
        return null;
      }
      const modelGroupPolicy = modelGroupInputs?.get(item.createOpts);
      const groupScope = modelGroupPolicy === 'enabled' ? modelGroupFailureScope(signals) : null;
      const groupSwitchesNow = groupScope === 'model' || groupScope === 'connection' || groupScope === 'safety-refusal';
      const reportPreparation = signals.reason === 'orca-report-preparation';
      const localPreparation = signals.reason === 'scheduler-snapshot-preparation';
      const startupAdmission = isStartupTakeoverReason(signals.reason);
      const modelStartupRejection = startupAdmission && signals.sdkError === 'model_not_found';
      const resumeReason = autoResumeReasonForSignals(signals);
      const catalogRecovery = resumeReason === ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON;
      const groupRecovery = groupScope !== null || (catalogRecovery && modelGroupPolicy === 'enabled');
      const acpTransientMaxAttempts = acpTransientRebuildMaxAttemptsForReason(resumeReason);
      const acpTransientRebuild = acpTransientMaxAttempts !== undefined;
      const sameRouteRetryable = reportPreparation || localPreparation || isInterruptedTurnError(signals)
        || groupScope === 'transient' || groupScope === 'overload';
      const erroredAt = Date.now();
      const ordinaryReconnect = groupScope === null && signals.reason === 'codex_reconnect_stalled';
      const repeatReconnect = ordinaryReconnect && item.autoResume === true &&
        item.autoResumeInfo?.reason === signals.reason;
      const boundedReasonMaxAttempts =
        acpTransientMaxAttempts ??
        (signals.reason === UPSTREAM_SERVER_ERROR_REASON
          ? UPSTREAM_SERVER_ERROR_MAX_CONSECUTIVE_ATTEMPTS
          : undefined);
      const maxConsecutiveAttempts = repeatReconnect
        ? 1
        : groupScope === null
          ? boundedReasonMaxAttempts
          : undefined;
      const decision = interruptedTurnAutoResumeGuard.onInterruptedTurn(sessionId, erroredAt, {
        ...(groupRecovery ? { enabled: true, maxEpisodeAttempts: modelGroupEpisodeLimit }
          : modelGroupPolicy !== undefined ? { enabled: modelGroupInputs?.isInterruptedTurnAutoResumeEnabled() } : {}),
        ...(maxConsecutiveAttempts !== undefined ? { maxConsecutiveAttempts } : {}),
      });
      if (decision.action !== 'resume') {
        log.debug('interrupted-turn auto-resume not granted', {
          sessionId,
          action: decision.action,
          ...(groupRecovery && decision.action === 'exhausted'
            ? { stop: 'recovery-budget-exhausted', budget: decision.reason }
            : {}),
        });
        if (decision.action === 'skip') {
          logTurnNoEventTimeoutSkipped(sessionId, signals, decision.why);
        }
        if (groupRecovery && decision.action === 'exhausted') {
          recordRecoveryStop(rawSignals, { stop: 'recovery-budget-exhausted', budget: decision.reason });
        }
        if (signals.reason === 'codex_reconnect_stalled') {
          if (decision.action === 'exhausted') signals.recordReconnectHandoff?.('exhausted');
          else if (decision.why === 'disabled') signals.recordReconnectHandoff?.('disabled');
        }
        return null;
      }
      observeSleepDecision?.('would-not-count', { sessionId, attempt: decision.attempt });
      saveTurnStartedAtForDeferred(sessionId);
      const groupSwitch = groupSwitchesNow
        || ((groupScope === 'transient' || groupScope === 'overload') && decision.attempt > MODEL_GROUP_SAME_SOURCE_RETRIES);
      const requireRouteChange = modelGroupPolicy !== undefined
        ? groupSwitch
        : botFallbackInputs.has(item.createOpts) && isBotCandidateUnavailable(signals);
      if (groupSwitch) observeSleepDecision?.('would-not-switch', { sessionId, attempt: decision.attempt });
      const scheduledDelayMs = groupSwitch ? 0 : decision.delayMs;
      log.info('interrupted-turn auto-resume scheduled', {
        sessionId,
        attempt: decision.attempt,
        maxAttempts: decision.maxAttempts,
        episodeAttempt: decision.episodeAttempt,
        maxEpisodeAttempts: decision.maxEpisodeAttempts,
        sessionTotal: decision.sessionTotal,
        attemptToken: decision.attemptToken,
        delayMs: scheduledDelayMs,
      });
      autoResumeBookkeeping.beginAttempt(sessionId, decision.attemptToken);
      const schedulerRunId =
        item.origin?.kind === 'scheduler' && typeof item.origin.runId === 'string'
          ? item.origin.runId
          : null;
      if (schedulerRunId) {
        beginSchedulerAutoResume(sessionId, schedulerRunId, decision.attemptToken, signals.message);
      }
      const runtimeSession = getStableSessionForTurnBoundary(sessionId);
      if (runtimeSession) {
        pendingRuntimeRebuildAutoResumes?.set(runtimeSession, decision.attemptToken);
        if (isContinuationOnlyAutoResumeReason(resumeReason)) {
          pendingContinuationOnlyAutoResumeRebuilds.set(runtimeSession, decision.attemptToken);
        }
      }
      autoResumeBookkeeping.schedule(
        sessionId,
        decision.attemptToken,
        scheduledDelayMs,
        (attempt) => {
          return (async () => {
            let fallbackRebuildSession: RuntimeSession | null = null;
            let forcedRebuildSession: RuntimeSession | null = null;
            let fallbackSwitched = false;
            const isCurrent = () => attempt.isCurrent() && !inputCoordinator.isExecutionPaused(sessionId)
              && (!startupAdmission || inputCoordinator.isAutoResumeAttemptCurrent(sessionId, decision.attemptToken) === true);
            const ownsAttempt = () => attempt.isCurrent()
              && (!startupAdmission || inputCoordinator.isAutoResumeAttemptCurrent(sessionId, decision.attemptToken) === true);
            const mayContinue = settlePausedResumeIntoHistory ? () => {
              if (!ownsAttempt()) return false;
              if (!inputCoordinator.isExecutionPaused(sessionId)) return true;
              interruptedTurnAutoResumeGuard.noteResumeSendFailed(sessionId, decision.attemptToken);
              autoResumeBookkeeping.finalizeSuppressedError(sessionId, decision.attemptToken, { surfaceBanner: false });
              return false;
            } : isCurrent;
            const holdForSleep = () => sleepGate?.isHeld() === true && isLocalSleepExecution?.(item) !== false;
            const waitUntilAwake = async () => {
              while (sleepGate && holdForSleep() && mayContinue()) {
                await new Promise<void>(resolve => {
                  const off = sleepGate.subscribeAwake(() => { off(); resolve(); });
                });
              }
              return mayContinue();
            };
            try {
              if (holdForSleep() && !await waitUntilAwake()) return;
              if (!mayContinue()) return;
              const fallbackReason = groupScope === 'safety-refusal' || isProviderSafetyRefusalError(signals.message ?? '', signals.reason)
                ? 'provider_safety_refusal'
                : groupScope !== null
                  ? modelGroupSwitchCause(signals, groupScope)
                  : sanitizeRouteChangeReason(signals.reason) ?? undefined;
              const connectionUnreachable = isConnectionUnreachableError(signals)
                || (groupSwitch && isNetworkishErrorMessage(signals.message ?? ''));
              const fallback: RuntimeFallbackResult<RuntimeSession> = reportPreparation || localPreparation || catalogRecovery
                ? { session: null, outcome: 'unchanged' }
                : await maybeApplySessionRuntimeFallback(
                  sessionId,
                  decision.episodeAttempt,
                  decision.attemptToken,
                  requireRouteChange,
                  settlePausedResumeIntoHistory
                    ? () => ownsAttempt() && !inputCoordinator.isExecutionPaused(sessionId)
                    : isCurrent,
                  modelGroupPolicy !== undefined ? {
                    retrySameSource: !groupSwitch,
                    ...(groupSwitch ? { failureReason: recoveryCandidateFailure(fallbackReason, !groupSwitchesNow) } : {}),
                    accountUnavailable: groupScope === 'connection' || connectionUnreachable,
                    ...(connectionUnreachable ? { connectionUnreachable: true as const } : {}),
                    ...(groupScope === 'safety-refusal' ? {
                      excludeCurrentModel: true as const,
                      ...deriveSafetyRefusalRetryIds(item),
                    } : {}),
                    ...(signals.providerGroupUsageLimit ? { providerGroupExhausted: true as const } : {}),
                    ...(signals.providerGroupMemberBlocked ? { providerGroupMemberBlocked: true as const } : {}),
                    ...(isRemoteLocationUnavailableError(signals) ? { locationUnavailable: true as const } : {}),
                    hasImages: item.files?.some(file => file.category === 'image') === true
                      || (Array.isArray((item as { images?: unknown[] }).images) && (item as { images?: unknown[] }).images!.length > 0),
                  } : undefined,
                  fallbackReason,
                );
              fallbackRebuildSession = fallback.session;
              fallbackSwitched = fallback.outcome === 'switched';
              if (!mayContinue()) return;
              if (!canResumeAfterRuntimeFallback(requireRouteChange, fallback, sameRouteRetryable && !groupSwitch)) {
                logTurnNoEventTimeoutSkipped(sessionId, signals, 'fallback-unavailable');
                interruptedTurnAutoResumeGuard.noteResumeSendFailed(sessionId, decision.attemptToken);
                const released = autoResumeBookkeeping.finalizeSuppressedError(sessionId, decision.attemptToken, {
                  surfaceBanner: true,
                  ...(fallback.modelGroupRecoveryStop ? { modelGroupRecoveryStop: fallback.modelGroupRecoveryStop } : {}),
                });
                if (released && groupSwitch && fallback.outcome === 'exhausted' && isAccountUsageLimitError(signals)) {
                  resumeQuotaWait?.(sessionId, item, signals);
                } else if (released && !modelStartupRejection && (fallback.outcome === 'exhausted' || fallback.outcome === 'failed')) {
                  resumeNetworkWait?.(sessionId, item, signals);
                } else if (
                  released &&
                  modelStartupRejection &&
                  item.origin?.kind === 'scheduler' &&
                  (fallback.outcome === 'exhausted' || fallback.outcome === 'failed' || fallback.outcome === 'unchanged')
                ) {
                  onScheduledStartupRejected?.(sessionId, item, signals.message ?? '');
                }
                return;
              }
              if (groupSwitch && fallback.outcome === 'switched') {
                interruptedTurnAutoResumeGuard.noteSourceSwitched(sessionId, decision.attemptToken);
              }
              if (reportPreparation || startupAdmission) interruptedTurnAutoResumeGuard.noteResumeSendFailed(sessionId, decision.attemptToken);
              const sourceSwitch = fallback.outcome === 'switched' ? fallback.sourceSwitch : undefined;
              if (
                acpTransientRebuild &&
                !fallbackSwitched &&
                runtimeSession &&
                closeSessionForRebuild &&
                getStableSessionForTurnBoundary(sessionId) === runtimeSession
              ) {
                pendingSessionRuntimeFallbackRebuilds.set?.(runtimeSession, decision.attemptToken);
                forcedRebuildSession = runtimeSession;
                await closeSessionForRebuild(sessionId);
                if (!mayContinue()) return;
              }
              if (holdForSleep() && !await waitUntilAwake()) return;
              if (!mayContinue()) return;
              if (fallbackSwitched && item.origin?.kind === 'scheduler') {
                rearmScheduledModelPreparation?.(sessionId, item);
              }
              const outcome = await inputCoordinator.autoRetryLastError(
                sessionId,
                decision.attemptToken,
                ...(sourceSwitch ? [{ agentSwitch: { ...sourceSwitch, cause: modelGroupSwitchCause(signals, groupScope ?? modelGroupFailureScope(signals)) } }] as const : []),
              );
              if (!attempt.isCurrent()) {
                log.debug('interrupted-turn auto-resume completion superseded', {
                  sessionId,
                  outcome,
                });
                logTurnNoEventTimeoutSkipped(sessionId, signals, 'completion-superseded');
                return;
              }
              if (outcome !== 'resumed') {
                interruptedTurnAutoResumeGuard.noteResumeSendFailed(
                  sessionId,
                  decision.attemptToken,
                );
                autoResumeBookkeeping.finalizeSuppressedError(sessionId, decision.attemptToken, {
                  surfaceBanner: outcome === 'no-progress',
                  ...(outcome === 'no-progress' && fallbackSwitched ? { restoredRecovery: true } : {}),
                });
                log.debug('interrupted-turn auto-resume not dispatched', { sessionId, outcome });
                logTurnNoEventTimeoutSkipped(
                  sessionId,
                  signals,
                  outcome === 'no-progress' ? 'not-dispatched-no-progress' : 'not-dispatched-superseded',
                );
                return;
              }
              log.info('interrupted-turn auto-resume queued', { sessionId });
            } catch (err) {
              if (!attempt.isCurrent()) {
                log.debug('interrupted-turn auto-resume rejection superseded', { sessionId });
                return;
              }
              interruptedTurnAutoResumeGuard.noteResumeSendFailed(sessionId, decision.attemptToken);
              autoResumeBookkeeping.finalizeSuppressedError(sessionId, decision.attemptToken, {
                surfaceBanner: true,
                ...(fallbackSwitched || inputCoordinator.isAutoResumeAttemptCurrent(sessionId, decision.attemptToken) === true
                  ? { restoredRecovery: true }
                  : {}),
              });
              log.warn('interrupted-turn auto-resume failed', {
                sessionId,
                error: err instanceof Error ? err.message : String(err),
              });
            } finally {
              if (fallbackRebuildSession) {
                pendingSessionRuntimeFallbackRebuilds.delete(fallbackRebuildSession);
              }
              if (forcedRebuildSession) {
                pendingSessionRuntimeFallbackRebuilds.delete(forcedRebuildSession);
              }
            }
          })();
        },
      );
      const overloadError =
        signals.reason === UPSTREAM_OVERLOAD_REASON ||
        signals.reason === 'acp-overloaded' ||
        isOverloadErrorMessage(
          typeof signals.message === 'string' ? signals.message : '',
          signals.errorStatus ?? undefined,
          signals.codexErrorInfo,
        );
      if (
        !groupSwitch &&
        overloadError &&
        canSwitchAccountNow &&
        decision.delayMs > ACCOUNT_SWITCH_RESUME_DELAY_MS
      ) {
        void Promise.resolve(canSwitchAccountNow(sessionId))
          .then((switchable) => {
            if (!switchable) return;
            if (
              autoResumeBookkeeping.rescheduleWaitingDelay?.(
                sessionId,
                decision.attemptToken,
                ACCOUNT_SWITCH_RESUME_DELAY_MS,
              )
            ) {
              log.info('interrupted-turn auto-resume expedited for account switch', {
                sessionId,
                attemptToken: decision.attemptToken,
                delayMs: ACCOUNT_SWITCH_RESUME_DELAY_MS,
              });
            }
          })
          .catch(() => undefined);
      }
      const switching = groupSwitch || (requireRouteChange && !sameRouteRetryable);
      const recoveryAction = reportPreparation || localPreparation || ordinaryReconnect ? undefined
        : switching ? 'switch-source'
        : groupRecovery ? 'retry-source' : 'retry';
      return {
        ...(signals.message !== undefined ? { error: signals.message } : {}),
        ...(resumeReason !== undefined ? { reason: resumeReason } : {}),
        ...(recoveryAction ? { recoveryAction } : {}),
        attempt: ordinaryReconnect ? 1 : decision.attempt,
        maxAttempts: ordinaryReconnect ? 1 : recoveryAction === 'retry-source'
          ? Math.min(decision.maxAttempts, MODEL_GROUP_SAME_SOURCE_RETRIES) : decision.maxAttempts,
        sessionTotal: decision.sessionTotal,
      };
    },
    onUnconfirmedAutoResumeTurn: (sessionId, item) => {
      const pending = pendingSchedulerAutoResumeRunBySession.get(sessionId);
      if (
        (pending?.usageLimitToken !== undefined || pending?.networkRecoveryToken !== undefined) &&
        pending.retryClientId === item.clientId
      ) {
        notifySchedulerAutoResumeFailed(sessionId, pending.runId, pending.attemptToken);
      }
      const attemptToken = autoResumeAttemptToken(item);
      if (attemptToken === null) return;
      autoResumeBookkeeping.abandonUnconfirmedPersistedResume(
        sessionId,
        attemptToken,
        item.clientId,
      );
    },
  };
  return {
    canRecoverTurn,
    ...hooks,
    onRejectedUserTurn: (sessionId: string, item: AgentInputQueuedMessage) => {
      if (item.autoResume) return;
      autoResumeBookkeeping.surfaceSuppressedErrorForRetry(sessionId, item.clientId);
    },
  };
}
