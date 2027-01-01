import { ACP_ACTION_REQUIRED_REASON, ACP_POLICY_REFUSAL_REASON } from '@cindy/maker-shared/error-redaction';
import { formatModelSourceSwitch } from '@cindy/maker-shared/agent-input-projection';
import { UPSTREAM_OVERLOAD_REASON } from '@cindy/maker-core';
import type { OutputLimitDetails } from '@cindy/maker-shared';
import {
  extractNonSecretErrorSignals,
  matchesDeterministicUsageExhaustionText,
  parseAgentErrorCode,
} from '@cindy/maker-shared/error-redaction';
import { classifyTurnOverload, classifyTurnUsageLimit } from '../../goal-host/usageLimit.js';
import { isClaudeUsageLimitMessage, isGatewayBudgetRejection, isProviderSpendLimitError } from '../../../shared/usageLimitRecovery.js';
import { readImRuntimePorts } from './runtimePorts.js';
import {
  ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON,
  acpTransientRebuildMaxAttemptsForReason,
  autoResumeReasonForSignals,
  interruptedTurnResumeDelayMs,
  isContinuationOnlyAutoResumeReason,
  isAcpTransientModelCatalogError,
  isAcpUnreadableMediaError,
  isInterruptedTurnError,
  type InterruptedTurnErrorSignals,
} from '../../maker-ipc/interruptedTurnAutoResume.js';
import {
  MODEL_GROUP_SAME_SOURCE_RETRIES,
  isBotCandidateUnavailable,
  isRemoteLocationUnavailableError,
  isRemoteUnconfirmedError,
  modelGroupFailureScope,
  modelGroupSwitchCause,
  type ModelGroupSwitchCause,
} from '../../maker-ipc/botCandidateRecovery.js';
import type { AgentInputToolLoopDetails } from '../../../shared/agentInputQueue.js';
import { MODEL_GROUP_LIMITS } from '../../../shared/modelGroups.js';
import type { ProviderGroupUsageLimit } from '../../../shared/providerGroup.js';
import { imText } from './imText.js';

export const CHANNEL_OVERLOAD_RETRY_MAX_ATTEMPTS = 4;

export const CHANNEL_OVERLOAD_MODEL_GROUP_MAX_TOTAL_ATTEMPTS =
  MODEL_GROUP_LIMITS.candidates * (MODEL_GROUP_SAME_SOURCE_RETRIES + 1);

export const CHANNEL_OVERLOAD_ACCOUNT_SWITCH_DELAY_MS = 1_500;

function isOverloadAutoRetryEnabled(): boolean {
  try {
    return readImRuntimePorts().interruptedTurnsResume();
  } catch {
    return true;
  }
}

export function isChannelOverloadError(
  errorData: unknown,
  errorReason?: string | null,
): boolean {
  const dataReason =
    errorData &&
    typeof errorData === 'object' &&
    'reason' in errorData &&
    typeof (errorData as { reason?: unknown }).reason === 'string'
      ? (errorData as { reason: string }).reason
      : null;
  const reason = errorReason ?? dataReason;
  if (reason === ACP_ACTION_REQUIRED_REASON || reason === ACP_POLICY_REFUSAL_REASON || reason === 'UPSTREAM_OVERLOADED') return false;
  return (
    reason === UPSTREAM_OVERLOAD_REASON ||
    reason === 'acp-overloaded' ||
    classifyTurnOverload(errorData)
  );
}

export function isChannelOverloadRetryable(
  errorData: unknown,
  errorReason?: string | null,
  options?: { modelGroupAutoSwitch?: boolean },
): boolean {
  if (!options?.modelGroupAutoSwitch && !isOverloadAutoRetryEnabled()) return false;
  return isChannelOverloadError(errorData, errorReason);
}

export type ChannelOverloadRecoveryDecision =
  | { action: 'stop' }
  | {
      action: 'retry-same-source';
      attempt: number;
      maxAttempts: number;
      delayMs: number;
    }
  | {
      action: 'switch-model-group';
      delayMs: 0;
      maxTotalAttempts: number;
    };

export function decideChannelOverloadRecovery(input: {
  errorData: unknown;
  errorReason?: string | null;
  sameSourceAttempt: number;
  totalAttempt?: number;
  maxSameSourceAttempts?: number;
  maxTotalAttempts?: number;
  hasOutput: boolean;
  hadInTurnOverloadRetry: boolean;
  canSwitchAccount: boolean;
  modelGroupAutoSwitch?: boolean;
  random?: () => number;
}): ChannelOverloadRecoveryDecision {
  const modelGroupAutoSwitch = input.modelGroupAutoSwitch === true;
  if (!isChannelOverloadRetryable(input.errorData, input.errorReason, { modelGroupAutoSwitch })) {
    return { action: 'stop' };
  }
  const totalAttempt = input.totalAttempt ?? input.sameSourceAttempt;
  if (modelGroupAutoSwitch) {
    const maxTotalAttempts = input.maxTotalAttempts ?? CHANNEL_OVERLOAD_MODEL_GROUP_MAX_TOTAL_ATTEMPTS;
    if (totalAttempt >= maxTotalAttempts) return { action: 'stop' };
    if (!input.hasOutput && input.hadInTurnOverloadRetry && !input.canSwitchAccount) {
      return { action: 'switch-model-group', delayMs: 0, maxTotalAttempts };
    }
    const maxSameSource = input.maxSameSourceAttempts ?? MODEL_GROUP_SAME_SOURCE_RETRIES;
    if (input.sameSourceAttempt < maxSameSource) {
      const attempt = input.sameSourceAttempt + 1;
      return {
        action: 'retry-same-source',
        attempt,
        maxAttempts: maxSameSource,
        delayMs: channelOverloadRetryDelayMs(attempt, input.canSwitchAccount, input.random),
      };
    }
    return { action: 'switch-model-group', delayMs: 0, maxTotalAttempts };
  }
  const maxSameSource = input.maxSameSourceAttempts ?? CHANNEL_OVERLOAD_RETRY_MAX_ATTEMPTS;
  if (input.sameSourceAttempt >= maxSameSource) return { action: 'stop' };
  if (!input.hasOutput && input.hadInTurnOverloadRetry && !input.canSwitchAccount) {
    return { action: 'stop' };
  }
  const attempt = input.sameSourceAttempt + 1;
  return {
    action: 'retry-same-source',
    attempt,
    maxAttempts: maxSameSource,
    delayMs: channelOverloadRetryDelayMs(attempt, input.canSwitchAccount, input.random),
  };
}

export function shouldRetryChannelOverload(input: {
  errorData: unknown;
  errorReason?: string | null;
  attempt: number;
  totalAttempt?: number;
  maxAttempts?: number;
  hasOutput: boolean;
  hadInTurnOverloadRetry: boolean;
  canSwitchAccount: boolean;
  modelGroupAutoSwitch?: boolean;
}): boolean {
  return (
    decideChannelOverloadRecovery({
      errorData: input.errorData,
      errorReason: input.errorReason,
      sameSourceAttempt: input.attempt,
      totalAttempt: input.totalAttempt,
      maxSameSourceAttempts: input.maxAttempts,
      hasOutput: input.hasOutput,
      hadInTurnOverloadRetry: input.hadInTurnOverloadRetry,
      canSwitchAccount: input.canSwitchAccount,
      modelGroupAutoSwitch: input.modelGroupAutoSwitch,
    }).action !== 'stop'
  );
}

export function channelOverloadRetryDelayMs(
  attempt: number,
  canSwitchAccount: boolean,
  random: () => number = Math.random,
): number {
  if (canSwitchAccount) return CHANNEL_OVERLOAD_ACCOUNT_SWITCH_DELAY_MS;
  return interruptedTurnResumeDelayMs(attempt, random);
}

export function formatChannelRecoveryNotice(
  decision: Exclude<ChannelFallbackRecoveryDecision, { action: 'stop' }>,
  error: unknown,
): string {
  if (decision.action === 'switch-model-group') return imText('chat.routeRecovery.tryAnotherSource');
  const { attempt, maxAttempts } = decision;
  if (decision.requireAccountSwitch) return imText('chat.routeRecovery.tryAnotherSource');
  if (isChannelOverloadError(error)) return imText('imBot.text.shared.retry.overloadRetrying', { attempt, maxAttempts });
  return `${imText('chat.routeRecovery.retryCurrentSource')} · ${attempt}/${maxAttempts}`;
}

export function formatChannelOverloadSwitchNotice(sourceSwitch: {
  from: string;
  to: string;
}): string {
  return formatChannelSourceSwitchNotice(sourceSwitch, 'overload');
}

export function formatChannelSourceSwitchNotice(
  sourceSwitch?: { from: string; to: string },
  cause: ModelGroupSwitchCause = 'overload',
): string {
  return sourceSwitch ? formatModelSourceSwitch({ ...sourceSwitch, cause }, imText) : imText('chat.routeRecovery.sourceSwitched');
}

const KNOWN_HTTP_ERROR_STATUS_RE =
  /(?:^|[\s:(])(?:http\s*|status(?:\s*code)?[\s:=]*)?(401|402|403|404|408|409|413|422|429|500|502|503|504|529)(?=[\s:),]|$)/i;

function readStringField(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function readNumberField(obj: Record<string, unknown>, key: string): number | undefined {
  const value = obj[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function extractHttpStatusFromMessage(message: string | undefined): number | undefined {
  if (!message) return undefined;
  const match = KNOWN_HTTP_ERROR_STATUS_RE.exec(message);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function readProviderGroupUsageLimit(
  raw: unknown,
  message: string | undefined,
): ProviderGroupUsageLimit | undefined {
  if (raw && typeof raw === 'object' && 'resetAtMs' in raw) {
    const resetAtMs = (raw as { resetAtMs?: unknown }).resetAtMs;
    return { resetAtMs: typeof resetAtMs === 'number' && Number.isFinite(resetAtMs) ? resetAtMs : null };
  }
  if (raw === true || (typeof message === 'string' && /\[REMOTE_AGENT_GROUP_USAGE_LIMIT\]/.test(message))) {
    return { resetAtMs: null };
  }
  return undefined;
}

interface ChannelTurnErrorSignals extends InterruptedTurnErrorSignals {
  mediaRequestFailure?: true;
}

function channelErrorMessage(record: Record<string, unknown>): string | undefined {
  if (record instanceof Error) return record.message || String(record);
  return readStringField(record, 'message')
    ?? readStringField(record, 'error')
    ?? (typeof record.message === 'string' ? record.message : undefined);
}

function isAcpActionRequiredErrorChain(error: unknown): boolean {
  let current: unknown = error;
  const visited = new Set<unknown>();
  for (let depth = 0; depth < 4 && current instanceof Error && !visited.has(current); depth += 1) {
    visited.add(current);
    if (current.name === 'AcpActionRequiredError' || (current as { reason?: unknown }).reason === ACP_ACTION_REQUIRED_REASON) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function extractChannelTurnErrorSignals(
  errorData: unknown,
  errorReason?: string | null,
): ChannelTurnErrorSignals {
  if (typeof errorData === 'string' || (errorData && typeof errorData === 'object')) {
    const record = typeof errorData === 'string' ? {} : errorData as Record<string, unknown>;
    const message = typeof errorData === 'string' ? errorData : channelErrorMessage(record);
    const usageText = message?.replace(/\brequest inline media budget exceeded\b/gi, '');
    const extracted = extractNonSecretErrorSignals(usageText ?? '');
    const reason = isAcpActionRequiredErrorChain(errorData)
      ? ACP_ACTION_REQUIRED_REASON
      : (errorReason?.trim() || readStringField(record, 'reason'));
    const sdkError = readStringField(record, 'sdkError')
      ?? readStringField(record, 'errorTag');
    const errorStatus = readNumberField(record, 'errorStatus')
      ?? readNumberField(record, 'status')
      ?? readNumberField(record, 'upstreamStatus')
      ?? extracted.errorStatus
      ?? extractHttpStatusFromMessage(message);
    const codexErrorInfo = readStringField(record, 'codexErrorInfo');
    const providerId = readStringField(record, 'providerId');
    const usageLimit = record.usageLimit === true || extracted.usageLimit || isClaudeUsageLimitMessage(message ?? '');
    const usageResetAt = readNumberField(record, 'usageResetAt');
    const pendingToolCount = readNumberField(record, 'pendingToolCount');
    const toolLoop = !(errorData instanceof Error) && record.toolLoop && typeof record.toolLoop === 'object'
      ? (record.toolLoop as AgentInputToolLoopDetails)
      : undefined;
    const outputLimit = !(errorData instanceof Error) && record.outputLimit && typeof record.outputLimit === 'object'
      ? (record.outputLimit as OutputLimitDetails)
      : undefined;
    const providerGroupUsageLimit = readProviderGroupUsageLimit(record.providerGroupUsageLimit, message);
    const mediaRequestFailure = usageText !== message && !usageLimit && !providerGroupUsageLimit
      && !codexErrorInfo && errorStatus === undefined
      && (!reason || reason === 'acp-request-failed' || reason === 'turn-failed')
      && (!sdkError || sdkError === 'invalid_request' || sdkError === 'invalid_request_error')
      && !matchesDeterministicUsageExhaustionText(usageText ?? '');
    return {
      ...(reason ? { reason } : {}),
      ...(sdkError || mediaRequestFailure ? { sdkError: sdkError ?? 'invalid_request' } : {}),
      ...(errorStatus !== undefined ? { errorStatus } : {}),
      ...(record.unreadableMedia === true ? { unreadableMedia: true } : {}),
      ...(pendingToolCount !== undefined ? { pendingToolCount } : {}),
      ...(usageLimit || mediaRequestFailure ? { usageLimit } : {}),
      ...(mediaRequestFailure ? { mediaRequestFailure: true } : {}),
      ...(usageResetAt !== undefined ? { usageResetAt } : {}),
      ...(codexErrorInfo ? { codexErrorInfo } : {}),
      ...(providerId ? { providerId } : {}),
      ...(toolLoop ? { toolLoop } : {}),
      ...(outputLimit ? { outputLimit } : {}),
      ...(providerGroupUsageLimit ? { providerGroupUsageLimit } : {}),
      ...(message || typeof errorData === 'string' ? { message } : {}),
    };
  }
  const reason = errorReason?.trim() || undefined;
  return reason ? { reason } : {};
}

const NON_FALLBACK_SESSION_CODES = new Set([
  'TURN_DISPATCH_UNCONFIRMED',
  'SESSION_CLOSED',
  'SESSION_CLOSING',
  'SESSION_ERROR',
  'SESSION_RUNNING',
]);

function isNonFallbackControlError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: unknown; name?: unknown };
  return (
    rec.name === 'TurnDispatchUnconfirmedError' ||
    (typeof rec.code === 'string' && NON_FALLBACK_SESSION_CODES.has(rec.code))
  );
}

function excludesChannelFallback(signals: ChannelTurnErrorSignals): boolean {
  return signals.mediaRequestFailure === true
    || signals.reason === ACP_ACTION_REQUIRED_REASON
    || signals.reason === ACP_POLICY_REFUSAL_REASON
    || signals.reason === 'UPSTREAM_OVERLOADED' || isRemoteUnconfirmedError(signals)
    || isGatewayBudgetRejection(signals) || isAcpUnreadableMediaError(signals);
}

export function isChannelFallbackCandidateError(
  errorData: unknown,
  errorReason?: string | null,
  fallbackProviderId?: string | null,
): boolean {
  if (isNonFallbackControlError(errorData)) return false;
  const signals = signalsWithProviderFallback(errorData, errorReason, fallbackProviderId);
  if (excludesChannelFallback(signals)) return false;
  if (isAcpTransientModelCatalogError(signals)) return acpTransientRebuildMaxAttempts(signals) !== undefined;
  if (isChannelOverloadError(errorData, errorReason)) return true;
  return modelGroupFailureScope(signals) !== null || isBotCandidateUnavailable(signals);
}

const PRE_DISPATCH_NON_FALLBACK_ERROR_NAMES = new Set([
  'AbortError',
  'BotRouteWaitingForIdleError',
  'ScheduledModelSelectionBusyError',
  'CredentialModeSwitchBusyError',
  'TurnPermissionPolicyUnsupportedError',
  'SessionCreationCleanupPendingError',
]);

const PRE_DISPATCH_STARTUP_FAILURE_CODES = new Set(['LAZY_CREATE_FAILED', 'REHYDRATE_FAILED']);

const PRE_DISPATCH_REMOTE_OFFLINE_CODES = new Set(['DEVICE_OFFLINE', 'DEVICE_LINK_DEVICE_OFFLINE']);

const PRE_DISPATCH_ACCOUNT_SWITCH_CODES = new Set([
  'SUBSCRIPTION_ACCOUNT_LIMITED',
  'SUBSCRIPTION_ACCOUNT_UNAVAILABLE',
  'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED',
  'SUBSCRIPTION_ACCOUNT_SIGNING_IN',
  'SUBSCRIPTION_POOL_MODEL_LIMITED',
  'SUBSCRIPTION_ACCOUNTS_FULL',
]);

function hasInFlightErrorMarker(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth += 1) {
    if ((current as { inFlight?: unknown }).inFlight === true) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function isRemoteAgentOfflineError(rec: { code?: unknown; message?: unknown }): boolean {
  if (typeof rec.code !== 'string' || !PRE_DISPATCH_REMOTE_OFFLINE_CODES.has(rec.code)) return false;
  const message = typeof rec.message === 'string' ? rec.message : '';
  return parseAgentErrorCode(message)?.code === 'REMOTE_AGENT_OFFLINE';
}

function isLocalControlPreDispatchError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: unknown; message?: unknown; name?: unknown; remoteAgentCapabilityProbe?: unknown };
  if (typeof rec.name === 'string' && PRE_DISPATCH_NON_FALLBACK_ERROR_NAMES.has(rec.name)) return true;
  const remoteOffline = isRemoteAgentOfflineError(rec);
  if (hasInFlightErrorMarker(err) && !(remoteOffline && rec.remoteAgentCapabilityProbe === true)) return true;
  if (
    typeof rec.code === 'string' &&
    rec.code.length > 0 &&
    !PRE_DISPATCH_STARTUP_FAILURE_CODES.has(rec.code) &&
    !remoteOffline
  ) {
    return true;
  }
  return false;
}

export function isPreDispatchFallbackCandidateError(
  errorData: unknown,
  errorReason?: string | null,
): boolean {
  if (isNonFallbackControlError(errorData) || isLocalControlPreDispatchError(errorData)) return false;
  const signals = extractChannelTurnErrorSignals(errorData, errorReason);
  if (excludesChannelFallback(signals)) return false;
  if (isChannelOverloadError(errorData, errorReason)) return true;
  if (signals.reason === 'provider-rejected-before-dispatch' && signals.errorStatus === 429) return true;
  const scope = modelGroupFailureScope(signals);
  return scope !== null && scope !== 'transient' && scope !== 'safety-refusal';
}

function isChannelAccountLimit(signals: InterruptedTurnErrorSignals): boolean {
  return isProviderSpendLimitError(signals) || (classifyTurnUsageLimit(signals) && !classifyTurnOverload(signals));
}

export function isPreDispatchAccountSwitchError(
  errorData: unknown,
  errorReason?: string | null,
): boolean {
  if (!isPreDispatchFallbackCandidateError(errorData, errorReason)) return false;
  const signals = extractChannelTurnErrorSignals(errorData, errorReason);
  const message = signals.message ?? '';
  if (Boolean(signals.providerGroupUsageLimit) || /\[REMOTE_AGENT_GROUP_(?:USAGE_LIMIT|COOLING)\]/.test(message)) {
    return false;
  }
  const code = parseAgentErrorCode(message)?.code;
  if (code && PRE_DISPATCH_ACCOUNT_SWITCH_CODES.has(code)) return true;
  return isChannelAccountLimit(signals);
}

function acpTransientRebuildMaxAttempts(signals: InterruptedTurnErrorSignals): number | undefined {
  const maxAttempts = acpTransientRebuildMaxAttemptsForReason(autoResumeReasonForSignals(signals));
  if (
    maxAttempts === undefined ||
    signals.toolLoop ||
    signals.outputLimit ||
    !isInterruptedTurnError({ ...signals, hasRecoverableSessionContext: true })
  ) {
    return undefined;
  }
  return maxAttempts;
}

function signalsWithProviderFallback(
  errorData: unknown,
  errorReason?: string | null,
  fallbackProviderId?: string | null,
): ChannelTurnErrorSignals {
  const extracted = extractChannelTurnErrorSignals(errorData, errorReason);
  if (extracted.providerId === undefined && fallbackProviderId !== undefined) {
    return { ...extracted, providerId: fallbackProviderId };
  }
  return extracted;
}

export function requiresAcpTransientRuntimeRebuild(
  errorData: unknown,
  errorReason?: string | null,
  fallbackProviderId?: string | null,
): boolean {
  return acpTransientRebuildMaxAttempts(
    signalsWithProviderFallback(errorData, errorReason, fallbackProviderId),
  ) !== undefined;
}

export function poisonedAcpCloseWarning(
  stage: 'closeSessionIfCurrent' | 'closeSession',
  error: unknown,
): string {
  let code = 'unknown';
  if (error instanceof Error && error.message === 'ACP endpoint did not exit') {
    code = 'endpoint_exit_timeout';
  } else if (error && typeof error === 'object' && 'code' in error) {
    if (error.code === 'ERR_IPC_CHANNEL_CLOSED') code = 'ipc_channel_closed';
    if (error.code === 'EPIPE') code = 'broken_pipe';
  }
  return `Failed to retire poisoned Antigravity runtime after catalog error (stage=${stage} code=${code})`;
}

export function isPoisonedAcpRuntimeCatalogError(
  errorData: unknown,
  errorReason?: string | null,
  fallbackProviderId?: string | null,
): boolean {
  const signals = signalsWithProviderFallback(errorData, errorReason, fallbackProviderId);
  return (
    autoResumeReasonForSignals(signals) === ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON &&
    acpTransientRebuildMaxAttempts(signals) !== undefined
  );
}

export function isAcpTransientRetryableChannelError(
  errorData: unknown,
  errorReason?: string | null,
  fallbackProviderId?: string | null,
): boolean {
  return isOverloadAutoRetryEnabled() &&
    requiresAcpTransientRuntimeRebuild(errorData, errorReason, fallbackProviderId);
}

export type ChannelFallbackRecoveryDecision =
  | { action: 'stop' }
  | {
      action: 'retry-same-source';
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      forceContinuation: boolean;
      requireAccountSwitch?: boolean;
      firstBeatCatalog?: true;
    }
  | {
      action: 'switch-model-group';
      delayMs: 0;
      maxTotalAttempts: number;
      accountUnavailable: boolean;
      excludeCurrentModel?: boolean;
      locationUnavailable: boolean;
      providerGroupExhausted: boolean;
      cause: ModelGroupSwitchCause;
      fallbackReason?: string;
      allowBotFallback: boolean;
      forceContinuation: boolean;
    };

export function decideChannelFallbackRecovery(input: {
  errorData: unknown;
  errorReason?: string | null;
  sameSourceAttempt: number;
  totalAttempt?: number;
  maxSameSourceAttempts?: number;
  maxTotalAttempts?: number;
  hasOutput: boolean;
  hasRecoverableSessionContext?: boolean;
  providerId?: string | null;
  hadInTurnOverloadRetry: boolean;
  canSwitchAccount: boolean;
  modelGroupAutoSwitch?: boolean;
  botFallback?: boolean;
  fromStartupFailure?: boolean;
  random?: () => number;
}): ChannelFallbackRecoveryDecision {
  if (isNonFallbackControlError(input.errorData)) return { action: 'stop' };
  if (input.fromStartupFailure && !isPreDispatchFallbackCandidateError(input.errorData, input.errorReason)) {
    return { action: 'stop' };
  }
  const signals = signalsWithProviderFallback(input.errorData, input.errorReason, input.providerId);
  if (excludesChannelFallback(signals)) return { action: 'stop' };
  const resumeReason = autoResumeReasonForSignals(signals);
  const catalogRecovery = resumeReason === ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON;
  const forceContinuation =
    input.hasOutput || (!input.fromStartupFailure
      && (resumeReason === 'remote_agent_restarted' || isContinuationOnlyAutoResumeReason(resumeReason)));

  if (!catalogRecovery && !input.fromStartupFailure && isChannelOverloadError(input.errorData, input.errorReason)) {
    const overloadDecision = decideChannelOverloadRecovery(input);
    if (overloadDecision.action === 'switch-model-group') {
      return {
        ...overloadDecision,
        accountUnavailable: false,
        locationUnavailable: false,
        providerGroupExhausted: false,
        cause: 'overload',
        allowBotFallback: input.botFallback === true,
        forceContinuation,
      };
    }
    if (overloadDecision.action === 'retry-same-source') {
      return { ...overloadDecision, forceContinuation };
    }
    if (input.botFallback === true && !input.modelGroupAutoSwitch && isBotCandidateUnavailable(signals)) {
      const maxTotalAttempts = input.maxTotalAttempts ?? CHANNEL_OVERLOAD_MODEL_GROUP_MAX_TOTAL_ATTEMPTS;
      const totalAttempt = input.totalAttempt ?? input.sameSourceAttempt;
      if (totalAttempt >= maxTotalAttempts) return { action: 'stop' };
      return {
        action: 'switch-model-group',
        delayMs: 0,
        maxTotalAttempts,
        accountUnavailable: false,
        locationUnavailable: false,
        providerGroupExhausted: false,
        cause: 'overload',
        allowBotFallback: true,
        forceContinuation,
      };
    }
    return { action: 'stop' };
  }

  const totalAttempt = input.totalAttempt ?? input.sameSourceAttempt;
  const maxTotalAttempts = input.maxTotalAttempts ?? CHANNEL_OVERLOAD_MODEL_GROUP_MAX_TOTAL_ATTEMPTS;
  if (totalAttempt >= maxTotalAttempts) return { action: 'stop' };

  if (!catalogRecovery && input.modelGroupAutoSwitch === true) {
    const scope = modelGroupFailureScope(signals);
    if (scope === null) return { action: 'stop' };
    if (scope === 'safety-refusal') {
      return {
        action: 'switch-model-group',
        delayMs: 0,
        maxTotalAttempts,
        accountUnavailable: false,
        excludeCurrentModel: true,
        locationUnavailable: false,
        providerGroupExhausted: false,
        cause: 'failed',
        fallbackReason: 'provider_safety_refusal',
        allowBotFallback: false,
        forceContinuation: false,
      };
    }
    const maxSameSource = input.maxSameSourceAttempts ?? MODEL_GROUP_SAME_SOURCE_RETRIES;
    if (!input.fromStartupFailure && scope === 'transient' && input.sameSourceAttempt < maxSameSource) {
      const attempt = input.sameSourceAttempt + 1;
      return {
        action: 'retry-same-source',
        attempt,
        maxAttempts: maxSameSource,
        delayMs: interruptedTurnResumeDelayMs(attempt, input.random),
        forceContinuation,
      };
    }
    const providerGroupExhausted =
      Boolean(signals.providerGroupUsageLimit) ||
      /\[REMOTE_AGENT_GROUP_USAGE_LIMIT\]/.test(signals.message ?? '');
    return {
      action: 'switch-model-group',
      delayMs: 0,
      maxTotalAttempts,
      accountUnavailable: scope === 'connection',
      locationUnavailable: isRemoteLocationUnavailableError(signals),
      providerGroupExhausted,
      cause: modelGroupSwitchCause(signals, scope),
      allowBotFallback: input.botFallback === true,
      forceContinuation,
    };
  }

  const groupExhausted =
    Boolean(signals.providerGroupUsageLimit) ||
    /\[REMOTE_AGENT_GROUP_(?:USAGE_LIMIT|COOLING)\]/.test(signals.message ?? '');
  if (
    !input.fromStartupFailure &&
    input.canSwitchAccount === true &&
    !groupExhausted &&
    modelGroupFailureScope(signals) !== null &&
    isChannelAccountLimit(signals)
  ) {
    const maxSameSource = input.maxSameSourceAttempts ?? CHANNEL_OVERLOAD_RETRY_MAX_ATTEMPTS;
    if (input.sameSourceAttempt < maxSameSource) {
      const attempt = input.sameSourceAttempt + 1;
      return {
        action: 'retry-same-source',
        attempt,
        maxAttempts: maxSameSource,
        delayMs: CHANNEL_OVERLOAD_ACCOUNT_SWITCH_DELAY_MS,
        forceContinuation,
        requireAccountSwitch: true,
      };
    }
  }

  const acpRebuildMaxAttempts = acpTransientRebuildMaxAttempts(signals);
  const hasRecoverableContext = input.hasOutput || input.hasRecoverableSessionContext === true;
  if (
    !input.fromStartupFailure &&
    acpRebuildMaxAttempts !== undefined &&
    (hasRecoverableContext || catalogRecovery) &&
    (isOverloadAutoRetryEnabled() || (catalogRecovery && input.modelGroupAutoSwitch === true))
  ) {
    const requestedMaxAttempts = input.maxSameSourceAttempts ?? acpRebuildMaxAttempts;
    const maxSameSource = catalogRecovery ? Math.min(requestedMaxAttempts, acpRebuildMaxAttempts) : requestedMaxAttempts;
    if (input.sameSourceAttempt < maxSameSource) {
      const attempt = input.sameSourceAttempt + 1;
      return {
        action: 'retry-same-source',
        attempt,
        maxAttempts: maxSameSource,
        delayMs: interruptedTurnResumeDelayMs(attempt, input.random),
        forceContinuation: hasRecoverableContext,
        ...(catalogRecovery && !hasRecoverableContext ? { firstBeatCatalog: true as const } : {}),
      };
    }
  }

  if (input.botFallback === true && isBotCandidateUnavailable(signals)) {
    return {
      action: 'switch-model-group',
      delayMs: 0,
      maxTotalAttempts,
      accountUnavailable: false,
      locationUnavailable: isRemoteLocationUnavailableError(signals),
      providerGroupExhausted: false,
      cause: modelGroupSwitchCause(signals, null),
      allowBotFallback: true,
      forceContinuation,
    };
  }

  return { action: 'stop' };
}
