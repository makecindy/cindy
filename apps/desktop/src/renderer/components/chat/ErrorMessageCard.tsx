import { remoteRunInterruptionKey } from '@cindy/maker-shared/synthetic-trigger';
import { CODEX_LOCAL_REQUEST_BODY_LIMIT_REASON } from '@cindy/maker-shared/context-overflow-error';
import { localizeSubscriptionSelectionError } from '@cindy/maker-shared/subscription-selection';
import { ACP_ACTION_REQUIRED_REASON, ACP_POLICY_REFUSAL_REASON, type AcpActionRequiredDetails } from '@cindy/maker-shared/error-redaction';
import { ModelGroupRecoveryDetails } from './ModelGroupRecoveryDetails';
import { PluginActionRequiredNotice } from './PluginActionRequiredNotice';
import type { ModelGroupRecoveryStop } from '../../../shared/modelGroupRecoveryStop';
import type { ReconnectHandoff } from '../../../shared/agentInputQueue';
import { localizeOutputLimit } from './outputLimitI18n';
import { type OutputLimitDetails } from '@cindy/maker-shared';
import { isMemberBudgetPaused, isMemberTokenLimitPaused } from '../../../shared/providerShareBudget';
import { pluginEngineKeyFromProviderId, pluginEngineProviderId } from '../../../shared/pluginEngines';

import { useRef, useState } from 'react';
import { Play, RotateCcw, Wallet } from 'lucide-react';
import type { ErrorDiagnosisSource } from '@/lib/errorDiagnosisPrompt';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import type { NoticeExplainContent } from '@/components/ui/notice-explain-popover';
import { buildChatErrorExplain, formatUsageLimitResetAt, resolveExternalErrorProviderName } from '@/lib/chatErrorExplain';
import { providerErrorDiagnostics, renderProviderErrorExplanation } from './ProviderErrorExplanation';
import { PluginEngineSignInAction, usePluginManagedSignIn } from './PluginEngineSignIn';
import { AutoReviewRecoveryActions } from './AutoReviewRecoveryActions';
import { useTranslation } from 'react-i18next';
import {
  ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON,
  isAcpAccountVerificationRequiredError,
  isAcpSignInRequiredStartupError,
  isAccountUsageLimitReachedText,
  isCindyGatewayProxyTokenInvalidError,
  isProviderSafetyRefusalError,
  isTlsCertificateError,
  isRemoteAgentResumeRejectedError,
  isResponsesLiteParallelToolCallsError,
  redactSensitiveText,
  parseAgentErrorCode,
  parseGeminiInputRateLimit,
  localizeUnavailableModelGroup,
} from '@cindy/maker-shared/error-redaction';
import { modelSwitchErrorText } from '@/utils/modelSwitchError';
import { readRemoteModelWindowRefusal } from '@cindy/maker-shared/agent-input-projection';
import { extractIpcError } from '@/utils/ipcError';
import { isInvalidEncryptedContentError } from '@/utils/encryptedContentError';
import { isNetworkishErrorMessage } from '@/utils/networkError';
import { isOverloadErrorMessage } from '@/utils/overloadError';
import { providerLimitFromMessage, providerRateLimitText } from '@/utils/quotaError';
import { isStreamInterruptedErrorMessage } from '@/utils/streamInterruptError';
import { parseUpstreamStatusError } from '@/utils/upstreamStatusError';
import { chatRemoteErrorGuidanceKey, hasAutoReviewRecoveryActions } from '../../lib/autoReviewUnavailableGuidance';
import { decodeRemoteErrorMessage, remoteErrorI18nKey } from '../../lib/makerChatStore';
import { errorReasonI18nKey, localizeCodexLocalRequestBodyLimit, localizeReconnectStall, localizeSafetyRefusal, requiresDifferentModel } from './errorReasonI18n';
import { localizePiContextWindowBudget } from './ErrorBanner';
import { getToolLoopFailureDetails, getToolLoopI18nKey } from './toolLoopI18n';
import type { ToolLoopErrorDetails } from '@cindy/maker-core';

export function ErrorMessageCard({
  message,
  sdkError,
  savedInterruptedReply,
  reason,
  providerId,
  providerName,
  providers,
  usageResetAt,
  reconnectHandoff,
  modelGroupRecoveryStop,
  toolLoop,
  outputLimit,
  actionRequired,
  sessionSource,
  canConfigureAutoReview = false,
  canOpenPluginSettings = false,
  kind = 'reply-error',
  onDiagnose,
  onRetry,
  onViewBalance,
  onReselectFailedModel,
}: {
  message: string;
  sdkError?: string;
  savedInterruptedReply?: boolean;
  onDiagnose?: (error: ErrorDiagnosisSource) => void;
  onRetry?: () => Promise<void>;
  onViewBalance?: () => void;
  onReselectFailedModel?: () => void;
  kind?: 'reply-error' | 'blocked-input';
  reason?: string;
  providerId?: string;
  providerName?: string;
  providers?: readonly { id: string; name?: string | null; auth?: { native?: string } }[];
  usageResetAt?: number;
  reconnectHandoff?: ReconnectHandoff;
  modelGroupRecoveryStop?: ModelGroupRecoveryStop;
  toolLoop?: ToolLoopErrorDetails;
  outputLimit?: OutputLimitDetails;
  actionRequired?: AcpActionRequiredDetails;
  sessionSource?: string | null;
  canConfigureAutoReview?: boolean;
  canOpenPluginSettings?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const retryInFlight = useRef(false);
  const [retrying, setRetrying] = useState(false);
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
  const acpQuotaEngineKey = reason === 'acp-usage-limit' ? pluginEngineKeyFromProviderId(providerId) : undefined;
  const externalProviderName = acpQuotaEngineKey === null ? undefined : resolveExternalErrorProviderName({
    providerId: acpQuotaEngineKey ? pluginEngineProviderId(acpQuotaEngineKey) : providerId,
    providerName,
    providers,
  });
  const parsedRemoteKey = remoteErrorI18nKey(message);
  const remoteKey = isRemoteAgentResumeRejectedError(message) ? 'chat.remoteError.REMOTE_AGENT_RESUME_UNAVAILABLE'
    : isMemberTokenLimitPaused(message) ? 'providerShare.memberTokenLimit.paused'
    : isMemberBudgetPaused(message) ? 'providerShare.memberBudget.paused' : parsedRemoteKey === 'chat.remoteError.AUTO_REVIEW_UNAVAILABLE'
    ? chatRemoteErrorGuidanceKey('AUTO_REVIEW_UNAVAILABLE', sessionSource)
    : parsedRemoteKey;
  const isAttachmentAccessDenied = kind === 'reply-error'
    && remoteKey === 'chat.remoteError.DEVICE_LINK_MEDIA_ACCESS_DENIED';
  const remoteGuidance = localizeUnavailableModelGroup(message, t)
    ?? (remoteKey && i18n.exists(remoteKey) ? t(remoteKey) : undefined);
  const i18nKey = errorReasonI18nKey(reason, decoded, sessionSource);
  const isProviderSafetyRefusal = isProviderSafetyRefusalError(decoded, reason);
  const isStreamInterrupted = !isProviderSafetyRefusal && isStreamInterruptedErrorMessage(message, reason);
  const isOverloadError = !isProviderSafetyRefusal && isOverloadErrorMessage(decoded, undefined, reason);
  const isGatewayProxyTokenInvalid = isCindyGatewayProxyTokenInvalidError({
    reason,
    message: decoded,
    providerId: providerId ?? null,
  });
  const toolLoopI18nKey = reason === 'tool_use_loop_detected' ? getToolLoopI18nKey(toolLoop) : undefined;
  const toolLoopFailureDetails =
    reason === 'tool_use_loop_detected' ? getToolLoopFailureDetails(toolLoop, t) : undefined;
  const remoteRunKey = remoteRunInterruptionKey(reason, message);
  const localizedReasonError = localizeCodexLocalRequestBodyLimit(t, reason, decoded) ?? (
    remoteRunKey ? t(`chat.errorBanner.${remoteRunKey}`) :
    reason === 'codex_reconnect_stalled' ? localizeReconnectStall(t, reconnectHandoff) :
    reason === 'output-limit'
      ? localizeOutputLimit(t, outputLimit)
      : toolLoopI18nKey && toolLoop
        ? t(toolLoopI18nKey, { count: toolLoop.count })
        : i18nKey
          ? localizePiContextWindowBudget(t, reason, decoded) ?? t(i18nKey)
          : undefined);
  const pluginManagedSignIn = usePluginManagedSignIn(
    canOpenPluginSettings && kind === 'reply-error'
      && (isAcpSignInRequiredStartupError(decoded)
        || parseAgentErrorCode(decoded)?.code === 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED'
        || (reason === 'acp-auth-required' && !isAcpAccountVerificationRequiredError(decoded, reason)))
      ? providerId : null,
    decoded,
    reason,
  );
  const accountGuidance = pluginManagedSignIn
    ? t('chat.errorBanner.pluginLoginRequired', { pluginName: pluginManagedSignIn.name })
    : localizeSubscriptionSelectionError(message, t, i18n.resolvedLanguage ?? i18n.language);
  const geminiGuidance = parseGeminiInputRateLimit(message) === null ? null :
    t(reason === 'gemini-input-retry-exhausted' ? 'chat.geminiRateLimit.exhausted' : 'chat.geminiRateLimit.title');
  const upstreamStatusError = !isProviderSafetyRefusal ? parseUpstreamStatusError(decoded) : null;
  const piRetryHistoryKey =
    i18nKey === 'chat.errorBanner.piRetryHistoryUnavailable'
    || i18nKey === 'chat.errorBanner.piRetryContextUnavailable'
    || i18nKey === 'chat.errorBanner.piRetryContextCompactionNoop'
    || i18nKey === 'chat.errorBanner.piRetryHistoryTooLarge'
    || i18nKey === 'chat.errorBanner.acpImagePromptTooLarge'
      ? i18nKey
      : undefined;
  const isInvalidEncrypted = !isProviderSafetyRefusal && isInvalidEncryptedContentError(decoded);
  const isAccountUsageLimit = !isProviderSafetyRefusal
    && (reason === 'acp-usage-limit' || isAccountUsageLimitReachedText(decoded));
  const providerLimit = !isProviderSafetyRefusal
    && !isAccountUsageLimit
    && !geminiGuidance
    && !accountGuidance
    ? providerLimitFromMessage(decoded) : undefined;

  const canOfferRetry = reason !== ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON && reason !== CODEX_LOCAL_REQUEST_BODY_LIMIT_REASON
    && Boolean(onRetry) && kind === 'reply-error' && !geminiGuidance && !accountGuidance;
  let showRetry = false;
  let viewBalance: (() => void) | undefined;
  let explain: NoticeExplainContent | undefined;
  let fallbackText: string;
  const ipc = extractIpcError(new Error(message));
  const code = ipc?.code;
  const remoteWindow = readRemoteModelWindowRefusal(ipc?.code === 'PRECONDITION_FAILED' ? ipc.message : message);
  if (remoteWindow) {
    fallbackText = t(`chat.errorBanner.${remoteWindow.reason}`);
  } else if (code === 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' || code === 'MODEL_CONTEXT_USAGE_UNKNOWN') {
    fallbackText = modelSwitchErrorText(new Error(message), t);
  } else if (isProviderSafetyRefusal) {
    fallbackText = localizeSafetyRefusal(t, decoded, externalProviderName);
    explain = buildChatErrorExplain('providerSafetyRefusal', t, { providerName: externalProviderName });
  } else if (isResponsesLiteParallelToolCallsError(decoded)) {
    fallbackText = t('chat.errorBanner.requestFormatError');
  } else if (savedInterruptedReply) {
    showRetry = canOfferRetry;
    fallbackText = t('chat.errorBanner.streamInterruptedSavedReply');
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
  } else if ((parsedRemoteKey?.startsWith('sharedTaskRecovery.') || parsedRemoteKey === 'ccAgent.remoteSession.agentAppNotRunning') && remoteGuidance) {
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
  } else if (i18nKey === 'chat.errorBanner.upstreamServerError') {
    showRetry = canOfferRetry;
    fallbackText = externalProviderName
      ? t('chat.errorBanner.upstreamServerErrorWithProvider', { provider: externalProviderName })
      : t('chat.errorBanner.upstreamServerError');
  } else if (i18nKey === 'chat.errorBanner.acpExecutorStepInterrupted') {
    showRetry = canOfferRetry;
    fallbackText = t('chat.errorBanner.acpExecutorStepInterrupted');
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
    const resetAt = formatUsageLimitResetAt(usageResetAt, i18n.resolvedLanguage ?? i18n.language);
    fallbackText = resetAt
      ? externalProviderName
        ? t('chat.errorBanner.usageLimitReachedWithResetWithProvider', { provider: externalProviderName, resetAt })
        : t('chat.errorBanner.usageLimitReachedWithReset', { resetAt })
      : externalProviderName
        ? t('chat.errorBanner.usageLimitReachedWithProvider', { provider: externalProviderName })
        : t('chat.errorBanner.usageLimitReached');
    explain = buildChatErrorExplain('usageLimit', t, { providerName: externalProviderName });
  } else if (providerLimit === 'RATE_LIMITED' && !remoteGuidance && (!localizedReasonError || reason === 'turn-failed')) {
    showRetry = canOfferRetry;
    fallbackText = providerRateLimitText(t, formatUsageLimitResetAt(usageResetAt, i18n.resolvedLanguage ?? i18n.language));
  } else if (
    kind === 'reply-error' && providerId?.trim() === 'xd' && !remoteKey && !remoteGuidance &&
    (i18nKey === 'chat.errorBanner.requestBudgetExceeded' ||
      (providerLimit === 'QUOTA_EXCEEDED' && (!localizedReasonError || i18nKey === 'logic.errors.turnFailed')))
  ) {
    viewBalance = onViewBalance;
    fallbackText = i18nKey === 'chat.errorBanner.requestBudgetExceeded'
      ? t(i18nKey)
      : t(viewBalance ? 'chat.errorBanner.gatewayQuotaExhausted' : 'providerError.QUOTA_EXCEEDED');
  } else if (providerLimit === 'QUOTA_EXCEEDED' && providerId?.trim() !== 'xd' && !remoteGuidance && !localizedReasonError) {
    fallbackText = externalProviderName
      ? t('chat.errorBanner.providerQuotaExhaustedWithProvider', { provider: externalProviderName })
      : t('providerError.QUOTA_EXCEEDED');
    explain = buildChatErrorExplain('providerQuotaExceeded', t, { providerName: externalProviderName });
  } else if (!isProviderSafetyRefusal && !remoteGuidance && !localizedReasonError && isTlsCertificateError(decoded, reason)) {
    showRetry = canOfferRetry;
    fallbackText = t('providerError.CERT_ERROR');
  } else if (!isProviderSafetyRefusal && !remoteGuidance && !localizedReasonError && isNetworkishErrorMessage(decoded)) {
    showRetry = canOfferRetry;
    fallbackText = t(showRetry ? 'chat.errorBanner.networkUnreachable' : 'chat.errorBanner.networkUnreachableNoRetry');
  } else {
    fallbackText = localizedReasonError ?? remoteGuidance ?? t('chat.errorBanner.replyFailed');
  }
  const text = kind === 'blocked-input'
    ? redactSensitiveText(decoded)
    : geminiGuidance ?? accountGuidance ?? fallbackText;
  const resolvedExplain =
    kind === 'reply-error' && !isAttachmentAccessDenied && !geminiGuidance && !accountGuidance
      ? explain
      : undefined;
  const showRawToggle = kind === 'reply-error' && Boolean(decoded) && !pluginManagedSignIn;
  const diagnosticDetails = providerErrorDiagnostics(message, sdkError);

  if (reason === ACP_POLICY_REFUSAL_REASON) {
    return (
      <ErrorNotice
        key={`${reason}:${kind}`}
        className="p-2"
        data-testid="error-message-card"
        message={message.trim() || t('chat.errorBanner.acpPolicyRefusal')}
      />
    );
  }

  if (reason === ACP_ACTION_REQUIRED_REASON) {
    return (
      <PluginActionRequiredNotice
        className="p-2"
        message={message}
        details={diagnosticDetails}
        data-testid="error-message-card"
        providerId={providerId}
        canOpenPluginSettings={canOpenPluginSettings && kind === 'reply-error'}
        actionRequired={actionRequired}
        actions={kind === 'reply-error' && onRetry && (
          <Button size="sm" compact loading={retrying} onClick={() => void handleRetry(onRetry)}
            title={t('chat.errorBanner.retryTitle')}>
            <RotateCcw size={12} />
            {t('chat.errorBanner.retry')}
          </Button>
        )}
      />
    );
  }

  if (!text) return null;
  return (
    <ErrorNotice
      key={`${reason ?? ''}:${kind}`}
      className="p-2"
      message={isAttachmentAccessDenied ? t('chat.errorBanner.attachmentAccessDeniedTitle') : text}
      description={isAttachmentAccessDenied ? t('chat.errorBanner.attachmentAccessDeniedRecovery')
        : kind === 'reply-error' && !pluginManagedSignIn && renderProviderErrorExplanation(message, text, t, sdkError)}
      explain={resolvedExplain}
      details={showRawToggle ? toolLoopFailureDetails ?? diagnosticDetails : undefined}
      actions={pluginManagedSignIn ? (
        <PluginEngineSignInAction engineKey={pluginManagedSignIn.key} pluginInstanceId={pluginManagedSignIn.ghostId} />
      ) : viewBalance ? (
        <Button size="sm" compact type="button" data-split-pane-route-action="" onClick={viewBalance}
          title={t('chat.errorBanner.viewBalanceTitle')}>
          <Wallet size={12} />
          {t('chat.errorBanner.viewBalance')}
        </Button>
      ) : kind === 'reply-error' && (remoteWindow || requiresDifferentModel(i18nKey)) && onReselectFailedModel ? (
        <Button size="sm" compact type="button" onClick={onReselectFailedModel}>
          {t(remoteWindow ? 'chat.forkRecovery.selectModel' : 'chat.errorBanner.chooseAnotherModel')}
        </Button>
      ) : showRetry && onRetry ? (
        <Button
          size="sm"
          compact
          loading={retrying}
          onClick={() => void handleRetry(onRetry)}
          title={t(savedInterruptedReply ? 'chat.errorBanner.silentStopContinueTitle' : 'chat.errorBanner.retryTitle')}
        >
          {savedInterruptedReply ? <Play size={12} /> : <RotateCcw size={12} />}
          {t(savedInterruptedReply ? 'chat.interruptedBanner.continueAction' : 'chat.errorBanner.retry')}
        </Button>
      ) : canConfigureAutoReview && kind === 'reply-error' && hasAutoReviewRecoveryActions(remoteKey)
        ? <AutoReviewRecoveryActions /> : undefined}
      onDiagnose={showRawToggle && onDiagnose ? () => onDiagnose({ message: text, details: diagnosticDetails, reason }) : undefined}
      data-testid="error-message-card"
    >
      {modelGroupRecoveryStop && <ModelGroupRecoveryDetails detail={modelGroupRecoveryStop} />}
    </ErrorNotice>
  );
}
