import {
  isBotGroupClientId,
  isBotGroupInTaskClientId,
  isBotGroupRuntimeFailureCode,
  isBotPlanWorkDirUnavailableText,
  type BotGroupCapabilityNoticeCode,
  type BotGroupFailureDiagnosticStage,
  type BotGroupLocalFailureDiagnostic,
  type BotGroupRuntimeFailureCode,
} from '../../shared/botGroupChat.js';
import { isAcpToolFreeTurnUnsupportedError, isImageInputUnsupportedError, isPiPromptRpcTimeoutError } from '../../shared/inputError.js';
import {
  extractNonSecretErrorSignals,
  isAcpSourceUnavailableError,
  isProviderSafetyRefusalError,
  matchesDeterministicUsageExhaustionText,
  PROVIDER_SAFETY_REFUSAL_REASON,
  redactSensitiveText,
} from '@cindy/maker-shared/error-redaction';
import { remoteAgentLimitErrorKey } from '../../shared/remoteAgentLimits.js';
import { PROVIDER_QUOTA_REASONS } from '../../shared/usageLimitRecovery.js';
import type { AgentInputCoordinator } from './agent-input-coordinator.js';
import type { BotGroupChatService } from './botGroupChatService.js';
import { ACP_IMAGE_PROMPT_TOO_LARGE, parseOverloadError, UPSTREAM_OVERLOAD_REASON } from '@cindy/maker-core';

export { BOT_GROUP_RUNTIME_FAILURE_PREFIX, botGroupRuntimeFailureDetail, readBotGroupRuntimeFailureDetail } from '../../shared/botGroupChat.js';

const READ_ONLY_ENGINE_UNSUPPORTED_TEXT_RE = /\bREAD_ONLY_ENGINE_UNSUPPORTED\b|Read-only project access is not supported by plugin engines|Read-only project access requires a supported local engine|Read-only project access requires a local Codex runtime/;

export function isReadOnlyEngineUnsupportedError(error: unknown): boolean {
  const data = error && typeof error === 'object' ? error as {
    code?: unknown; errorCode?: unknown; reason?: unknown; message?: unknown; sdkError?: unknown;
    error?: { code?: unknown; message?: unknown };
  } : null;
  const values = [
    data?.code,
    data?.errorCode,
    data?.reason,
    data?.sdkError,
    data?.message,
    data?.error?.code,
    data?.error?.message,
    error instanceof Error ? error.message : error,
  ];
  return values.some((value) => typeof value === 'string' && READ_ONLY_ENGINE_UNSUPPORTED_TEXT_RE.test(value));
}

export function botGroupRuntimeFailureCode(error: unknown): BotGroupRuntimeFailureCode {
  if (isImageInputUnsupportedError(error)) return 'IMAGE_INPUT_UNSUPPORTED';
  const data = error && typeof error === 'object' ? error as {
    code?: unknown; reason?: unknown; message?: unknown; sdkError?: unknown;
    errorStatus?: unknown; status?: unknown; usageLimit?: unknown; modelAccessDenied?: unknown; codexErrorInfo?: unknown;
  } : null;
  const values = [data?.code, data?.reason, data?.sdkError, data?.message, error instanceof Error ? error.message : error];
  for (const value of values) {
    if (typeof value === 'string' && isImageInputUnsupportedError(value)) return 'IMAGE_INPUT_UNSUPPORTED';
    if (isBotGroupRuntimeFailureCode(value)) return value;
  }
  if (data?.codexErrorInfo === 'usageLimitExceeded' || data?.codexErrorInfo === 'sessionBudgetExceeded') return 'QUOTA_EXCEEDED';
  if (data?.codexErrorInfo === 'unauthorized') return 'AUTH_REQUIRED';
  if (
    data?.codexErrorInfo === 'cyberPolicy' ||
    data?.codexErrorInfo === 'misalignmentPolicyViolation' ||
    data?.reason === PROVIDER_SAFETY_REFUSAL_REASON
  ) {
    return 'RUNTIME_ERROR';
  }
  if (data?.reason === 'pi-prompt-timeout' || isPiPromptRpcTimeoutError(data ?? { message: error })
    || (typeof data?.reason === 'string' && /^(?:bridge_)?(?:turn_no_event_timeout|upstream_response_idle_timeout)$/.test(data.reason))) return 'RUNTIME_TIMEOUT';
  const stringValues = values.filter((value): value is string => typeof value === 'string');
  if (stringValues.some((value) => isProviderSafetyRefusalError(value, data?.reason))) {
    return 'RUNTIME_ERROR';
  }
  const text = stringValues.join('\n');
  const remoteLimit = remoteAgentLimitErrorKey(text);
  if (remoteLimit === 'chat.remoteError.REMOTE_AGENT_DEVICE_LIMIT') return 'REMOTE_DEVICE_LIMIT';
  if (remoteLimit === 'chat.remoteError.REMOTE_AGENT_TOTAL_LIMIT') return 'REMOTE_TOTAL_LIMIT';
  const explicitStatus = /\b(?:HTTP(?:\/\d(?:\.\d)?)?(?:\s+status)?|(?:unexpected|last)\s+status(?:\s+code)?)\s*:?\s*(\d{3})\b/i.exec(text);
  const status = typeof data?.errorStatus === 'number'
    ? data.errorStatus
    : typeof data?.status === 'number' && Number.isFinite(data.status)
      ? data.status
      : extractNonSecretErrorSignals(text).errorStatus
        ?? (explicitStatus ? Number(explicitStatus[1]) : undefined);
  if (data?.modelAccessDenied === true || /\b(?:NO_MODEL|MODEL_NOT_FOUND|MODEL_UNAVAILABLE|NO_AVAILABLE_MODEL|BOT_MODEL_REQUIRED|MODEL_REQUIRED|user_model_access_denied)\b/i.test(text)) return 'MODEL_UNAVAILABLE';
  const message = typeof data?.message === 'string'
    ? data.message
    : error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (isAcpSourceUnavailableError(message, data?.reason)) return 'RUNTIME_ERROR';
  if (status === 401 || status === 403 || /\b(?:AUTH_REQUIRED|INVALID_TOKEN|TOKEN_EXPIRED|UNAUTHORIZED|invalid_api_key|authentication_error|authentication_failed|provider_auth_or_access)\b/i.test(text)) return 'AUTH_REQUIRED';
  if (data?.reason === UPSTREAM_OVERLOAD_REASON
    || parseOverloadError(text, status, typeof data?.codexErrorInfo === 'string' ? data.codexErrorInfo : undefined)) return 'UPSTREAM_OVERLOADED';
  if ((typeof data?.reason === 'string' && PROVIDER_QUOTA_REASONS.has(data.reason))
    || status === 402 || matchesDeterministicUsageExhaustionText(text)
    || /\b(?:QUOTA_EXCEEDED|USAGE_LIMIT_EXCEEDED|INSUFFICIENT_BALANCE|insufficient_quota|billing_error|provider_quota_limit|usageLimitExceeded|sessionBudgetExceeded)\b/i.test(text)) return 'QUOTA_EXCEEDED';
  if (data?.codexErrorInfo === 'rateLimitExceeded' || /\b(?:RATE_LIMITED|RATE_LIMIT_EXCEEDED|rate_limit_error|rate_limit|provider_rate_limit)\b|rate limit(?:ed|ing)?|too many requests/i.test(text)) return 'RATE_LIMITED';
  if (data?.usageLimit === true) return 'QUOTA_EXCEEDED';
  if (status === 429) return 'RATE_LIMITED';
  if (data?.codexErrorInfo === 'httpConnectionFailed'
    && status !== undefined && status >= 400 && status < 500
    && status !== 407 && status !== 408) {
    return 'RUNTIME_ERROR';
  }
  if (data?.codexErrorInfo === 'httpConnectionFailed' || data?.codexErrorInfo === 'responseStreamConnectionFailed'
    || data?.codexErrorInfo === 'responseStreamDisconnected') return 'NETWORK_ERROR';
  if (/\b(?:DEVICE_LINK_TIMEOUT|REMOTE_AGENT_TIMEOUT)\b/.test(text)) return 'RUNTIME_TIMEOUT';
  if (/\b(?:DEVICE_LINK_NOT_CONNECTED|DEVICE_LINK_DEVICE_OFFLINE|REMOTE_AGENT_OFFLINE)\b/.test(text)) return 'NETWORK_ERROR';
  if (/\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|REQUEST_TIMEOUT)\b|fetch failed|socket hang up/i.test(text)) return 'NETWORK_ERROR';
  return 'RUNTIME_ERROR';
}

const MAX_LOCAL_DIAGNOSTIC_SUMMARY_CHARS = 400;
const LOCAL_FAILURE_STATUSES = new Set(['cancelled', 'interrupted', 'failed']);
const UNC_PATH_RE = /\\\\[^\s"'`<>|\\]+\\[^\s"'`<>|]+/g;
const WINDOWS_DRIVE_PATH_RE = /\b[A-Za-z]:[\\/][^\s"'`<>|]+/g;
const POSIX_ABS_PATH_RE = /(?<![A-Za-z0-9:/.])\/(?:Users|home|Volumes|root|private|var|tmp|opt|srv|mnt|media|etc|workspace|projects?|src)\/[^\s"'`<>|]+/gi;

function sanitizeLocalDiagnosticText(raw: string): string {
  const redacted = redactSensitiveText(raw)
    .replace(UNC_PATH_RE, '<path>')
    .replace(WINDOWS_DRIVE_PATH_RE, '<path>')
    .replace(POSIX_ABS_PATH_RE, '<path>');
  const normalized = redacted.replace(/\s+/g, ' ').trim();
  if (normalized.length <= MAX_LOCAL_DIAGNOSTIC_SUMMARY_CHARS) return normalized;
  return `${normalized.slice(0, MAX_LOCAL_DIAGNOSTIC_SUMMARY_CHARS - 1).trimEnd()}…`;
}

export function buildBotGroupLocalFailureDiagnostic(
  error: unknown,
  stage: BotGroupFailureDiagnosticStage,
  sessionId?: string,
): BotGroupLocalFailureDiagnostic {
  const data = error && typeof error === 'object' ? error as {
    type?: unknown; stopReason?: unknown;
    code?: unknown; reason?: unknown; message?: unknown; sdkError?: unknown;
    errorStatus?: unknown; status?: unknown; codexErrorInfo?: unknown;
    raw?: { status?: unknown }; cancelled?: unknown;
    error?: { message?: unknown; code?: unknown };
  } : null;
  const rawParts = [
    data?.message,
    data?.error?.message,
    data?.sdkError,
    error instanceof Error ? error.message : typeof error === 'string' ? error : undefined,
    data?.reason,
    data?.code,
    data?.error?.code,
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  const joined = rawParts.join('\n');
  const signals = extractNonSecretErrorSignals(joined);
  const explicitStatus = /\b(?:HTTP(?:\/\d(?:\.\d)?)?(?:\s+status)?|(?:unexpected|last)\s+status(?:\s+code)?)\s*:?\s*(\d{3})\b/i.exec(joined);
  const httpStatus = typeof data?.errorStatus === 'number'
    ? data.errorStatus
    : typeof data?.status === 'number'
      ? data.status
      : signals.errorStatus ?? (explicitStatus ? Number(explicitStatus[1]) : undefined);
  const rawCode = [data?.code, data?.error?.code, data?.codexErrorInfo, data?.reason]
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 80);
  const errorCode = rawCode ? sanitizeLocalDiagnosticText(rawCode) : undefined;
  const acpLimit = stage === 'runtime' && data?.type === 'acp/prompt_end' &&
    (data.stopReason === 'max_tokens' || data.stopReason === 'max_turn_requests')
    ? data.stopReason : undefined;
  const terminalStatus = stage === 'runtime' && !rawParts.length && !errorCode && !acpLimit
    ? [data?.stopReason, data?.status, data?.raw?.status, data?.cancelled === true ? 'cancelled' : undefined]
      .find((value): value is string => typeof value === 'string' && LOCAL_FAILURE_STATUSES.has(value))
    : undefined;
  const primaryText = rawParts[0] ?? errorCode ?? acpLimit ?? (terminalStatus ? `Turn ended with status: ${terminalStatus}` : 'Unknown runtime failure');
  const summary = sanitizeLocalDiagnosticText(primaryText) || 'Unknown runtime failure';
  return {
    stage,
    ...(errorCode ? { errorCode } : {}),
    ...(typeof httpStatus === 'number' && Number.isFinite(httpStatus) ? { httpStatus } : {}),
    summary,
    ...(sessionId ? { sessionId } : {}),
    recordedAt: Date.now(),
  };
}

export async function settleUndispatchedBotGroupTurn(
  service: Pick<BotGroupChatService, 'settleLaneTurn'> | null,
  sessionId: string,
  clientId: string,
  disposition: 'failed' | 'cancelled',
  error: unknown,
): Promise<boolean> {
  if (disposition !== 'failed' || !service) return false;
  const capabilityNotice: BotGroupCapabilityNoticeCode | undefined = isAcpToolFreeTurnUnsupportedError(error)
    ? 'CHAT_ONLY_ENGINE_UNSUPPORTED' : undefined;
  return service.settleLaneTurn({
    sessionId,
    activeInputClientId: clientId,
    outcome: 'error',
    resultText: '',
    failureCode: botGroupRuntimeFailureCode(error),
    failureDiagnostic: buildBotGroupLocalFailureDiagnostic(error, 'dispatch', sessionId),
    undispatched: true,
    imageBudgetRejected: error === `provider-rejected-before-dispatch: ${ACP_IMAGE_PROMPT_TOO_LARGE}`,
    workdirUnavailable: isBotPlanWorkDirUnavailableText(error instanceof Error ? error.message : error),
    readOnlyEngineUnsupported: isReadOnlyEngineUnsupportedError(error),
    ...(capabilityNotice ? { capabilityNotice } : {}),
  });
}

export async function settleClosedBotGroupTurn(
  service: Pick<BotGroupChatService, 'settleLaneTurn'> | null,
  sessionId: string,
  activeInputClientId: string | null,
  preserveInput: boolean,
  activeInputClientIds?: readonly string[],
): Promise<boolean> {
  if (preserveInput || !service) return false;
  const ids = activeInputClientIds ?? [activeInputClientId];
  if (!ids.some(id => isBotGroupClientId(id) || isBotGroupInTaskClientId(id))) return false;
  return service.settleLaneTurn({
    sessionId,
    activeInputClientId,
    activeInputClientIds,
    outcome: 'error',
    resultText: '',
    failureCode: 'RUNTIME_ERROR',
    failureDiagnostic: buildBotGroupLocalFailureDiagnostic('Runtime closed before producing a terminal event', 'runtime-closed', sessionId),
  });
}

export function activeBotGroupInputId(
  coordinator: Pick<AgentInputCoordinator, 'getActiveInputClientId' | 'getAcceptedInputProvenance'> | null,
  sessionId: string,
): string | null {
  const inputId = coordinator?.getActiveInputClientId(sessionId) ?? null;
  const provenance = coordinator?.getAcceptedInputProvenance(sessionId);
  return inputId && provenance?.clientId === inputId && provenance.autoResume
    ? provenance.retrySourceClientId ?? inputId : inputId;
}

export async function settleStoppedBotGroupTurn(
  service: Pick<BotGroupChatService, 'settleLaneTurn'> | null,
  sessionId: string,
  activeInputClientId: string | null,
  activeInputClientIds: readonly string[] | undefined,
): Promise<boolean> {
  if (!service || !activeInputClientId) return false;
  return service.settleLaneTurn({ sessionId, activeInputClientId, activeInputClientIds, outcome: 'done', resultText: '', interrupted: true });
}
