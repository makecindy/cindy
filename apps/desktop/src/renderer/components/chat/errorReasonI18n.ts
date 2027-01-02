import { shouldExplainUnreadableAcpMedia } from '@cindy/maker-shared/message-presentation';
import { IM_SESSION_SOURCES } from '@cindy/maker-shared/session-list';
import { WORKTREE_RESERVATION_CONFLICT_REASON } from '@cindy/maker-shared/worktree-paths';
import { isAcpInlineMediaLimit } from '../../../shared/inputError';
import type { TFunction } from 'i18next';
import {
  CODEX_LOCAL_REQUEST_BODY_LIMIT_REASON,
  CONTEXT_OVERFLOW_REASON,
  codexLocalRequestBodyLimit,
  PI_CONTEXT_WINDOW_ESTIMATE_MESSAGE,
  PROVIDER_CONTEXT_LENGTH_EXCEEDED_REASON,
  isContextOverflowErrorMessage,
  isContextOverflowReason,
} from '@cindy/maker-shared/context-overflow-error';
import { providerErrorExplanation } from '@/utils/streamInterruptError';
import { isInputItemLimitError } from '@/utils/upstreamStatusError';
import type { ReconnectHandoff } from '../../../shared/agentInputQueue';
import {
  CLAUDE_REFUSAL_FALLBACK_UNAVAILABLE_MESSAGE,
  CLAUDE_SESSION_LOGIN_MISMATCH_REASON,
  UPSTREAM_SERVER_ERROR_REASON,
  ACP_BYOK_MODEL_RELAY_REVOKED_REASON,
  ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON,
  GATEWAY_PROXY_TOKEN_INVALID_REASON,
  isAcpAccountLicenseRequiredError,
  isAcpSourceUnavailableError,
  isAcpSpeedUnavailableError,
  isAcpPluginUpdateInterruption,
  isAcpTransientExecutorStepErrorMessage,
  isAcpAccountVerificationRequiredError,
  isClaudeSessionOwnerRefusedError,
  isProviderSafetyRefusalError,
  isRemoteCompactEncryptedContentError,
  PROVIDER_SAFETY_REFUSAL_REASON,
  REMOTE_COMPACT_ENCRYPTED_CONTENT_REASON,
  TURN_OUTCOME_UNKNOWN_REASON,
} from '@cindy/maker-shared/error-redaction';
import {
  CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON,
  CLAUDE_SUBSCRIPTION_OPUS_PLAN_MISMATCH_REASON,
} from '../../../shared/claudeGatewayError';
import { isProviderClientAdmissionRejectedText } from '../../../shared/providerErrors';
import { UPSTREAM_OVERLOAD_REASON } from '@/utils/overloadError';
import { UPSTREAM_STREAM_INTERRUPTED_REASON } from '@/utils/streamInterruptError';

export const ERROR_REASON_I18N_KEYS: Record<string, string> = {
  [CLAUDE_SESSION_LOGIN_MISMATCH_REASON]: 'chat.errorBanner.claudeSessionLoginMismatch',
  request_budget_exceeded: 'chat.errorBanner.requestBudgetExceeded',
  user_model_access_denied: 'chat.errorBanner.modelAccessDenied',
  'malformed-tool-markup': 'logic.errors.malformedToolMarkup',
  'empty-response': 'logic.errors.emptyResponse',
  'turn-failed': 'logic.errors.turnFailed',
  'silent-stop-exhausted': 'logic.errors.silentStopExhausted',
  'unexecuted-tool-markup': 'logic.errors.unexecutedToolMarkup',
  'yield-continuation-incomplete': 'logic.errors.executionResultUnavailable',
  'pi-tool-result-unknown': 'logic.errors.piToolResultUnknown',
  'output-limit': 'logic.errors.outputLimit',
  tool_use_loop_detected: 'logic.errors.toolUseLoopDetected',
  'permission-tighten-interrupt-failed': 'logic.errors.permissionTightenInterruptFailed',
  'runtime-selection-cancelled': 'newChat.chatInput.switchFailed',
  'codex-auto-review-unavailable': 'logic.errors.codexAutoReviewUnavailable',
  [WORKTREE_RESERVATION_CONFLICT_REASON]: 'logic.errors.worktreeReservationConflict',
  'host-shell-command-blocked': 'logic.errors.hostShellCommandBlocked',
  upstream_response_idle_timeout: 'logic.errors.upstreamResponseIdleTimeout',
  bridge_upstream_response_idle_timeout: 'logic.errors.upstreamResponseIdleTimeout',
  codex_reconnect_stalled: 'logic.errors.codexReconnectStalled',
  codex_history_oversized: 'logic.errors.codexHistoryOversized',
  'app-server-force-retired': 'chat.errorBanner.codexAppServerRetired',
  bridge_stream_closed: 'chat.errorBanner.replyFailed',
  codex_compaction_not_converging: 'logic.errors.codexCompactionNotConverging',
  codex_compaction_not_converging_model_switch:
    'logic.errors.codexCompactionNotConvergingModelSwitch',
  session_event_loop_crashed: 'logic.errors.sessionInterrupted',
  session_closed_mid_turn: 'logic.errors.sessionClosedMidTurn',
  orca_worker_archived_mid_turn: 'logic.errors.orcaWorkerArchivedMidTurn',
  turn_no_event_timeout: 'logic.errors.turnNoEventTimeout',
  bridge_turn_no_event_timeout: 'logic.errors.turnNoEventTimeout',
  [REMOTE_COMPACT_ENCRYPTED_CONTENT_REASON]: 'chat.errorBanner.remoteCompactEncryptedContent',
  [CONTEXT_OVERFLOW_REASON]: 'chat.errorBanner.contextOverflow',
  [PROVIDER_CONTEXT_LENGTH_EXCEEDED_REASON]: 'chat.errorBanner.contextOverflow',
  [UPSTREAM_OVERLOAD_REASON]: 'chat.errorBanner.overloadBusyNoRetry',
  'UPSTREAM_OVERLOADED': 'chat.errorBanner.overloadBusyNoRetry',
  'acp-usage-limit': 'chat.errorBanner.usageLimitReached',
  'acp-overloaded': 'chat.errorBanner.overloadBusyNoRetry',
  'acp-auth-required': 'chat.subscriptionAccountError.loginRequired',
  [ACP_BYOK_MODEL_RELAY_REVOKED_REASON]: 'chat.errorBanner.byokModelRelayRevoked',
  [ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON]: 'chat.errorBanner.byokPluginBindingRemoved',
  [UPSTREAM_SERVER_ERROR_REASON]: 'chat.errorBanner.upstreamServerError',
  [UPSTREAM_STREAM_INTERRUPTED_REASON]: 'chat.errorBanner.streamInterruptedNoRetry',
  [CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON]: 'chat.errorBanner.claudeGatewayOpusPlanMismatch',
  [CLAUDE_SUBSCRIPTION_OPUS_PLAN_MISMATCH_REASON]:
    'chat.errorBanner.claudeSubscriptionOpusPlanMismatch',
  [GATEWAY_PROXY_TOKEN_INVALID_REASON]: 'chat.errorBanner.gatewayProxyTokenInvalidNoRetry',
  [PROVIDER_SAFETY_REFUSAL_REASON]: 'chat.errorBanner.providerSafetyRefusal',
  [TURN_OUTCOME_UNKNOWN_REASON]: 'chat.errorBanner.turnOutcomeUnknown',
};

export function localizeSafetyRefusal(t: TFunction, message: string, provider?: string | null): string {
  if (message === CLAUDE_REFUSAL_FALLBACK_UNAVAILABLE_MESSAGE) return t('chat.errorBanner.claudeRefusalFallbackUnavailable');
  return provider
    ? t('chat.errorBanner.providerSafetyRefusalWithProvider', { provider })
    : t('chat.errorBanner.providerSafetyRefusal');
}

export function localizeReconnectStall(t: TFunction, handoff?: ReconnectHandoff): string {
  const summary = t('logic.errors.codexReconnectStalled');
  if (handoff === 'disabled') return `${summary} ${t('logic.errors.reconnectAutoResumeDisabled')}`;
  if (handoff === 'exhausted') return `${summary} ${t('logic.errors.reconnectAutoResumeExhausted')}`;
  return summary;
}

export function isInputLimitGuidance(key: string | undefined): boolean {
  return key === 'chat.errorBanner.contextOverflow'
    || key === 'chat.errorBanner.piContextWindowEstimate'
    || key === 'chat.errorBanner.inputItemLimit';
}

export function localizeCodexLocalRequestBodyLimit(t: TFunction, reason: string | null | undefined, message: string): string | undefined {
  if (reason !== CODEX_LOCAL_REQUEST_BODY_LIMIT_REASON) return;
  const limit = codexLocalRequestBodyLimit(message);
  return limit ? t('chat.errorBanner.codexLocalRequestBodyLimit', limit) : undefined;
}

export function requiresDifferentModel(key: string | undefined): boolean {
  return key === 'chat.errorBanner.turnPolicyUnsupported' || key === 'chat.errorBanner.modelToolsUnsupported';
}

function isModelToolsUnsupported(message: string): boolean {
  if (!/^\s*(?:API Error:\s*)?400(?:\s*:\s*|\s+)\{/i.test(message)) return false;
  const explanation = providerErrorExplanation(message);
  return !!explanation && /^(?:model\s+)?\S+ does not support tools[.!]?$/i.test(explanation);
}

export function errorReasonI18nKey(
  reason: string | null | undefined,
  message: string,
  sessionSource?: string | null,
): string | undefined {
  if (reason?.startsWith('TURN_PERMISSION_POLICY_UNSUPPORTED:agent:')) return 'chat.errorBanner.turnPolicyUnsupported';
  if (message === 'LAZY_CREATE_FAILED: pi not authenticated: cindy_gateway_key_unavailable'
    || message === 'REHYDRATE_FAILED: pi not authenticated: cindy_gateway_key_unavailable') {
    return 'newChat.sourceDisconnected.description';
  }
  if (isAcpPluginUpdateInterruption(message, reason)) return 'chat.errorBanner.acpPluginUpdateInterrupted';
  if (isAcpSpeedUnavailableError(message)) return 'chat.errorBanner.acpSpeedUnavailable';
  if (isAcpInlineMediaLimit(message, reason)) return 'chat.errorBanner.acpInlineMediaLimit';
  if (shouldExplainUnreadableAcpMedia(message, reason)) {
    return sessionSource && IM_SESSION_SOURCES.has(sessionSource)
      ? 'chat.errorBanner.acpUnreadableMediaNewTask'
      : 'chat.errorBanner.acpUnreadableMedia';
  }
  if (isAcpTransientExecutorStepErrorMessage(message, reason)) return 'chat.errorBanner.acpExecutorStepInterrupted';
  if (message.startsWith('provider-rejected-before-dispatch: [ACP_IMAGE_PROMPT_TOO_LARGE] ')) {
    return 'chat.errorBanner.acpImagePromptTooLarge';
  }
  if (message.startsWith('provider-rejected-before-dispatch: [PI_RETRY_CONTEXT_COMPACTION_NOOP] ')) {
    return 'chat.errorBanner.piRetryContextCompactionNoop';
  }
  if (message.startsWith('provider-rejected-before-dispatch: [PI_RETRY_CONTEXT_UNAVAILABLE] ')) {
    return 'chat.errorBanner.piRetryContextUnavailable';
  }
  if (message.startsWith('provider-rejected-before-dispatch: [PI_RETRY_HISTORY_FRAME_TOO_LARGE] ')) {
    return 'chat.errorBanner.piRetryHistoryTooLarge';
  }
  if (message.startsWith('provider-rejected-before-dispatch: [PI_RETRY_HISTORY_UNAVAILABLE] ')) {
    return 'chat.errorBanner.piRetryHistoryUnavailable';
  }
  if (message.startsWith('provider-rejected-before-dispatch: [SHARED_TURN_BUSY] ')) {
    return 'chat.errorBanner.sharedTurnBusy';
  }
  if (message.startsWith('provider-rejected-before-dispatch: [SHARED_TURN_STOPPED] ')) {
    return 'chat.errorBanner.sharedTurnStopped';
  }
  if (message.startsWith('provider-rejected-before-dispatch: Provider rejected the Session send before dispatch: ')) {
    return 'chat.errorBanner.messageNotSent';
  }
  if (reason === CONTEXT_OVERFLOW_REASON && message === PI_CONTEXT_WINDOW_ESTIMATE_MESSAGE) {
    return 'chat.errorBanner.piContextWindowEstimate';
  }
  if ((!reason || isContextOverflowReason(reason)) && isRemoteCompactEncryptedContentError(message, reason)) {
    return 'chat.errorBanner.remoteCompactEncryptedContent';
  }
  if (isProviderSafetyRefusalError(message, reason)) {
    return 'chat.errorBanner.providerSafetyRefusal';
  }
  if (isProviderClientAdmissionRejectedText(message)) {
    return 'chat.errorBanner.providerClientAdmissionRejected';
  }
  if (isClaudeSessionOwnerRefusedError(message, reason)) {
    return 'chat.errorBanner.claudeSessionLoginMismatch';
  }
  if (isAcpAccountVerificationRequiredError(message, reason)) {
    return 'chat.subscriptionAccountError.verificationRequired';
  }
  if (isAcpAccountLicenseRequiredError(message, reason)) {
    return 'chat.subscriptionAccountError.licenseRequired';
  }
  if (isAcpSourceUnavailableError(message, reason)) {
    return 'chat.subscriptionAccountError.sourceUnavailable';
  }
  if ((!reason || reason === 'invalid_request' || reason === 'invalid-request') && isInputItemLimitError(message)) {
    return 'chat.errorBanner.inputItemLimit';
  }
  if (!reason && isContextOverflowErrorMessage(message)) return 'chat.errorBanner.contextOverflow';
  if ((!reason || reason === 'turn-failed' || reason === 'invalid_request' || reason === 'invalid-request')
    && isModelToolsUnsupported(message)) return 'chat.errorBanner.modelToolsUnsupported';
  return reason ? ERROR_REASON_I18N_KEYS[reason] : undefined;
}
