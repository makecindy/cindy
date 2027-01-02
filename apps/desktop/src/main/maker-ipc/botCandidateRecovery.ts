import { ACP_ACTION_REQUIRED_REASON, ACP_POLICY_REFUSAL_REASON } from '@cindy/maker-shared/error-redaction';
import { isContextOverflowErrorMessage, isNetworkishErrorMessage, isOverloadErrorMessage, UPSTREAM_STREAM_INTERRUPTED_REASON } from '@cindy/maker-core';
import {
  extractNonSecretErrorSignals,
  isAccountUsageLimitReachedText,
  isAcpSourceUnavailableError,
  isAcpMcpSetupErrorMessage,
  isProviderSafetyRefusalError,
  isTlsCertificateError,
  matchesDeterministicUsageExhaustionText,
  parseAgentErrorCode,
  REQUEST_BUDGET_EXCEEDED_REASON,
  TLS_CERTIFICATE_ERROR_REASON,
  UPSTREAM_SERVER_ERROR_REASON,
} from '@cindy/maker-shared/error-redaction';
import {
  isAcceptedTurnContinuationOnlyReason,
  isAcpTransientEntityNotFoundError,
  isAcpTransientExecutorStepError,
  isAcpTransientInvalidArgumentError,
  isAcpTransientModelCatalogError,
  isAcpUnreadableMediaError,
  isMalformedToolMarkupReason,
  isNonRetryableMaxTokensErrorMessage,
  isRemoteAgentRouteLostReason,
  type InterruptedTurnErrorSignals,
} from './interruptedTurnAutoResume.js';
import { isMemberBudgetPaused } from '../../shared/providerShareBudget.js';
import { isBillingDepletionError, isGatewayBudgetRejection, PROVIDER_QUOTA_REASONS } from '../../shared/usageLimitRecovery.js';
import type { ModelGroupRecoveryStop, RecoveryCandidateReason } from '../../shared/modelGroupRecoveryStop.js';
import type { ModelGroupSwitchOffer } from '../../shared/modelGroups.js';
import { makerToDbEngineKind } from '../../shared/agentKindConversion.js';
import { recordRouteSourceFailure, type ModelGroupFailureCooldownKind } from '../model-groups/sourceCooldown.js';

const REMOTE_UNCONFIRMED_ERROR_CODES = new Set([
  'REMOTE_AGENT_TIMEOUT',
  'REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE',
]);

const REMOTE_LOCATION_UNAVAILABLE_CODES = new Set([
  'REMOTE_AGENT_OFFLINE',
  'REMOTE_AGENT_ACCESS_DENIED',
  'REMOTE_AGENT_UNRESPONSIVE',
  'REMOTE_AGENT_PEER_TOO_OLD',
  'REMOTE_AGENT_DEVICE_UNREACHABLE',
  'DEVICE_LINK_DEVICE_OFFLINE',
  'DEVICE_LINK_CONTROL_DISABLED',
  'REMOTE_AGENT_SHARE_PAUSED',
  'REMOTE_AGENT_SHARE_REMOVED',
  'REMOTE_AGENT_SHARE_UNAVAILABLE',
  'REMOTE_AGENT_SHARE_LEGACY_DISABLED',
]);

const REMOTE_CONNECTION_UNAVAILABLE_CODES = new Set([
  ...REMOTE_LOCATION_UNAVAILABLE_CODES,
  'REMOTE_AGENT_UNAVAILABLE',
  'REMOTE_AGENT_GROUP_USAGE_LIMIT',
  'REMOTE_AGENT_GROUP_UNAVAILABLE',
  'REMOTE_AGENT_GROUP_FULL',
  'SUBSCRIPTION_ACCOUNTS_FULL',
]);

const REMOTE_MODEL_UNAVAILABLE_CODES = new Set([
  'REMOTE_AGENT_PROVIDER_NOT_ALLOWED',
  'REMOTE_AGENT_MODEL_UNAVAILABLE',
  'REMOTE_AGENT_GROUP_COOLING',
  'REMOTE_AGENT_UNSUPPORTED',
  'REMOTE_AGENT_MEMBER_BUDGET_PAUSED',
  'REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED',
  'REMOTE_AGENT_BUSY',
  'REMOTE_AGENT_DEVICE_LIMIT',
  'REMOTE_AGENT_TOTAL_LIMIT',
  'REMOTE_AGENT_RESUME_UNAVAILABLE',
  'REMOTE_AGENT_RESUME_REJECTED',
  'PLUGIN_ENGINE_RESUME_UNAVAILABLE',
  'PLUGIN_ENGINE_REMOTE_TOOLS_UNSUPPORTED',
  'PLUGIN_ENGINE_REMOTE_USE_UNSUPPORTED',
  'MODEL_SELECTION_UNAVAILABLE',
]);

const OFFLINE_CODES = new Set(['DEVICE_OFFLINE', 'DEVICE_LINK_DEVICE_OFFLINE', 'REMOTE_AGENT_OFFLINE']);

function remoteAgentCodeOf(signals: InterruptedTurnErrorSignals): string | undefined {
  const message = (signals.message ?? signals.sdkError ?? '').trim();
  const code = parseAgentErrorCode(message)?.code;
  if (code) return code;
  if (signals.sdkError && OFFLINE_CODES.has(signals.sdkError)) return 'REMOTE_AGENT_OFFLINE';
  if (/^(?:(?:LAZY_CREATE_FAILED|REHYDRATE_FAILED):\s*)?(?:\[DEVICE(?:_LINK)?_OFFLINE\](?:\s|$)|target device offline$)/i.test(message)) {
    return 'REMOTE_AGENT_OFFLINE';
  }
  return undefined;
}

export function modelGroupStartupSignals(error: unknown): InterruptedTurnErrorSignals | null {
  const message = typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
    ? error.message : String(error);
  if (typeof error === 'object' && error !== null) {
    const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
    if (('inFlight' in error && error.inFlight === true) || code === 'TIMEOUT' || code === 'INVOKE_TIMEOUT'
      || (code && REMOTE_UNCONFIRMED_ERROR_CODES.has(code))) return null;
    if (code && OFFLINE_CODES.has(code)) return { message, sdkError: code };
  }
  return { message };
}

export function isRemoteDeviceOffline(error: unknown): boolean {
  const signals = modelGroupStartupSignals(error);
  return !!signals && OFFLINE_CODES.has(remoteAgentCodeOf(signals) ?? '');
}

const LOCAL_MODEL_WINDOW_GATE_CODE_RE = /\[?(MODEL_CONTEXT_USAGE_UNKNOWN|MODEL_WINDOW_[A-Z0-9_]+)\]?/;

export function isLocalModelWindowGateCode(code: string | undefined): boolean {
  return Boolean(code && (code === 'MODEL_CONTEXT_USAGE_UNKNOWN' || code.startsWith('MODEL_WINDOW_')));
}

export function extractLocalModelWindowGateCode(message: string | undefined): string | undefined {
  if (!message) return undefined;
  return LOCAL_MODEL_WINDOW_GATE_CODE_RE.exec(message)?.[1];
}

export function isRemoteUnconfirmedError(signals: InterruptedTurnErrorSignals): boolean {
  const code = remoteAgentCodeOf(signals);
  return Boolean(code && REMOTE_UNCONFIRMED_ERROR_CODES.has(code));
}

export function isRemoteLocationUnavailableError(signals: InterruptedTurnErrorSignals): boolean {
  const reason = signals.reason ?? '';
  if (reason && !MODEL_GROUP_STARTUP_FAILURE_REASONS.has(reason) && !PROVIDER_TURN_FAILURE_REASONS.has(reason)) {
    return false;
  }
  const code = remoteAgentCodeOf(signals);
  return Boolean(code && REMOTE_LOCATION_UNAVAILABLE_CODES.has(code));
}

export function isModelGroupConnectionOutOfCredit(signals: InterruptedTurnErrorSignals): boolean {
  if (isAcpMcpSetupErrorMessage(signals.message ?? '')) return false;
  if (signals.codexErrorInfo === 'sessionBudgetExceeded') return false;
  return signals.errorStatus === 402 || isBillingDepletionError(signals) ||
    /\binsufficient_quota\b|insufficient[_ -](?:balance|credits?|funds)|credit balance (?:is )?too low|402 payment required|billing[_ -](?:hard[_ -])?limit|spend(?:ing)?[_ -]limit|out of credits?|no remaining credits?|exceeded your current quota|余额不足|欠费/i.test(signals.message ?? '');
}

const CONNECTION_UNREACHABLE_TEXT = /\[CODEX_ACCOUNT_SERVICE_UNREACHABLE\]|\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ConnectTimeoutError)\b|connect ETIMEDOUT|TLS handshake timeout|account\/rateLimits\/read timed out/i;

export function isConnectionUnreachableError(signals: InterruptedTurnErrorSignals): boolean {
  if (isAcpMcpSetupErrorMessage(signals.message ?? '')) return false;
  const reason = signals.reason ?? '';
  if (reason === TLS_CERTIFICATE_ERROR_REASON) return true;
  if (reason && !MODEL_GROUP_STARTUP_FAILURE_REASONS.has(reason) && !PROVIDER_TURN_FAILURE_REASONS.has(reason)) {
    return false;
  }
  const message = signals.message ?? '';
  if (CONNECTION_UNREACHABLE_TEXT.test(message) || isTlsCertificateError(message)) return true;
  const startupFailure = MODEL_GROUP_STARTUP_FAILURE_REASONS.has(reason) || reason === 'agent-start-failed';
  return startupFailure && isNetworkishErrorMessage(message);
}

export const BOT_SUBSCRIPTION_STARTUP_ADMISSION_REASON = 'bot-subscription-startup-admission';

const PROVIDER_TURN_FAILURE_REASONS = new Set([
  'pi-gateway-drop', 'upstream-overload', UPSTREAM_SERVER_ERROR_REASON, 'acp-overloaded', 'empty-response', 'turn-failed', 'acp-request-failed',
  'acp-agent-exited', 'acp-auth-required', 'acp-usage-limit',
  TLS_CERTIFICATE_ERROR_REASON,
  'provider-rejected-before-dispatch',
  'provider_auth_or_access', ...PROVIDER_QUOTA_REASONS, 'provider_rate_limit',
  'provider_server_error', 'model_unavailable', 'user_model_access_denied', 'agent-start-failed',
  BOT_SUBSCRIPTION_STARTUP_ADMISSION_REASON,
]);

const NON_FALLBACK_PRE_DISPATCH_DIAGNOSTIC_RE = /\b(?:acp-image-prompt-too-large|pi-retry-history-frame-too-large|BOT_WORKDIR_UNAVAILABLE)\b/i;

const MODEL_GROUP_UNAVAILABLE_TEXT = /\bmodel_not_found\b|model.{0,80}(?:not found|does not exist|unavailable)|(?:failed to (?:start|spawn)|could not start) (?:the )?(?:agent|pi|codex|claude)/i;
const PI_BYOM_UNAVAILABLE_TEXT = /pi: BYOM provider '[^']+' cannot serve model '[^']+' \(provider absent, or it no longer offers this model\)/;
const SUBSCRIPTION_ACCOUNT_UNAVAILABLE_TEXT = /\[(?:SUBSCRIPTION_(?:ACCOUNT_LIMITED|POOL_MODEL_LIMITED|ACCOUNT_UNAVAILABLE|ACCOUNTS_FULL)|CODEX_ACCOUNT_SERVICE_UNREACHABLE)\]|\bno subscription account is available\b/i;

export function isSafetyRefusalErrorSignals(signals: InterruptedTurnErrorSignals): boolean {
  const reason = signals.reason ?? '';
  const tag = signals.sdkError ?? '';
  const message = signals.message ?? '';
  return (
    signals.codexErrorInfo === 'cyberPolicy' ||
    signals.codexErrorInfo === 'misalignmentPolicyViolation' ||
    tag === 'content_filter' ||
    isProviderSafetyRefusalError(message, reason)
  );
}

const CLASSIFIED_INLINE_MEDIA_BUDGET_INDEX_RE =
  /^(ACP session\/prompt failed \(-?\d+\): (?:agent executor error: generating and executing: )?resolving message\[)\d+(?=\] media: mediaresolve: request inline media budget exceeded: request media exceeds limit \d+)/;

export function isBotCandidateUnavailable(signals: InterruptedTurnErrorSignals): boolean {
  if (isAcpMcpSetupErrorMessage(signals.message ?? '')) return false;
  if (signals.reason === ACP_ACTION_REQUIRED_REASON || signals.reason === ACP_POLICY_REFUSAL_REASON || isGatewayBudgetRejection(signals)) return false;
  if (isAcpUnreadableMediaError(signals)) return false;
  if (isAcpTransientModelCatalogError(signals)) return false;
  if (isRemoteAgentRouteLostReason(signals.reason)) return true;
  const reason = signals.reason ?? '';
  const tag = signals.sdkError ?? '';
  const message = signals.message ?? '';
  if (isSafetyRefusalErrorSignals(signals)) {
    return false;
  }
  if (MODEL_GROUP_STARTUP_FAILURE_REASONS.has(reason) && PI_BYOM_UNAVAILABLE_TEXT.test(message)) {
    return true;
  }
  if (reason && !PROVIDER_TURN_FAILURE_REASONS.has(reason)) return false;
  const agentCode = remoteAgentCodeOf(signals);
  if (agentCode && REMOTE_UNCONFIRMED_ERROR_CODES.has(agentCode)) return false;
  if (
    (agentCode && (REMOTE_CONNECTION_UNAVAILABLE_CODES.has(agentCode) || REMOTE_MODEL_UNAVAILABLE_CODES.has(agentCode)))
    || isMemberBudgetPaused(message)
  ) {
    return true;
  }
  const transientInvalidArgument =
    !['invalid_request', 'invalid_request_error', 'context_length_exceeded'].includes(tag) &&
    isAcpTransientInvalidArgumentError(signals);
  const explicitModelUnavailable = signals.errorStatus === 400 && reason === 'model_unavailable';
  if (
    ([400, 413, 422].includes(signals.errorStatus ?? 0) && !explicitModelUnavailable
      && !(signals.errorStatus === 400 && transientInvalidArgument)) ||
    NON_FALLBACK_PRE_DISPATCH_DIAGNOSTIC_RE.test(message)
  ) return false;
  if (signals.codexErrorInfo === 'sessionBudgetExceeded') return false;
  if (
    signals.usageLimit === true ||
    signals.codexErrorInfo === 'usageLimitExceeded' ||
    signals.codexErrorInfo === 'rateLimitExceeded' ||
    isBillingDepletionError(signals) ||
    matchesDeterministicUsageExhaustionText(message)
  ) {
    return true;
  }
  if (reason && reason !== 'turn-failed' && reason !== 'acp-request-failed' && reason !== 'provider-rejected-before-dispatch') return true;
  if (['authentication_failed', 'authentication_error', 'rate_limit', 'server_error', 'billing_error',
    'model_not_found', 'user_model_access_denied', 'agent_start_failed'].includes(tag)) return true;
  if (/user (?:denied|rejected)|approval (?:denied|required)|context.{0,20}(?:overflow|too long)|prompt too long/i.test(message)) return false;
  if ([401, 402, 403, 429, 500, 502, 503, 504, 529].includes(signals.errorStatus ?? 0)) return true;
  if (/permission denied/i.test(message)) return false;
  if (extractNonSecretErrorSignals(message).errorStatus === 403
    || /\bthe caller does not have permission\b/i.test(message)) return true;
  const sessionLimit = (!tag || tag === 'unknown') && /\byou['’]ve hit your session limit\b/i.test(message);
  const serviceFailureText = reason === 'acp-request-failed' && tag === 'invalid_request'
    ? message.replace(CLASSIFIED_INLINE_MEDIA_BUDGET_INDEX_RE, '$1')
    : message;
  return sessionLimit || isNetworkishErrorMessage(serviceFailureText) || isOverloadErrorMessage(serviceFailureText, signals.errorStatus)
    || isConnectionUnreachableError(signals)
    || isAcpTransientEntityNotFoundError(signals)
    || transientInvalidArgument
    || isAcpTransientExecutorStepError(signals)
    || MODEL_GROUP_UNAVAILABLE_TEXT.test(message)
    || SUBSCRIPTION_ACCOUNT_UNAVAILABLE_TEXT.test(message)
    || SUBSCRIPTION_LOGIN_TEXT.test(message)
    || /invalid api key|missing bearer token|no available oauth accounts|credit balance too low|rate.limit exceeded/i.test(message);
}

export type ModelGroupFailureScope = 'transient' | 'overload' | 'model' | 'connection' | 'safety-refusal';

export const MODEL_GROUP_SAME_SOURCE_RETRIES = 2;

function leadingHttpStatus(text: string): number | undefined {
  if (/^\s*(?:HTTP\s+|API Error:\s*)?410(?:\s*[:{]|\s+(?:Gone|status code)\b)/i.test(text)) return 410;
  const match = /^\s*(?:HTTP\s*)?([45]\d\d)\s*:/i.exec(text)
    ?? /^ACP session\/prompt failed \(-?\d+\):\s*(?:HTTP\s+)?(401|402)(?=$|[\s:])/i.exec(text);
  return match ? Number(match[1]) : undefined;
}

const MODEL_GROUP_STARTUP_FAILURE_REASONS = new Set(['LAZY_CREATE_FAILED', 'REHYDRATE_FAILED']);

export const REMOTE_STARTUP_RESTART_RECOVERY_REASON = 'remote-startup-restart-recovery';

export function isStartupTakeoverReason(reason: string | undefined): boolean {
  return reason === BOT_SUBSCRIPTION_STARTUP_ADMISSION_REASON
    || reason === REMOTE_STARTUP_RESTART_RECOVERY_REASON
    || MODEL_GROUP_STARTUP_FAILURE_REASONS.has(reason ?? '');
}
const STARTUP_RETRY_SHORTLY_TEXT = /\[CODEX_RESUME_NOT_READY\]/;
const SUBSCRIPTION_LOGIN_TEXT = /\[SUBSCRIPTION_ACCOUNT_(?:LOGIN_REQUIRED|SIGNING_IN)\]/;
const MODEL_GROUP_AUTH_TEXT = /(?:鉴权|登录)(?:已)?(?:失效|失败)|invalid (?:api[ _-]?key|token|x-api-key|access token)|(?:api[ _-]?key|token) (?:has been )?(?:revoked|expired|disabled)|account (?:has been )?(?:suspended|deactivated|disabled)|unauthori[sz]ed|authentication (?:failed|error)|incorrect api key/i;
const MODEL_GROUP_REJECTED_REQUEST_TEXT = /user (?:denied|rejected|cancelled|canceled)|approval (?:denied|required)|prompt too long|context.{0,20}(?:overflow|too long)|content[_ -](?:filter(?:ed)?|policy[_ -]violation)|invalid[_ -]request|request[_ -]too[_ -]large/i;

function isTransientRateLimitOnly(signals: InterruptedTurnErrorSignals, message: string): boolean {
  const reason = signals.reason ?? '';
  if (
    signals.codexErrorInfo === 'usageLimitExceeded' ||
    signals.usageResetAt !== undefined ||
    reason === 'acp-usage-limit' ||
    PROVIDER_QUOTA_REASONS.has(reason) ||
    isModelGroupConnectionOutOfCredit(signals) ||
    matchesDeterministicUsageExhaustionText(message) ||
    isAccountUsageLimitReachedText(message) ||
    /\[SUBSCRIPTION_(?:ACCOUNT|POOL_MODEL)_LIMITED\]/i.test(message)
  ) {
    return false;
  }
  const status = signals.errorStatus ?? leadingHttpStatus(message);
  return (
    signals.codexErrorInfo === 'rateLimitExceeded' ||
    reason === 'provider_rate_limit' ||
    signals.sdkError === 'rate_limit' ||
    status === 429 ||
    /\b(?:rate[\s_-]?limit(?:ed|s|ing|_exceeded|_error)?|too\s+many\s+requests)\b/i.test(message)
  );
}

function withoutCoolingDetails(signals: InterruptedTurnErrorSignals): InterruptedTurnErrorSignals {
  const message = signals.message;
  if (!message?.includes('\nmodel=') || parseAgentErrorCode(message)?.code !== 'REMOTE_AGENT_GROUP_COOLING') return signals;
  return { ...signals, message: message.slice(0, message.indexOf('\nmodel=')) };
}

function isAcpRuntimeQuota(signals: InterruptedTurnErrorSignals, message: string, quota: boolean): boolean {
  if (signals.reason === REQUEST_BUDGET_EXCEEDED_REASON || !message) return false;
  if (signals.reason === 'acp-usage-limit') return true;
  const acp = signals.reason === 'acp-request-failed' || signals.providerId?.startsWith('acp-plugin:')
    || /^ACP session\/prompt failed \(/i.test(message);
  return acp && (quota || /(?:配额|额度)(?:已)?(?:耗尽|用完)/.test(message));
}

const CONNECTION_QUOTA_TEXT =
  /\b(?:account(?:[- ]wide)?|provider[ -]group)(?:['’]s)?\s+(?:(?:has\s+)?(?:exhausted|reached|exceeded)\s+(?:its\s+)?)?(?:usage\s+limit|quota|budget)\b|\b(?:quota|usage limit)\b[^\n]{0,48}\b(?:entire account|provider group)\b|(?:整(?:个)?[账帐]号|供应商组).{0,16}(?:配额|额度)/i;

export function modelGroupFailureScope(input: InterruptedTurnErrorSignals): ModelGroupFailureScope | null {
  if (isAcpMcpSetupErrorMessage(input.message ?? '')) return null;
  if (input.reason === ACP_ACTION_REQUIRED_REASON || input.reason === ACP_POLICY_REFUSAL_REASON || isGatewayBudgetRejection(input)) return null;
  if (isAcpUnreadableMediaError(input)) return null;
  if (isAcpTransientModelCatalogError(input)) return null;
  input = withoutCoolingDetails(input);
  const reason = input.reason ?? '';
  const tag = input.sdkError ?? '';
  if (input.toolLoop || input.outputLimit ||
    ['sessionBudgetExceeded', 'contextWindowExceeded'].includes(input.codexErrorInfo ?? '') ||
    tag === 'context_length_exceeded' || tag === 'max_output_tokens') return null;
  if (isSafetyRefusalErrorSignals(input)) return 'safety-refusal';
  if (['invalid_request', 'invalid_request_error'].includes(tag)) return null;
  if (reason === TLS_CERTIFICATE_ERROR_REASON) return 'connection';
  if (isRemoteAgentRouteLostReason(reason) || reason === 'remote_agent_restarted') return 'model';
  if (reason === UPSTREAM_STREAM_INTERRUPTED_REASON || isAcceptedTurnContinuationOnlyReason(reason)) return 'transient';
  const startupFailure = MODEL_GROUP_STARTUP_FAILURE_REASONS.has(reason);
  const turnFailure = isMalformedToolMarkupReason(reason) || PROVIDER_TURN_FAILURE_REASONS.has(reason);
  if (reason && !startupFailure && !turnFailure) return null;
  const message = input.message ?? tag;
  if (isNonRetryableMaxTokensErrorMessage(message)) return null;
  const agentCode = remoteAgentCodeOf(input);
  if (agentCode && REMOTE_UNCONFIRMED_ERROR_CODES.has(agentCode)) return null;
  if (isLocalModelWindowGateCode(agentCode) || extractLocalModelWindowGateCode(message)) return null;
  const status = input.errorStatus ?? leadingHttpStatus(message);
  if (startupFailure && tag === 'model_not_found') return 'model';
  const transientInvalidArgument = status === 400 && isAcpTransientInvalidArgumentError(input);
  const explicitModelUnavailable = (status === 400 || status === 404) && reason === 'model_unavailable';
  if (([400, 413, 422].includes(status ?? 0) && !transientInvalidArgument && !explicitModelUnavailable) ||
    isContextOverflowErrorMessage(message) || (!explicitModelUnavailable && MODEL_GROUP_REJECTED_REQUEST_TEXT.test(message)) ||
    NON_FALLBACK_PRE_DISPATCH_DIAGNOSTIC_RE.test(message)) return null;
  const signals = status !== undefined && input.errorStatus === undefined ? { ...input, errorStatus: status } : input;
  const accountUsageLimit = signals.usageLimit === true && !isTransientRateLimitOnly(signals, message);
  const quota = accountUsageLimit || matchesDeterministicUsageExhaustionText(message) || PROVIDER_QUOTA_REASONS.has(reason);
  if (isModelGroupConnectionOutOfCredit(signals)
    || isConnectionUnreachableError(signals)
    || signals.codexErrorInfo === 'usageLimitExceeded'
    || ['provider_auth_or_access', 'acp-auth-required'].includes(reason)
    || ['authentication_failed', 'authentication_error', 'billing_error', 'account_on_hold'].includes(tag)
    || signals.errorStatus === 401
    || MODEL_GROUP_AUTH_TEXT.test(message)
    || /missing bearer token|no available oauth accounts|\byou['’]ve hit your session limit\b/i.test(message)
    || Boolean(signals.providerGroupUsageLimit)
    || Boolean(agentCode && REMOTE_CONNECTION_UNAVAILABLE_CODES.has(agentCode))
    || /\[REMOTE_AGENT_GROUP_USAGE_LIMIT\]/.test(message)
    || SUBSCRIPTION_ACCOUNT_UNAVAILABLE_TEXT.test(message)
    || SUBSCRIPTION_LOGIN_TEXT.test(message)) {
    return 'connection';
  }
  if (isAcpRuntimeQuota(signals, message, quota || isAccountUsageLimitReachedText(message))) {
    return CONNECTION_QUOTA_TEXT.test(message) ? 'connection' : 'model';
  }
  if (reason === 'acp-usage-limit' || quota) return 'connection';
  if (['model_unavailable', 'user_model_access_denied', 'agent-start-failed', 'pi-gateway-drop',
    BOT_SUBSCRIPTION_STARTUP_ADMISSION_REASON].includes(reason) ||
    ['model_not_found', 'user_model_access_denied', 'agent_start_failed'].includes(tag) ||
    Boolean(agentCode && REMOTE_MODEL_UNAVAILABLE_CODES.has(agentCode)) ||
    isMemberBudgetPaused(message) ||
    status === 410 || status === 403 || extractNonSecretErrorSignals(message).errorStatus === 403 ||
    /\bthe caller does not have permission\b/i.test(message) || MODEL_GROUP_UNAVAILABLE_TEXT.test(message)) return 'model';
  if (tag === 'permission_error' || /\bpermission denied\b/i.test(message)) return null;
  if (startupFailure && !STARTUP_RETRY_SHORTLY_TEXT.test(message)) return 'model';
  if (reason === 'upstream-overload' || reason === 'acp-overloaded' || signals.codexErrorInfo === 'serverOverloaded'
    || status === 529 || isOverloadErrorMessage(message, status, signals.codexErrorInfo)) {
    return 'overload';
  }
  return 'transient';
}

export function modelGroupFailureCooldown(
  raw: InterruptedTurnErrorSignals,
  scope: ModelGroupFailureScope | null = modelGroupFailureScope(raw),
): { kind: ModelGroupFailureCooldownKind; providerWide?: boolean } | null {
  if (isAcpMcpSetupErrorMessage(raw.message ?? '')) return null;
  const signals = withoutCoolingDetails(raw);
  if (isLocalModelWindowGateCode(remoteAgentCodeOf(signals)) || extractLocalModelWindowGateCode(signals.message)) return null;
  if (isRemoteLocationUnavailableError(signals)) return { kind: 'device' };
  const reason = signals.reason ?? '';
  const tag = signals.sdkError ?? '';
  const message = signals.message ?? tag;
  const status = signals.errorStatus ?? leadingHttpStatus(message);
  if (
    status === 402 || isModelGroupConnectionOutOfCredit(signals)
    || ['provider_auth_or_access', 'acp-auth-required'].includes(reason)
    || ['authentication_failed', 'authentication_error', 'billing_error', 'account_on_hold'].includes(tag)
    || status === 401
    || MODEL_GROUP_AUTH_TEXT.test(message)
    || SUBSCRIPTION_LOGIN_TEXT.test(message)
  ) {
    return { kind: 'billing' };
  }
  if (isConnectionUnreachableError(signals)) return { kind: 'connection', providerWide: true };
  if (scope === 'connection') return { kind: 'connection' };
  if (scope === 'model') return { kind: 'model' };
  return null;
}

export function modelGroupCooldownTrigger(raw: InterruptedTurnErrorSignals): string {
  return isConnectionUnreachableError(withoutCoolingDetails(raw))
    ? 'connection-unreachable'
    : modelGroupSwitchCause(raw, modelGroupFailureScope(raw));
}

export function recordModelGroupCandidateFailure(
  scope: string,
  failed: {
    agentKind: Parameters<typeof makerToDbEngineKind>[0];
    providerId?: string | null;
    model?: string | null;
    agentDeviceId?: string | null;
    accountId?: string | null;
  },
  error: InterruptedTurnErrorSignals,
): void {
  const cooldown = modelGroupFailureCooldown(error);
  if (!cooldown) return;
  recordRouteSourceFailure(scope, {
    agentKind: makerToDbEngineKind(failed.agentKind),
    providerId: failed.providerId,
    model: failed.model,
    agentDeviceId: failed.agentDeviceId,
    accountId: failed.accountId,
  }, cooldown.kind, {
    ...(cooldown.providerWide ? { providerWide: true } : {}),
    diagnostic: { origin: 'recovery-candidate', trigger: modelGroupCooldownTrigger(error) },
  });
}

export interface ModelGroupRecovery {
  failureReason?: RecoveryCandidateReason;
  cooldownTrigger?: string;
  retrySameSource?: boolean;
  accountUnavailable: boolean;
  connectionUnreachable?: true;
  hasImages: boolean;
  coolingRoutes?: readonly string[];
  manual?: true;
  manualOffer?: ModelGroupSwitchOffer;
  providerGroupExhausted?: true;
  providerGroupMemberBlocked?: true;
  turnPolicyUnsupported?: true;
  excludeCurrentModel?: true;
  discardUnavailableOnNull?: true;
  locationUnavailable?: true;
  botOnly?: true;
  retryClientId?: string;
  refusedTurnClientId?: string;
}

export type ModelGroupSwitchCause = 'usage-limit' | 'auth' | 'source-unavailable' | 'unavailable' | 'overload' | 'failed';

export function modelGroupSwitchCause(raw: InterruptedTurnErrorSignals, scope: ModelGroupFailureScope | null): ModelGroupSwitchCause {
  if (isAcpMcpSetupErrorMessage(raw.message ?? '')) return 'failed';
  const signals = withoutCoolingDetails(raw);
  const reason = signals.reason ?? '';
  const tag = signals.sdkError ?? '';
  const text = signals.message ?? (typeof signals.sdkError === 'string' ? signals.sdkError : '');
  const status = signals.errorStatus ?? leadingHttpStatus(text);
  const accountUsageLimit = signals.usageLimit === true && !isTransientRateLimitOnly(signals, text);
  if (accountUsageLimit || Boolean(signals.providerGroupUsageLimit) || signals.codexErrorInfo === 'usageLimitExceeded' || reason === 'acp-usage-limit'
    || PROVIDER_QUOTA_REASONS.has(reason) || matchesDeterministicUsageExhaustionText(signals.message ?? '')
    || /\[REMOTE_AGENT_GROUP_USAGE_LIMIT\]|\[SUBSCRIPTION_(?:ACCOUNT|POOL_MODEL)_LIMITED\]/.test(text)
    || isModelGroupConnectionOutOfCredit(signals)) return 'usage-limit';
  if (isAcpSourceUnavailableError(signals.message ?? '', reason)) return 'source-unavailable';
  if (['provider_auth_or_access', 'acp-auth-required'].includes(reason) || ['authentication_failed', 'authentication_error'].includes(tag)
    || status === 401 || MODEL_GROUP_AUTH_TEXT.test(text)
    || SUBSCRIPTION_LOGIN_TEXT.test(text)) return 'auth';
  if (scope === 'overload' || (scope === 'transient' &&
    (signals.codexErrorInfo === 'rateLimitExceeded' ||
      ['upstream-overload', 'acp-overloaded', 'provider_rate_limit', 'provider_server_error', UPSTREAM_SERVER_ERROR_REASON].includes(reason) ||
      [429, 500, 502, 503, 504, 529].includes(status ?? 0) ||
      ['rate_limit', 'server_error'].includes(tag) || isOverloadErrorMessage(text, signals.errorStatus)))) return 'overload';
  const agentCode = remoteAgentCodeOf(signals);
  if (isRemoteAgentRouteLostReason(signals.reason) || reason === 'remote_agent_restarted'
    || isConnectionUnreachableError(signals)
    || ['model_unavailable', 'user_model_access_denied', 'agent-start-failed'].includes(reason)
    || status === 410 || tag === 'model_not_found'
    || Boolean(agentCode && (REMOTE_CONNECTION_UNAVAILABLE_CODES.has(agentCode) || REMOTE_MODEL_UNAVAILABLE_CODES.has(agentCode)))
    || isMemberBudgetPaused(text)
    || PI_BYOM_UNAVAILABLE_TEXT.test(text)
    || /\bmodel_not_found\b/i.test(text)) return 'unavailable';
  return 'failed';
}

export function recoveryCandidateFailure(cause: string | undefined, retried = false): RecoveryCandidateReason {
  if (retried) return 'retryLimit';
  if (cause === 'usage-limit') return 'limited';
  if (cause === 'auth') return 'auth';
  if (cause === 'provider_safety_refusal') return 'refused';
  if (cause === 'source-unavailable' || cause === 'unavailable') return 'unavailable';
  return 'failed';
}

export interface RuntimeFallbackResult<T> {
  modelGroupRecoveryStop?: ModelGroupRecoveryStop;
  session: T | null;
  outcome: 'unchanged' | 'switched' | 'exhausted' | 'failed' | 'superseded';
  sourceSwitch?: { from: string; to: string };
}

export function canResumeAfterRuntimeFallback(
  requireRouteChange: boolean,
  result: RuntimeFallbackResult<unknown>,
  sameRouteRetryable = false,
): boolean {
  return result.outcome !== 'superseded' && (!requireRouteChange || result.outcome === 'switched'
    || (sameRouteRetryable && result.outcome === 'unchanged'));
}
