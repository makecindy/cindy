import { REMOTE_RUN_ENDED_REASON, REMOTE_RUN_MANUAL_RECOVERY_REASON } from '@cindy/maker-shared/synthetic-trigger';
import { AgentNotAuthenticatedError, SESSION_CLOSED_MID_TURN_MESSAGE } from '@cindy/maker-core';
import {
  ACP_ACTION_REQUIRED_REASON,
  ACP_POLICY_REFUSAL_REASON,
  CLAUDE_SESSION_LOGIN_MISMATCH_REASON,
  isProviderSafetyRefusalError,
  isAcpSourceUnavailableError,
  PROVIDER_SAFETY_REFUSAL_REASON,
  readProviderBillingCode,
  REQUEST_BUDGET_EXCEEDED_REASON,
} from '@cindy/maker-shared/error-redaction';

import type { AutoResumeAgentSwitchCause } from '../../shared/agentInputQueue.js';
import { PROVIDER_GROUP_COOLING_REASON, providerGroupCoolingMessage, readProviderGroupCoolingInfo, type ProviderGroupCoolingInfo, type ProviderGroupUsageLimit } from '../../shared/providerGroup.js';
import { SHARED_PROVIDER_SCOPE_DENIAL_MESSAGE } from '../../shared/providerShare.js';
import { isGatewayBudgetRejection, isProviderSpendLimitError } from '../../shared/usageLimitRecovery.js';
import { classifyTurnOverload, classifyTurnUsageLimit } from '../goal-host/usageLimit.js';
import { isContextOverflowErrorData, isOversizedHistoryErrorData } from '../maker-ipc/contextOverflowRollover.js';
import type { InterruptedTurnErrorSignals } from '../maker-ipc/interruptedTurnAutoResume.js';

export type ProviderGroupFailureCause = AutoResumeAgentSwitchCause;

export type ProviderGroupFailurePhase = 'start' | 'run' | 'target';

export type ProviderGroupFailureConnection = 'lost' | 'check';

export type ProviderGroupFailureDecision =
  | { action: 'stay'; why: ProviderGroupStayReason }
  | {
      action: 'switch';
      cause: ProviderGroupFailureCause;
      connection: ProviderGroupFailureConnection | null;
      cool: boolean;
    };

export type ProviderGroupStayReason =
  | 'no-signal'
  | 'action-required'
  | 'context'
  | 'invalid-request'
  | 'session-login-mismatch'
  | 'policy'
  | 'tool-loop'
  | 'user'
  | 'local'
  | 'task-state'
  | 'group-unavailable'
  | 'budget-exhausted';

export const PROVIDER_GROUP_SUPERSEDED_ERROR = 'provider group: superseded by user action';

export const PROVIDER_GROUP_UNAVAILABLE_ERROR =
  '[REMOTE_AGENT_GROUP_UNAVAILABLE] no computer in the provider group can run this task right now';

const PROVIDER_GROUP_USAGE_LIMIT_MESSAGE =
  '[REMOTE_AGENT_GROUP_USAGE_LIMIT] usage_limit_reached: the available accounts for this model have reached their usage limit';

export class ProviderGroupUsageLimitError extends Error {
  constructor(readonly limit: ProviderGroupUsageLimit) {
    super(PROVIDER_GROUP_USAGE_LIMIT_MESSAGE
      + (limit.resetAtMs === null ? '' : `; resets_at: ${limit.resetAtMs}`));
  }
}

export class ProviderGroupCoolingError extends Error {
  constructor(readonly cooling: ProviderGroupCoolingInfo) {
    super(providerGroupCoolingMessage(cooling));
    this.name = 'ProviderGroupCoolingError';
  }
}

export class ProviderGroupMemberBlockedError extends Error {
  readonly code = 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE' as const;
  readonly reason: 'paused' | 'removed';

  constructor(reason: 'paused' | 'removed', cause?: unknown) {
    super(
      reason === 'paused'
        ? '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The assigned provider group member is paused and no replacement is available'
        : '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The assigned provider group member was removed from the group and no replacement is available',
      { cause },
    );
    this.name = 'ProviderGroupMemberBlockedError';
    this.reason = reason;
  }
}

export const PROVIDER_GROUP_FULL_ERROR =
  '[REMOTE_AGENT_GROUP_FULL] every computer in the provider group that can run this task has reached its concurrency limit';

export function providerGroupUnavailableError(pick: {
  usageLimit?: ProviderGroupUsageLimit;
  cooling?: ProviderGroupCoolingInfo;
  full?: true;
}): Error {
  if (pick.full) return new Error(PROVIDER_GROUP_FULL_ERROR);
  if (pick.usageLimit) return new ProviderGroupUsageLimitError(pick.usageLimit);
  const cooling = readProviderGroupCoolingInfo(pick.cooling);
  if (cooling) return new ProviderGroupCoolingError(cooling);
  return new Error(PROVIDER_GROUP_UNAVAILABLE_ERROR);
}

export function readRemoteProviderGroupUsageLimit(error: unknown): ProviderGroupUsageLimitError | undefined {
  if (!(error instanceof Error) || !error.message.startsWith(PROVIDER_GROUP_USAGE_LIMIT_MESSAGE)) return undefined;
  const match = /^(?:; resets_at: (\d{1,16}))?$/.exec(error.message.slice(PROVIDER_GROUP_USAGE_LIMIT_MESSAGE.length));
  if (!match) return undefined;
  const resetAtMs = match[1] === undefined ? null : Number(match[1]);
  if (resetAtMs !== null && (!Number.isSafeInteger(resetAtMs) || resetAtMs <= 0)) return undefined;
  return new ProviderGroupUsageLimitError({ resetAtMs });
}

const REMOTE_AGENT_LOST_REASON = 'remote_agent_lost';
export const REMOTE_AGENT_CLOSED_REASON = 'remote_agent_closed';

const CONNECTION_LOST_CODES = new Set(['REMOTE_AGENT_DEVICE_UNREACHABLE', 'REMOTE_AGENT_EXPIRED', 'REMOTE_AGENT_NOT_FOUND']);
const CONNECTION_CHECK_CODES = new Set([
  'REMOTE_AGENT_UNAVAILABLE',
  'REMOTE_AGENT_TIMEOUT',
  'REMOTE_AGENT_LINK_BUSY',
  'REMOTE_AGENT_UNRESPONSIVE',
  'REMOTE_AGENT_OFFLINE',
  'REMOTE_AGENT_ACCESS_DENIED',
  'REMOTE_AGENT_SHARE_UNAVAILABLE',
  'REMOTE_AGENT_BUSY',
  'DEVICE_LINK_DEVICE_OFFLINE',
  'DEVICE_OFFLINE',
  'NOT_CONNECTED',
  'PEER_RESET',
  'LINK_CLOSED',
  'LINK_NOT_OPEN',
  'TIMEOUT',
  'INVOKE_TIMEOUT',
]);
const MEMBER_UNAVAILABLE_CODES = new Set([
  'REMOTE_AGENT_PROVIDER_NOT_ALLOWED',
  'REMOTE_AGENT_RESHARE_NOT_ALLOWED',
  'REMOTE_AGENT_MODEL_UNAVAILABLE',
  'REMOTE_AGENT_SHARE_PAUSED',
  'REMOTE_AGENT_SHARE_REMOVED',
  'REMOTE_AGENT_SHARE_LEGACY_DISABLED',
  'REMOTE_AGENT_ACCOUNT_CHANGED',
  'REMOTE_AGENT_PEER_TOO_OLD',
  'REMOTE_AGENT_UNSUPPORTED',
  'ACCESS_REVOKED',
  'REMOTE_DISABLED',
  'CHANNEL_NOT_ALLOWED',
]);

const SUBSCRIPTION_ACCOUNT_COOL_CAUSES: ReadonlyMap<string, ProviderGroupFailureCause> = new Map([
  ['SUBSCRIPTION_ACCOUNT_LIMITED', 'usage-limit'],
  ['SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED', 'auth'],
]);
const SUBSCRIPTION_ACCOUNT_TRANSIENT_CODES = new Set([
  'SUBSCRIPTION_ACCOUNT_UNAVAILABLE',
  'SUBSCRIPTION_ACCOUNT_SIGNING_IN',
]);

const STAY_REASONS: ReadonlyMap<string, ProviderGroupStayReason> = new Map([
  [CLAUDE_SESSION_LOGIN_MISMATCH_REASON, 'session-login-mismatch'],
  ['context-overflow', 'context'],
  ['codex_history_oversized', 'context'],
  ['output-limit', 'context'],
  [PROVIDER_SAFETY_REFUSAL_REASON, 'policy'],
  [ACP_POLICY_REFUSAL_REASON, 'policy'],
  ['tool_use_loop_detected', 'tool-loop'],
  ['user-denied', 'user'],
  ['user_rejected', 'user'],
  ['user-revoked', 'user'],
  ['cancelled-before-dispatch', 'user'],
  ['turn_continuation_cancelled', 'user'],
  ['permission-tighten-interrupt-failed', 'local'],
  ['approved-skill-snapshot-failed', 'local'],
  ['approved-repo-root-changed', 'local'],
  ['approval-working-dir-mismatch', 'local'],
  ['approval-resolver-unavailable', 'local'],
  ['runtime-skills-missing', 'local'],
]);

const STAY_CODEX_ERRORS: ReadonlyMap<string, ProviderGroupStayReason> = new Map([
  ['contextWindowExceeded', 'context'],
  ['badRequest', 'invalid-request'],
  ['cyberPolicy', 'policy'],
  ['misalignmentPolicyViolation', 'policy'],
  ['sandboxError', 'local'],
]);

const USER_DECISION_TEXT = /\b(?:permission denied by (?:the )?user|user (?:denied|rejected|declined) (?:the )?(?:permission|request|tool))\b/i;
const TOOL_FAILURE_TEXT = /\btool (?:execution|call) failed\b|\bworking directory is missing\b/i;
const AUTH_TEXT = /\b(?:authentication[_ ](?:failed|error)|invalid[_ -]?(?:x-)?api[_ -]?key|unauthorized|not (?:logged in|authenticated)|login (?:has )?expired|oauth token (?:has )?expired|token (?:has been )?revoked)\b/i;
const INVALID_AUTHENTICATION_TYPE = /(?:^\s*invalid_authentication_error\s*:|"type"\s*:\s*"invalid_authentication_error")/i;
const PROVIDER_ERROR_TYPE = /(?:^\s*[a-z][a-z0-9_]*_error\s*:|"type"\s*:\s*"[a-z][a-z0-9_]*_error")/i;
const AUTH_FALLBACK_TEXT = /\b(?:invalid[_ -]?authentication[_ ]?(?:failed|error)|api[_ -]?key\s+(?:appears?\s+to\s+be|is|was)\s+invalid)\b/i;
const LEADING_CODE = /^\s*\[([A-Z][A-Z0-9_]+)\]/;
const REMOTE_CODE = /\[(REMOTE_AGENT_[A-Z_]+)\]/;
const TASK_STATE_CODES = new Set([
  'SESSION_RUNNING',
  'NOT_FOUND',
  'INVALID_PARAMS',
  'UNSUPPORTED_CAPABILITY',
  'PRECONDITION_FAILED',
  'SEND_CANCELLED_BEFORE_DISPATCH',
  'OWNER_CHANGED',
  'ACCOUNT_BOUNDARY',
  'WORKDIR_MISSING',
]);

const HOST_SEND_PREFIX = /^\s*[A-Z][A-Z0-9_]+:\s+/;
const LOCAL_MODEL_UNAVAILABLE_CODE = 'MODEL_SELECTION_UNAVAILABLE';
const LOCAL_MODEL_UNAVAILABLE_MESSAGE = 'The selected model is unavailable for this connection.';
const LOCAL_MODEL_NOT_OFFERED_MESSAGE = 'the saved model is no longer offered by its execution computer';
const CODEX_MODEL_UNAVAILABLE_REASON = 'model_unavailable';
const USER_MODEL_ACCESS_DENIED = 'user_model_access_denied';
const MODEL_NOT_FOUND_SDK_ERROR = 'model_not_found';
const REMOTE_MODEL_UNAVAILABLE_CODE = 'REMOTE_AGENT_MODEL_UNAVAILABLE';
const REMOTE_PROVIDER_DISCONNECTED_MESSAGE = 'disconnected on the execution computer';
const REMOTE_TASK_MODEL_UNAVAILABLE_CODE = 'remote_model_not_allowed';
const REMOTE_TASK_MODEL_UNAVAILABLE_MESSAGE = 'This model is not available for this remote task.';

function errorCodeOf(message: string): string | null {
  const inner = message.replace(HOST_SEND_PREFIX, '');
  return REMOTE_CODE.exec(inner)?.[1] ?? LEADING_CODE.exec(inner)?.[1] ?? null;
}

export function isProviderGroupModelUnavailable(signals: InterruptedTurnErrorSignals | null | undefined): boolean {
  if (!signals) return false;
  const message = typeof signals.message === 'string' ? signals.message : '';
  const sdkError = typeof signals.sdkError === 'string' ? signals.sdkError : '';
  const text = sdkError ? `${message}\n${sdkError}` : message;
  const code = errorCodeOf(message) ?? errorCodeOf(sdkError);
  const remoteModelNotOffered = code === REMOTE_MODEL_UNAVAILABLE_CODE
    && !text.includes(PROVIDER_GROUP_COOLING_REASON)
    && !text.includes(REMOTE_PROVIDER_DISCONNECTED_MESSAGE);
  return signals.codexErrorInfo === 'modelNotFound'
    || signals.reason === CODEX_MODEL_UNAVAILABLE_REASON
    || signals.reason === USER_MODEL_ACCESS_DENIED
    || signals.sdkError === MODEL_NOT_FOUND_SDK_ERROR
    || signals.sdkError === USER_MODEL_ACCESS_DENIED
    || remoteModelNotOffered
    || (code === LOCAL_MODEL_UNAVAILABLE_CODE && (
      text.includes(LOCAL_MODEL_UNAVAILABLE_MESSAGE) || text.includes(LOCAL_MODEL_NOT_OFFERED_MESSAGE)
    ))
    || text.includes(REMOTE_TASK_MODEL_UNAVAILABLE_CODE)
    || text.includes(REMOTE_TASK_MODEL_UNAVAILABLE_MESSAGE);
}

export function providerGroupFailureSignals(error: unknown): InterruptedTurnErrorSignals {
  if (error instanceof Error) {
    const visited = new Set<unknown>();
    let current: unknown = error;
    for (let depth = 0; depth < 4 && current instanceof Error && !visited.has(current); depth += 1) {
      visited.add(current);
      if (current.name === 'AcpActionRequiredError' || (current as { reason?: unknown }).reason === ACP_ACTION_REQUIRED_REASON) {
        return { message: ACP_ACTION_REQUIRED_REASON, reason: ACP_ACTION_REQUIRED_REASON };
      }
      current = (current as { cause?: unknown }).cause;
    }
    const code = (error as { code?: unknown }).code;
    const message = error.message || (typeof code === 'string' ? `[${code}]` : '');
    const detail = error as Error & InterruptedTurnErrorSignals;
    return {
      message,
      ...(typeof detail.sdkError === 'string' ? { sdkError: detail.sdkError } : {}),
      ...(typeof detail.codexErrorInfo === 'string' ? { codexErrorInfo: detail.codexErrorInfo } : {}),
      ...(typeof detail.reason === 'string' ? { reason: detail.reason } : {}),
      ...(typeof detail.errorStatus === 'number' ? { errorStatus: detail.errorStatus } : {}),
      ...(detail.usageLimit === true ? { usageLimit: true } : {}),
      ...(typeof detail.usageResetAt === 'number' ? { usageResetAt: detail.usageResetAt } : {}),
      ...(error instanceof AgentNotAuthenticatedError ? { sdkError: 'authentication_failed' } : {}),
    };
  }
  if (typeof error === 'string') return { message: error };
  if (error && typeof error === 'object') return error as InterruptedTurnErrorSignals;
  return {};
}

const switchTo = (
  cause: ProviderGroupFailureCause,
  connection: ProviderGroupFailureConnection | null,
): ProviderGroupFailureDecision => ({
  action: 'switch',
  cause,
  connection,
  cool: cause === 'usage-limit' || cause === 'auth' || cause === 'overload',
});

export function decideProviderGroupFailure(
  signals: InterruptedTurnErrorSignals | null | undefined,
  phase: ProviderGroupFailurePhase,
): ProviderGroupFailureDecision {
  if (!signals) return { action: 'stay', why: 'no-signal' };
  if (signals.reason === ACP_ACTION_REQUIRED_REASON) return { action: 'stay', why: 'action-required' };
  if (signals.reason === ACP_POLICY_REFUSAL_REASON) return { action: 'stay', why: 'policy' };
  const message = typeof signals.message === 'string' ? signals.message : '';
  const reason = typeof signals.reason === 'string' ? signals.reason : '';
  if (!message && !reason && !signals.sdkError && signals.errorStatus === undefined
    && !signals.usageLimit && !signals.codexErrorInfo) {
    return { action: 'stay', why: 'no-signal' };
  }
  const modelUnavailable = isProviderGroupModelUnavailable(signals);

  if (reason === REMOTE_RUN_ENDED_REASON || reason === REMOTE_RUN_MANUAL_RECOVERY_REASON) return { action: 'stay', why: 'local' };
  if (message === PROVIDER_GROUP_SUPERSEDED_ERROR) return { action: 'stay', why: 'user' };
  if (message.startsWith(SESSION_CLOSED_MID_TURN_MESSAGE)) return { action: 'stay', why: 'local' };
  const code = errorCodeOf(message);
  if (code === 'REMOTE_AGENT_HISTORY_UNAVAILABLE') return { action: 'stay', why: 'local' };
  if (
    code === 'REMOTE_AGENT_GROUP_UNAVAILABLE'
    || code === 'REMOTE_AGENT_GROUP_USAGE_LIMIT'
    || code === 'REMOTE_AGENT_GROUP_COOLING'
  ) return { action: 'stay', why: 'group-unavailable' };
  if (phase !== 'run' && code && TASK_STATE_CODES.has(code) && !modelUnavailable) return { action: 'stay', why: 'task-state' };
  const subscriptionCause = code ? SUBSCRIPTION_ACCOUNT_COOL_CAUSES.get(code) : undefined;
  if (subscriptionCause) return switchTo(subscriptionCause, null);
  if (code && SUBSCRIPTION_ACCOUNT_TRANSIENT_CODES.has(code)) return switchTo('failed', null);

  const stayReason = STAY_REASONS.get(reason);
  if (stayReason) return { action: 'stay', why: stayReason };
  if (signals.sdkError === 'max_output_tokens') return { action: 'stay', why: 'context' };
  if (signals.toolLoop) return { action: 'stay', why: 'tool-loop' };
  if (USER_DECISION_TEXT.test(message)) return { action: 'stay', why: 'user' };
  if (message.includes(SHARED_PROVIDER_SCOPE_DENIAL_MESSAGE)) return { action: 'stay', why: 'policy' };
  if (TOOL_FAILURE_TEXT.test(message)) return { action: 'stay', why: 'local' };
  if (isContextOverflowErrorData(signals) || isOversizedHistoryErrorData(signals)) return { action: 'stay', why: 'context' };
  const codexStay = signals.codexErrorInfo ? STAY_CODEX_ERRORS.get(signals.codexErrorInfo) : undefined;
  if (codexStay && !(modelUnavailable && codexStay === 'invalid-request')) return { action: 'stay', why: codexStay };
  if (signals.sdkError === 'content_filter' || isProviderSafetyRefusalError(message, reason)) {
    return { action: 'stay', why: 'policy' };
  }

  if (reason === 'account_access_denied' || signals.sdkError === 'account_on_hold') return switchTo('auth', null);
  if (isGatewayBudgetRejection(signals)) return { action: 'stay', why: 'budget-exhausted' };
  if (isProviderSpendLimitError(signals)) return switchTo('usage-limit', null);
  if (reason === 'acp-auth-required' || isAcpSourceUnavailableError(message, reason)) return switchTo('auth', null);
  if (classifyTurnOverload(signals)) return switchTo('overload', null);
  if (classifyTurnUsageLimit(signals)) return switchTo('usage-limit', null);
  if (
    signals.sdkError === 'authentication_failed'
    || signals.codexErrorInfo === 'unauthorized'
    || signals.errorStatus === 401
    || AUTH_TEXT.test(message)
    || (signals.errorStatus === undefined && (signals.sdkError === 'invalid_authentication_error'
      || INVALID_AUTHENTICATION_TYPE.test(message)))
    || (!signals.sdkError && !PROVIDER_ERROR_TYPE.test(message) && AUTH_FALLBACK_TEXT.test(message))
  ) {
    return switchTo('auth', null);
  }

  if (modelUnavailable) return switchTo('unavailable', null);

  if (
    signals.sdkError === 'invalid_request'
    || signals.errorStatus === 400
    || signals.errorStatus === 413
    || signals.errorStatus === 422
  ) {
    return { action: 'stay', why: 'invalid-request' };
  }

  if (code && CONNECTION_LOST_CODES.has(code)) return switchTo('unavailable', 'lost');
  if (code && MEMBER_UNAVAILABLE_CODES.has(code)) return switchTo('unavailable', null);
  if (reason === 'remote_agent_restarted') return switchTo('unavailable', 'lost');
  if (reason === REMOTE_AGENT_LOST_REASON) return switchTo('unavailable', 'lost');
  if ((code && CONNECTION_CHECK_CODES.has(code)) || reason === REMOTE_AGENT_CLOSED_REASON) return switchTo('unavailable', 'check');

  return switchTo('failed', null);
}

export function providerGroupSwitchCause(
  signals: InterruptedTurnErrorSignals | null | undefined,
  phase: ProviderGroupFailurePhase,
): ProviderGroupFailureCause | null {
  const decision = decideProviderGroupFailure(signals, phase);
  return decision.action === 'switch' ? decision.cause : null;
}

export function mixedPoolRecoveryDisposition(
  signals: InterruptedTurnErrorSignals,
  delivered: boolean | undefined,
  workerPoolTurn = false,
): 'retry' | 'continue' | null {
  const cause = providerGroupSwitchCause(signals, 'run');
  const explicitAccountRejection = signals.reason === REQUEST_BUDGET_EXCEEDED_REASON
    || signals.errorStatus === 401 || signals.errorStatus === 402 || signals.errorStatus === 429
    || signals.sdkError === 'billing_error' || signals.sdkError === 'rate_limit'
    || signals.codexErrorInfo === 'usageLimitExceeded'
    || readProviderBillingCode(undefined, signals.message ?? '') !== undefined;
  if (!cause || delivered === undefined || (cause !== 'overload' && !explicitAccountRejection)) return null;
  if (!delivered) return 'retry';
  return workerPoolTurn && (cause === 'usage-limit' || cause === 'overload') ? 'continue' : null;
}

export function describeProviderGroupFailure(
  signals: InterruptedTurnErrorSignals | null | undefined,
  decision: ProviderGroupFailureDecision,
): Record<string, unknown> {
  const code = signals?.reason !== ACP_ACTION_REQUIRED_REASON && signals?.reason !== ACP_POLICY_REFUSAL_REASON && typeof signals?.message === 'string'
    ? errorCodeOf(signals.message) : null;
  return {
    action: decision.action,
    ...(decision.action === 'switch'
      ? { cause: decision.cause, ...(decision.connection ? { connection: decision.connection } : {}), cool: decision.cool }
      : { why: decision.why }),
    ...(code ? { code } : {}),
    ...(signals?.reason ? { reason: signals.reason } : {}),
    ...(signals?.sdkError ? { sdkError: signals.sdkError } : {}),
    ...(signals?.errorStatus !== undefined ? { errorStatus: signals.errorStatus } : {}),
    ...(signals?.codexErrorInfo ? { codexErrorInfo: signals.codexErrorInfo } : {}),
  };
}
