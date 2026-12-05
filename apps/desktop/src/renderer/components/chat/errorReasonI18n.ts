import type { TFunction } from 'i18next';
import { CONTEXT_OVERFLOW_REASON, PROVIDER_CONTEXT_LENGTH_EXCEEDED_REASON, isContextOverflowErrorMessage, isContextOverflowReason } from '@cindy/maker-shared/context-overflow-error';
import type { ReconnectHandoff } from '../../../shared/agentInputQueue';
import {
  ACP_ENTERPRISE_MODEL_RELAY_REVOKED_REASON,
  GATEWAY_PROXY_TOKEN_INVALID_REASON,
  isAcpAccountLicenseRequiredError,
  isAcpPluginUpdateInterruption,
  isAcpAccountVerificationRequiredError,
  isProviderSafetyRefusalError,
  isRemoteCompactEncryptedContentError,
  PROVIDER_SAFETY_REFUSAL_REASON,
  REMOTE_COMPACT_ENCRYPTED_CONTENT_REASON,
} from '@cindy/maker-shared/error-redaction';
import {
  CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON,
  CLAUDE_SUBSCRIPTION_OPUS_PLAN_MISMATCH_REASON,
} from '../../../shared/claudeGatewayError';
import { UPSTREAM_OVERLOAD_REASON } from '@/utils/overloadError';
import { UPSTREAM_STREAM_INTERRUPTED_REASON } from '@/utils/streamInterruptError';

/**
 * Stable maker-core error reason -> renderer i18n key.
 *
 * Both the live ErrorBanner and persisted ErrorMessageCard consume this
 * side-effect-free map so the same terminal reason cannot drift between the
 * active and historical views.
 */
export const ERROR_REASON_I18N_KEYS: Record<string, string> = {
  user_model_access_denied: 'chat.errorBanner.modelAccessDenied',
  'malformed-tool-markup': 'logic.errors.malformedToolMarkup',
  'empty-response': 'logic.errors.emptyResponse',
  'turn-failed': 'logic.errors.turnFailed',
  'silent-stop-exhausted': 'logic.errors.silentStopExhausted',
  'unexecuted-tool-markup': 'logic.errors.unexecutedToolMarkup',
  'yield-continuation-incomplete': 'logic.errors.executionResultUnavailable',
  'output-limit': 'logic.errors.outputLimit',
  tool_use_loop_detected: 'logic.errors.toolUseLoopDetected',
  'permission-tighten-interrupt-failed': 'logic.errors.permissionTightenInterruptFailed',
  'runtime-selection-cancelled': 'newChat.chatInput.switchFailed',
  'codex-auto-review-unavailable': 'logic.errors.codexAutoReviewUnavailable',
  'host-shell-command-blocked': 'logic.errors.hostShellCommandBlocked',
  upstream_response_idle_timeout: 'logic.errors.upstreamResponseIdleTimeout',
  bridge_upstream_response_idle_timeout: 'logic.errors.upstreamResponseIdleTimeout',
  codex_reconnect_stalled: 'logic.errors.codexReconnectStalled',
  codex_history_oversized: 'logic.errors.codexHistoryOversized',
  // Persisted error rows and the live reason both lack a reliable retirement
  // cause, so use copy that does not claim a location or authentication cause.
  'app-server-force-retired': 'chat.errorBanner.codexAppServerRetired',
  // The bridge can close for reasons unrelated to the provider; avoid attributing a cause.
  bridge_stream_closed: 'chat.errorBanner.replyFailed',
  // 压缩风暴分两条:有切模型证据的才点名切模型。共用一条会让没切过模型(或已切回)
  // 的用户看到「请切回原模型」这种无从执行的指令 —— 这里的文案会覆盖 maker-core
  // 合成的 message,所以 reason 选错等于用户唯一看到的那句话就是错的。
  codex_compaction_not_converging: 'logic.errors.codexCompactionNotConverging',
  codex_compaction_not_converging_model_switch:
    'logic.errors.codexCompactionNotConvergingModelSwitch',
  // 这两个终态码说的都是「这一轮没拿到完成确认」，不是模型报错:
  // - session_event_loop_crashed:事件循环意外结束。共用 turnFailed 会把未知原因
  //   说成「模型未返回错误详情」,并默认劝重试 —— 断流与归档都不是模型能重试的问题。
  // - session_closed_mid_turn:会话在轮次中途被关闭(归档、切换、退出等)。
  //   此前没有任何映射,界面直接露出 maker-core 的英文原文。
  // 文案只讲发生了什么,不猜原因、不默认劝重试;原始报错仍由错误详情保留。
  session_event_loop_crashed: 'logic.errors.sessionInterrupted',
  session_closed_mid_turn: 'logic.errors.sessionClosedMidTurn',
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
  [ACP_ENTERPRISE_MODEL_RELAY_REVOKED_REASON]: 'chat.errorBanner.enterpriseModelRelayRevoked',
  [UPSTREAM_STREAM_INTERRUPTED_REASON]: 'chat.errorBanner.streamInterruptedNoRetry',
  [CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON]: 'chat.errorBanner.claudeGatewayOpusPlanMismatch',
  [CLAUDE_SUBSCRIPTION_OPUS_PLAN_MISMATCH_REASON]:
    'chat.errorBanner.claudeSubscriptionOpusPlanMismatch',
  [GATEWAY_PROXY_TOKEN_INVALID_REASON]: 'chat.errorBanner.gatewayProxyTokenInvalidNoRetry',
  [PROVIDER_SAFETY_REFUSAL_REASON]: 'chat.errorBanner.providerSafetyRefusal',
};

export function localizeReconnectStall(t: TFunction, handoff?: ReconnectHandoff): string {
  const summary = t('logic.errors.codexReconnectStalled');
  if (handoff === 'disabled') return `${summary} ${t('logic.errors.reconnectAutoResumeDisabled')}`;
  if (handoff === 'exhausted') return `${summary} ${t('logic.errors.reconnectAutoResumeExhausted')}`;
  return summary;
}

/** Also correct persisted failures from hosts that used the old overflow reason or lacked the safety reason. */
export function errorReasonI18nKey(reason: string | null | undefined, message: string): string | undefined {
  if (isAcpPluginUpdateInterruption(message, reason)) return 'chat.errorBanner.acpPluginUpdateInterrupted';
  if (message.startsWith('provider-rejected-before-dispatch: [ACP_IMAGE_PROMPT_TOO_LARGE] ')) {
    return 'chat.errorBanner.acpImagePromptTooLarge';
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
  if ((!reason || isContextOverflowReason(reason)) && isRemoteCompactEncryptedContentError(message, reason)) {
    return 'chat.errorBanner.remoteCompactEncryptedContent';
  }
  if (isProviderSafetyRefusalError(message, reason)) {
    return 'chat.errorBanner.providerSafetyRefusal';
  }
  if (isAcpAccountVerificationRequiredError(message, reason)) {
    return 'chat.subscriptionAccountError.verificationRequired';
  }
  if (isAcpAccountLicenseRequiredError(message, reason)) {
    return 'chat.subscriptionAccountError.licenseRequired';
  }
  if (!reason && isContextOverflowErrorMessage(message)) return 'chat.errorBanner.contextOverflow';
  return reason ? ERROR_REASON_I18N_KEYS[reason] : undefined;
}
