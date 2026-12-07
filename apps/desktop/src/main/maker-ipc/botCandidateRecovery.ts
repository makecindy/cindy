import { isContextOverflowErrorMessage, isNetworkishErrorMessage, isOverloadErrorMessage, UPSTREAM_STREAM_INTERRUPTED_REASON } from '@cindy/maker-core';
import {
  extractNonSecretErrorSignals,
  isAccountUsageLimitReachedText,
  isProviderSafetyRefusalError,
  matchesDeterministicUsageExhaustionText,
  parseAgentErrorCode,
  TLS_CERTIFICATE_ERROR_REASON,
} from '@cindy/maker-shared/error-redaction';
import {
  isAcceptedTurnContinuationOnlyReason,
  isAcpTransientEntityNotFoundError,
  isRemoteAgentRouteLostReason,
  type InterruptedTurnErrorSignals,
} from './interruptedTurnAutoResume.js';
import { isMemberBudgetPaused } from '../../shared/providerShareBudget.js';
import { isBillingDepletionError } from '../../shared/usageLimitRecovery.js';
import type { ModelGroupSwitchOffer } from '../../shared/modelGroups.js';

/**
 * Remote/control errors whose dispatch acceptance is uncertain: neither retrying nor
 * switching routes is safe because the original computer may still be running the turn.
 */
const REMOTE_UNCONFIRMED_ERROR_CODES = new Set([
  'REMOTE_AGENT_TIMEOUT',
  'REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE',
]);

/**
 * Remote computer or share-location failures where no model on the current agentDeviceId
 * can serve the turn (offline, revoked, unresponsive, outdated peer, paused/removed share).
 */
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

/** Remote connection-level failures that should switch immediately without same-source retries. */
const REMOTE_CONNECTION_UNAVAILABLE_CODES = new Set([
  ...REMOTE_LOCATION_UNAVAILABLE_CODES,
  'REMOTE_AGENT_UNAVAILABLE',
  'REMOTE_AGENT_GROUP_USAGE_LIMIT',
  'REMOTE_AGENT_GROUP_UNAVAILABLE',
  'REMOTE_AGENT_GROUP_FULL',
  'SUBSCRIPTION_ACCOUNTS_FULL',
]);

/** Remote model/agent/resume failures where other models or routes can still take over. */
const REMOTE_MODEL_UNAVAILABLE_CODES = new Set([
  'REMOTE_AGENT_PROVIDER_NOT_ALLOWED',
  'REMOTE_AGENT_MODEL_UNAVAILABLE',
  'REMOTE_AGENT_UNSUPPORTED',
  'REMOTE_AGENT_MEMBER_BUDGET_PAUSED',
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

function remoteAgentCodeOf(signals: InterruptedTurnErrorSignals): string | undefined {
  return signals.message ? parseAgentErrorCode(signals.message)?.code : undefined;
}

/** True when remote acceptance is unconfirmed and automatic retry/fallback must stop. */
export function isRemoteUnconfirmedError(signals: InterruptedTurnErrorSignals): boolean {
  const code = remoteAgentCodeOf(signals);
  return Boolean(code && REMOTE_UNCONFIRMED_ERROR_CODES.has(code));
}

/** True when the remote computer or share location itself cannot serve any candidate on it. */
export function isRemoteLocationUnavailableError(signals: InterruptedTurnErrorSignals): boolean {
  const reason = signals.reason ?? '';
  if (reason && !MODEL_GROUP_STARTUP_FAILURE_REASONS.has(reason) && !PROVIDER_TURN_FAILURE_REASONS.has(reason)) {
    return false;
  }
  const code = remoteAgentCodeOf(signals);
  return Boolean(code && REMOTE_LOCATION_UNAVAILABLE_CODES.has(code));
}

/** A model-specific rate limit leaves other models on the connection available. */
export function isModelGroupConnectionOutOfCredit(signals: InterruptedTurnErrorSignals): boolean {
  return signals.errorStatus === 402 || isBillingDepletionError(signals) ||
    /\binsufficient_quota\b|insufficient[_ -](?:balance|credits?|funds)|credit balance (?:is )?too low|402 payment required|余额不足|欠费/i.test(signals.message ?? '');
}

/** Host-proven stopped bootstrap, distinct from a turn or opaque startup error. */
export const BOT_SUBSCRIPTION_STARTUP_ADMISSION_REASON = 'bot-subscription-startup-admission';

const PROVIDER_TURN_FAILURE_REASONS = new Set([
  'pi-gateway-drop', 'upstream-overload', 'acp-overloaded', 'empty-response', 'turn-failed', 'acp-request-failed',
  'acp-agent-exited', 'acp-auth-required',
  TLS_CERTIFICATE_ERROR_REASON,
  'provider-rejected-before-dispatch',
  'provider_auth_or_access', 'provider_quota_limit', 'provider_rate_limit',
  'provider_server_error', 'model_unavailable', 'user_model_access_denied', 'agent-start-failed',
  BOT_SUBSCRIPTION_STARTUP_ADMISSION_REASON,
]);

const NON_FALLBACK_PRE_DISPATCH_DIAGNOSTIC_RE = /\b(?:acp-image-prompt-too-large|pi-retry-history-frame-too-large)\b/i;

const MODEL_GROUP_UNAVAILABLE_TEXT = /\bmodel_not_found\b|model.{0,80}(?:not found|does not exist|unavailable)|(?:failed to (?:start|spawn)|could not start) (?:the )?(?:agent|pi|codex|claude)/i;
/** Structured subscription-account startup/quota refusals that make the current source unusable. */
const SUBSCRIPTION_ACCOUNT_UNAVAILABLE_TEXT = /\[SUBSCRIPTION_(?:ACCOUNT_LIMITED|POOL_MODEL_LIMITED|ACCOUNT_UNAVAILABLE|ACCOUNTS_FULL)\]|\bno subscription account is available\b/i;

/** A failed provider may be replaced, even when retrying that provider is forbidden. */
export function isBotCandidateUnavailable(signals: InterruptedTurnErrorSignals): boolean {
  // The agent serving this route on another computer is gone; another candidate route can still run the
  // turn. An owner disconnect is `user-revoked`, not this.
  if (isRemoteAgentRouteLostReason(signals.reason)) return true;
  const reason = signals.reason ?? '';
  const tag = signals.sdkError ?? '';
  const message = signals.message ?? '';
  if (
    signals.codexErrorInfo === 'cyberPolicy' ||
    signals.codexErrorInfo === 'misalignmentPolicyViolation' ||
    tag === 'content_filter' ||
    isProviderSafetyRefusalError(message, reason)
  ) {
    return false;
  }
  // Explicit product/control failures must never be reinterpreted from their text.
  if (reason && !PROVIDER_TURN_FAILURE_REASONS.has(reason)) return false;
  const agentCode = parseAgentErrorCode(message)?.code;
  if (agentCode && REMOTE_UNCONFIRMED_ERROR_CODES.has(agentCode)) return false;
  if (
    (agentCode && (REMOTE_CONNECTION_UNAVAILABLE_CODES.has(agentCode) || REMOTE_MODEL_UNAVAILABLE_CODES.has(agentCode)))
    || isMemberBudgetPaused(message)
  ) {
    return true;
  }
  if ([400, 413, 422].includes(signals.errorStatus ?? 0) || NON_FALLBACK_PRE_DISPATCH_DIAGNOSTIC_RE.test(message)) return false;
  // Exhaustion forbids retrying this account, not trying the user's configured
  // backups. The caller requires a successful route change before resuming.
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
  // Older/statusless provider envelopes still need the candidate chain. Keep
  // local control/permission denials above this narrow provider-text fallback.
  if (extractNonSecretErrorSignals(message).errorStatus === 403
    || /\bthe caller does not have permission\b/i.test(message)) return true;
  // Some Claude session-limit envelopes omit both HTTP status and SDK classification.
  // A known input/control error must not be reclassified from this text alone.
  const sessionLimit = (!tag || tag === 'unknown') && /\byou['’]ve hit your session limit\b/i.test(message);
  return sessionLimit || isNetworkishErrorMessage(message) || isOverloadErrorMessage(message, signals.errorStatus)
    || isAcpTransientEntityNotFoundError(signals)
    || MODEL_GROUP_UNAVAILABLE_TEXT.test(message)
    || SUBSCRIPTION_ACCOUNT_UNAVAILABLE_TEXT.test(message)
    || SUBSCRIPTION_LOGIN_TEXT.test(message)
    || /invalid api key|missing bearer token|no available oauth accounts|credit balance too low|rate.limit exceeded/i.test(message);
}

/**
 * How a model group answers a failed turn (model-groups.md §4.1):
 * - `transient`: retry on the same source first; switch only after two same-source retries failed.
 * - `overload`: this model/source is at capacity (529 / `upstream-overload` / `acp-overloaded`); retry on the same
 *   model/source first (expediting to 500ms if a healthy sibling account in the same pool can take over), then switch
 *   immediately to the next route source after two same-source retries fail, without ruling out the whole connection.
 * - `model`: this model on this source can't serve; switch now, other models on the connection stay candidates.
 * - `connection`: the whole connection (account, quota, login) can't serve; switch now and skip every model on it.
 * `null`: switching would not help (or the failure is not a provider failure); leave it to the existing handling.
 */
export type ModelGroupFailureScope = 'transient' | 'overload' | 'model' | 'connection';

/** Same-source retries a transient failure gets before the model group switches source (model-groups.md §4.1). */
export const MODEL_GROUP_SAME_SOURCE_RETRIES = 2;

/**
 * Some engines hand the provider's reply on as text that starts with its HTTP status (Pi: `401: {"message":"Invalid
 * token"}`), with no structured status. Read it there so a dead key is not taken for an unknown failure.
 */
function leadingHttpStatus(text: string): number | undefined {
  const match = /^\s*(?:HTTP\s*)?([45]\d\d)\s*:/i.exec(text);
  return match ? Number(match[1]) : undefined;
}

/**
 * Host send codes for a source whose agent never started this turn (model-groups.md §4.4「启动失败」). The input
 * coordinator hands them on as the reason of a startup failure; other host codes (missing workdir, a running
 * session, a busy credential switch, a blocked plugin turn) are local and keep their own handling.
 */
const MODEL_GROUP_STARTUP_FAILURE_REASONS = new Set(['LAZY_CREATE_FAILED', 'REHYDRATE_FAILED']);

/** Pre-dispatch remote startup transient failure (provider restarting / temporarily offline). */
export const REMOTE_STARTUP_RESTART_RECOVERY_REASON = 'remote-startup-restart-recovery';

/**
 * The takeover owns a queue head whose startup was refused before dispatch, so the input coordinator resends that
 * same queued input instead of a continuation: a Bot's subscription admission, a routed task's source that
 * would not start (only model-group recovery takes these host codes, see modelGroupFailureScope), or a remote
 * provider transiently restarting before launch.
 */
export function isStartupTakeoverReason(reason: string | undefined): boolean {
  return reason === BOT_SUBSCRIPTION_STARTUP_ADMISSION_REASON
    || reason === REMOTE_STARTUP_RESTART_RECOVERY_REASON
    || MODEL_GROUP_STARTUP_FAILURE_REASONS.has(reason ?? '');
}
/**
 * The host could not resume the task yet and says to try again shortly: retry in place, not a source problem.
 * Not anchored: the coordinator hands the failure on as `<host code>: <message>`.
 */
const STARTUP_RETRY_SHORTLY_TEXT = /\[CODEX_RESUME_NOT_READY\]/;
/** The task's subscription account must sign in again, or is signing in now: that source can't take this turn. */
const SUBSCRIPTION_LOGIN_TEXT = /\[SUBSCRIPTION_ACCOUNT_(?:LOGIN_REQUIRED|SIGNING_IN)\]/;
const MODEL_GROUP_AUTH_TEXT = /invalid (?:api[ _-]?key|token|x-api-key|access token)|unauthori[sz]ed|authentication (?:failed|error)|incorrect api key/i;
const MODEL_GROUP_REJECTED_REQUEST_TEXT = /user (?:denied|rejected|cancelled|canceled)|approval (?:denied|required)|prompt too long|context.{0,20}(?:overflow|too long)|content[_ -](?:filter(?:ed)?|policy[_ -]violation)|invalid[_ -]request|request[_ -]too[_ -]large/i;

/**
 * `extractNonSecretErrorSignals` sets `usageLimit: true` on transient 429 / rate-limit
 * envelopes as well as account quota exhaustion. Keep transient rate limits in the
 * model-group `transient` bucket (two same-source retries, then switch without marking
 * the whole connection unavailable) while preserving bare `{ usageLimit: true }` and
 * explicit account/session/budget exhaustion as `connection`.
 */
function isTransientRateLimitOnly(signals: InterruptedTurnErrorSignals, message: string): boolean {
  const reason = signals.reason ?? '';
  if (
    signals.codexErrorInfo === 'usageLimitExceeded' ||
    signals.usageResetAt !== undefined ||
    reason === 'acp-usage-limit' ||
    reason === 'provider_quota_limit' ||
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

export function modelGroupFailureScope(input: InterruptedTurnErrorSignals): ModelGroupFailureScope | null {
  const reason = input.reason ?? '';
  const tag = input.sdkError ?? '';
  if (input.toolLoop || input.outputLimit ||
    ['sessionBudgetExceeded', 'contextWindowExceeded', 'cyberPolicy', 'misalignmentPolicyViolation'].includes(input.codexErrorInfo ?? '') ||
    ['invalid_request', 'invalid_request_error', 'context_length_exceeded', 'content_filter'].includes(tag) ||
    isProviderSafetyRefusalError(input.message ?? '', reason)) return null;
  if (reason === 'acp-usage-limit' || reason === TLS_CERTIFICATE_ERROR_REASON) return 'connection';
  if (isRemoteAgentRouteLostReason(reason) || reason === 'remote_agent_restarted') return 'model';
  if (reason === UPSTREAM_STREAM_INTERRUPTED_REASON || isAcceptedTurnContinuationOnlyReason(reason)) return 'transient';
  // Only provider/agent failure envelopes can use the unknown-error default.
  // A distinct host/control reason (Stop, tool loop, preparation, etc.) keeps its existing owner.
  // A source that failed to start is a provider failure too: before 2026-11-29 its host code fell out here, so a
  // routed task whose source was refused at startup (a shared Antigravity whose account needed signing in) never
  // switched and stayed on the error.
  const startupFailure = MODEL_GROUP_STARTUP_FAILURE_REASONS.has(reason);
  if (reason && !startupFailure && !PROVIDER_TURN_FAILURE_REASONS.has(reason)) return null;
  const message = input.message ?? tag;
  const agentCode = parseAgentErrorCode(message)?.code;
  if (agentCode && REMOTE_UNCONFIRMED_ERROR_CODES.has(agentCode)) return null;
  const status = input.errorStatus ?? leadingHttpStatus(message);
  if ([400, 413, 422].includes(status ?? 0) ||
    isContextOverflowErrorMessage(message) || MODEL_GROUP_REJECTED_REQUEST_TEXT.test(message) ||
    NON_FALLBACK_PRE_DISPATCH_DIAGNOSTIC_RE.test(message)) return null;
  const signals = status !== undefined && input.errorStatus === undefined ? { ...input, errorStatus: status } : input;
  const accountUsageLimit = signals.usageLimit === true && !isTransientRateLimitOnly(signals, message);
  if (isModelGroupConnectionOutOfCredit(signals)
    || accountUsageLimit || signals.codexErrorInfo === 'usageLimitExceeded'
    || matchesDeterministicUsageExhaustionText(message)
    || ['provider_quota_limit', 'provider_auth_or_access', 'acp-auth-required'].includes(reason)
    // account_on_hold: Claude's held (suspended) account; retrying that source cannot help.
    || ['authentication_failed', 'authentication_error', 'billing_error', 'account_on_hold'].includes(tag)
    || signals.errorStatus === 401
    || MODEL_GROUP_AUTH_TEXT.test(message)
    || /missing bearer token|no available oauth accounts|\byou['’]ve hit your session limit\b/i.test(message)
    // 供应商里的账号池没有能接的账号(都撞了额度、都不可用或都满了)：换账号已经轮不到，交给路由换来源(§4.1)。
    // OpenAI 的账号池只给一句普通的话，原来落到「原地再试」，同一个来源白试两次才换(2026-11-26 排查)。
    || Boolean(signals.providerGroupUsageLimit)
    || Boolean(agentCode && REMOTE_CONNECTION_UNAVAILABLE_CODES.has(agentCode))
    || /\[REMOTE_AGENT_GROUP_USAGE_LIMIT\]/.test(message)
    || SUBSCRIPTION_ACCOUNT_UNAVAILABLE_TEXT.test(message)
    // 任务绑定的订阅账号要重新登录或正在登录：账号池没能换号才会报到这里，换来源(§4.1)，不在原来源白试两次。
    || SUBSCRIPTION_LOGIN_TEXT.test(message)) {
    return 'connection';
  }
  if (['model_unavailable', 'user_model_access_denied', 'agent-start-failed', 'pi-gateway-drop',
    BOT_SUBSCRIPTION_STARTUP_ADMISSION_REASON].includes(reason) ||
    ['model_not_found', 'user_model_access_denied', 'agent_start_failed'].includes(tag) ||
    Boolean(agentCode && REMOTE_MODEL_UNAVAILABLE_CODES.has(agentCode)) ||
    isMemberBudgetPaused(message) ||
    status === 403 || extractNonSecretErrorSignals(message).errorStatus === 403 ||
    /\bthe caller does not have permission\b/i.test(message) || MODEL_GROUP_UNAVAILABLE_TEXT.test(message)) return 'model';
  if (tag === 'permission_error' || /\bpermission denied\b/i.test(message)) return null;
  // §4.4: an engine that would not start switches to the next source at once, unless the host asked to retry shortly.
  if (startupFailure && !STARTUP_RETRY_SHORTLY_TEXT.test(message)) return 'model';
  // §4.1: explicit capacity / 529 overload retries the same model/source first, then switches without banning the connection.
  if (reason === 'upstream-overload' || reason === 'acp-overloaded' || signals.codexErrorInfo === 'serverOverloaded'
    || status === 529 || isOverloadErrorMessage(message, status, signals.codexErrorInfo)) {
    return 'overload';
  }
  return 'transient';
}

/**
 * A model-group task's failed turn (model-groups.md §4). `retrySameSource`: a transient failure still within its
 * same-source retries; `accountUnavailable`: the whole connection failed, so skip every model on it.
 */
export interface ModelGroupRecovery {
  retrySameSource?: boolean;
  accountUnavailable: boolean;
  hasImages: boolean;
  /** Runtime route keys for sources that recently failed in this task. */
  coolingRoutes?: readonly string[];
  /** The user clicked the banner offer (§6.1): switch to the offered source even when the route's auto-switch is off. */
  manual?: true;
  /** A verified banner click must apply this exact offer, independent of automatic fallback history. */
  manualOffer?: ModelGroupSwitchOffer;
  /** The provider group refused the whole group for this model (REMOTE_AGENT_GROUP_USAGE_LIMIT): skip its other own-computer members. */
  providerGroupExhausted?: true;
  /** The current remote computer or share location is offline/unreachable: skip every candidate on that location. */
  locationUnavailable?: true;
  botOnly?: true;
  /**
   * Zero-output channel replay clientId: when a cross-engine switch builds a handoff for a turn whose
   * user message is already persisted and will be replayed verbatim on the new engine, pass its clientId
   * so `buildUserReplayHandoff` excludes that message from the handoff transcript.
   */
  retryClientId?: string;
}

/** The activity line's cause, the same words as a provider group's computer switch (agentInputQueue.ts AutoResumeAgentSwitchCause). */
export type ModelGroupSwitchCause = 'usage-limit' | 'auth' | 'unavailable' | 'overload' | 'failed';

export function modelGroupSwitchCause(signals: InterruptedTurnErrorSignals, scope: ModelGroupFailureScope | null): ModelGroupSwitchCause {
  const reason = signals.reason ?? '';
  const tag = signals.sdkError ?? '';
  const text = signals.message ?? (typeof signals.sdkError === 'string' ? signals.sdkError : '');
  const accountUsageLimit = signals.usageLimit === true && !isTransientRateLimitOnly(signals, text);
  if (accountUsageLimit || Boolean(signals.providerGroupUsageLimit) || signals.codexErrorInfo === 'usageLimitExceeded' || reason === 'acp-usage-limit'
    || reason === 'provider_quota_limit' || matchesDeterministicUsageExhaustionText(signals.message ?? '')
    || /\[REMOTE_AGENT_GROUP_USAGE_LIMIT\]|\[SUBSCRIPTION_(?:ACCOUNT|POOL_MODEL)_LIMITED\]/.test(text)
    || isModelGroupConnectionOutOfCredit(signals)) return 'usage-limit';
  if (['provider_auth_or_access', 'acp-auth-required'].includes(reason) || ['authentication_failed', 'authentication_error'].includes(tag)
    || (signals.errorStatus ?? leadingHttpStatus(text)) === 401 || MODEL_GROUP_AUTH_TEXT.test(text)
    || SUBSCRIPTION_LOGIN_TEXT.test(text)) return 'auth';
  if (scope === 'overload' || (scope === 'transient' &&
    (signals.codexErrorInfo === 'rateLimitExceeded' ||
      ['upstream-overload', 'acp-overloaded', 'provider_rate_limit', 'provider_server_error'].includes(reason) ||
      [429, 500, 502, 503, 504, 529].includes(signals.errorStatus ?? leadingHttpStatus(text) ?? 0) ||
      ['rate_limit', 'server_error'].includes(tag) || isOverloadErrorMessage(text, signals.errorStatus)))) return 'overload';
  const agentCode = parseAgentErrorCode(text)?.code;
  if (isRemoteAgentRouteLostReason(signals.reason) || reason === 'remote_agent_restarted'
    || ['model_unavailable', 'user_model_access_denied', 'agent-start-failed'].includes(reason)
    || tag === 'model_not_found'
    || Boolean(agentCode && (REMOTE_CONNECTION_UNAVAILABLE_CODES.has(agentCode) || REMOTE_MODEL_UNAVAILABLE_CODES.has(agentCode)))
    || isMemberBudgetPaused(text)
    || /\bmodel_not_found\b/i.test(text)) return 'unavailable';
  return 'failed';
}

/** The Session reference is only a teardown lease, never proof that a route changed. */
export interface RuntimeFallbackResult<T> {
  session: T | null;
  outcome: 'unchanged' | 'switched' | 'exhausted' | 'failed' | 'superseded';
  /** A model group moved the task to another source: the display names, for the activity line (model-groups.md §4.6). */
  sourceSwitch?: { from: string; to: string };
}

/**
 * `unchanged` under a required route change means no other route exists at all
 * (single-route chain or explicit routine model): an ordinarily retryable failure
 * then keeps the same-route resume an ordinary task would get. `exhausted` means
 * other routes were configured and tried, so the failed route is not retried.
 */
export function canResumeAfterRuntimeFallback(
  requireRouteChange: boolean,
  result: RuntimeFallbackResult<unknown>,
  sameRouteRetryable = false,
): boolean {
  return result.outcome !== 'superseded' && (!requireRouteChange || result.outcome === 'switched'
    || (sameRouteRetryable && result.outcome === 'unchanged'));
}
