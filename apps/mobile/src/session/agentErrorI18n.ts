import { appNotRunningI18nKey } from '@/device-link/appNotRunningCopy';
import { localizeSubscriptionSelectionError } from '@cindy/maker-shared/subscription-selection';
import { remoteRunInterruptionKey } from '@cindy/maker-shared/synthetic-trigger';
import { shouldExplainUnreadableAcpMedia } from '@cindy/maker-shared/message-presentation';
import { WORKTREE_RESERVATION_CONFLICT_REASON } from '@cindy/maker-shared/worktree-paths';
import { parseOutputLimitDetails, isReasoningDominatedOutputLimit } from '@cindy/maker-shared';
import {
  CONTEXT_OVERFLOW_REASON,
  PI_CONTEXT_WINDOW_ESTIMATE_MESSAGE,
  isContextOverflowErrorMessage,
  isContextOverflowReason,
} from '@cindy/maker-shared/context-overflow-error';
import {
  ACP_ACTION_REQUIRED_REASON,
  ACP_POLICY_REFUSAL_REASON,
  formatAcpActionRequiredMessage,
  readAcpActionRequiredDetails,
  CLAUDE_REFUSAL_FALLBACK_UNAVAILABLE_MESSAGE,
  CLAUDE_SESSION_LOGIN_MISMATCH_REASON,
  UPSTREAM_SERVER_ERROR_REASON,
  TURN_OUTCOME_UNKNOWN_REASON,
  isAcpAccountLicenseRequiredError,
  isAcpSourceUnavailableError,
  isAcpPluginUpdateInterruption,
  isAcpTransientExecutorStepErrorMessage,
  isAcpAccountVerificationRequiredError,
  isAccountUsageLimitReachedText,
  isProviderSafetyRefusalError,
  isTlsCertificateError,
  parseGeminiInputRateLimit,
  isRemoteAgentResumeRejectedError,
  isResponsesLiteParallelToolCallsError,
  localizeUnavailableModelGroup,
  parseAgentErrorCode,
  isRemoteCompactEncryptedContentError,
} from '@cindy/maker-shared/error-redaction';
import { requiresAgentErrorConfigurationChange as requiresConfigurationChange } from '@cindy/maker-shared/error-redaction';
import { isCodexModelAccessDeniedMessage } from '@cindy/maker-shared/model-access-error';
import { i18n } from '@/i18n';
import { attachmentTransferErrorI18nKey } from '@/device-link/attachmentTransferError';
import { describeAgentAuthError, isCodexSharedAuthLinkUnavailableError } from '@/device-link/remoteStatus';
import {
  isMobileNetworkError,
  isMobileOverloadError,
  isMobileStreamInterruptedError,
  mobileProviderLimitFromMessage,
  mobileRequestBudgetGuidance,
  parseMobileUpstreamStatus,
  resolveMobileExternalProviderName,
} from './chatErrorExplain';

function unavailableModelGroupGuidance(message: string): string | null {
  return localizeUnavailableModelGroup(message, (key, options) => i18n.t(`models.${key}`, options));
}

function companionModelRequiredGuidance(message: string): string | null {
  const refusal = '[PRECONDITION_FAILED] 请先选择已开启的伙伴模型';
  const text = message.trim();
  return text === refusal || text === `[IPC_ERROR] ${refusal}`
    ? i18n.t('session.tail.companionModelRequired')
    : null;
}

function isRequestContextOverflow(message: string, reason: unknown): boolean {
  return (isContextOverflowReason(reason) || (!reason && isContextOverflowErrorMessage(message)))
    && !isRemoteCompactEncryptedContentError(message, reason);
}

function localizeContextOverflow(message: string, reason: unknown): string {
  if (reason === CONTEXT_OVERFLOW_REASON && message.startsWith(PI_CONTEXT_WINDOW_ESTIMATE_MESSAGE)) {
    const details = message.slice(PI_CONTEXT_WINDOW_ESTIMATE_MESSAGE.length);
    if (details === '' || /^ Estimated input: \d+ tokens\. Available input: \d+ tokens \(\d+ window, \d+ reserved for output\)\.$/.test(details)) {
      return i18n.t('session.tail.piContextWindowEstimate');
    }
  }
  return i18n.t('session.tail.contextOverflow');
}

export function isTransientRetryableAgentError(message: string, reason?: unknown): boolean {
  if (reason === ACP_ACTION_REQUIRED_REASON || reason === ACP_POLICY_REFUSAL_REASON) return false;
  const reasonStr = typeof reason === 'string' ? reason : undefined;
  if (isProviderSafetyRefusalError(message, reasonStr)) return false;
  if (parseGeminiInputRateLimit(message) !== null) return false;
  if (localizeSubscriptionSelectionError(message, i18n.t, i18n.resolvedLanguage ?? i18n.language)) return false;
  return reasonStr === UPSTREAM_SERVER_ERROR_REASON || reasonStr === 'UPSTREAM_OVERLOADED' || reasonStr === 'acp-overloaded'
    || isAcpTransientExecutorStepErrorMessage(message, reasonStr)
    || isTlsCertificateError(message, reasonStr)
    || isMobileStreamInterruptedError(message, reasonStr)
    || isMobileOverloadError(message, reasonStr)
    || parseMobileUpstreamStatus(message) !== null
    || (!parseAgentErrorCode(message) && isMobileNetworkError(message));
}

export function requiresAgentErrorConfigurationChange(message: string): boolean {
  return message.includes('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED]')
    || message.includes('[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED]')
    || message.includes('[REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED]')
    || requiresConfigurationChange(message);
}

export function hasInputAttachments(value: unknown): boolean {
  const input = value as { images?: unknown; files?: unknown } | null | undefined;
  return [input?.images, input?.files].some((items) => Array.isArray(items) && items.length > 0);
}

export function localizeTurnOutcomeUnknown(reason: unknown, hasAttachments = false): string | null {
  if (reason !== TURN_OUTCOME_UNKNOWN_REASON) return null;
  return i18n.t(hasAttachments ? 'session.tail.turnOutcomeUnknownWithAttachments' : 'session.tail.turnOutcomeUnknown');
}

export function describeNonRetryableAgentError(text: string, reason?: unknown): string | null {
  const unknownOutcome = localizeTurnOutcomeUnknown(reason);
  if (unknownOutcome) return unknownOutcome;
  if (reason === ACP_ACTION_REQUIRED_REASON || reason === ACP_POLICY_REFUSAL_REASON) return null;
  const companionGuidance = companionModelRequiredGuidance(text);
  if (companionGuidance) return companionGuidance;
  if (text.includes('[REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED]')) return i18n.t('session.remoteError.REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED');
  if (text.includes('[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED]')) return i18n.t('session.remoteError.REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED');
  if (text.includes('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED]')) return i18n.t('session.remoteError.REMOTE_AGENT_MEMBER_BUDGET_PAUSED');
  if (isCodexSharedAuthLinkUnavailableError(text)) return null;
  const authGuidance = describeAgentAuthError(text);
  if (authGuidance) return authGuidance;
  if (/thread not found/i.test(text)) return i18n.t('session.tail.codexThreadLost');
  if (isRemoteCompactEncryptedContentError(text, reason)) return null;
  if (isRequestContextOverflow(text, reason)) return localizeContextOverflow(text, reason);
  if (/invalid_encrypted_content/i.test(text)) return i18n.t('session.tail.encryptedContentInvalid');
  return null;
}

export type MobileToolLoopErrorKind = 'consecutive' | 'pingpong' | 'rotation' | 'contract';

export interface MobileToolLoopErrorDetails {
  kind: MobileToolLoopErrorKind;
  count: number;
}

const TOOL_LOOP_I18N_KEYS: Record<MobileToolLoopErrorKind, string> = {
  consecutive: 'session.tail.toolUseLoopDetectedConsecutiveWithCount',
  pingpong: 'session.tail.toolUseLoopDetectedPingPongWithCount',
  rotation: 'session.tail.toolUseLoopDetectedRotationWithCount',
  contract: 'session.tail.toolUseLoopDetectedWithCount',
};

export function parseMobileToolLoopErrorDetails(value: unknown): MobileToolLoopErrorDetails | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as { kind?: unknown; count?: unknown };
  if (
    raw.kind !== 'consecutive' &&
    raw.kind !== 'pingpong' &&
    raw.kind !== 'rotation' &&
    raw.kind !== 'contract'
  ) {
    return null;
  }
  if (
    typeof raw.count !== 'number' ||
    !Number.isSafeInteger(raw.count) ||
    raw.count < 1 ||
    raw.count > 100_000
  ) {
    return null;
  }
  return { kind: raw.kind, count: raw.count };
}

export function thirdPartyLimitKind(message: string, reason?: unknown): 'gemini-suggested' | 'limit' | null {
  const match = /^(?:ACP [^\n:]+ failed \(-?\d+\): )?third[- ]party quota (?:reached|exhausted)\b(\. (?:please )?switch to gemini models\b)?/i.exec(message.trim());
  if (!match || (reason !== 'acp-usage-limit' && !isAccountUsageLimitReachedText(message))) return null;
  return match[1] ? 'gemini-suggested' : 'limit';
}

export function localizeAgentError(
  reason: unknown,
  toolLoop: MobileToolLoopErrorDetails | null,
  message = '',
  outputLimit?: unknown,
  reconnectHandoff?: unknown,
  providerCtx?: {
    providerId?: string | null;
    providerName?: string | null;
    retry?: boolean;
    actionRequired?: unknown;
    pluginEngineName?: string;
    queuedModelUnavailable?: boolean;
    networkRecoveryWait?: { reason?: 'network' | 'remote-device' } | null;
  },
): string | null {
  const unknownOutcome = localizeTurnOutcomeUnknown(reason);
  if (unknownOutcome) return unknownOutcome;
  if (reason === ACP_POLICY_REFUSAL_REASON) {
    return message.trim() || i18n.t('session.tail.acpPolicyRefusal');
  }
  if (reason === ACP_ACTION_REQUIRED_REASON) {
    return formatAcpActionRequiredMessage(
      message,
      readAcpActionRequiredDetails(providerCtx?.actionRequired),
      i18n.resolvedLanguage ?? i18n.language,
      providerCtx?.pluginEngineName ?? i18n.t('models.pluginEngines.genericName'),
    );
  }
  const companionGuidance = companionModelRequiredGuidance(message);
  if (companionGuidance) return companionGuidance;
  if (message.includes('[REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED]')) return i18n.t('session.remoteError.REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED');
  if (reason === CLAUDE_SESSION_LOGIN_MISMATCH_REASON) return i18n.t('session.tail.claudeSessionLoginMismatch');
  const remoteRunKey = remoteRunInterruptionKey(reason, message, providerCtx?.networkRecoveryWait);
  if (remoteRunKey) return i18n.t(`session.tail.${remoteRunKey}`);
  const budgetGuidance = mobileRequestBudgetGuidance(reason, i18n.t);
  if (budgetGuidance) return budgetGuidance;
  const provider = resolveMobileExternalProviderName(providerCtx ?? {});
  const retry = providerCtx?.retry === true;
  const reasonStr = typeof reason === 'string' ? reason : undefined;
  if (isAcpPluginUpdateInterruption(message, reasonStr)) return i18n.t('session.tail.acpPluginUpdateInterrupted');
  if (shouldExplainUnreadableAcpMedia(message, reasonStr)) return i18n.t('session.tail.acpUnreadableMedia');
  if (isAcpTransientExecutorStepErrorMessage(message, reasonStr)) return i18n.t('session.tail.acpExecutorStepInterrupted');
  if (isProviderSafetyRefusalError(message, reasonStr)) {
    if (message === CLAUDE_REFUSAL_FALLBACK_UNAVAILABLE_MESSAGE) return i18n.t('session.tail.claudeRefusalFallbackUnavailable');
    return provider
      ? i18n.t('session.tail.providerSafetyRefusalWithProvider', { provider })
      : i18n.t('session.tail.providerSafetyRefusal');
  }
  if (isCodexSharedAuthLinkUnavailableError(message)) {
    return describeAgentAuthError(message);
  }
  if (parseGeminiInputRateLimit(message) !== null) return i18n.t(reason === 'gemini-input-retry-exhausted'
    ? 'chat.geminiRateLimit.exhausted' : 'chat.geminiRateLimit.title');
  const routeGuidance = unavailableModelGroupGuidance(message);
  if (routeGuidance) return routeGuidance;
  const subscriptionGuidance = localizeSubscriptionSelectionError(message, i18n.t, i18n.resolvedLanguage ?? i18n.language);
  if (subscriptionGuidance && !providerCtx?.queuedModelUnavailable) return subscriptionGuidance;
  if (isRemoteCompactEncryptedContentError(message, reason)) return i18n.t('session.tail.remoteCompactEncryptedContent');
  if (isRequestContextOverflow(message, reason)) return localizeContextOverflow(message, reason);
  if (reason === 'user_model_access_denied') {
    return provider
      ? i18n.t('session.tail.modelAccessDeniedWithProvider', { provider })
      : i18n.t('session.tail.modelAccessDenied');
  }
  if (thirdPartyLimitKind(message, reason)) {
    return i18n.t('session.tail.thirdPartyUsageLimit');
  }
  if (reason === 'acp-usage-limit') {
    return provider
      ? i18n.t('session.tail.usageLimitReachedWithProvider', { provider })
      : i18n.t('session.tail.usageLimitReached');
  }
  if (isAcpAccountVerificationRequiredError(message, reasonStr)) return i18n.t('chat.subscriptionAccountError.verificationRequired');
  if (isAcpAccountLicenseRequiredError(message, reasonStr)) return i18n.t('chat.subscriptionAccountError.licenseRequired');
  if (isAcpSourceUnavailableError(message, reasonStr)) return i18n.t('chat.subscriptionAccountError.sourceUnavailable');
  if (reason === 'acp-auth-required') return i18n.t('chat.subscriptionAccountError.loginRequired');
  if (reason === 'UPSTREAM_OVERLOADED' || reason === 'acp-overloaded') {
    if (retry) {
      return provider
        ? i18n.t('session.tail.overloadBusyRetryWithProvider', { provider })
        : i18n.t('session.tail.overloadBusyRetry');
    }
    return provider
      ? i18n.t('session.tail.overloadBusyWithProvider', { provider })
      : i18n.t('interaction.contextSheet.goalStatus.capacityLimited');
  }
  if (reason === WORKTREE_RESERVATION_CONFLICT_REASON) return i18n.t('session.tail.worktreeReservationConflict');
  if (reason === 'unexecuted-tool-markup') return i18n.t('session.tail.unexecutedToolMarkup');
  if (reason === 'yield-continuation-incomplete') return i18n.t('session.tail.executionResultUnavailable');
  if ((reason == null || reason === 'codex-unrecoverable-tool-call') && (
    message === 'Model output contains an unrecoverable tool call. Previously delivered tool calls must not be executed again on retry.' ||
    message === 'stream disconnected before completion: Model output contains an unrecoverable tool call. Previously delivered tool calls must not be executed again on retry.'
  )) return i18n.t('session.tail.codexUnrecoverableToolCall');
  if (reason === 'codex_compaction_not_converging') return i18n.t('session.tail.codexCompactionNotConverging');
  if (reason === 'codex_compaction_not_converging_model_switch') {
    return i18n.t('session.tail.codexCompactionNotConvergingModelSwitch');
  }
  if (reason === 'codex_reconnect_stalled') {
    const summary = i18n.t('session.tail.codexReconnectStalled');
    if (reconnectHandoff === 'disabled') return `${summary} ${i18n.t('session.tail.reconnectAutoResumeDisabled')}`;
    if (reconnectHandoff === 'exhausted') return `${summary} ${i18n.t('session.tail.reconnectAutoResumeExhausted')}`;
    return summary;
  }
  if (reason === 'silent-stop-exhausted') return i18n.t('session.tail.silentStopExhausted');
  if (reason === 'output-limit') {
    const details = parseOutputLimitDetails(outputLimit);
    const guidance = i18n.t(details && isReasoningDominatedOutputLimit(details)
      ? 'session.tail.outputLimitReasoning' : 'session.tail.outputLimit');
    if (!details) return guidance;
    const usage = i18n.t(details.reasoningTokens === undefined
      ? 'session.tail.outputLimitOutputUsage' : 'session.tail.outputLimitUsage', { ...details });
    return `${usage} ${guidance}`;
  }
  if (reason === 'tool_use_loop_detected') {
    if (!toolLoop) return i18n.t('session.tail.toolUseLoopDetected');
    return i18n.t(TOOL_LOOP_I18N_KEYS[toolLoop.kind], { count: toolLoop.count });
  }
  if (message.startsWith('provider-rejected-before-dispatch:')) return null;
  if (isTlsCertificateError(message, reason)) return i18n.t('session.tail.certificateError');
  if (reason === UPSTREAM_SERVER_ERROR_REASON) {
    return provider ? i18n.t('session.tail.upstreamServerErrorWithProvider', { provider })
      : i18n.t('session.tail.upstreamServerError');
  }
  if (isMobileStreamInterruptedError(message, reason)) {
    return provider
      ? i18n.t(retry ? 'session.tail.streamInterruptedRetryWithProvider' : 'session.tail.streamInterruptedWithProvider', { provider })
      : i18n.t(retry ? 'session.tail.streamInterruptedRetry' : 'session.tail.streamInterrupted');
  }
  if (isMobileOverloadError(message, reason)) {
    return provider
      ? i18n.t(retry ? 'session.tail.overloadBusyRetryWithProvider' : 'session.tail.overloadBusyWithProvider', { provider })
      : i18n.t(retry ? 'session.tail.overloadBusyRetry' : 'session.tail.overloadBusy');
  }
  const upstreamStatus = parseMobileUpstreamStatus(message);
  if (upstreamStatus) {
    return provider
      ? i18n.t('session.tail.upstreamStatusErrorWithProvider', { provider, status: upstreamStatus })
      : i18n.t('session.tail.upstreamStatusError', { status: upstreamStatus });
  }
  if (!parseAgentErrorCode(message) && isMobileNetworkError(message)) {
    return i18n.t(retry ? 'session.tail.networkUnreachableRetry' : 'session.tail.networkUnreachable');
  }
  if (isAccountUsageLimitReachedText(message) && provider) {
    return i18n.t('session.tail.usageLimitReachedWithProvider', { provider });
  }
  if (!isAccountUsageLimitReachedText(message) && providerCtx?.providerId?.trim() !== 'xd') {
    const limit = mobileProviderLimitFromMessage(message);
    if (limit === 'RATE_LIMITED') return i18n.t('session.tail.providerRateLimited');
    if (limit === 'QUOTA_EXCEEDED') {
      return provider
        ? i18n.t('session.tail.providerQuotaExhaustedWithProvider', { provider })
        : i18n.t('session.tail.providerQuotaExhausted');
    }
  }
  return null;
}

export function autoReviewUnavailableGuidanceCode(sessionSource: unknown): string {
  return sessionSource === 'wechat'
    ? 'AUTO_REVIEW_UNAVAILABLE_WECHAT'
    : 'AUTO_REVIEW_UNAVAILABLE';
}

export function unclassifiedAgentErrorI18nKey(message: string, sessionSource?: unknown): string {
  if (isCodexModelAccessDeniedMessage(message)) return 'session.tail.modelAccessDenied';
  if (isRemoteAgentResumeRejectedError(message)) return 'session.remoteError.REMOTE_AGENT_RESUME_UNAVAILABLE';
  if (message.includes('[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED]')) return 'session.remoteError.REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED';
  if (message.includes('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED]')) return 'session.remoteError.REMOTE_AGENT_MEMBER_BUDGET_PAUSED';
  const attachmentKey = attachmentTransferErrorI18nKey(message);
  if (attachmentKey) return attachmentKey;
  const appNotRunningKey = appNotRunningI18nKey(message);
  if (appNotRunningKey) return appNotRunningKey;
  const limitReason = /\[REMOTE_AGENT_BUSY\] \[(DEVICE_LIMIT|TOTAL_LIMIT|MEMBER_RELAY_RATE)\]/.exec(message)?.[1];
  if (limitReason) return `session.remoteError.REMOTE_AGENT_${limitReason}`;
  const parsed = parseAgentErrorCode(message);
  const code = parsed?.code === 'AUTO_REVIEW_UNAVAILABLE'
    ? autoReviewUnavailableGuidanceCode(sessionSource)
    : parsed?.code;
  const key = code ? `session.remoteError.${code}` : null;
  if (key && i18n.exists(key)) return key;
  if (isResponsesLiteParallelToolCallsError(message)) return 'session.tail.requestFormatError';
  return isAccountUsageLimitReachedText(message)
    ? 'session.tail.usageLimitReached'
    : 'session.tail.replyFailed';
}

export function remoteActionErrorI18nKey(message: string): string | null {
  if (isCodexModelAccessDeniedMessage(message)) return 'session.tail.modelAccessDenied';
  if (isRemoteAgentResumeRejectedError(message)) return 'session.remoteError.REMOTE_AGENT_RESUME_UNAVAILABLE';
  if (message.includes('[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED]')) return 'session.remoteError.REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED';
  if (message.includes('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED]')) return 'session.remoteError.REMOTE_AGENT_MEMBER_BUDGET_PAUSED';
  const attachmentKey = attachmentTransferErrorI18nKey(message);
  if (attachmentKey) return attachmentKey;
  const appNotRunningKey = appNotRunningI18nKey(message);
  if (appNotRunningKey) return appNotRunningKey;
  if (message.includes('[REMOTE_AGENT_BUSY] [MEMBER_RELAY_RATE]')) return 'session.remoteError.REMOTE_AGENT_MEMBER_RELAY_RATE';
  const code = parseAgentErrorCode(message)?.code;
  const key = code ? `session.remoteError.${code}` : null;
  return key && i18n.exists(key) ? key : null;
}

export function localizeUnclassifiedAgentError(message: string, sessionSource?: unknown): string {
  return unavailableModelGroupGuidance(message)
    ?? localizeSubscriptionSelectionError(message, i18n.t, i18n.resolvedLanguage ?? i18n.language)
    ?? i18n.t(unclassifiedAgentErrorI18nKey(message, sessionSource));
}
