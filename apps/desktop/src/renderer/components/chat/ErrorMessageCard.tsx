import type { ReconnectHandoff } from '../../../shared/agentInputQueue';
import { localizeOutputLimit } from './outputLimitI18n';
import { type OutputLimitDetails } from '@cindy/maker-shared';
import { isMemberBudgetPaused } from '../../../shared/providerShareBudget';
/**
 * ErrorMessageCard — 消息流里的静态错误记录卡
 * ---------------------------------------------------------------------------
 * 渲染历史里持久化的 role='error' 行(turn 失败终态,main 的 onTurnErrorEvent
 * 落库)。定位是**事后可追溯的时间线记录**,与输入框上方的 ErrorBanner 分工:
 *  - ErrorBanner:live 报错,带 Retry / Cancel / auth 同步等交互;
 *  - 本卡:历史加载时还原"这一轮在这里失败了"。一般不提供 Retry(turn 早已收场),
 *    保留错误详情与适用的设置恢复入口,与 live ErrorBanner 对齐。
 *    例外:用户关掉横幅后，这条失败仍是任务结尾时，调用方传 onRetry，本卡只给
 *    供应商繁忙、回复中途中断、网络不可达、上游 5xx 这类重试有依据的临时故障显示「重试」，走与尾部横幅
 *    相同的续跑路径；适用范围由调用方判定，本卡不自行扩大。
 *
 * 文案:errorReason 是 maker-core 的稳定 key,优先走 i18n(规则 18;与 live
 * ErrorBanner 的 reason → i18n 映射同款);未知错误使用本地化摘要，
 * 脱敏后的技术原文仅在用户展开详情后显示。
 * 未发送的被拦输入由调用方显式标记，直接展示其面向用户的原因。
 *
 * 视觉与实时错误共用 ErrorNotice，中性底色与正文，红色仅标识状态图标。
 */

import { useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import type { ErrorDiagnosisSource } from '@/lib/errorDiagnosisPrompt';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import type { NoticeExplainContent } from '@/components/ui/notice-explain-popover';
import { buildChatErrorExplain, resolveExternalErrorProviderName } from '@/lib/chatErrorExplain';
import { renderProviderErrorExplanation } from './ProviderErrorExplanation';
import { AutoReviewRecoveryActions } from './AutoReviewRecoveryActions';
import { useTranslation } from 'react-i18next';
import {
  isAccountUsageLimitReachedText,
  isCindyGatewayProxyTokenInvalidError,
  isProviderSafetyRefusalError,
  isTlsCertificateError,
  isRemoteAgentResumeRejectedError,
  isResponsesLiteParallelToolCallsError,
  redactSensitiveText,
  parseGeminiInputRateLimit,
  localizeSubscriptionAccountError,
  localizeUnavailableModelGroup,
} from '@cindy/maker-shared/error-redaction';
import { extractIpcError } from '@/utils/ipcError';
import { isInvalidEncryptedContentError } from '@/utils/encryptedContentError';
import { isNetworkishErrorMessage } from '@/utils/networkError';
import { isOverloadErrorMessage } from '@/utils/overloadError';
import { isQuotaExhaustedErrorMessage } from '@/utils/quotaError';
import { isStreamInterruptedErrorMessage } from '@/utils/streamInterruptError';
import { parseUpstreamStatusError } from '@/utils/upstreamStatusError';
import { chatRemoteErrorGuidanceKey } from '../../lib/autoReviewUnavailableGuidance';
import { decodeRemoteErrorMessage, remoteErrorI18nKey } from '../../lib/makerChatStore';
import { errorReasonI18nKey, localizeReconnectStall } from './errorReasonI18n';
import { getToolLoopI18nKey } from './toolLoopI18n';
import type { ToolLoopErrorDetails } from '@cindy/maker-core';

export function ErrorMessageCard({
  message,
  reason,
  providerId,
  providerName,
  providers,
  reconnectHandoff,
  toolLoop,
  outputLimit,
  sessionSource,
  canConfigureAutoReview = false,
  kind = 'reply-error',
  onDiagnose,
  onRetry,
}: {
  message: string;
  onDiagnose?: (error: ErrorDiagnosisSource) => void;
  /**
   * Passed only for the dismissed failure that still ends an idle task. Shown for
   * transient provider failures, where the live banner would also offer retry.
   */
  onRetry?: () => Promise<void>;
  /** Blocked input has not reached the agent; its explanation is already user-facing. */
  kind?: 'reply-error' | 'blocked-input';
  reason?: string;
  providerId?: string;
  providerName?: string;
  providers?: readonly { id: string; name?: string | null; auth?: { native?: string } }[];
  reconnectHandoff?: ReconnectHandoff;
  /** Structured details for a tool-loop terminal error (optional for legacy rows). */
  toolLoop?: ToolLoopErrorDetails;
  outputLimit?: OutputLimitDetails;
  /** 当前任务来源。个人微信不能建议切到完全访问。 */
  sessionSource?: string | null;
  canConfigureAutoReview?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const retryInFlight = useRef(false);
  const [retrying, setRetrying] = useState(false);
  // 调用方负责失败提示；这里只防连点，避免同一失败排进两条续跑。
  const handleRetry = async (retry: () => Promise<void>) => {
    if (retryInFlight.current) return;
    retryInFlight.current = true;
    setRetrying(true);
    try {
      await retry();
    } finally {
      retryInFlight.current = false;
      setRetrying(false);
    }
  };
  const decoded = decodeRemoteErrorMessage(message);
  const externalProviderName = resolveExternalErrorProviderName({ providerId, providerName, providers });
  const parsedRemoteKey = remoteErrorI18nKey(message);
  const remoteKey = isRemoteAgentResumeRejectedError(message) ? 'chat.remoteError.REMOTE_AGENT_RESUME_UNAVAILABLE'
    : isMemberBudgetPaused(message) ? 'providerShare.memberBudget.paused' : parsedRemoteKey === 'chat.remoteError.AUTO_REVIEW_UNAVAILABLE'
    ? chatRemoteErrorGuidanceKey('AUTO_REVIEW_UNAVAILABLE', sessionSource)
    : parsedRemoteKey;
  const isAttachmentAccessDenied = kind === 'reply-error'
    && remoteKey === 'chat.remoteError.DEVICE_LINK_MEDIA_ACCESS_DENIED';
  const remoteGuidance = localizeUnavailableModelGroup(message, t)
    ?? (remoteKey && i18n.exists(remoteKey) ? t(remoteKey) : undefined);
  const i18nKey = errorReasonI18nKey(reason, decoded);
  const isProviderSafetyRefusal = isProviderSafetyRefusalError(decoded, reason);
  const isStreamInterrupted = !isProviderSafetyRefusal && isStreamInterruptedErrorMessage(message, reason);
  const isOverloadError = !isProviderSafetyRefusal && isOverloadErrorMessage(decoded, undefined, reason);
  const isGatewayProxyTokenInvalid = isCindyGatewayProxyTokenInvalidError({
    reason,
    message: decoded,
    providerId: providerId ?? null,
  });
  const toolLoopI18nKey = reason === 'tool_use_loop_detected' ? getToolLoopI18nKey(toolLoop) : undefined;
  const localizedReasonError =
    reason === 'codex_reconnect_stalled' ? localizeReconnectStall(t, reconnectHandoff) :
    reason === 'output-limit'
      ? localizeOutputLimit(t, outputLimit)
      : toolLoopI18nKey && toolLoop
        ? t(toolLoopI18nKey, { count: toolLoop.count })
        : i18nKey
          ? t(i18nKey)
          : undefined;
  const subscriptionGuidance = localizeSubscriptionAccountError(message, t, i18n.resolvedLanguage ?? i18n.language);
  const geminiGuidance = parseGeminiInputRateLimit(message) === null ? null :
    t(reason === 'gemini-input-retry-exhausted' ? 'chat.geminiRateLimit.exhausted' : 'chat.geminiRateLimit.title');
  // 历史错误行与实时横幅同一口径：上游 5xx（无正文）时点名状态，不落到通用兜底。
  const upstreamStatusError = !isProviderSafetyRefusal ? parseUpstreamStatusError(decoded) : null;
  // #12970 review: 「未发送」必须压过上游状态码。Pi 历史读取被拒时上游可能返回
  // 502/529，先命中状态文案会让历史行只说「回复未完成」，丢掉消息根本没发出去这个
  // 事实。与 ErrorBanner 的 piRetryHistoryKey 分支同一优先级。
  const piRetryHistoryKey =
    i18nKey === 'chat.errorBanner.piRetryHistoryUnavailable'
    || i18nKey === 'chat.errorBanner.piRetryHistoryTooLarge'
    || i18nKey === 'chat.errorBanner.acpImagePromptTooLarge'
      ? i18nKey
      : undefined;
  const isInvalidEncrypted = !isProviderSafetyRefusal && isInvalidEncryptedContentError(decoded);
  const isAccountUsageLimit = !isProviderSafetyRefusal
    && (reason === 'acp-usage-limit' || isAccountUsageLimitReachedText(decoded));
  const isExternalQuota = !isProviderSafetyRefusal
    && !isAccountUsageLimit
    && !geminiGuidance
    && !subscriptionGuidance
    && (providerId?.trim() || null) !== 'xd'
    && isQuotaExhaustedErrorMessage(decoded);

  // 其它引导文案会替换正文，此时不显示与正文无关的重试。
  const canOfferRetry = Boolean(onRetry) && kind === 'reply-error' && !geminiGuidance && !subscriptionGuidance;
  let showRetry = false;
  let explain: NoticeExplainContent | undefined;
  let fallbackText: string;
  if (extractIpcError(new Error(message))?.code === 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN') {
    fallbackText = t('ipcError.MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN');
  } else if (isProviderSafetyRefusal) {
    showRetry = canOfferRetry;
    fallbackText = externalProviderName
      ? t('chat.errorBanner.providerSafetyRefusalWithProvider', { provider: externalProviderName })
      : t('chat.errorBanner.providerSafetyRefusal');
    explain = buildChatErrorExplain('providerSafetyRefusal', t, { providerName: externalProviderName });
  } else if (isResponsesLiteParallelToolCallsError(decoded)) {
    fallbackText = t('chat.errorBanner.requestFormatError');
  } else if (isStreamInterrupted) {
    showRetry = canOfferRetry;
    fallbackText = externalProviderName
      ? t(
          showRetry
            ? 'chat.errorBanner.streamInterruptedWithProvider'
            : 'chat.errorBanner.streamInterruptedNoRetryWithProvider',
          { provider: externalProviderName },
        )
      : t(showRetry ? 'chat.errorBanner.streamInterrupted' : 'chat.errorBanner.streamInterruptedNoRetry');
    explain = buildChatErrorExplain('streamInterrupted', t, { providerName: externalProviderName });
  } else if (isGatewayProxyTokenInvalid) {
    fallbackText = t('chat.errorBanner.gatewayProxyTokenInvalidNoRetry');
  } else if (parsedRemoteKey?.startsWith('sharedTaskRecovery.') && remoteGuidance) {
    fallbackText = remoteGuidance;
  } else if (piRetryHistoryKey) {
    fallbackText = t(piRetryHistoryKey);
  } else if (i18nKey === 'chat.errorBanner.modelAccessDenied') {
    fallbackText = externalProviderName
      ? t('chat.errorBanner.modelAccessDeniedWithProvider', { provider: externalProviderName })
      : t('chat.errorBanner.modelAccessDenied');
    explain = buildChatErrorExplain('modelAccessDenied', t, { providerName: externalProviderName });
  } else if (i18nKey === 'chat.errorBanner.remoteCompactEncryptedContent') {
    fallbackText = t('chat.errorBanner.remoteCompactEncryptedContent');
    explain = buildChatErrorExplain('encryptedContent', t, { providerName: externalProviderName });
  } else if (isInvalidEncrypted && !remoteGuidance && !localizedReasonError) {
    fallbackText = externalProviderName
      ? t('chat.errorBanner.invalidEncryptedContentWithProvider', { provider: externalProviderName })
      : t('chat.errorBanner.invalidEncryptedContent');
    explain = buildChatErrorExplain('encryptedContent', t, { providerName: externalProviderName });
  } else if (
    isOverloadError &&
    !remoteGuidance &&
    (!localizedReasonError || i18nKey === 'chat.errorBanner.overloadBusyNoRetry')
  ) {
    showRetry = canOfferRetry;
    fallbackText = externalProviderName
      ? t(
          showRetry ? 'chat.errorBanner.overloadBusyWithProvider' : 'chat.errorBanner.overloadBusyNoRetryWithProvider',
          { provider: externalProviderName },
        )
      : t(showRetry ? 'chat.errorBanner.overloadBusy' : 'chat.errorBanner.overloadBusyNoRetry');
    explain = buildChatErrorExplain('overload', t, { providerName: externalProviderName });
  } else if (upstreamStatusError && !remoteGuidance && !localizedReasonError) {
    showRetry = canOfferRetry;
    fallbackText = externalProviderName
      ? t('chat.errorBanner.upstreamStatusErrorWithProvider', {
          provider: externalProviderName,
          status: upstreamStatusError.status,
        })
      : t('chat.errorBanner.upstreamStatusError', { status: upstreamStatusError.status });
    explain = buildChatErrorExplain('upstreamStatus', t, {
      providerName: externalProviderName,
      status: upstreamStatusError.status,
    });
  } else if (
    isAccountUsageLimit &&
    !remoteGuidance &&
    (!localizedReasonError || i18nKey === 'chat.errorBanner.usageLimitReached')
  ) {
    fallbackText = externalProviderName
      ? t('chat.errorBanner.usageLimitReachedWithProvider', { provider: externalProviderName })
      : t('chat.errorBanner.usageLimitReached');
    explain = buildChatErrorExplain('usageLimit', t, { providerName: externalProviderName });
  } else if (isExternalQuota && !remoteGuidance && !localizedReasonError) {
    fallbackText = externalProviderName
      ? t('chat.errorBanner.providerQuotaExhaustedWithProvider', { provider: externalProviderName })
      : t('providerError.QUOTA_EXCEEDED');
    explain = buildChatErrorExplain('providerQuotaExceeded', t, { providerName: externalProviderName });
  } else if (!isProviderSafetyRefusal && !remoteGuidance && !localizedReasonError && isTlsCertificateError(decoded, reason)) {
    showRetry = canOfferRetry;
    fallbackText = t('providerError.CERT_ERROR');
  } else if (!isProviderSafetyRefusal && !remoteGuidance && !localizedReasonError && isNetworkishErrorMessage(decoded)) {
    // 与实时横幅同一口径：网络类失败说明服务不可达，原文仍折叠在详情里。
    showRetry = canOfferRetry;
    fallbackText = t(showRetry ? 'chat.errorBanner.networkUnreachable' : 'chat.errorBanner.networkUnreachableNoRetry');
  } else {
    fallbackText = localizedReasonError ?? remoteGuidance ?? t('chat.errorBanner.replyFailed');
  }
  const text = kind === 'blocked-input'
    ? redactSensitiveText(decoded)
    : geminiGuidance ?? subscriptionGuidance ?? fallbackText;
  const resolvedExplain =
    kind === 'reply-error' && !isAttachmentAccessDenied && !geminiGuidance && !subscriptionGuidance
      ? explain
      : undefined;
  const showRawToggle = kind === 'reply-error' && Boolean(decoded);

  if (!text) return null;
  return (
    <ErrorNotice
      key={`${reason ?? ''}:${kind}`}
      className="p-2"
      message={isAttachmentAccessDenied ? t('chat.errorBanner.attachmentAccessDeniedTitle') : text}
      description={isAttachmentAccessDenied ? t('chat.errorBanner.attachmentAccessDeniedRecovery')
        : kind === 'reply-error' && renderProviderErrorExplanation(message, text, t)}
      explain={resolvedExplain}
      details={showRawToggle ? message : undefined}
      actions={showRetry && onRetry ? (
        <Button
          size="sm"
          compact
          loading={retrying}
          onClick={() => void handleRetry(onRetry)}
          title={t('chat.errorBanner.retryTitle')}
        >
          <RotateCcw size={12} />
          {t('chat.errorBanner.retry')}
        </Button>
      ) : canConfigureAutoReview && parsedRemoteKey === 'chat.remoteError.AUTO_REVIEW_NO_AVAILABLE_MODEL'
        ? <AutoReviewRecoveryActions /> : undefined}
      onDiagnose={showRawToggle && onDiagnose ? () => onDiagnose({ message: text, details: message, reason }) : undefined}
      data-testid="error-message-card"
    />
  );
}
