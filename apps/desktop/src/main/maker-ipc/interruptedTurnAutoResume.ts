import { ACP_ACTION_REQUIRED_REASON, ACP_POLICY_REFUSAL_REASON, type AcpActionRequiredDetails } from '@cindy/maker-shared/error-redaction';
import { type OutputLimitDetails } from '@cindy/maker-shared';

import { isGatewayBudgetRejection } from '../../shared/usageLimitRecovery.js';
import { hasUserVisibleText } from '../../shared/visibleText.js';
import type { AgentInputToolLoopDetails, ReconnectHandoff } from '../../shared/agentInputQueue.js';
import type { ProviderGroupUsageLimit } from '../../shared/providerGroup.js';

import {
  isNetworkishErrorMessage,
  isOverloadErrorMessage,
  UPSTREAM_OVERLOAD_REASON,
} from '@cindy/maker-core';
import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import {
  isAcpTransientExecutorStepErrorMessage,
  isAcpUnreadableMediaRejectionMessage,
  isProviderSafetyRefusalError,
  PROVIDER_SAFETY_REFUSAL_REASON,
  UPSTREAM_SERVER_ERROR_REASON,
} from '@cindy/maker-shared/error-redaction';

export interface InterruptedTurnErrorSignals {
  actionRequired?: AcpActionRequiredDetails;
  errorInstanceId?: string;
  message?: string;
  sdkError?: string;
  reason?: string;
  errorStatus?: number;
  unreadableMedia?: boolean;
  pendingToolCount?: number;
  recordReconnectHandoff?: (reason: ReconnectHandoff) => void;
  toolLoop?: AgentInputToolLoopDetails;
  outputLimit?: OutputLimitDetails;
  usageLimit?: boolean;
  usageResetAt?: number;
  providerGroupUsageLimit?: ProviderGroupUsageLimit;
  providerGroupMemberBlocked?: 'paused' | 'removed';
  codexErrorInfo?: string;
  providerId?: string | null;
  hasRecoverableSessionContext?: boolean;
  waitForSharedProvider?: true;
}

export function codexReconnectRecoveryNote(signals: Pick<InterruptedTurnErrorSignals, 'pendingToolCount' | 'errorStatus'>): string {
  const status = signals.errorStatus;
  const http = status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599
    ? ` (HTTP ${status})` : '';
  return `The model connection stalled during reconnection${http}.`
    + (signals.pendingToolCount && signals.pendingToolCount > 0
      ? ' Cindy had unconfirmed tool results at the time of interruption.' : '')
    + ' Review the recorded tool results and diagnose any reported failure. If a call has no result,'
    + ' verify its effects before attempting it again. Continue the unfinished work.';
}

const STREAM_TRUNCATION_PATTERN =
  /connection closed mid-response|response above may be incomplete|stream (?:closed|ended|interrupted) (?:unexpectedly|mid-response)/i;

const OAUTH_ACCOUNT_POOL_UNAVAILABLE_PATTERN = /\bno available oauth accounts\b/i;

const CLAUDE_MAX_OUTPUT_TOKENS_ERROR_RE =
  /\bexceeded the \d+ output token maximum\b|\bCLAUDE_CODE_MAX_OUTPUT_TOKENS\b/i;

const PREMATURE_MAX_TOKENS_ERROR_RE = /\bstopped prematurely with max_tokens\b/i;

export function isNonRetryableMaxTokensErrorMessage(message: string | undefined): boolean {
  return typeof message === 'string' && message.length > 0 && (
    CLAUDE_MAX_OUTPUT_TOKENS_ERROR_RE.test(message) ||
    PREMATURE_MAX_TOKENS_ERROR_RE.test(message)
  );
}

function isOAuthAccountPoolUnavailableError(signals: InterruptedTurnErrorSignals): boolean {
  if (signals.errorStatus !== undefined && signals.errorStatus !== 503) return false;
  return typeof signals.message === 'string' &&
    OAUTH_ACCOUNT_POOL_UNAVAILABLE_PATTERN.test(signals.message);
}

function isStreamTruncationError(signals: InterruptedTurnErrorSignals): boolean {
  if (signals.errorStatus !== undefined && signals.errorStatus !== null) return false;
  if (signals.sdkError !== 'server_error') return false;
  const message = signals.message;
  if (typeof message !== 'string' || message.length === 0) return false;
  return STREAM_TRUNCATION_PATTERN.test(message);
}

export function isAcceptedTurnContinuationOnlyReason(reason: unknown): boolean {
  return (
    reason === 'turn_no_event_timeout' ||
    reason === 'upstream_response_idle_timeout' ||
    reason === 'codex_reconnect_stalled' ||
    reason === 'acp-agent-exited'
  );
}

export function isMalformedToolMarkupReason(reason: unknown): boolean {
  return reason === 'malformed-tool-markup' || reason === 'unexecuted-tool-markup';
}

export function isUnexpectedWorkerStreamEnd(signals: InterruptedTurnErrorSignals): boolean {
  return signals.reason === 'session_event_loop_crashed'
    && signals.message === 'Session event loop stopped unexpectedly without a terminal event';
}

export function isRemoteAgentRouteLostReason(reason: unknown): boolean {
  return reason === 'remote_agent_closed' || reason === 'remote_agent_lost';
}

export const ACP_TRANSIENT_ENTITY_NOT_FOUND_AUTO_RESUME_REASON = 'acp-transient-entity-not-found';
export const ACP_TRANSIENT_INVALID_ARGUMENT_AUTO_RESUME_REASON = 'acp-transient-invalid-argument';
export const ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON = 'acp-transient-model-catalog';
export const ACP_TRANSIENT_EXECUTOR_STEP_AUTO_RESUME_REASON = 'acp-transient-executor-step';

export function isContinuationOnlyAutoResumeReason(reason: unknown): boolean {
  return isAcceptedTurnContinuationOnlyReason(reason) || isRemoteAgentRouteLostReason(reason)
    || reason === 'session_event_loop_crashed'
    || reason === ACP_TRANSIENT_ENTITY_NOT_FOUND_AUTO_RESUME_REASON
    || reason === ACP_TRANSIENT_INVALID_ARGUMENT_AUTO_RESUME_REASON
    || reason === ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON
    || reason === ACP_TRANSIENT_EXECUTOR_STEP_AUTO_RESUME_REASON;
}

export function shouldPreserveWaitingContinuationOnlyAutoResume(input: {
  closeReason: unknown;
  leasedAttemptToken: number | undefined;
  guardIsCurrentAttempt: boolean;
  bookIsCurrentAttempt: boolean;
  coordinatorAttemptToken: number | null | undefined;
  hasLiveSchedule: boolean;
  hasQueuedAutoResume: boolean;
  isContinuationOnly: boolean;
  wasClosedByRuntime?: boolean;
}): boolean {
  if (input.closeReason !== 'unexpected') return false;
  if (input.isContinuationOnly !== true && input.wasClosedByRuntime !== true) return false;
  const token =
    input.leasedAttemptToken ??
    (typeof input.coordinatorAttemptToken === 'number' ? input.coordinatorAttemptToken : undefined);
  if (token === undefined) return false;
  if (!input.guardIsCurrentAttempt || !input.bookIsCurrentAttempt) return false;
  if (input.coordinatorAttemptToken !== token) return false;
  return input.hasLiveSchedule || input.hasQueuedAutoResume;
}

export function shouldPreserveRuntimeFallbackAutoResume(input: {
  closeReason: unknown;
  leasedAttemptToken: number | undefined;
  guardIsCurrentAttempt: boolean;
  bookIsCurrentAttempt: boolean;
  coordinatorAttemptToken: number | null | undefined;
  isAutoResumePending: boolean;
  hasLiveSchedule: boolean;
}): boolean {
  return (input.closeReason === 'requested' || input.closeReason === 'runtime-refresh' || input.closeReason === 'agent-switch')
    && input.leasedAttemptToken !== undefined
    && input.guardIsCurrentAttempt && input.bookIsCurrentAttempt
    && input.coordinatorAttemptToken === input.leasedAttemptToken
    && input.isAutoResumePending && input.hasLiveSchedule;
}

export function shouldPreservePreSendAutoResumeRebuild(input: {
  closeReason: unknown;
  isRehydrateCloseSuppressed: boolean;
  isPreSendAutoResumeRebuild: boolean;
  hasInFlightPreSendAutoResume: boolean;
}): boolean {
  if (
    !input.hasInFlightPreSendAutoResume ||
    !input.isPreSendAutoResumeRebuild ||
    !input.isRehydrateCloseSuppressed
  ) {
    return false;
  }
  return (
    input.closeReason === 'requested' ||
    input.closeReason === 'runtime-refresh' ||
    input.closeReason === 'agent-switch' ||
    input.closeReason === 'unexpected'
  );
}

const DETERMINISTIC_NON_RETRYABLE_SDK_ERRORS = new Set([
  'authentication_failed',
  'authentication_error',
  'billing_error',
  'rate_limit',
  'invalid_request',
  'invalid_request_error',
  'permission_error',
  'insufficient_quota',
  'context_length_exceeded',
  'model_not_found',
  'user_model_access_denied',
  'account_on_hold',
  'max_output_tokens',
  'agent_start_failed',
]);

const DETERMINISTIC_NON_RETRYABLE_CODEX_ERRORS = new Set([
  'contextWindowExceeded',
  'sessionBudgetExceeded',
  'unauthorized',
  'badRequest',
  'sandboxError',
  'threadRollbackFailed',
]);

const ACP_TRANSIENT_ENTITY_NOT_FOUND_RE =
  /\bNOT_FOUND\s*\(code\s+404\):\s*Requested entity was not found\b/i;

export const ACP_TRANSIENT_ENTITY_NOT_FOUND_MAX_CONSECUTIVE_ATTEMPTS = 2;

const ACP_TRANSIENT_INVALID_ARGUMENT_RE =
  /\bINVALID_ARGUMENT\s*\(code\s+400\):\s*Request contains an invalid argument\.?\s*$/i;

export const ACP_TRANSIENT_INVALID_ARGUMENT_MAX_CONSECUTIVE_ATTEMPTS = 2;

const ACP_TRANSIENT_MODEL_CATALOG_RE =
  /\bunknown model key MODEL_PLACEHOLDER_M\d+:\s*model not found\b/;

export const ACP_TRANSIENT_MODEL_CATALOG_MAX_CONSECUTIVE_ATTEMPTS = 2;

export const ACP_TRANSIENT_EXECUTOR_STEP_MAX_CONSECUTIVE_ATTEMPTS = 2;

export const UPSTREAM_SERVER_ERROR_MAX_CONSECUTIVE_ATTEMPTS = 2;

export function isAcpTransientEntityNotFoundError(signals: InterruptedTurnErrorSignals): boolean {
  const status = signals.errorStatus;
  if (signals.providerId !== undefined && !isAntigravityProviderId(signals.providerId)) {
    return false;
  }
  return (
    signals.reason === 'acp-request-failed' &&
    (status == null || status === 404) &&
    typeof signals.message === 'string' &&
    ACP_TRANSIENT_ENTITY_NOT_FOUND_RE.test(signals.message) &&
    !/\bmodel_not_found\b/i.test(signals.message)
  );
}

export function isAcpTransientInvalidArgumentError(signals: InterruptedTurnErrorSignals): boolean {
  const status = signals.errorStatus;
  if (signals.providerId !== undefined && !isAntigravityProviderId(signals.providerId)) {
    return false;
  }
  return (
    signals.reason === 'acp-request-failed' &&
    (status == null || status === 400) &&
    typeof signals.message === 'string' &&
    ACP_TRANSIENT_INVALID_ARGUMENT_RE.test(signals.message) &&
    !/\binvalid_request(?:_error)?\b/i.test(signals.message)
  );
}

export function isAcpTransientModelCatalogError(signals: InterruptedTurnErrorSignals): boolean {
  if (signals.providerId !== undefined && !isAntigravityProviderId(signals.providerId)) {
    return false;
  }
  return (
    signals.reason === 'acp-request-failed' &&
    signals.errorStatus == null &&
    typeof signals.message === 'string' &&
    ACP_TRANSIENT_MODEL_CATALOG_RE.test(signals.message)
  );
}

export function isAcpTransientExecutorStepError(signals: InterruptedTurnErrorSignals): boolean {
  if (signals.providerId !== undefined && !isAntigravityProviderId(signals.providerId)) {
    return false;
  }
  return (
    signals.reason === 'acp-request-failed' &&
    signals.errorStatus == null &&
    typeof signals.message === 'string' &&
    isAcpTransientExecutorStepErrorMessage(signals.message, signals.reason)
  );
}

function isAcpTransientRuntimeError(signals: InterruptedTurnErrorSignals): boolean {
  return isAcpTransientEntityNotFoundError(signals)
    || isAcpTransientInvalidArgumentError(signals)
    || isAcpTransientExecutorStepError(signals);
}

const ACP_SESSION_PROMPT_ERROR_PREFIX_RE = /^ACP session\/prompt failed \(-?\d+\): /;

export function isAcpUnreadableMediaError(signals: InterruptedTurnErrorSignals): boolean {
  if (signals.reason !== undefined && signals.reason !== '' && signals.reason !== 'acp-request-failed') return false;
  if (signals.errorStatus != null && signals.errorStatus !== 400) return false;
  if (signals.unreadableMedia === true) return true;
  if (typeof signals.message !== 'string' || signals.message.length === 0) return false;
  return isAcpUnreadableMediaRejectionMessage(signals.message.replace(ACP_SESSION_PROMPT_ERROR_PREFIX_RE, ''));
}

export function autoResumeReasonForSignals(signals: InterruptedTurnErrorSignals): string | undefined {
  if (isAcpTransientEntityNotFoundError(signals)) return ACP_TRANSIENT_ENTITY_NOT_FOUND_AUTO_RESUME_REASON;
  if (isAcpTransientInvalidArgumentError(signals)) return ACP_TRANSIENT_INVALID_ARGUMENT_AUTO_RESUME_REASON;
  if (isAcpTransientModelCatalogError(signals)) return ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON;
  if (isAcpTransientExecutorStepError(signals)) return ACP_TRANSIENT_EXECUTOR_STEP_AUTO_RESUME_REASON;
  if (
    signals.codexErrorInfo === 'cyberPolicy' ||
    signals.codexErrorInfo === 'misalignmentPolicyViolation' ||
    signals.sdkError === 'content_filter' ||
    isProviderSafetyRefusalError(typeof signals.message === 'string' ? signals.message : '', signals.reason)
  ) {
    return typeof signals.reason === 'string' && isProviderSafetyRefusalError('', signals.reason)
      ? signals.reason
      : PROVIDER_SAFETY_REFUSAL_REASON;
  }
  return typeof signals.reason === 'string' && signals.reason.length > 0 ? signals.reason : undefined;
}

export function acpTransientRebuildMaxAttemptsForReason(reason: string | undefined): number | undefined {
  switch (reason) {
    case ACP_TRANSIENT_ENTITY_NOT_FOUND_AUTO_RESUME_REASON:
      return ACP_TRANSIENT_ENTITY_NOT_FOUND_MAX_CONSECUTIVE_ATTEMPTS;
    case ACP_TRANSIENT_INVALID_ARGUMENT_AUTO_RESUME_REASON:
      return ACP_TRANSIENT_INVALID_ARGUMENT_MAX_CONSECUTIVE_ATTEMPTS;
    case ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON:
      return ACP_TRANSIENT_MODEL_CATALOG_MAX_CONSECUTIVE_ATTEMPTS;
    case ACP_TRANSIENT_EXECUTOR_STEP_AUTO_RESUME_REASON:
      return ACP_TRANSIENT_EXECUTOR_STEP_MAX_CONSECUTIVE_ATTEMPTS;
    default:
      return undefined;
  }
}

export function shouldPreserveWaitingRuntimeRebuildAutoResume(input: {
  closeReason: unknown;
  closedByRuntime: boolean;
  leasedAttemptToken: number | undefined;
  guardIsCurrentAttempt: boolean;
  bookIsCurrentAttempt: boolean;
  coordinatorAttemptToken: number | null | undefined;
  hasLiveSchedule: boolean;
}): boolean {
  if (input.closeReason !== 'unexpected' || input.closedByRuntime !== true) return false;
  if (input.leasedAttemptToken === undefined) return false;
  if (!input.guardIsCurrentAttempt || !input.bookIsCurrentAttempt) return false;
  if (input.coordinatorAttemptToken !== input.leasedAttemptToken) return false;
  return input.hasLiveSchedule;
}

export function isInterruptedTurnError(signals: InterruptedTurnErrorSignals): boolean {
  if (signals.reason === ACP_ACTION_REQUIRED_REASON || signals.reason === ACP_POLICY_REFUSAL_REASON) return false;
  if (isAcpUnreadableMediaError(signals)) return false;
  if (isOAuthAccountPoolUnavailableError(signals) || isGatewayBudgetRejection(signals)) return false;
  const reason = typeof signals.reason === 'string' ? signals.reason : '';
  if (
    signals.codexErrorInfo === 'cyberPolicy' ||
    signals.codexErrorInfo === 'misalignmentPolicyViolation' ||
    signals.sdkError === 'content_filter' ||
    isProviderSafetyRefusalError(typeof signals.message === 'string' ? signals.message : '', reason)
  ) {
    return false;
  }
  if (signals.toolLoop || signals.outputLimit) return false;
  if (reason === 'premature-max-tokens' || isNonRetryableMaxTokensErrorMessage(signals.message)) return false;
  if (
    reason === UPSTREAM_OVERLOAD_REASON ||
    reason === 'acp-overloaded' ||
    reason === 'empty-response' ||
    isMalformedToolMarkupReason(reason) ||
    isAcceptedTurnContinuationOnlyReason(reason)
  ) {
    return true;
  }
  if (reason.length > 0 && reason !== 'acp-request-failed' && reason !== UPSTREAM_SERVER_ERROR_REASON) return false;
  if (
    signals.usageLimit === true ||
    signals.codexErrorInfo === 'usageLimitExceeded' ||
    signals.codexErrorInfo === 'rateLimitExceeded'
  ) {
    return false;
  }
  const status = signals.errorStatus;
  if (DETERMINISTIC_NON_RETRYABLE_SDK_ERRORS.has(signals.sdkError ?? '')) return false;
  if (DETERMINISTIC_NON_RETRYABLE_CODEX_ERRORS.has(signals.codexErrorInfo ?? '')) return false;
  if (isAcpTransientModelCatalogError(signals)) return true;
  if (isAcpTransientRuntimeError(signals)) {
    return signals.hasRecoverableSessionContext !== false;
  }
  if (status !== undefined && status >= 400 && status < 500) return false;
  if (reason === UPSTREAM_SERVER_ERROR_REASON) return true;
  if ([502, 503, 504, 529].includes(status ?? 0)) return true;
  if (isStreamTruncationError(signals)) return true;
  const message = signals.message;
  if (typeof message !== 'string' || message.length === 0) return false;
  if (isNetworkishErrorMessage(message)) return true;
  return isOverloadErrorMessage(message, signals.errorStatus ?? undefined);
}

export function isAutoResumeUserMessage(agentMeta: unknown): boolean {
  if (!agentMeta || typeof agentMeta !== 'object') return false;
  return (agentMeta as { autoResume?: unknown }).autoResume === true;
}

export function isSubstantiveProgressEvent(event: {
  type?: string;
  data?: unknown;
}): boolean {
  if (event.type === 'tool_use') return true;
  if (event.type !== 'text') return false;
  return hasUserVisibleText((event.data as { text?: unknown } | null | undefined)?.text);
}

export const INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS = 5;

export const INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS = 20;

export const INTERRUPTED_TURN_EPISODE_WINDOW_MS = 30 * 60_000;

const RESUME_BACKOFF_BASE_MS = 3_000;
const RESUME_BACKOFF_MAX_MS = 20_000;
const RESUME_BACKOFF_JITTER_RATIO = 0.25;

export function interruptedTurnResumeDelayMs(
  attempt: number,
  random: () => number = Math.random,
): number {
  const exponent = Math.max(0, attempt - 1);
  const base = Math.min(RESUME_BACKOFF_BASE_MS * 2 ** exponent, RESUME_BACKOFF_MAX_MS);
  const factor = 1 + (random() * 2 - 1) * RESUME_BACKOFF_JITTER_RATIO;
  return Math.min(Math.round(base * factor), RESUME_BACKOFF_MAX_MS);
}

export interface InterruptedTurnResumeProgress {
  attempt: number;
  maxAttempts: number;
  sessionTotal: number;
  attemptToken: number;
  episodeAttempt: number;
  maxEpisodeAttempts: number;
  sourceSwitched?: true;
}

export type InterruptedTurnResumeDecision =
  | ({ action: 'resume'; delayMs: number } & InterruptedTurnResumeProgress)
  | {
      action: 'exhausted';
      reason: 'consecutive' | 'episode';
      consecutiveAttempts: number;
      episodeAttempts: number;
    }
  | { action: 'skip'; why: 'disabled' | 'superseded' | 'pending' };

interface GuardLogger {
  debug: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
}

interface SessionGuardState {
  consecutiveAttempts: number;
  episodeAttemptTimestamps: number[];
  sessionTotalResumes: number;
  lastTurnStartAt: number;
  lastUserSendAt: number;
  currentAttemptToken: number | null;
  attemptsAtDispatch: number;
  pendingAttemptToken: number | null;
  sourceSwitched: boolean;
  exhaustedWarned: boolean;
  hasObservedProgress: boolean;
  externalRecoveryClaims: number;
}

export interface InterruptedTurnAutoResumeGuardDeps {
  isEnabled: (sessionId: string) => boolean;
  log: GuardLogger;
  now?: () => number;
  random?: () => number;
}

export type ExternalAutomaticRecoveryDecision =
  | { action: 'allow'; attempt: number; maxAttempts: number; episodeAttempt: number; maxEpisodeAttempts: number }
  | { action: 'exhausted'; reason: 'consecutive' | 'episode'; consecutiveAttempts: number; episodeAttempts: number };

export class InterruptedTurnAutoResumeGuard {
  private readonly sessions = new Map<string, SessionGuardState>();

  constructor(private readonly deps: InterruptedTurnAutoResumeGuardDeps) {}

  claimExternalAutomaticRecovery(sessionId: string): ExternalAutomaticRecoveryDecision {
    const s = this.state(sessionId);
    const now = this.now();
    const episodeAttempts = this.pruneEpisodeWindow(s, now);
    const exhaustedReason = episodeAttempts >= INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS
      ? 'episode' : s.consecutiveAttempts >= INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS
        ? 'consecutive' : null;
    if (exhaustedReason) {
      if (!s.exhaustedWarned) {
        s.exhaustedWarned = true;
        this.deps.log.warn('automatic recovery budget exhausted', {
          sessionId, reason: exhaustedReason,
          consecutiveAttempts: s.consecutiveAttempts,
          episodeAttempts,
        });
      }
      return { action: 'exhausted', reason: exhaustedReason,
        consecutiveAttempts: s.consecutiveAttempts, episodeAttempts };
    }
    s.consecutiveAttempts += 1;
    s.episodeAttemptTimestamps.push(now);
    s.sessionTotalResumes += 1;
    s.externalRecoveryClaims += 1;
    return { action: 'allow', attempt: s.consecutiveAttempts,
      maxAttempts: INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS,
      episodeAttempt: s.episodeAttemptTimestamps.length,
      maxEpisodeAttempts: INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS };
  }

  releaseExternalAutomaticRecovery(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    if (!s || s.externalRecoveryClaims <= 0) return false;
    s.externalRecoveryClaims -= 1;
    s.consecutiveAttempts = Math.max(0, s.consecutiveAttempts - 1);
    s.episodeAttemptTimestamps.pop();
    s.sessionTotalResumes = Math.max(0, s.sessionTotalResumes - 1);
    const episodeAttempts = this.pruneEpisodeWindow(s, this.now());
    if (s.exhaustedWarned && episodeAttempts < INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS
      && s.consecutiveAttempts < INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS) {
      s.exhaustedWarned = false;
    }
    return true;
  }

  commitExternalAutomaticRecovery(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    if (!s || s.externalRecoveryClaims <= 0) return false;
    s.externalRecoveryClaims -= 1;
    return true;
  }

  isBudgetExhausted(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    const episodeAttempts = this.pruneEpisodeWindow(s, this.now());
    return Boolean(s.exhaustedWarned && (
      episodeAttempts >= INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS ||
      s.consecutiveAttempts >= INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS
    ));
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private pruneEpisodeWindow(
    s: SessionGuardState,
    now: number,
    maxEpisodeAttempts = INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS,
    maxConsecutiveAttempts = INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS,
  ): number {
    if (s.episodeAttemptTimestamps.length > 0) {
      const cutoff = now - INTERRUPTED_TURN_EPISODE_WINDOW_MS;
      s.episodeAttemptTimestamps = s.episodeAttemptTimestamps.filter((ts) => ts > cutoff);
    }
    if (
      s.exhaustedWarned &&
      s.episodeAttemptTimestamps.length < maxEpisodeAttempts &&
      s.consecutiveAttempts < maxConsecutiveAttempts
    ) {
      s.exhaustedWarned = false;
    }
    return s.episodeAttemptTimestamps.length;
  }

  private state(sessionId: string): SessionGuardState {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = {
        consecutiveAttempts: 0,
        episodeAttemptTimestamps: [],
        sessionTotalResumes: 0,
        lastTurnStartAt: 0,
        lastUserSendAt: 0,
        currentAttemptToken: null,
        attemptsAtDispatch: 0,
        pendingAttemptToken: null,
        sourceSwitched: false,
        exhaustedWarned: false,
        hasObservedProgress: false,
        externalRecoveryClaims: 0,
      };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  noteProgress(sessionId: string, attemptToken?: number): boolean {
    const s = this.sessions.get(sessionId) ?? (attemptToken === undefined ? this.state(sessionId) : undefined);
    if (!s) return false;
    if (attemptToken !== undefined) {
      if (s.currentAttemptToken !== attemptToken) return false;
    } else if (s.currentAttemptToken !== null) {
      return false;
    }
    s.hasObservedProgress = true;
    if (s.consecutiveAttempts === 0) return true;
    s.consecutiveAttempts = 0;
    s.exhaustedWarned = false;
    return true;
  }

  hasObservedProgress(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.hasObservedProgress === true;
  }

  noteSourceSwitched(sessionId: string, attemptToken: number): void {
    if (this.noteProgress(sessionId, attemptToken)) {
      const s = this.sessions.get(sessionId);
      if (s) {
        s.sourceSwitched = true;
        s.attemptsAtDispatch = 0;
      }
    }
  }

  noteUserSend(sessionId: string): void {
    const s = this.state(sessionId);
    s.consecutiveAttempts = 0;
    s.episodeAttemptTimestamps = [];
    s.currentAttemptToken = null;
    s.pendingAttemptToken = null;
    s.sourceSwitched = false;
    s.exhaustedWarned = false;
    s.externalRecoveryClaims = 0;
    s.lastUserSendAt = this.now();
  }

  noteAutomaticTurn(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.consecutiveAttempts = 0;
    s.currentAttemptToken = null;
    s.pendingAttemptToken = null;
    s.sourceSwitched = false;
    s.externalRecoveryClaims = 0;
    this.pruneEpisodeWindow(s, this.now());
  }

  noteTurnStarted(sessionId: string, opts?: { clearPending?: boolean }): void {
    const s = this.state(sessionId);
    s.lastTurnStartAt = this.now();
    if (opts?.clearPending === false) return;
    s.pendingAttemptToken = null;
  }

  noteAttemptEvent(sessionId: string, attemptToken: number): boolean {
    const s = this.sessions.get(sessionId);
    if (!s || s.currentAttemptToken !== attemptToken) return false;
    if (s.pendingAttemptToken !== attemptToken) return false;
    s.pendingAttemptToken = null;
    s.lastTurnStartAt = this.now();
    return true;
  }

  noteAttemptSettled(sessionId: string, attemptToken: number, terminalReason?: string): boolean {
    const s = this.sessions.get(sessionId);
    if (!s || s.currentAttemptToken !== attemptToken) return false;
    if (isMalformedToolMarkupReason(terminalReason)) {
      s.consecutiveAttempts = Math.max(s.consecutiveAttempts, s.attemptsAtDispatch);
    }
    s.currentAttemptToken = null;
    s.pendingAttemptToken = null;
    return true;
  }

  noteResumeSendFailed(sessionId: string, attemptToken: number): boolean {
    const s = this.state(sessionId);
    if (
      s.currentAttemptToken !== attemptToken ||
      s.pendingAttemptToken !== attemptToken
    ) {
      return false;
    }
    s.pendingAttemptToken = null;
    s.currentAttemptToken = null;
    return true;
  }

  noteSessionReset(sessionId: string): void {
    const s = this.state(sessionId);
    s.currentAttemptToken = null;
    s.pendingAttemptToken = null;
    s.consecutiveAttempts = 0;
    s.episodeAttemptTimestamps = [];
    s.sourceSwitched = false;
    s.exhaustedWarned = false;
    s.hasObservedProgress = false;
    s.externalRecoveryClaims = 0;
    s.lastUserSendAt = this.now();
  }

  isCurrentAttempt(sessionId: string, attemptToken: number): boolean {
    return this.sessions.get(sessionId)?.currentAttemptToken === attemptToken;
  }

  onInterruptedTurn(
    sessionId: string,
    erroredAt: number,
    options?: { enabled?: boolean; maxConsecutiveAttempts?: number; maxEpisodeAttempts?: number },
  ): InterruptedTurnResumeDecision {
    const s = this.state(sessionId);
    if (!(options?.enabled ?? this.deps.isEnabled(sessionId))) {
      this.deps.log.debug('interrupted-turn auto-resume disabled by kill switch', { sessionId });
      return { action: 'skip', why: 'disabled' };
    }
    if (s.pendingAttemptToken !== null) {
      this.deps.log.debug('interrupted-turn duplicate error while resume pending', { sessionId });
      return { action: 'skip', why: 'pending' };
    }
    if (s.lastUserSendAt > erroredAt || s.lastTurnStartAt > erroredAt) {
      this.deps.log.debug('interrupted-turn resume superseded by newer activity', {
        sessionId,
        erroredAt,
        lastUserSendAt: s.lastUserSendAt,
        lastTurnStartAt: s.lastTurnStartAt,
      });
      return { action: 'skip', why: 'superseded' };
    }
    const now = this.now();
    const maxEpisodeAttempts = options?.maxEpisodeAttempts ?? INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS;
    const maxConsecutiveAttempts = options?.maxConsecutiveAttempts ?? INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS;
    const episodeAttempts = this.pruneEpisodeWindow(s, now, maxEpisodeAttempts, maxConsecutiveAttempts);
    const exhaustedReason =
      episodeAttempts >= maxEpisodeAttempts
        ? 'episode'
        : s.consecutiveAttempts >= maxConsecutiveAttempts
          ? 'consecutive'
          : null;
    if (exhaustedReason) {
      if (!s.exhaustedWarned) {
        s.exhaustedWarned = true;
        this.deps.log.warn(
          'interrupted-turn auto-resume exhausted',
          {
            sessionId,
            reason: exhaustedReason,
            consecutiveAttempts: s.consecutiveAttempts,
            episodeAttempts,
          },
        );
      }
      return {
        action: 'exhausted',
        reason: exhaustedReason,
        consecutiveAttempts: s.consecutiveAttempts,
        episodeAttempts,
      };
    }
    s.consecutiveAttempts += 1;
    s.episodeAttemptTimestamps.push(now);
    const nextEpisodeAttempts = s.episodeAttemptTimestamps.length;
    s.sessionTotalResumes += 1;
    const attemptToken = s.sessionTotalResumes;
    s.currentAttemptToken = attemptToken;
    s.attemptsAtDispatch = s.consecutiveAttempts;
    s.pendingAttemptToken = attemptToken;
    const attempt = s.consecutiveAttempts;
    const delayMs = interruptedTurnResumeDelayMs(attempt, this.deps.random);
    this.deps.log.debug('interrupted-turn auto-resume granted', {
      sessionId,
      attempt,
      maxAttempts: maxConsecutiveAttempts,
      episodeAttempt: nextEpisodeAttempts,
      maxEpisodeAttempts,
      sessionTotal: s.sessionTotalResumes,
      attemptToken,
      delayMs,
    });
    return {
      action: 'resume',
      attempt,
      maxAttempts: maxConsecutiveAttempts,
      episodeAttempt: nextEpisodeAttempts,
      maxEpisodeAttempts,
      sessionTotal: s.sessionTotalResumes,
      attemptToken,
      delayMs,
      ...(s.sourceSwitched ? { sourceSwitched: true as const } : {}),
    };
  }
}
