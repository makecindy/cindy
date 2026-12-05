import {
  isOverloadErrorMessage,
  UPSTREAM_OVERLOAD_REASON,
} from '@cindy/maker-core';
import type { AgentInputCoordinatorDeps } from './agent-input-coordinator.js';
import type { AgentInputQueuedMessage, ReconnectHandoff } from '../../shared/agentInputQueue.js';
import { MODEL_GROUP_LIMITS } from '../../shared/modelGroups.js';
import { canRecoverUndeliveredOrcaReport } from '../../shared/sharedTaskRecovery.js';
import type { AutoResumeBookkeeping, SuppressedTurnErrorOwner } from './autoResumeBookkeeping.js';
import {
  ACP_TRANSIENT_ENTITY_NOT_FOUND_AUTO_RESUME_REASON,
  ACP_TRANSIENT_ENTITY_NOT_FOUND_MAX_CONSECUTIVE_ATTEMPTS,
  SAFETY_REFUSAL_MAX_CONSECUTIVE_ATTEMPTS,
  SAFETY_REFUSAL_RETRY_DELAY_MS,
  autoResumeReasonForSignals,
  isContinuationOnlyAutoResumeReason,
  isInterruptedTurnError,
  isSafetyRefusalTurnSignals,
  isUnexpectedWorkerStreamEnd,
  type InterruptedTurnAutoResumeGuard,
  type InterruptedTurnErrorSignals,
} from './interruptedTurnAutoResume.js';
import {
  MODEL_GROUP_SAFETY_REFUSAL_SAME_SOURCE_RETRIES,
  MODEL_GROUP_SAME_SOURCE_RETRIES, canResumeAfterRuntimeFallback, isBotCandidateUnavailable, isStartupTakeoverReason,
  modelGroupFailureScope, modelGroupSwitchCause, type ModelGroupRecovery, type ModelGroupSwitchCause, type RuntimeFallbackResult,
} from './botCandidateRecovery.js';
import type {
  CleanSafetyRefusalRetryRequest,
  CleanSafetyRefusalRetryResult,
} from './safetyRefusalCleanRetry.js';
import { isProviderSafetyRefusalError, PROVIDER_SAFETY_REFUSAL_REASON } from '@cindy/maker-shared/error-redaction';
import { isAccountUsageLimitError } from './usageLimitAutoResume.js';
import { sanitizeRouteChangeReason } from './sessionRuntimeControl.js';

type Hook<K extends keyof AgentInputCoordinatorDeps> = NonNullable<AgentInputCoordinatorDeps[K]>;

/**
 * Short settle delay when an overload-interrupted turn can immediately move to
 * another healthy sibling account in the same pool. Clears synchronous paired
 * `done` and the 250ms drain grace without making the user wait 3s–20s.
 */
export const ACCOUNT_SWITCH_RESUME_DELAY_MS = 500;

/**
 * What the interrupted-turn auto-resume hooks read and act through (the desktop: register.ts).
 * The coordinator is the one these hooks are handed to, so it is read when a hook runs.
 */
export interface InterruptedTurnAutoResumeHookPorts<RuntimeSession extends object> {
  inputCoordinator: {
    isExecutionPaused(sessionId: string): boolean;
    isAutoResumeAttemptCurrent(sessionId: string, attemptToken: number): boolean;
    autoRetryLastError(
      sessionId: string,
      attemptToken: number,
      resumeExtra?: {
        agentSwitch?: { from: string; to: string; cause: ModelGroupSwitchCause };
        forceReplayOriginal?: boolean;
      },
    ): Promise<'resumed' | 'superseded' | 'no-progress'>;
  };
  interruptedTurnAutoResumeGuard: Pick<InterruptedTurnAutoResumeGuard, 'onInterruptedTurn' | 'noteResumeSendFailed' | 'noteSourceSwitched'>;
  /** Settle a still-current paused retry into history without a banner. Opted into by the Node Host. */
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
  /** Whether another healthy account in the same pool can take this task right now. */
  canSwitchAccountNow?(sessionId: string): Promise<boolean>;
  saveTurnStartedAtForDeferred(sessionId: string): void;
  beginSchedulerAutoResume(sessionId: string, runId: string, attemptToken: number, error?: string): void;
  getStableSessionForTurnBoundary(sessionId: string): RuntimeSession | null | undefined;
  pendingContinuationOnlyAutoResumeRebuilds: { set(session: RuntimeSession, attemptToken: number): unknown };
  /** Exact-instance lease so a runtime self-close (250ms terminal-error drain) preserves a waiting auto-resume. */
  pendingRuntimeRebuildAutoResumes?: { set(session: RuntimeSession, attemptToken: number): unknown };
  /** Explicitly closes a still-live broken ACP runtime before auto-resume dispatches, forcing fresh spawn + sdkSessionId resume. */
  closeSessionForRebuild?: (sessionId: string) => Promise<void>;
  /** Rebuilds a clean native session (trimming the refused turn or trailing fragment) before retrying a safety refusal on the same model. */
  prepareCleanSafetyRefusalRetry?(
    sessionId: string,
    request: CleanSafetyRefusalRetryRequest,
  ): Promise<CleanSafetyRefusalRetryResult | null>;
  maybeApplySessionRuntimeFallback(
    sessionId: string,
    episodeAttempt: number,
    attemptToken: number,
    requireRouteChange: boolean,
    isCurrent: () => boolean,
    groupRecovery?: ModelGroupRecovery,
    fallbackReason?: string,
    retryClientId?: string,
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

/**
 * The input coordinator's interrupted-turn auto-resume hooks: when the upstream interrupts a turn
 * that already produced output, continue it for the user once the guard grants an attempt, and
 * surface or flush the held error when no attempt runs. Shared by the desktop and the Node Host.
 */
export function createInterruptedTurnAutoResumeHooks<RuntimeSession extends object>({
  inputCoordinator, interruptedTurnAutoResumeGuard, autoResumeBookkeeping, resumeQuotaWait, resumeNetworkWait, botFallbackInputs, modelGroupInputs, scheduledQuotaInputs, workerInputs,
  canSwitchAccountNow,
  settlePausedResumeIntoHistory,
  saveTurnStartedAtForDeferred, beginSchedulerAutoResume, getStableSessionForTurnBoundary,
  pendingContinuationOnlyAutoResumeRebuilds, pendingRuntimeRebuildAutoResumes, closeSessionForRebuild,
  prepareCleanSafetyRefusalRetry,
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
    return item && scheduledQuotaInputs?.has(item.createOpts) && isAccountUsageLimitError(signals)
      ? false // Same-provider quota waiting owns this run; never enter a cross-route candidate chain.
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
  // Every candidate can get two retries plus one attempt to move to the next candidate or surface exhaustion.
  // Keep a hard cap even if an upstream that keeps interrupting also produces output between failures.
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
      if (!canRecoverTurn(signals, item) || inputCoordinator.isExecutionPaused(sessionId)) return null;
      const modelGroupPolicy = modelGroupInputs?.get(item.createOpts);
      // model-groups.md §4.1: a source/connection failure switches now; transient and capacity overload
      // retry the same model/source first, then switch at 0ms once same-source retries are exhausted.
      const groupScope = modelGroupPolicy === 'enabled' ? modelGroupFailureScope(signals) : null;
      const groupSwitchesNow = groupScope === 'model' || groupScope === 'connection';
      const reportPreparation = signals.reason === 'orca-report-preparation';
      const localPreparation = signals.reason === 'scheduler-snapshot-preparation';
      // A refused startup (a Bot's admission or a routed source that would not start) retries its original queue head.
      const startupAdmission = isStartupTakeoverReason(signals.reason);
      // The reason recorded on this takeover decides CONTINUE-only and the Session-rebuild handoff below.
      const resumeReason = autoResumeReasonForSignals(signals);
      const isSafetyRefusal = isSafetyRefusalTurnSignals(signals);
      const botSafetyFallback = modelGroupPolicy === undefined && botFallbackInputs.has(item.createOpts) && isSafetyRefusal;
      const acpTransientEntityNotFound = resumeReason === ACP_TRANSIENT_ENTITY_NOT_FOUND_AUTO_RESUME_REASON;
      const sameRouteRetryable = reportPreparation || localPreparation || isInterruptedTurnError(signals)
        || groupScope === 'transient' || groupScope === 'overload' || groupScope === 'safety-refusal';
      const erroredAt = Date.now();
      const ordinaryReconnect = groupScope === null && signals.reason === 'codex_reconnect_stalled';
      // A resumed connection can fail much later after useful work. The guard resets
      // its consecutive counter on real output and keeps the overall episode cap.
      const repeatReconnect = ordinaryReconnect && item.autoResume === true &&
        item.autoResumeInfo?.reason === signals.reason;
      const maxConsecutiveAttempts = repeatReconnect
        ? 1
        : groupScope === 'safety-refusal' || botSafetyFallback
          ? MODEL_GROUP_SAFETY_REFUSAL_SAME_SOURCE_RETRIES + 1
          : groupScope === null && isSafetyRefusal
            ? SAFETY_REFUSAL_MAX_CONSECUTIVE_ATTEMPTS
            : groupScope === null && acpTransientEntityNotFound
              ? ACP_TRANSIENT_ENTITY_NOT_FOUND_MAX_CONSECUTIVE_ATTEMPTS
              : undefined;
      const decision = interruptedTurnAutoResumeGuard.onInterruptedTurn(sessionId, erroredAt, {
        ...(groupScope !== null ? { enabled: true, maxEpisodeAttempts: modelGroupEpisodeLimit }
          : modelGroupPolicy !== undefined ? { enabled: modelGroupInputs?.isInterruptedTurnAutoResumeEnabled() } : {}),
        ...(maxConsecutiveAttempts !== undefined ? { maxConsecutiveAttempts } : {}),
        ...(isSafetyRefusal ? { countAsSafetyRefusal: true } : {}),
      });
      if (decision.action !== 'resume') {
        // 不接管 → coordinator 走常规错误呈现(落 error 行 + 红横幅 + 「继续任务」)。
        // 额度耗尽 / 熔断 / 开关关闭都走这里:自愈救不动了就把方向盘交回用户。
        log.debug('interrupted-turn auto-resume not granted', {
          sessionId,
          action: decision.action,
        });
        if (signals.reason === 'codex_reconnect_stalled') {
          if (decision.action === 'exhausted') signals.recordReconnectHandoff?.('exhausted');
          else if (decision.why === 'disabled') signals.recordReconnectHandoff?.('disabled');
        }
        return null;
      }
      // 接管:压住这条错误的落库与横幅,只在聊天流里显示低调的自愈提示。
      //
      // **详情的暂存刻意不在这里做**,由 onEvent 里"压住落库"那一刻唯一负责
      // (`autoResumeSuppressesPersist` 分支)。原先两处都 stash 一遍,内容相同、看着无害,
      // 但 stashSuppressedError 现在要在覆盖前把**上一次**中断补落 —— 同一次中断 stash 两遍
      // 就会把正在压制中的自己补落出来,红色错误卡与活动行同时出现。每次中断只 stash 一次
      // 是那条 flush 成立的前提。
      //
      // saveTurnStartedAtForDeferred 与 isRemoteAuthRetry 同款 —— 补落时 turn 开始时刻
      // 已被 resetTurnPersistState 清掉,不先存一份会让 /clear 竞态 cap 判错。
      saveTurnStartedAtForDeferred(sessionId);
      const groupSwitch = groupSwitchesNow
        || ((groupScope === 'transient' || groupScope === 'overload') && decision.attempt > MODEL_GROUP_SAME_SOURCE_RETRIES)
        || (groupScope === 'safety-refusal' && decision.attempt > MODEL_GROUP_SAFETY_REFUSAL_SAME_SOURCE_RETRIES);
      const requireRouteChange = modelGroupPolicy !== undefined
        ? groupSwitch
        : botSafetyFallback
          ? decision.attempt > MODEL_GROUP_SAFETY_REFUSAL_SAME_SOURCE_RETRIES
          : botFallbackInputs.has(item.createOpts) && isBotCandidateUnavailable(signals);
      // A source switch runs at once; safety-refusal clean retries settle in 500ms;
      // other same-source retries back off (or expedite to 500ms if a sibling account is ready).
      const scheduledDelayMs = groupSwitch || (botSafetyFallback && requireRouteChange)
        ? 0
        : isSafetyRefusal
          ? SAFETY_REFUSAL_RETRY_DELAY_MS
          : decision.delayMs;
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
      // 排期的撤旧、补落与令牌都在 AutoResumeBookkeeping.schedule 里(带单测),这里只给
      // 退避时长和到点要干的事。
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
            try {
              // Report retries must enter the original queue checkpoint before any
              // allocation. Runtime fallback can eagerly bootstrap a different route.
              if (!mayContinue()) return;
              // Synthetic "Continue" items only carry CONTINUE_AFTER_ERROR_PROMPT (never the original user
              // text or attachments). Anchor their clean rebuild to the continuation's own clientId and
              // never force `replay-original`, otherwise the original user prompt would be sliced out of
              // the handoff and replaced with a bare "Continue".
              const canReplayOriginalPrompt = item.originalSyntheticTrigger !== 'continue';
              const sourceUserClientId = canReplayOriginalPrompt
                ? (item.retrySourceClientId ?? item.supersedesUserClientId ?? item.clientId)
                : item.clientId;
              const isCleanSafetySameModelRetry = isSafetyRefusal && !requireRouteChange && !reportPreparation && !localPreparation;
              let forceReplayOriginal = false;
              if (isCleanSafetySameModelRetry && prepareCleanSafetyRefusalRetry) {
                const cleanRetry = await prepareCleanSafetyRefusalRetry(sessionId, {
                  sourceUserClientId,
                  attemptToken: decision.attemptToken,
                  isCurrent: mayContinue,
                });
                if (!mayContinue()) return;
                if (canReplayOriginalPrompt && cleanRetry?.mode === 'replay-original') {
                  forceReplayOriginal = true;
                }
              }
              const fallbackReason = isSafetyRefusal || isProviderSafetyRefusalError(signals.message ?? '', signals.reason)
                ? PROVIDER_SAFETY_REFUSAL_REASON
                : groupScope !== null
                  ? modelGroupSwitchCause(signals, groupScope)
                  : sanitizeRouteChangeReason(signals.reason) ?? undefined;
              const fallback: RuntimeFallbackResult<RuntimeSession> = reportPreparation || localPreparation || isCleanSafetySameModelRetry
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
                    accountUnavailable: groupScope === 'connection',
                    ...(groupScope === 'safety-refusal' ? {
                      excludeCurrentModel: true as const,
                      forceCleanSession: true as const,
                      retryClientId: sourceUserClientId,
                    } : {}),
                    ...(signals.providerGroupUsageLimit ? { providerGroupExhausted: true as const } : {}),
                    hasImages: item.files?.some(file => file.category === 'image') === true
                      || (Array.isArray((item as { images?: unknown[] }).images) && (item as { images?: unknown[] }).images!.length > 0),
                  } : undefined,
                  fallbackReason,
                  ...(isSafetyRefusal ? [sourceUserClientId] as const : []),
                );
              fallbackRebuildSession = fallback.session;
              fallbackSwitched = fallback.outcome === 'switched';
              if (!mayContinue()) return;
              if (!canResumeAfterRuntimeFallback(
                requireRouteChange,
                fallback,
                sameRouteRetryable && !groupSwitch && !(botSafetyFallback && requireRouteChange),
              )) {
                interruptedTurnAutoResumeGuard.noteResumeSendFailed(sessionId, decision.attemptToken);
                const released = autoResumeBookkeeping.finalizeSuppressedError(sessionId, decision.attemptToken, {
                  surfaceBanner: true,
                });
                if (released && groupSwitch && fallback.outcome === 'exhausted' && isAccountUsageLimitError(signals)) {
                  resumeQuotaWait?.(sessionId, item, signals);
                } else if (released && (fallback.outcome === 'exhausted' || fallback.outcome === 'failed')) {
                  resumeNetworkWait?.(sessionId, item, signals);
                }
                return;
              }
              if ((groupSwitch || botSafetyFallback) && fallback.outcome === 'switched') {
                interruptedTurnAutoResumeGuard.noteSourceSwitched(sessionId, decision.attemptToken);
              }
              // 退避窗口内用户可能已经自己发了消息 / 清了会话。判据是 coordinator 的 recovery
              // 与**接管态**(enqueue / clearError / teardown 会清掉接管态,recovery 未必),
              // autoRetryLastError 内部复核后会 no-op 并返回非 resumed —— 此时必须回滚
              // pendingResume。
              // A queue-head retry keeps its original input ID and has no
              // replacement turn to release the guard. Retain the attempt budget.
              if (reportPreparation || startupAdmission) interruptedTurnAutoResumeGuard.noteResumeSendFailed(sessionId, decision.attemptToken);
              // model-groups.md §4.6: say which source the group moved to and why, on the continuation's activity line.
              const sourceSwitch = fallback.outcome === 'switched' ? fallback.sourceSwitch : undefined;
              // Antigravity transient 404 requires a fresh ACP process + sdkSessionId resume.
              // Normally Session's 250ms terminal-error drain already closed the broken run; if
              // that exact failing runtime is still alive when this retry fires, close it now
              // under the exact-instance rebuild lease so lazy-create spawns a clean process.
              if (
                acpTransientEntityNotFound &&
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
              const shouldForceReplayOriginal =
                canReplayOriginalPrompt &&
                ((fallbackSwitched && fallback.cleanReplayOriginal === true) || forceReplayOriginal);
              const resumeExtra = sourceSwitch || shouldForceReplayOriginal
                ? {
                    ...(sourceSwitch ? { agentSwitch: { ...sourceSwitch, cause: modelGroupSwitchCause(signals, groupScope ?? modelGroupFailureScope(signals)) } } : {}),
                    ...(shouldForceReplayOriginal ? { forceReplayOriginal: true } : {}),
                  }
                : undefined;
              const outcome = await inputCoordinator.autoRetryLastError(
                sessionId,
                decision.attemptToken,
                ...(resumeExtra ? [resumeExtra] as const : []),
              );
              if (!attempt.isCurrent()) {
                log.debug('interrupted-turn auto-resume completion superseded', {
                  sessionId,
                  outcome,
                });
                return;
              }
              if (outcome !== 'resumed') {
                interruptedTurnAutoResumeGuard.noteResumeSendFailed(
                  sessionId,
                  decision.attemptToken,
                );
                // superseded = 用户自己接手了,别再弹横幅打扰(但中断要补进历史);
                // no-progress = 零产出、按设计不自动续跑,这是一次没人接手的真失败,
                // 必须把横幅还给用户,否则被静默吞掉(copilot review)。
                autoResumeBookkeeping.finalizeSuppressedError(sessionId, decision.attemptToken, {
                  surfaceBanner: outcome === 'no-progress',
                  ...(outcome === 'no-progress' && fallbackSwitched ? { restoredRecovery: true } : {}),
                });
                log.debug('interrupted-turn auto-resume not dispatched', { sessionId, outcome });
                return;
              }
              // resumed 只表示续跑项已经进队。被压住的错误要等 vendor 真正接受后再丢弃；
              // 派发前被 Stop / clear / ghost block 丢弃时，discard/undispatched 回调会恢复
              // 原 recovery 并把错误回落给用户。
              log.info('interrupted-turn auto-resume queued', { sessionId });
            } catch (err) {
              if (!attempt.isCurrent()) {
                log.debug('interrupted-turn auto-resume rejection superseded', { sessionId });
                return;
              }
              interruptedTurnAutoResumeGuard.noteResumeSendFailed(sessionId, decision.attemptToken);
              // 补发本身失败 → 回落成常规错误呈现,让用户能手点重试。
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
      // Preparation retries resume a local queue checkpoint without consulting the route.
      // A safety refusal gets one clean retry on the same source before a group or Bot candidate switch.
      const switching = groupSwitch || (botSafetyFallback && requireRouteChange) || (requireRouteChange && !sameRouteRetryable);
      const sameSourceRetries = groupScope === 'safety-refusal' || botSafetyFallback
        ? MODEL_GROUP_SAFETY_REFUSAL_SAME_SOURCE_RETRIES : MODEL_GROUP_SAME_SOURCE_RETRIES;
      const recoveryAction = reportPreparation || localPreparation || ordinaryReconnect ? undefined
        : switching ? 'switch-source'
        : groupScope !== null || botSafetyFallback ? 'retry-source' : 'retry';
      return {
        ...(signals.message !== undefined ? { error: signals.message } : {}),
        ...(resumeReason !== undefined ? { reason: resumeReason } : {}),
        ...(recoveryAction ? { recoveryAction } : {}),
        attempt: ordinaryReconnect ? 1 : decision.attempt,
        maxAttempts: ordinaryReconnect ? 1 : recoveryAction === 'retry-source'
          ? Math.min(decision.maxAttempts, sameSourceRetries) : decision.maxAttempts,
        sessionTotal: decision.sessionTotal,
      };
    },
    onUnconfirmedAutoResumeTurn: (sessionId, item) => {
      const pending = pendingSchedulerAutoResumeRunBySession.get(sessionId);
      if (
        (pending?.usageLimitToken !== undefined || pending?.networkRecoveryToken !== undefined) &&
        pending.retryClientId === item.clientId
      ) {
        // Outcome is uncertain: settle the waiter without restoring/replaying input.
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
    /** The auto-resume part of onRejectedUserTurn. */
    onRejectedUserTurn: (sessionId: string, item: AgentInputQueuedMessage) => {
      // Auto-resume items have an exact-token cleanup boundary below. Keep
      // their attempt lease until that boundary can restore recovery and
      // finalize the suppressed error; releasing it here would make a later
      // undispatched discard skip finalizeSuppressedError.
      if (item.autoResume) return;
      autoResumeBookkeeping.surfaceSuppressedErrorForRetry(sessionId, item.clientId);
    },
  };
}
