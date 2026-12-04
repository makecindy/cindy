import { parseOutputLimitDetails, isReasoningDominatedOutputLimit } from '@cindy/maker-shared';
import { isContextOverflowErrorMessage, isContextOverflowReason } from '@cindy/maker-shared/context-overflow-error';
import {
  isAcpAccountLicenseRequiredError,
  isAcpPluginUpdateInterruption,
  isAcpAccountVerificationRequiredError,
  isAccountUsageLimitReachedText,
  isProviderSafetyRefusalError,
  isTlsCertificateError,
  parseGeminiInputRateLimit,
  isRemoteAgentResumeRejectedError,
  isResponsesLiteParallelToolCallsError,
  localizeSubscriptionAccountError,
  localizeUnavailableModelGroup,
  parseAgentErrorCode,
  isRemoteCompactEncryptedContentError,
} from '@cindy/maker-shared/error-redaction';
import { requiresAgentErrorConfigurationChange as requiresConfigurationChange } from '@cindy/maker-shared/error-redaction';
import { i18n } from '@/i18n';
import { describeAgentAuthError, isCodexSharedAuthLinkUnavailableError } from '@/device-link/remoteStatus';
import {
  isMobileNetworkError,
  isMobileOverloadError,
  isMobileQuotaExhaustedError,
  isMobileStreamInterruptedError,
  parseMobileUpstreamStatus,
  resolveMobileExternalProviderName,
} from './chatErrorExplain';

function unavailableModelGroupGuidance(message: string): string | null {
  return localizeUnavailableModelGroup(message, (key, options) => i18n.t(`models.${key}`, options));
}

function isRequestContextOverflow(message: string, reason: unknown): boolean {
  return (isContextOverflowReason(reason) || (!reason && isContextOverflowErrorMessage(message)))
    && !isRemoteCompactEncryptedContentError(message, reason);
}

/**
 * 临时的供应商故障(繁忙、回复中途中断、安全护栏误判、上游 5xx、网络不可达):用户关掉尾部提示后，
 * 历史错误卡仍给这类失败留「重试」入口(对齐桌面 ErrorMessageCard)。被限流或账号引导替换正文的失败不算，
 * 重试与正文无关。
 */
export function isTransientRetryableAgentError(message: string, reason?: unknown): boolean {
  const reasonStr = typeof reason === 'string' ? reason : undefined;
  if (isProviderSafetyRefusalError(message, reasonStr)) return true;
  if (parseGeminiInputRateLimit(message) !== null) return false;
  if (localizeSubscriptionAccountError(message, i18n.t, i18n.resolvedLanguage ?? i18n.language)) return false;
  return reasonStr === 'UPSTREAM_OVERLOADED' || reasonStr === 'acp-overloaded'
    || isTlsCertificateError(message, reasonStr)
    || isMobileStreamInterruptedError(message, reasonStr)
    || isMobileOverloadError(message, reasonStr)
    || parseMobileUpstreamStatus(message) !== null
    || (!parseAgentErrorCode(message) && isMobileNetworkError(message));
}

export function requiresAgentErrorConfigurationChange(message: string): boolean {
  return message.includes('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED]') || requiresConfigurationChange(message);
}

/**
 * Mobile history errors and recovery-less live failures share this guidance.
 * Retrying cannot fix missing host credentials, a lost Codex thread or content
 * encrypted for a different provider. Desktop has additional local-context gates.
 */
export function describeNonRetryableAgentError(text: string, reason?: unknown): string | null {
  if (text.includes('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED]')) return i18n.t('session.remoteError.REMOTE_AGENT_MEMBER_BUDGET_PAUSED');
  // 「共享凭证连不上」是可恢复的：电脑上把链接权限修好就能重试。归到「不可重试」会把
  // 历史错误提示条里的「重试」按钮藏掉 —— 用户修好了权限，却没地方再试一次（#10301 review P2）。
  if (isCodexSharedAuthLinkUnavailableError(text)) return null;
  const authGuidance = describeAgentAuthError(text);
  if (authGuidance) return authGuidance;
  if (/thread not found/i.test(text)) return i18n.t('session.tail.codexThreadLost');
  if (isRemoteCompactEncryptedContentError(text, reason)) return null;
  if (isRequestContextOverflow(text, reason)) return i18n.t('session.tail.contextOverflow');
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

/**
 * Parse the bounded details emitted by maker-core before using the count in UI
 * interpolation. Older rows may omit the details, so callers can still use
 * the generic reason-based copy.
 */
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

/**
 * Localize stable agent error reasons for both the normal message stream and
 * the session-tail banner. Returning null keeps unrelated error rows on their
 * existing auth-guidance/raw-message paths.
 */
export function localizeAgentError(
  reason: unknown,
  toolLoop: MobileToolLoopErrorDetails | null,
  message = '',
  outputLimit?: unknown,
  reconnectHandoff?: unknown,
  providerCtx?: {
    providerId?: string | null;
    providerName?: string | null;
    /** 旁边有「重试」按钮(尾部提示、关掉提示后的历史卡)：临时故障改用「可点按『重试』」措辞。 */
    retry?: boolean;
  },
): string | null {
  const provider = resolveMobileExternalProviderName(providerCtx ?? {});
  const retry = providerCtx?.retry === true;
  const reasonStr = typeof reason === 'string' ? reason : undefined;
  if (isAcpPluginUpdateInterruption(message, reasonStr)) return i18n.t('session.tail.acpPluginUpdateInterrupted');
  // 安全策略拦截优先于鉴权 / 过载 / 状态码等宽泛分支，避免被载荷里的状态码误导。
  if (isProviderSafetyRefusalError(message, reasonStr)) {
    return provider
      ? i18n.t('session.tail.providerSafetyRefusalWithProvider', { provider })
      : i18n.t('session.tail.providerSafetyRefusal');
  }
  // 「共享凭证连不上」的引导文案走这里：它可恢复，不能占用「不可重试」那条路
  // （见 describeNonRetryableAgentError），但提示条仍要显示这段可执行的说明。
  if (isCodexSharedAuthLinkUnavailableError(message)) {
    return describeAgentAuthError(message);
  }
  if (parseGeminiInputRateLimit(message) !== null) return i18n.t(reason === 'gemini-input-retry-exhausted'
    ? 'chat.geminiRateLimit.exhausted' : 'chat.geminiRateLimit.title');
  const routeGuidance = unavailableModelGroupGuidance(message);
  if (routeGuidance) return routeGuidance;
  const subscriptionGuidance = localizeSubscriptionAccountError(message, i18n.t, i18n.resolvedLanguage ?? i18n.language);
  if (subscriptionGuidance) return subscriptionGuidance;
  if (isRemoteCompactEncryptedContentError(message, reason)) return i18n.t('session.tail.remoteCompactEncryptedContent');
  if (isRequestContextOverflow(message, reason)) {
    return i18n.t('session.tail.contextOverflow');
  }
  if (reason === 'user_model_access_denied') {
    return provider
      ? i18n.t('session.tail.modelAccessDeniedWithProvider', { provider })
      : i18n.t('session.tail.modelAccessDenied');
  }
  if (reason === 'acp-usage-limit') {
    return provider
      ? i18n.t('session.tail.usageLimitReachedWithProvider', { provider })
      : i18n.t('session.tail.usageLimitReached');
  }
  if (isAcpAccountVerificationRequiredError(message, reasonStr)) return i18n.t('chat.subscriptionAccountError.verificationRequired');
  if (isAcpAccountLicenseRequiredError(message, reasonStr)) return i18n.t('chat.subscriptionAccountError.licenseRequired');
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
  if (reason === 'unexecuted-tool-markup') return i18n.t('session.tail.unexecutedToolMarkup');
  if (reason === 'yield-continuation-incomplete') return i18n.t('session.tail.executionResultUnavailable');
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
  // 与桌面同一口径：网络类失败说明服务不可达。带稳定错误码的远程失败保留各自引导。
  if (!parseAgentErrorCode(message) && isMobileNetworkError(message)) {
    return i18n.t(retry ? 'session.tail.networkUnreachableRetry' : 'session.tail.networkUnreachable');
  }
  if (isAccountUsageLimitReachedText(message) && provider) {
    return i18n.t('session.tail.usageLimitReachedWithProvider', { provider });
  }
  if (
    !isAccountUsageLimitReachedText(message) &&
    (providerCtx?.providerId?.trim() || null) !== 'xd' &&
    isMobileQuotaExhaustedError(message)
  ) {
    return provider
      ? i18n.t('session.tail.providerQuotaExhaustedWithProvider', { provider })
      : i18n.t('session.tail.providerQuotaExhausted');
  }
  return null;
}

/**
 * Personal WeChat cannot use Full access, so the shared outage key must not
 * suggest that mode when the task being viewed came from WeChat.
 */
export function autoReviewUnavailableGuidanceCode(sessionSource: unknown): string {
  return sessionSource === 'wechat'
    ? 'AUTO_REVIEW_UNAVAILABLE_WECHAT'
    : 'AUTO_REVIEW_UNAVAILABLE';
}

/** Unknown provider messages stay in diagnostic details, never in the localized summary. */
export function unclassifiedAgentErrorI18nKey(message: string, sessionSource?: unknown): string {
  if (isRemoteAgentResumeRejectedError(message)) return 'session.remoteError.REMOTE_AGENT_RESUME_UNAVAILABLE';
  if (message.includes('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED]')) return 'session.remoteError.REMOTE_AGENT_MEMBER_BUDGET_PAUSED';
  const limitReason = /\[REMOTE_AGENT_BUSY\] \[(DEVICE_LIMIT|TOTAL_LIMIT)\]/.exec(message)?.[1];
  if (limitReason) return `session.remoteError.REMOTE_AGENT_${limitReason}`;
  const parsed = parseAgentErrorCode(message);
  const code = parsed?.code === 'AUTO_REVIEW_UNAVAILABLE'
    ? autoReviewUnavailableGuidanceCode(sessionSource)
    : parsed?.code;
  const key = code ? `session.remoteError.${code}` : null;
  if (key && i18n.exists(key)) return key;
  if (isResponsesLiteParallelToolCallsError(message)) return 'session.tail.requestFormatError';
  // The account ran out of its periodic allowance: say so instead of "reply failed".
  return isAccountUsageLimitReachedText(message)
    ? 'session.tail.usageLimitReached'
    : 'session.tail.replyFailed';
}

/**
 * Copy for a recognized remote / runtime code in a one-shot action error (fork and the like).
 * Unknown codes return null so the caller keeps its own fallback instead of "reply failed".
 */
export function remoteActionErrorI18nKey(message: string): string | null {
  if (isRemoteAgentResumeRejectedError(message)) return 'session.remoteError.REMOTE_AGENT_RESUME_UNAVAILABLE';
  if (message.includes('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED]')) return 'session.remoteError.REMOTE_AGENT_MEMBER_BUDGET_PAUSED';
  const code = parseAgentErrorCode(message)?.code;
  const key = code ? `session.remoteError.${code}` : null;
  return key && i18n.exists(key) ? key : null;
}

export function localizeUnclassifiedAgentError(message: string, sessionSource?: unknown): string {
  return unavailableModelGroupGuidance(message)
    ?? localizeSubscriptionAccountError(message, i18n.t, i18n.resolvedLanguage ?? i18n.language)
    ?? i18n.t(unclassifiedAgentErrorI18nKey(message, sessionSource));
}
