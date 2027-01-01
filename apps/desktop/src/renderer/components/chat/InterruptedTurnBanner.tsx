import type { AcpActionRequiredDetails } from '@cindy/maker-shared/error-redaction';
import type { ModelGroupRecoveryStop } from '../../../shared/modelGroupRecoveryStop';
import type { ReconnectHandoff } from '../../../shared/agentInputQueue';

import type { OutputLimitDetails } from '@cindy/maker-shared';

import { useMemo, useState } from 'react';
import { CirclePause, Play } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { extractUsageLimitRecoveryHint } from '@/lib/usageLimitRecovery';
import { providerLimitFromMessage } from '@/utils/quotaError';
import type { ToolLoopErrorDetails } from '@cindy/maker-core';
import { codexCompactProxyLimit } from '@cindy/maker-shared/context-overflow-error';
import { ErrorBanner, type ErrorRecoverySwitchOffer, type PendingModelSwitch } from './ErrorBanner';
import { errorReasonI18nKey, isInputLimitGuidance } from './errorReasonI18n';
import type { ErrorDiagnosisSource } from '@/lib/errorDiagnosisPrompt';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Button } from '@/components/ui/button';

export function InterruptedTurnBanner({
  onContinue,
  onDismiss,
  className,
  style,
}: {
  onContinue: () => Promise<void> | void;
  onDismiss: () => void;
  className?: string;
  style?: React.CSSProperties;
}) {
  const { t } = useTranslation();
  const [sending, setSending] = useState(false);

  const handleContinue = async () => {
    if (sending) return;
    setSending(true);
    try {
      await onContinue();
    } finally {
      setSending(false);
    }
  };

  return (
    <ErrorNotice
      className={cn('mx-auto', className)}
      style={style}
      data-testid="interrupted-turn-banner"
      data-banner-kind="interrupted"
      tone="neutral"
      icon={<CirclePause size={16} />}
      message={t('chat.interruptedBanner.text')}
      onDismiss={onDismiss}
      dismissLabel={t('chat.interruptedBanner.dismissTitle')}
      actions={
        <Button
          size="sm"
          compact
          onClick={() => void handleContinue()}
          loading={sending}
          title={t('chat.interruptedBanner.continueTitle')}
        >
          <Play size={12} />
          {t('chat.interruptedBanner.continueAction')}
        </Button>
      }
    />
  );
}

export const ERROR_TAIL_RETRY_TOKEN = '__xdt_error_tail_continue__';

export function ErrorTailErrorBanner({
  failureId,
  pendingModelSwitch,
  onReselectFailedModel,
  onSwitchModelAndRetry,
  modelSwitchedSinceRefusal,
  onChooseComputer,
  modelGroupSwitch,
  providerGroupSwitch,
  errorText,
  savedInterruptedReply,
  onContinue,
  onCompactAndRecover,
  onDismiss,
  dismissOnEscape,
  agentKind,
  remoteHostId,
  agentDeviceId,
  deviceLinkDeviceId,
  modelId,
  pendingModelId,
  providerId,
  contextTokens,
  contextWindow,
  onSwitchToClaudeSubscription,
  onViewBalance,
  errorSourceProviderId,
  errorSourceProviderName,
  silentEncryptedRetryEnabled,
  onForkStripEncrypted,
  forkStripEncryptedRunning,
  onContinueInCopy,
  onDiagnose,
  errorReason,
  errorCreatedAt,
  usageResetAt,
  reconnectHandoff,
  modelGroupRecoveryStop,
  toolLoop,
  outputLimit,
  actionRequired,
  onSilentStopContinue,
  sessionSource,
  className,
  style,
}: {
  errorText: string;
  failureId?: string;
  pendingModelSwitch?: PendingModelSwitch | null;
  onReselectFailedModel?: () => void;
  onSwitchModelAndRetry?: () => void;
  modelSwitchedSinceRefusal?: boolean;
  savedInterruptedReply?: boolean;
  onChooseComputer?: () => void;
  modelGroupSwitch?: ErrorRecoverySwitchOffer | null;
  providerGroupSwitch?: ErrorRecoverySwitchOffer | null;
  onContinue: () => Promise<void> | void;
  onCompactAndRecover?: () => Promise<void> | void;
  onDismiss: () => void;
  dismissOnEscape?: boolean;
  agentKind?: 'cc' | 'codex' | 'pi' | 'acp';
  agentDeviceId?: string | null;
  remoteHostId?: string;
  deviceLinkDeviceId?: string | null;
  modelId?: string;
  pendingModelId?: string;
  providerId?: string | null;
  contextTokens?: number;
  contextWindow?: number;
  onSwitchToClaudeSubscription?: () => Promise<void>;
  onViewBalance?: () => void;
  errorSourceProviderId?: string | null;
  errorSourceProviderName?: string;
  silentEncryptedRetryEnabled?: boolean;
  onForkStripEncrypted?: () => void | Promise<void>;
  forkStripEncryptedRunning?: boolean;
  onContinueInCopy?: () => Promise<void>;
  onDiagnose?: (error: ErrorDiagnosisSource) => void;
  errorReason?: string | null;
  errorCreatedAt?: string | number | null;
  usageResetAt?: number;
  reconnectHandoff?: ReconnectHandoff;
  modelGroupRecoveryStop?: ModelGroupRecoveryStop;
  toolLoop?: ToolLoopErrorDetails;
  outputLimit?: OutputLimitDetails;
  actionRequired?: AcpActionRequiredDetails;
  onSilentStopContinue?: () => void;
  sessionSource?: string | null;
  className?: string;
  style?: React.CSSProperties;
}) {
  const errorKey = errorReasonI18nKey(errorReason, errorText);
  const isPiGroupThrottle = agentKind === 'pi' && errorReason !== 'acp-usage-limit'
    && modelGroupRecoveryStop?.stop === 'candidates-exhausted' && providerLimitFromMessage(errorText) === 'RATE_LIMITED';
  const piGroupRetryAt = isPiGroupThrottle && typeof usageResetAt === 'number' && usageResetAt > Date.now()
    ? usageResetAt : undefined;
  const usageLimitRecovery = useMemo(() => {
    if (isPiGroupThrottle) return null;
    const parsedCreatedAt =
      typeof errorCreatedAt === 'number'
        ? errorCreatedAt
        : typeof errorCreatedAt === 'string'
          ? Date.parse(errorCreatedAt)
          : Number.NaN;
    const anchorMs = Number.isFinite(parsedCreatedAt) && parsedCreatedAt > 0 ? parsedCreatedAt : Date.now();
    return extractUsageLimitRecoveryHint(
      {
        message: errorText,
        ...(errorReason ? { reason: errorReason } : {}),
        usageResetAt,
      },
      anchorMs,
    );
  }, [errorText, errorReason, errorCreatedAt, isPiGroupThrottle, usageResetAt]);

  return (
    <ErrorBanner
      onReselectFailedModel={onReselectFailedModel}
      onSwitchModelAndRetry={onSwitchModelAndRetry}
      modelSwitchedSinceRefusal={modelSwitchedSinceRefusal}
      onChooseComputer={onChooseComputer}
      modelGroupSwitch={modelGroupSwitch}
      providerGroupSwitch={providerGroupSwitch}
      error={errorText}
      failureId={failureId}
      pendingModelSwitch={pendingModelSwitch}
      savedInterruptedReply={savedInterruptedReply}
      retryAsContinuation
      errorReason={errorReason}
      reconnectHandoff={reconnectHandoff}
      modelGroupRecoveryStop={modelGroupRecoveryStop}
      toolLoop={toolLoop}
      outputLimit={outputLimit}
      actionRequired={actionRequired}
      retryText={isInputLimitGuidance(errorKey) ? undefined : ERROR_TAIL_RETRY_TOKEN}
      onContinueAfterError={errorKey === 'chat.errorBanner.acpInlineMediaLimit' || (agentKind === 'codex' && codexCompactProxyLimit(errorText))
        ? async () => onContinue() : undefined}
      onRetry={() => void onContinue()}
      onCompactAndRecover={onCompactAndRecover}
      onCancel={onDismiss}
      dismissOnEscape={dismissOnEscape}
      onSilentStopContinue={onSilentStopContinue}
      usageLimitRecovery={piGroupRetryAt === undefined ? usageLimitRecovery : { resetAtMs: piGroupRetryAt }}
      agentKind={agentKind}
      agentDeviceId={agentDeviceId}
      remoteHostId={remoteHostId}
      deviceLinkDeviceId={deviceLinkDeviceId}
      modelId={modelId}
      pendingModelId={pendingModelId}
      providerId={providerId}
      contextTokens={contextTokens}
      contextWindow={contextWindow}
      onSwitchToClaudeSubscription={onSwitchToClaudeSubscription}
      onViewBalance={onViewBalance}
      errorSourceProviderId={errorSourceProviderId}
      errorSourceProviderName={errorSourceProviderName}
      silentEncryptedRetryEnabled={silentEncryptedRetryEnabled}
      onForkStripEncrypted={onForkStripEncrypted}
      forkStripEncryptedRunning={forkStripEncryptedRunning}
      onContinueInCopy={onContinueInCopy}
      onDiagnose={onDiagnose}
      sessionSource={sessionSource}
      className={className}
      style={style}
    />
  );
}
