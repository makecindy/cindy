import { localizeSubscriptionSelectionError } from '@cindy/maker-shared/subscription-selection';
import { omittedImageName } from '@/lib/omittedImageName';
import { remoteRunInterruptionKey } from '@cindy/maker-shared/synthetic-trigger';
import { ACP_ACTION_REQUIRED_REASON, ACP_POLICY_REFUSAL_REASON, TURN_OUTCOME_UNKNOWN_REASON, type AcpActionRequiredDetails } from '@cindy/maker-shared/error-redaction';
import { ModelGroupRecoveryDetails } from './ModelGroupRecoveryDetails';
import { PluginActionRequiredNotice } from './PluginActionRequiredNotice';
import type { ModelGroupRecoveryStop } from '../../../shared/modelGroupRecoveryStop';
import type { ReconnectHandoff } from '../../../shared/agentInputQueue';
import { localizeOutputLimit } from './outputLimitI18n';
import { type OutputLimitDetails } from '@cindy/maker-shared';
import { isMemberBudgetPaused, isMemberTokenLimitPaused } from '../../../shared/providerShareBudget';
import { isSourceRouteProviderId } from '../../../shared/modelGroups';
import { MANAGED_OLLAMA_PROVIDER_ID } from '../../../shared/localModelRuntime';
import { usageModelSelection } from '../../../shared/usageModelLabel';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { rememberFailedToolModel } from '@/lib/toolFailureRecovery';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import { remoteAgentLimitErrorKey } from '../../../shared/remoteAgentLimits';
import { sharedTaskRecoveryFor } from '../../../shared/sharedTaskRecovery';
import { remoteAppNotRunningI18nKey } from '../../../shared/remoteAppNotRunning';
import { pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines';
import { isPluginEngineProviderIdShape } from '../../../shared/subscriptionAccounts';
import { useCodexRateLimits } from '@/hooks/useCodexRateLimits';
import { useCodexRateLimitReset } from '@/hooks/useCodexRateLimitReset';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import type { NoticeExplainContent } from '@/components/ui/notice-explain-popover';
import { buildChatErrorExplain, formatUsageLimitResetAt, resolveExternalErrorProviderName } from '@/lib/chatErrorExplain';
import { renderProviderErrorExplanation } from './ProviderErrorExplanation';
import { PluginEngineSignInAction, usePluginManagedSignIn } from './PluginEngineSignIn';
import { AutoReviewRecoveryActions } from './AutoReviewRecoveryActions';
import { isSharedTaskPeer } from '@cindy/device-link';
import { readDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { isClaudeSubscriptionProvider, isCodexGatewayWireModel, isOpenAiSubscriptionProvider } from '@cindy/model-providers';
import { useProviders } from '@/hooks/useProviders';

import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { TFunction } from 'i18next';
import { providerDisplayNameById } from '@/lib/providerDisplayName';
import {
  isCodexResumeNotReadyProjectionError,
  isWorkdirMissingProjectionError,
  readRemoteModelWindowRefusal,
  remoteModelWindowPair,
  remoteModelVersionMismatch,
} from '@cindy/maker-shared/agent-input-projection';
import {
  CONTEXT_OVERFLOW_REASON,
  PI_CONTEXT_WINDOW_ESTIMATE_MESSAGE,
  CODEX_LOCAL_REQUEST_BODY_LIMIT_REASON,
  codexCompactProxyLimit,
  isRequestBodyTooLargeAfterRecovery,
  isRequestBodyTooLargeErrorMessage,
} from '@cindy/maker-shared/context-overflow-error';
import {
  canOfferCodexHistoryRecovery,
  ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON,
  isAcpAccountVerificationRequiredError,
  isAcpModelNotOfferedStartupError,
  isAcpSignInRequiredStartupError,
  isAccountUsageLimitReachedText,
  isCindyGatewayProxyTokenInvalidError,
  isProviderSafetyRefusalError,
  isTlsCertificateError,
  isResponsesLiteParallelToolCallsError,
  isRemoteCompactEncryptedContentError,
  parseAgentErrorCode,
  parseGeminiInputRateLimit,
  PROVIDER_SAFETY_REFUSAL_REASON,
  REQUEST_BUDGET_EXCEEDED_REASON,
  localizeUnavailableModelGroup,
  reservedQuotaHold,
  requiresAgentErrorConfigurationChange,
  isRemoteAgentResumeRejectedError,
  isClaudeSessionOwnerRefusedError,
} from '@cindy/maker-shared/error-redaction';
import { chatRemoteErrorGuidanceKey, hasAutoReviewRecoveryActions } from '@/lib/autoReviewUnavailableGuidance';
import { AlertCircle, ArrowRightLeft, Check, Split, Play, RotateCcw, RefreshCw, Timer, Wallet } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { Spinner } from '@/components/ui/spinner';
import { modelSwitchErrorText } from '@/utils/modelSwitchError';
import { extractIpcError } from '@/utils/ipcError';
import { parseAttachmentSourceUnavailable } from '../../../shared/attachmentSafety';
import { buildCodexSyncWarning } from '@/utils/codexAuthSync';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useCodexRuntimeRoute } from '@/hooks/useCodexRuntimeRoute';
import { isChatGptConnectionConnected, useCodexAuth } from '@/hooks/useCodexAuth';
import {
  isCodexSessionExpiredError,
  useCodexSessionExpiredPrompt,
} from '@/hooks/useCodexSessionExpiredPrompt';
import { codexRecoveryActionKey, codexRecoveryDescriptionKey } from '@/hooks/codexAuthRecovery';
import { cn } from '@/lib/utils';
import { isAppInteractionLocked } from '@/lib/appInteractionLock';
import { isInvalidEncryptedContentError } from '@/utils/encryptedContentError';
import { isNetworkishErrorMessage, parseReconnectAttemptMessage } from '@/utils/networkError';
import { isOverloadErrorMessage, parseOverloadRetryProgress } from '@/utils/overloadError';
import {
  isStreamInterruptedErrorMessage,
} from '@/utils/streamInterruptError';
import { providerLimitFromMessage, providerRateLimitText } from '@/utils/quotaError';
import { parseUpstreamStatusError } from '@/utils/upstreamStatusError';
import { parseTerminalRateLimitRetryProgress } from '@/utils/rateLimitRetry';
import type { UsageLimitRecoveryHint } from '@/lib/usageLimitRecovery';
import { errorReasonI18nKey as resolveErrorReasonI18nKey, isInputLimitGuidance, localizeCodexLocalRequestBodyLimit, localizeReconnectStall, localizeSafetyRefusal, requiresDifferentModel } from './errorReasonI18n';
import { isCodexSharedAuthLinkUnavailableError } from '../../../shared/codexAuthReason';
import { getToolLoopFailureDetails, getToolLoopI18nKey } from './toolLoopI18n';
import {
  CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON,
  CLAUDE_SUBSCRIPTION_OPUS_PLAN_MISMATCH_REASON,
} from '../../../shared/claudeGatewayError';
import {
  isImageInputUnsupportedError,
  isModelImageInputUnsupportedError,
  isPiImageInputUnsupportedError,
} from '../../../shared/inputError';
import type { ToolLoopErrorDetails } from '@cindy/maker-core';
import type { ErrorDiagnosisSource } from '@/lib/errorDiagnosisPrompt';
import type { AgentSwitchIntentRecord } from '@/lib/makerChatStore';

export interface ErrorRecoverySwitchOffer { label: string; onSwitch: () => Promise<boolean> }
export type PendingModelSwitch = Pick<AgentSwitchIntentRecord, 'model' | 'preparation'>;

export function localizePiContextWindowBudget(t: TFunction, reason: string | null | undefined, message: string) {
  if (reason !== CONTEXT_OVERFLOW_REASON || !message.startsWith(PI_CONTEXT_WINDOW_ESTIMATE_MESSAGE)) return;
  const details = /^ Estimated input: (\d+) tokens\. Available input: (\d+) tokens \((\d+) window, (\d+) reserved for output\)\.$/
    .exec(message.slice(PI_CONTEXT_WINDOW_ESTIMATE_MESSAGE.length));
  if (!details) return;
  const [estimatedInput, availableInput, contextWindow, outputReserve] = details.slice(1).map(Number);
  if (![estimatedInput, availableInput, contextWindow, outputReserve].every(Number.isSafeInteger)) return;
  return t('chat.errorBanner.piContextWindowBudget', { estimatedInput, availableInput, contextWindow, outputReserve });
}

interface ErrorBannerProps {
  onUseReservedQuota?: () => Promise<void>;
  onReselectFailedModel?: () => void;
  onSwitchModelAndRetry?: () => void;
  modelSwitchedSinceRefusal?: boolean;
  onChooseComputer?: () => void;
  onResendAfterReroute?: () => void;
  error: string;
  failureId?: string;
  pendingModelSwitch?: PendingModelSwitch | null;
  savedInterruptedReply?: boolean;
  failedInputHasAttachments?: boolean;
  retryAsContinuation?: boolean;
  errorReason?: string | null;
  actionRequired?: AcpActionRequiredDetails;
  reconnectHandoff?: ReconnectHandoff;
  modelGroupRecoveryStop?: ModelGroupRecoveryStop;
  toolLoop?: ToolLoopErrorDetails | null;
  outputLimit?: OutputLimitDetails | null;
  retryText?: string | null;
  onRetry: (text: string, confirmedRecoveryClientId?: string | null) => void;
  getRecoveryClientId?: () => string | null;
  queuedSendRecovery?: boolean;
  inputNotDispatched?: boolean;
  failedLocalCodexProviderId?: string;
  onContinueAfterError?: () => Promise<void>;
  onCompactAndRecover?: () => Promise<void> | void;
  onCancel?: () => void;
  dismissOnEscape?: boolean;
  onSilentStopContinue?: () => void;
  usageLimitWait?: { resumeAt: number } | null;
  networkRecoveryWait?: { expiresAt: number; reason?: 'network' | 'remote-device' } | null;
  onCancelUsageLimitWait?: () => void;
  modelGroupSwitch?: ErrorRecoverySwitchOffer | null;
  providerGroupSwitch?: ErrorRecoverySwitchOffer | null;
  usageLimitRecovery?: UsageLimitRecoveryHint | null;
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
  errorSourceProviderPending?: boolean;
  errorSourceProviderName?: string;
  silentEncryptedRetryEnabled?: boolean;
  onForkStripEncrypted?: () => void | Promise<void>;
  forkStripEncryptedRunning?: boolean;
  onContinueInCopy?: () => Promise<void>;
  onDiagnose?: (error: ErrorDiagnosisSource) => void;
  isRecoverable?: boolean;
  sessionSource?: string | null;
  style?: React.CSSProperties;
  className?: string;
}

function isPiModelUnavailableStartupError(message: string): boolean {
  return /^(?:LAZY_CREATE_FAILED|REHYDRATE_FAILED): Model '[A-Za-z0-9][\w.-]*(?:\/[A-Za-z0-9][\w.-]*)*' is unavailable in the current Pi catalog\.(?: Choose a different model for this task\.)?(?![\s\S])/.test(message);
}

function OpenAiConnectionSettingsAction({ providerId }: { providerId: string }) {
  const navigate = useNavigate();
  const { t } = useTranslation();
  return (
    <Button size="sm" compact type="button" data-split-pane-route-action=""
      onClick={() => navigate(`/settings?tab=providers&connect=${encodeURIComponent(providerId)}`)}>
      {t('logic.confirm.goToSettings')}
    </Button>
  );
}

function useToolFailureModelChanged(
  failureId: string | undefined,
  modelId: string | undefined,
  pendingModelSwitch?: PendingModelSwitch | null,
) {
  const model = failureId && modelId ? usageModelSelection(modelId).servingUsageId : '';
  const owner = getDataOwnerGeneration();
  const [failed, setFailed] = useState<{ owner: typeof owner; id: string; model: string } | null>(null);
  useEffect(() => {
    if (!failureId || !model) return;
    const original = rememberFailedToolModel(owner, failureId, model);
    setFailed({ owner, id: failureId, model: original });
  }, [owner, failureId, model]);
  if (!failed || failed.owner !== owner || failed.id !== failureId || pendingModelSwitch?.preparation) return false;
  const selectedModel = pendingModelSwitch ? usageModelSelection(pendingModelSwitch.model).servingUsageId : model;
  return !!selectedModel && failed.model !== selectedModel;
}

export function ErrorBanner({
  onUseReservedQuota,
  onReselectFailedModel,
  onSwitchModelAndRetry,
  modelSwitchedSinceRefusal = false,
  onChooseComputer,
  onResendAfterReroute,
  error,
  failureId,
  pendingModelSwitch,
  savedInterruptedReply,
  failedInputHasAttachments,
  retryAsContinuation,
  errorReason,
  actionRequired,
  reconnectHandoff,
  modelGroupRecoveryStop,
  toolLoop,
  outputLimit,
  retryText,
  onRetry,
  getRecoveryClientId,
  queuedSendRecovery,
  inputNotDispatched = false,
  failedLocalCodexProviderId,
  onContinueAfterError,
  onCompactAndRecover,
  onCancel,
  dismissOnEscape = false,
  onSilentStopContinue,
  usageLimitWait,
  networkRecoveryWait,
  onCancelUsageLimitWait,
  usageLimitRecovery,
  modelGroupSwitch,
  providerGroupSwitch,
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
  errorSourceProviderPending = false,
  errorSourceProviderName,
  silentEncryptedRetryEnabled = false,
  onForkStripEncrypted,
  forkStripEncryptedRunning = false,
  onContinueInCopy,
  onDiagnose,
  isRecoverable = false,
  sessionSource,
  style,
  className,
}: ErrorBannerProps) {
  const { t, i18n } = useTranslation();
  const bannerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!dismissOnEscape || !onCancel) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        isAppInteractionLocked() ||
        document.body.dataset.appShortcutRecording === '1'
      ) {
        return;
      }
      if (!bannerRef.current?.checkVisibility({ checkVisibilityCSS: true })) return;
      if (
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], ' +
            '[data-radix-popper-content-wrapper], [data-morph-side]',
        )
      ) {
        return;
      }
      event.preventDefault();
      onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [dismissOnEscape, onCancel]);
  const { confirm } = useConfirmDialog();
  const promptCodexSessionExpired = useCodexSessionExpiredPrompt({
    confirmBeforeLogin: false,
  });
  const isAnyRemoteSession = Boolean(remoteHostId) || Boolean(deviceLinkDeviceId);
  const isLocalAuthSession = !isAnyRemoteSession && !agentDeviceId;
  const { authInjection: codexAuthInjection } = useCodexRuntimeRoute({
    enabled: agentKind === 'codex' && isLocalAuthSession,
  });
  const [syncing, setSyncing] = useState(false);
  const [syncedSinceError, setSyncedSinceError] = useState(false);
  useEffect(() => {
    setSyncedSinceError(false);
  }, [error, isAnyRemoteSession, remoteHostId]);

  const isProviderSafetyRefusal =
    errorReason === PROVIDER_SAFETY_REFUSAL_REASON ||
    isProviderSafetyRefusalError(error, errorReason);
  const isWorkdirMissing = isWorkdirMissingProjectionError(error);
  const isCredentialSwitchBusy = error.startsWith('CREDENTIAL_SWITCH_BUSY:');
  const isAccountBoundaryPending =
    /Ghost skill projection (?:is not stable|is quarantined)|projection boundary lock is busy/.test(
      error,
    );
  const isCodexThreadStale = /thread not found/i.test(error);
  const isCodexFallbackMetadataStale =
    agentKind === 'codex' && isLocalAuthSession && /native fallback metadata changed/i.test(error);
  const isCodexAppServerForceRetired =
    errorReason === 'app-server-force-retired' ||
    (agentKind === 'codex' && /app-server force-retired:/i.test(error));
  const isCodexSharedAuthLinkUnavailable =
    !isProviderSafetyRefusal &&
    agentKind === 'codex' &&
    isCodexSharedAuthLinkUnavailableError(error);
  const showInvalidEncryptedContentRecovery =
    agentKind === 'codex' &&
    !isRemoteCompactEncryptedContentError(error, errorReason) &&
    !isAnyRemoteSession &&
    !agentDeviceId &&
    isInvalidEncryptedContentError(error);
  const hideRetryForEncryptedRecovery = showInvalidEncryptedContentRecovery && !silentEncryptedRetryEnabled && Boolean(onForkStripEncrypted);
  const showHistoryRecovery = Boolean(onForkStripEncrypted) && !isSharedTaskPeer(deviceLinkDeviceId) && canOfferCodexHistoryRecovery({
    message: error, agentKind, remoteHostId, agentDeviceId, running: isRecoverable,
  });
  const isOversizedHistoryError =
    agentKind === 'codex' && errorReason === 'codex_history_oversized';
  const compactLimit = agentKind === 'codex' && !errorReason && isLocalAuthSession && sessionSource === 'desktop'
    ? codexCompactProxyLimit(error) : undefined;
  const localRequestBodyLimit = localizeCodexLocalRequestBodyLimit(t, errorReason, error);
  const isLocalCompanionPi =
    sessionSource === 'bot' && agentKind === 'pi' && !isAnyRemoteSession && !agentDeviceId;
  const isCompanionRequestTooLarge =
    isLocalCompanionPi && isRequestBodyTooLargeErrorMessage(error);
  const isCompanionRequestStillTooLarge =
    isCompanionRequestTooLarge && isRequestBodyTooLargeAfterRecovery(error);
  const showCompactAndRecover =
    isCompanionRequestTooLarge && Boolean(onCompactAndRecover) && !isRecoverable;
  const isSshRemoteSession = Boolean(remoteHostId);
  const isAcpUsageLimit = errorReason === 'acp-usage-limit';
  const normalizedProviderId = providerId?.trim() || null;
  const explicitErrorSourceProviderId = errorSourceProviderId?.trim() || null;
  const authProviderId = explicitErrorSourceProviderId || normalizedProviderId;
  const geminiLimit = isProviderSafetyRefusal ? null : parseGeminiInputRateLimit(error);
  const remoteErrorCode = parseAgentErrorCode(error)?.code;
  const providerLimit = !isProviderSafetyRefusal && !isAcpUsageLimit && geminiLimit === null
    ? providerLimitFromMessage(error) : undefined;
  const isQuotaExhausted = providerLimit === 'QUOTA_EXCEEDED';
  const isGatewayQuotaExhausted =
    (errorSourceProviderId?.trim() || null) === 'xd' &&
    Boolean(onViewBalance) &&
    isQuotaExhausted &&
    remoteErrorCode !== 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED' &&
    remoteErrorCode !== 'REMOTE_AGENT_GROUP_USAGE_LIMIT' &&
    !isMemberBudgetPaused(error) &&
    !isMemberTokenLimitPaused(error);
  const { providers: errorProviders, refetch: refreshErrorProviders } = useProviders();
  const selectedOpenAiAccount = errorProviders.find((provider) => provider.id === authProviderId);
  const independentOpenAiAccount = selectedOpenAiAccount?.auth.native === 'codex';
  const [accountReconnecting, setAccountReconnecting] = useState(false);
  const hasExplicitOpenAiProvider = authProviderId === 'openai' || isOpenAiSubscriptionProvider(selectedOpenAiAccount);
  const hasImplicitOpenAiProvider =
    authProviderId === null &&
    codexAuthInjection !== 'provider-oauth' &&
    !isCodexGatewayWireModel(modelId) &&
    !modelId?.startsWith('xai/');
  const isCodexOpenAiSource =
    agentKind === 'codex' && (hasExplicitOpenAiProvider || hasImplicitOpenAiProvider);
  const isCodexAuthMissing =
    !isProviderSafetyRefusal &&
    agentKind === 'codex' &&
    isCodexOpenAiSource &&
    /\b401\b|Missing bearer/i.test(error);
  const isCodexRemoteAuthMissing = isCodexAuthMissing && !!remoteHostId;
  const isCodexLocalOAuthAuthMissing =
    isCodexAuthMissing && isLocalAuthSession &&
    (hasExplicitOpenAiProvider || codexAuthInjection === 'oauth-bearer');
  const isClaudeChatgptBridgeModel =
    (agentKind === 'cc' || agentKind === 'pi') &&
    (hasExplicitOpenAiProvider || authProviderId === null) &&
    !!modelId &&
    modelId.startsWith('chatgpt/');
  const isOpenAiConnectionExpired =
    !isProviderSafetyRefusal &&
    isLocalAuthSession &&
    ((isCodexOpenAiSource && isCodexSessionExpiredError(error)) ||
      (isClaudeChatgptBridgeModel && isCodexSessionExpiredError(error)));
  const isDefaultCodexDisconnected =
    isLocalAuthSession && isCodexOpenAiSource && !isProviderSafetyRefusal &&
    (authProviderId === null || authProviderId === 'openai') &&
    /\bcodex not authenticated: user_disconnected\b/.test(error);
  const canReloginLocalCodex =
    isLocalAuthSession && (isCodexSharedAuthLinkUnavailable || isDefaultCodexDisconnected);
  const codexStartupAuthBlocked = agentKind === 'codex' && inputNotDispatched && !isRecoverable
    && (error === 'LAZY_CREATE_FAILED: codex not authenticated: no_oauth'
      || error === 'REHYDRATE_FAILED: codex not authenticated: no_oauth');
  const localStartupAuthProvider = codexStartupAuthBlocked && isLocalAuthSession
    && failedLocalCodexProviderId === normalizedProviderId && normalizedProviderId === authProviderId && hasExplicitOpenAiProvider
    ? normalizedProviderId : null;
  const isOpenAiAuthFailure = isOpenAiConnectionExpired || isCodexLocalOAuthAuthMissing;
  const {
    state: openAiAuthState,
    reconnectCredentialScope,
    recoveryCheck: openAiRecoveryCheck,
    refresh: refreshOpenAiAuth,
    triggerLogin: triggerCodexLogin,
  } = useCodexAuth({
    enabled: (isOpenAiAuthFailure || canReloginLocalCodex) && !independentOpenAiAccount,
    recoveryHint: isOpenAiAuthFailure ? { reason: error } : undefined,
  });
  const openAiConnectionRecoveredSinceError =
    isOpenAiAuthFailure && (independentOpenAiAccount
      ? isOpenAiConnectionExpired && selectedOpenAiAccount?.connected === true
      : isChatGptConnectionConnected(openAiAuthState, false));
  const openAiReconnectRequired = isOpenAiConnectionExpired && !openAiConnectionRecoveredSinceError;
  const [sharedLinkLoginBusy, setSharedLinkLoginBusy] = useState(false);
  const openAiAuthLoading = openAiAuthState.kind === 'loading';
  const openAiLoginPending = openAiAuthState.kind === 'login-pending';
  const openAiRecoveryBusy =
    independentOpenAiAccount ? accountReconnecting : openAiAuthLoading || openAiRecoveryCheck === 'checking' || openAiLoginPending;
  const openAiCredentialScope = independentOpenAiAccount ? 'instance-isolated' :
    openAiAuthState.kind === 'reconnect-required'
      ? (openAiAuthState.credentialScope ?? 'unknown')
      : (reconnectCredentialScope ?? 'unknown');
  const reconnectAttempt = isProviderSafetyRefusal ? null : parseReconnectAttemptMessage(error);
  const certificateFailure = isTlsCertificateError(error, errorReason);
  const isNetworkishError =
    !isProviderSafetyRefusal && (reconnectAttempt !== null || isNetworkishErrorMessage(error));
  const isOverloadError =
    !isProviderSafetyRefusal && isOverloadErrorMessage(error, undefined, errorReason);
  const isStreamInterrupted =
    !isProviderSafetyRefusal && isStreamInterruptedErrorMessage(error, errorReason);
  const upstreamStatusError = !isProviderSafetyRefusal ? parseUpstreamStatusError(error) : null;
  const showSavedInterruptedReply = savedInterruptedReply && !isRecoverable && !isProviderSafetyRefusal;
  const continueSavedReply = showSavedInterruptedReply && retryAsContinuation;
  const reasonKey = resolveErrorReasonI18nKey(errorReason, error, sessionSource);
  const toolModelChanged = useToolFailureModelChanged(
    reasonKey === 'chat.errorBanner.modelToolsUnsupported' ? failureId : undefined,
    modelId,
    pendingModelSwitch,
  );
  const ollamaContextNearLimit =
    !reasonKey
    && !errorSourceProviderPending
    && agentKind === 'pi'
    && isLocalAuthSession
    && (explicitErrorSourceProviderId ?? normalizedProviderId) === MANAGED_OLLAMA_PROVIDER_ID
    && /No user query found in messages\.?/i.test(error)
    && typeof contextTokens === 'number'
    && Number.isFinite(contextTokens)
    && contextTokens > 0
    && typeof contextWindow === 'number'
    && Number.isFinite(contextWindow)
    && contextWindow > 0
    && contextTokens >= contextWindow * 0.75;
  const errorReasonI18nKey = toolModelChanged ? 'chat.errorBanner.replyFailed'
    : ollamaContextNearLimit ? 'chat.errorBanner.piOllamaContextNearLimit'
    : failedInputHasAttachments && errorReason === TURN_OUTCOME_UNKNOWN_REASON ? 'chat.errorBanner.turnOutcomeUnknownWithAttachments'
    : reasonKey;
  const mediaLimit = errorReasonI18nKey === 'chat.errorBanner.acpInlineMediaLimit';
  const continueWithText = mediaLimit && agentKind === 'acp' && isLocalAuthSession && sessionSource === 'desktop'
    && !window.electronAPI?.hostClientMode && !isRecoverable && !inputNotDispatched && !queuedSendRecovery && !!onContinueAfterError;
  const historyErrorKey =
    mediaLimit
    || errorReasonI18nKey === 'chat.errorBanner.piRetryHistoryUnavailable'
    || errorReasonI18nKey === 'chat.errorBanner.piRetryContextUnavailable'
    || errorReasonI18nKey === 'chat.errorBanner.piRetryContextCompactionNoop'
    || errorReasonI18nKey === 'chat.errorBanner.piRetryHistoryTooLarge'
    || errorReasonI18nKey === 'chat.errorBanner.acpImagePromptTooLarge'
      ? errorReasonI18nKey
      : undefined;
  const toolLoopI18nKey =
    errorReason === 'tool_use_loop_detected' ? getToolLoopI18nKey(toolLoop) : undefined;
  const toolLoopFailureDetails =
    errorReason === 'tool_use_loop_detected' ? getToolLoopFailureDetails(toolLoop, t) : undefined;
  const localizedReasonError =
    errorReason === 'output-limit'
      ? localizeOutputLimit(t, outputLimit)
      : toolLoopI18nKey && toolLoop
        ? t(toolLoopI18nKey, { count: toolLoop.count })
        : errorReasonI18nKey
          ? localizePiContextWindowBudget(t, errorReason, error) ?? t(errorReasonI18nKey)
          : undefined;
  const ipcRefusal = extractIpcError(new Error(error));
  const attachmentSourceUnavailable = parseAttachmentSourceUnavailable(ipcRefusal);
  const isAttachmentSourceUnavailable = attachmentSourceUnavailable !== null;
  const unavailableAttachmentName = attachmentSourceUnavailable?.name;
  const remoteWindow = readRemoteModelWindowRefusal(ipcRefusal?.code === 'PRECONDITION_FAILED' ? ipcRefusal.message : error);
  const windowRefused = ipcRefusal?.code === 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN';
  const usageUnknown = ipcRefusal?.code === 'MODEL_CONTEXT_USAGE_UNKNOWN';
  const companionModelRequired = ipcRefusal?.code === 'PRECONDITION_FAILED'
    && ipcRefusal.message.replace(/^\[PRECONDITION_FAILED\]\s*/, '').trim() === '请先选择已开启的伙伴模型';
  const byokBindingRemoved = errorReason === ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON;
  const modelChangeRequired = requiresDifferentModel(errorReasonI18nKey);
  const acpModelNotOffered = agentKind === 'acp' && inputNotDispatched && !isRecoverable
    && isAcpModelNotOfferedStartupError(error);
  const piModelUnavailable = agentKind === 'pi' && inputNotDispatched && !isRecoverable
    && isPiModelUnavailableStartupError(error);
  const reselectRequired = windowRefused || companionModelRequired || byokBindingRemoved || modelChangeRequired;
  const reselectModel = reselectRequired || remoteWindow || usageUnknown || acpModelNotOffered || piModelUnavailable ? onReselectFailedModel : undefined;
  const preconditionMessage = ipcRefusal?.code === 'PRECONDITION_FAILED' ? ipcRefusal.message : undefined;
  const isRemoteResumeRejected = isRemoteAgentResumeRejectedError(error);
  const isAttachmentAccessDenied = remoteErrorCode === 'DEVICE_LINK_MEDIA_ACCESS_DENIED';
  const remoteErrorKey = (isRemoteResumeRejected ? 'chat.remoteError.REMOTE_AGENT_RESUME_UNAVAILABLE' : null)
    ?? (isMemberTokenLimitPaused(error) ? 'providerShare.memberTokenLimit.paused' : null)
    ?? (isMemberBudgetPaused(error) ? 'providerShare.memberBudget.paused' : null) ?? remoteAgentLimitErrorKey(error) ?? chatRemoteErrorGuidanceKey(remoteErrorCode, sessionSource, error);
  const reserveHold = onUseReservedQuota && !isRecoverable ? reservedQuotaHold(error) : null;
  const remoteGuidance = (reserveHold
    ? t(reserveHold === 'belowReserve' ? 'subscriptionAccounts.reserve.held' : 'subscriptionAccounts.reserve.unreadable')
    : localizeUnavailableModelGroup(error, t))
    ?? (remoteErrorKey && i18n.exists(remoteErrorKey) ? t(remoteErrorKey) : undefined);
  const terminalRateLimitRetryProgress = isRecoverable ? parseTerminalRateLimitRetryProgress(error, errorReason) : null;
  const explicitErrorSourceProvider = explicitErrorSourceProviderId
    ? errorProviders.find((provider) => provider.id === explicitErrorSourceProviderId)
    : undefined;
  const isNonCodexUsageLimitSource =
    errorReason === 'acp-usage-limit'
    || (explicitErrorSourceProviderId !== null && (
      explicitErrorSourceProviderId === 'anthropic'
      || explicitErrorSourceProviderId.startsWith('anthropic-')
      || explicitErrorSourceProviderId === 'xd'
      || isPluginEngineProviderIdShape(explicitErrorSourceProviderId)
    ))
    || isClaudeSubscriptionProvider(explicitErrorSourceProvider)
    || explicitErrorSourceProvider?.agents?.includes('codex') === false;
  const isCodexUsageLimitError =
    agentKind === 'codex'
    && !isNonCodexUsageLimitSource
    && usageLimitRecovery?.isAccountUsageLimit === true
    && remoteErrorCode !== 'REMOTE_AGENT_GROUP_USAGE_LIMIT';
  const codexResetProviderId = authProviderId ?? 'openai';
  const canReadCodexResetCredits =
    !isSourceRouteProviderId(authProviderId) &&
    (authProviderId === null ||
      authProviderId === 'openai' ||
      (selectedOpenAiAccount?.auth?.native === 'codex' && !selectedOpenAiAccount.subscriptionPool));
  const { snapshot: resetSnapshot, refresh: refreshResets } = useCodexRateLimits(
    isCodexUsageLimitError && isCodexOpenAiSource && canReadCodexResetCredits && !isAnyRemoteSession && !agentDeviceId,
    codexResetProviderId,
  );
  const manualReset = useCodexRateLimitReset(resetSnapshot, refreshResets, codexResetProviderId);
  const usageLimitResetAt = formatUsageLimitResetAt(usageLimitRecovery?.resetAtMs, i18n?.resolvedLanguage ?? i18n?.language);
  const isOrganizationCodexPlan = ['business', 'enterprise', 'team'].includes(
    usageLimitRecovery?.planType?.toLowerCase() ?? '',
  );
  const usageLimitResumeAt = (() => {
    if (!usageLimitWait || !Number.isFinite(usageLimitWait.resumeAt)) return null;
    const resumeDate = new Date(usageLimitWait.resumeAt);
    const sameDay = resumeDate.toDateString() === new Date().toDateString();
    return new Intl.DateTimeFormat(
      i18n?.resolvedLanguage ?? i18n?.language,
      sameDay ? { timeStyle: 'short' } : { dateStyle: 'medium', timeStyle: 'short' },
    ).format(resumeDate);
  })();
  const isAccountUsageLimit =
    !isProviderSafetyRefusal &&
    (isAcpUsageLimit || isAccountUsageLimitReachedText(error)
      || (!isRecoverable && providerLimit !== 'RATE_LIMITED' && usageLimitRecovery?.resetAtMs != null));
  const isReconnectStalled = errorReason === 'codex_reconnect_stalled';
  const isSilentStopExhausted = errorReason === 'silent-stop-exhausted';
  const isClaudeGatewayOpusPlanMismatch = errorReason === CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON;
  const isClaudeSubscriptionOpusPlanMismatch =
    errorReason === CLAUDE_SUBSCRIPTION_OPUS_PLAN_MISMATCH_REASON;
  const isGatewayProxyTokenInvalid = isCindyGatewayProxyTokenInvalidError({
    reason: errorReason,
    message: error,
    providerId: errorSourceProviderId?.trim() || providerId?.trim() || null,
  });
  const safetyRefusalNeedsModelSwitch = isProviderSafetyRefusal && !modelSwitchedSinceRefusal;
  const blockMediaRetry = mediaLimit && (!agentKind || agentKind === 'acp') && !continueWithText;
  const hideRetryBase = errorReason === TURN_OUTCOME_UNKNOWN_REASON || blockMediaRetry || isAttachmentSourceUnavailable || modelChangeRequired || byokBindingRemoved || (reselectRequired && !!reselectModel) ||
    (remoteErrorCode === 'REMOTE_AGENT_RESUME_UNAVAILABLE' && !(isRemoteResumeRejected && onResendAfterReroute)) ||
    remoteErrorCode === 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED' ||
    isMemberBudgetPaused(error) || isMemberTokenLimitPaused(error) ||
    (isRemoteResumeRejected && !onResendAfterReroute) ||
    isSilentStopExhausted ||
    isClaudeGatewayOpusPlanMismatch ||
    isGatewayProxyTokenInvalid ||
    isCodexThreadStale ||
    hideRetryForEncryptedRecovery ||
    isOversizedHistoryError ||
    errorReason === CODEX_LOCAL_REQUEST_BODY_LIMIT_REASON ||
    isCompanionRequestTooLarge ||
    (isCodexRemoteAuthMissing && !syncedSinceError) ||
    openAiReconnectRequired ||
    (isCodexLocalOAuthAuthMissing && !independentOpenAiAccount && !openAiConnectionRecoveredSinceError);
  const isSessionOwnerRefused = isClaudeSessionOwnerRefusedError(error, errorReason);
  const hideRetry = hideRetryBase || safetyRefusalNeedsModelSwitch || errorReason === REQUEST_BUDGET_EXCEEDED_REASON
    || (isSessionOwnerRefused && Boolean(providerGroupSwitch ?? modelGroupSwitch));
  const safeRetryText = !compactLimit && !continueWithText && !hideRetry && retryText ? retryText : null;
  const switchRetryText = !compactLimit && !continueWithText && !hideRetryBase && retryText ? retryText : null;
  const canRetryQueueHead = queuedSendRecovery && Boolean(safeRetryText) && !isRecoverable;
  let showQueuedSendRecovery = canRetryQueueHead && remoteErrorCode === 'REMOTE_AGENT_UNAVAILABLE'
    && Boolean(agentDeviceId && !isProviderShareAgentDeviceId(agentDeviceId));
  const continueFallbackAllowed =
    !isRecoverable && !isInputLimitGuidance(errorReasonI18nKey) && !requiresAgentErrorConfigurationChange(error);
  const resendAfterReroute = isRemoteResumeRejected && !hideRetry ? onResendAfterReroute : undefined;
  const retryAction = resendAfterReroute ?? (safeRetryText
    ? () => onRetry(safeRetryText)
    : !hideRetry && continueFallbackAllowed
      ? onContinueAfterError : undefined);
  const switchRetryAction = switchRetryText
    ? () => onRetry(switchRetryText)
    : !hideRetryBase && continueFallbackAllowed
      ? onContinueAfterError : undefined;
  const retryInFlight = useRef(false);
  const [retrying, setRetrying] = useState(false);
  const executeRetry = async (
    textToRetry: string | null,
    action: (() => void | Promise<void>) | undefined,
    capturedRecoveryClientId?: string | null,
  ) => {
    if (!action || retryInFlight.current) return;
    if (textToRetry) {
      if (capturedRecoveryClientId !== undefined) {
        onRetry(textToRetry, capturedRecoveryClientId);
      } else if (getRecoveryClientId) {
        onRetry(textToRetry, getRecoveryClientId());
      } else {
        onRetry(textToRetry);
      }
      return;
    }
    retryInFlight.current = true;
    setRetrying(true);
    try {
      await action();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      retryInFlight.current = false;
      setRetrying(false);
    }
  };
  const continueLabel = continueWithText ? t('chat.errorBanner.continueWithText')
    : isReconnectStalled ? t('chat.errorBanner.silentStopContinueTitle')
    : compactLimit || continueSavedReply ? t('chat.interruptedBanner.continueAction') : undefined;
  const handleRetry = (capturedRecoveryClientId?: string | null) =>
    executeRetry(safeRetryText, retryAction, capturedRecoveryClientId);
  const recoverySwitch = providerGroupSwitch ?? modelGroupSwitch;
  const [switchingRecoverySource, setSwitchingRecoverySource] = useState(false);
  const handleRecoverySwitch = async () => {
    if (!recoverySwitch || switchingRecoverySource || retryInFlight.current) return;
    const capturedRecoveryClientId = getRecoveryClientId ? getRecoveryClientId() : undefined;
    retryInFlight.current = true;
    setSwitchingRecoverySource(true);
    let switched = false;
    try {
      switched = await recoverySwitch.onSwitch();
    } catch {
    } finally {
      retryInFlight.current = false;
      setSwitchingRecoverySource(false);
    }
    if (switched && !providerGroupSwitch) {
      await executeRetry(switchRetryText, switchRetryAction, capturedRecoveryClientId);
    }
  };
  const [releasingReserve, setReleasingReserve] = useState(false);
  const handleUseReservedQuota = async () => {
    if (!onUseReservedQuota || releasingReserve || retryInFlight.current) return;
    const capturedRecoveryClientId = getRecoveryClientId ? getRecoveryClientId() : undefined;
    retryInFlight.current = true;
    setReleasingReserve(true);
    let released = false;
    try {
      await onUseReservedQuota();
      released = true;
    } catch {
      toast.error(t('subscriptionAccounts.reserve.useFailed'));
    } finally {
      retryInFlight.current = false;
      setReleasingReserve(false);
    }
    if (released) await handleRetry(capturedRecoveryClientId);
  };
  const [copying, setCopying] = useState(false);
  const compactRecoverInFlight = useRef(false);
  const [recoveringCompact, setRecoveringCompact] = useState(false);
  const handleCompactAndRecover = async () => {
    if (!onCompactAndRecover || compactRecoverInFlight.current) return;
    compactRecoverInFlight.current = true;
    setRecoveringCompact(true);
    try {
      await onCompactAndRecover();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      compactRecoverInFlight.current = false;
      setRecoveringCompact(false);
    }
  };
  const handleContinueInCopy = async () => {
    if (!onContinueInCopy || copying) return;
    setCopying(true);
    await onContinueInCopy().catch(() => undefined);
    setCopying(false);
  };
  const [switchingClaudeSubscription, setSwitchingClaudeSubscription] = useState(false);
  useEffect(() => {
    setSwitchingClaudeSubscription(false);
  }, [error]);

  const sharedRecoveryReason =
    isCodexUsageLimitError || isProviderSafetyRefusal
      ? undefined
      : sharedTaskRecoveryFor(error, agentDeviceId);
  const pluginSignInProviderId =
    isLocalAuthSession && !sharedRecoveryReason
    && ((errorReason === 'acp-auth-required' && !isAcpAccountVerificationRequiredError(error, errorReason))
      || parseAgentErrorCode(error)?.code === 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED'
      || isAcpSignInRequiredStartupError(error))
      ? authProviderId
      : null;
  const pluginEngineSignInKey = pluginEngineKeyFromProviderId(pluginSignInProviderId);
  const pluginManagedSignIn = usePluginManagedSignIn(pluginSignInProviderId, error, errorReason);
  const accountGuidance = pluginManagedSignIn
    ? t('chat.errorBanner.pluginLoginRequired', { pluginName: pluginManagedSignIn.name })
    : localizeSubscriptionSelectionError(error, t, i18n.resolvedLanguage ?? i18n.language);
  const externalErrorProviderId = errorReason === 'acp-usage-limit'
    ? (explicitErrorSourceProviderId ?? (isPluginEngineProviderIdShape(normalizedProviderId) ? normalizedProviderId : null))
    : authProviderId;
  const externalProviderName = resolveExternalErrorProviderName({
    providerId: externalErrorProviderId,
    providerName: errorSourceProviderName,
    providers: errorProviders,
  });
  const quotaSourceProviderId = errorSourceProviderId?.trim() || null;
  const quotaProviderName = resolveExternalErrorProviderName({
    providerId: quotaSourceProviderId,
    providers: errorProviders,
  });
  const remoteRunKey = remoteRunInterruptionKey(errorReason, error, networkRecoveryWait);
  let displayError: string;
  let showingRetry = false;
  let explain: NoticeExplainContent | undefined;
  let hasSpecialGuidance = true;
  const piCloudContextRecovery = agentKind === 'pi'
    ? /(?:^|: Error: )(?:\[IPC_ERROR\]\s*)?(?:LAZY_CREATE_FAILED:\s*)?\[PI_STARTUP_CLOUD_CONTEXT_FILE\] ([^\r\n]+)\npi rpc timeout after \d+ms: [^\r\n]+$/.exec(error)?.[1]
    : undefined;
  if (isAttachmentSourceUnavailable) {
    displayError = unavailableAttachmentName
      ? t('chat.errorBanner.attachmentSourceUnavailableNamed', { name: unavailableAttachmentName })
      : t('chat.errorBanner.attachmentSourceUnavailable');
  } else if (isWorkdirMissing) {
    displayError = t('chat.errorBanner.workdirMissing');
    hasSpecialGuidance = false;
  } else if (acpModelNotOffered) {
    displayError = t('chat.errorBanner.acpModelNotOffered');
    showQueuedSendRecovery = canRetryQueueHead;
  } else if (piModelUnavailable) {
    displayError = t('chat.errorBanner.piModelUnavailable');
    showQueuedSendRecovery = canRetryQueueHead;
  } else if (companionModelRequired) {
    displayError = t('chat.errorBanner.companionModelRequired');
  } else if (remoteWindow) {
    const pair = remoteModelWindowPair(remoteWindow, modelId, pendingModelId);
    const versions = (pair || !remoteWindow.to) && agentDeviceId && !isProviderShareAgentDeviceId(agentDeviceId)
      && !isSharedTaskPeer(deviceLinkDeviceId)
      ? remoteModelVersionMismatch(readDeviceLinkDeviceList(), deviceLinkDeviceId, agentDeviceId) : null;
    displayError = pair + t(`chat.errorBanner.${remoteWindow.reason}`)
      + (versions ? '\n' + t('chat.errorBanner.remoteModelVersions', versions) : '');
    hasSpecialGuidance = false;
  } else if (windowRefused || usageUnknown) {
    displayError = modelSwitchErrorText(new Error(error), t);
    if (usageUnknown && sessionSource === 'bot' && !isAnyRemoteSession && !agentDeviceId) {
      displayError = t('chat.errorBanner.companionDefaultModelHint', { message: displayError });
    }
    hasSpecialGuidance = false;
  } else if (piCloudContextRecovery) {
    displayError = piCloudContextRecovery;
  } else if (compactLimit) {
    displayError = t('chat.errorBanner.codexCompactProxyLimit', { ...compactLimit, interpolation: { escapeValue: false } });
    hasSpecialGuidance = false;
  } else if (localRequestBodyLimit) {
    displayError = localRequestBodyLimit;
    hasSpecialGuidance = false;
  } else if (isCompanionRequestStillTooLarge) {
    displayError = t('chat.errorBanner.requestStillTooLarge');
    hasSpecialGuidance = false;
  } else if (isCompanionRequestTooLarge) {
    displayError = t('chat.errorBanner.companionRequestTooLarge');
    hasSpecialGuidance = false;
  } else if (isProviderSafetyRefusal) {
    displayError = localizeSafetyRefusal(t, error, externalProviderName);
    explain = buildChatErrorExplain('providerSafetyRefusal', t, { providerName: externalProviderName });
    hasSpecialGuidance = false;
  } else if (historyErrorKey) {
    displayError = t(historyErrorKey);
    hasSpecialGuidance = false;
  } else if (geminiLimit !== null) {
    displayError = t(errorReason === 'gemini-input-retry-exhausted' ? 'chat.geminiRateLimit.exhausted' : 'chat.geminiRateLimit.title');
  } else if (accountGuidance) {
    displayError = accountGuidance;
    hasSpecialGuidance = false;
  } else if (isResponsesLiteParallelToolCallsError(error)) {
    displayError = t('chat.errorBanner.requestFormatError');
  } else if (remoteRunKey) {
    displayError = t(`chat.errorBanner.${remoteRunKey}`);
    hasSpecialGuidance = false;
  } else if (remoteGuidance && !localizedReasonError) {
    displayError = remoteGuidance;
    hasSpecialGuidance = false;
  } else if (isCodexResumeNotReadyProjectionError(error)) {
    displayError = t('chat.errorBanner.codexResumeNotReady');
  } else if (isPiImageInputUnsupportedError(error)) {
    displayError = t('ipcError.PI_IMAGE_INPUT_UNSUPPORTED');
  } else if (isModelImageInputUnsupportedError(error)) {
    displayError = t('ipcError.MODEL_IMAGE_INPUT_UNSUPPORTED');
  } else if (isCredentialSwitchBusy) {
    displayError = t('chat.errorBanner.credentialSwitchBusy');
  } else if (isAccountBoundaryPending) {
    displayError = t('chat.errorBanner.accountBoundaryPending');
  } else if (isCodexAppServerForceRetired) {
    displayError = t('chat.errorBanner.codexAppServerRetired');
  } else if (isCodexThreadStale) {
    displayError = t('chat.errorBanner.codexThreadStale');
  } else if (codexStartupAuthBlocked) {
    displayError = t('chat.errorBanner.codexStartupAuthBlocked');
  } else if (isCodexFallbackMetadataStale) {
    displayError = t('chat.errorBanner.codexFallbackMetadataStale');
  } else if (isDefaultCodexDisconnected) {
    displayError = t('chat.errorBanner.codexTaskLoginDisconnected');
  } else if (isCodexSharedAuthLinkUnavailable) {
    displayError = t('chat.errorBanner.codexSharedAuthLinkUnavailable');
  } else if (showInvalidEncryptedContentRecovery) {
    displayError = externalProviderName
      ? t('chat.errorBanner.invalidEncryptedContentWithProvider', { provider: externalProviderName })
      : t('chat.errorBanner.invalidEncryptedContent');
    explain = buildChatErrorExplain('encryptedContent', t, { providerName: externalProviderName });
  } else if (isOversizedHistoryError) {
    displayError = t(
      isSshRemoteSession
        ? 'logic.errors.codexHistoryOversizedRemote'
        : 'logic.errors.codexHistoryOversized',
    );
  } else if (isCodexRemoteAuthMissing) {
    displayError = syncedSinceError
      ? t('chat.errorBanner.codexAuthSynced')
      : t('chat.errorBanner.codexAuthMissing');
  } else if (isOpenAiConnectionExpired) {
    displayError = openAiConnectionRecoveredSinceError
      ? t('chatgptAuthRecovery.recovered')
      : t(codexRecoveryDescriptionKey(openAiCredentialScope));
  } else if (isCodexLocalOAuthAuthMissing) {
    displayError = openAiConnectionRecoveredSinceError
      ? t('chatgptAuthRecovery.recovered')
      : t('chat.errorBanner.codexAuthMissingLocal', {
          provider: providerDisplayNameById(authProviderId ?? 'openai', errorProviders, t),
        });
  } else if (isClaudeGatewayOpusPlanMismatch) {
    displayError = t('chat.errorBanner.claudeGatewayOpusPlanMismatch');
  } else if (isClaudeSubscriptionOpusPlanMismatch) {
    displayError = t('chat.errorBanner.claudeSubscriptionOpusPlanMismatch');
  } else if (isGatewayProxyTokenInvalid) {
    displayError = t('chat.errorBanner.gatewayProxyTokenInvalidNoRetry');
  } else if (isGatewayQuotaExhausted) {
    displayError = t('chat.errorBanner.gatewayQuotaExhausted');
  } else if (isCodexUsageLimitError) {
    if (usageLimitResetAt) {
      displayError = t(
        isOrganizationCodexPlan
          ? 'chat.errorBanner.codexOrganizationUsageLimitWithReset'
          : 'chat.errorBanner.codexUsageLimitWithReset',
        { resetAt: usageLimitResetAt },
      );
    } else {
      displayError = t(
        isOrganizationCodexPlan
          ? 'chat.errorBanner.codexOrganizationUsageLimit'
          : 'chat.errorBanner.codexUsageLimit',
      );
    }
    explain = buildChatErrorExplain('usageLimit', t, {
      providerName: externalProviderName ?? 'OpenAI',
    });
  } else if (usageLimitResumeAt) {
    displayError = externalProviderName
      ? t('chat.errorBanner.usageLimitReachedWithProvider', { provider: externalProviderName })
      : t('chat.errorBanner.usageLimitReached');
    explain = buildChatErrorExplain('usageLimit', t, { providerName: externalProviderName });
  } else if (isAccountUsageLimit) {
    displayError = usageLimitResetAt
      ? externalProviderName
        ? t('chat.errorBanner.usageLimitReachedWithResetWithProvider', {
            provider: externalProviderName,
            resetAt: usageLimitResetAt,
          })
        : t('chat.errorBanner.usageLimitReachedWithReset', { resetAt: usageLimitResetAt })
      : externalProviderName
        ? t('chat.errorBanner.usageLimitReachedNoResetWithProvider', {
            provider: externalProviderName,
          })
        : t('chat.errorBanner.usageLimitReachedNoReset');
    explain = buildChatErrorExplain('usageLimit', t, { providerName: externalProviderName });
  } else if (isQuotaExhausted) {
    displayError = quotaProviderName
      ? t('chat.errorBanner.providerQuotaExhaustedWithProvider', { provider: quotaProviderName })
      : t('providerError.QUOTA_EXCEEDED');
    if (quotaSourceProviderId !== 'xd') {
      explain = buildChatErrorExplain('providerQuotaExceeded', t, {
        providerName: quotaProviderName,
      });
    }
  } else if (terminalRateLimitRetryProgress) {
    showingRetry = true;
    displayError = usageLimitResetAt
      ? t('chat.errorBanner.rateLimitRetryingWithReset', {
          attempt: terminalRateLimitRetryProgress.attempt,
          maxAttempts: terminalRateLimitRetryProgress.maxAttempts,
          resetAt: usageLimitResetAt,
        })
      : t('chat.errorBanner.rateLimitRetrying', {
          attempt: terminalRateLimitRetryProgress.attempt,
          maxAttempts: terminalRateLimitRetryProgress.maxAttempts,
        });
  } else if (providerLimit === 'RATE_LIMITED') {
    displayError = providerRateLimitText(t, usageLimitResetAt);
    hasSpecialGuidance = false;
  } else if (agentKind === 'pi' && /pi ssh transport closed|ssh channel closed/.test(error)) {
    displayError = t('chat.errorBanner.piTransportClosed');
  } else if (agentKind === 'pi' && /pi-manager daemon is not available/.test(error)) {
    displayError = t('chat.errorBanner.piManagerUnavailable');
  } else if (agentKind === 'pi' && /bundled node not installed/.test(error)) {
    displayError = t('chat.errorBanner.piBundledNodeMissing');
  } else if (isReconnectStalled) {
    displayError = localizeReconnectStall(t, reconnectHandoff);
  } else if (isOverloadError && isRecoverable) {
    showingRetry = true;
    const progress = parseOverloadRetryProgress(error);
    if (externalProviderName) {
      displayError = t(
        progress ? 'chat.errorBanner.overloadRetryingWithProvider' : 'chat.errorBanner.overloadRetryingNoCountWithProvider',
        { ...progress, provider: externalProviderName },
      );
    } else {
      displayError = progress ? t('chat.errorBanner.overloadRetrying', progress) : t('chat.errorBanner.overloadRetryingNoCount');
    }
  } else if (isOverloadError) {
    displayError = externalProviderName
      ? t(
          retryAction ? 'chat.errorBanner.overloadBusyWithProvider' : 'chat.errorBanner.overloadBusyNoRetryWithProvider',
          { provider: externalProviderName },
        )
      : t(retryAction ? 'chat.errorBanner.overloadBusy' : 'chat.errorBanner.overloadBusyNoRetry');
    explain = buildChatErrorExplain('overload', t, { providerName: externalProviderName });
  } else if (showSavedInterruptedReply) {
    displayError = t('chat.errorBanner.streamInterruptedSavedReply');
  } else if (isStreamInterrupted) {
    displayError = externalProviderName
      ? t(
          retryAction
            ? 'chat.errorBanner.streamInterruptedWithProvider'
            : 'chat.errorBanner.streamInterruptedNoRetryWithProvider',
          { provider: externalProviderName },
        )
      : t(
          retryAction
            ? 'chat.errorBanner.streamInterrupted'
            : 'chat.errorBanner.streamInterruptedNoRetry',
        );
    explain = buildChatErrorExplain('streamInterrupted', t, { providerName: externalProviderName });
  } else if (certificateFailure) {
    displayError = t('providerError.CERT_ERROR');
  } else if (isNetworkishError) {
    displayError = isRecoverable
      ? reconnectAttempt
        ? t('chat.errorBanner.networkReconnecting', {
            attempt: reconnectAttempt.attempt,
            maxAttempts: reconnectAttempt.maxAttempts,
          })
        : t('chat.errorBanner.networkAutoRetrying')
      : t(
          retryAction
            ? 'chat.errorBanner.networkUnreachable'
            : 'chat.errorBanner.networkUnreachableNoRetry',
        );
  } else if (errorReasonI18nKey === 'chat.errorBanner.upstreamServerError') {
    displayError = externalProviderName
      ? t('chat.errorBanner.upstreamServerErrorWithProvider', { provider: externalProviderName })
      : t('chat.errorBanner.upstreamServerError');
  } else if (upstreamStatusError) {
    displayError = externalProviderName
      ? t('chat.errorBanner.upstreamStatusErrorWithProvider', {
          provider: externalProviderName,
          status: upstreamStatusError.status,
        })
      : t('chat.errorBanner.upstreamStatusError', { status: upstreamStatusError.status });
    explain = buildChatErrorExplain('upstreamStatus', t, {
      providerName: externalProviderName,
      status: upstreamStatusError.status,
    });
    hasSpecialGuidance = false;
  } else {
    if (errorReasonI18nKey === 'chat.errorBanner.modelAccessDenied') {
      displayError = externalProviderName
        ? t('chat.errorBanner.modelAccessDeniedWithProvider', { provider: externalProviderName })
        : t('chat.errorBanner.modelAccessDenied');
      explain = buildChatErrorExplain('modelAccessDenied', t, {
        providerName: externalProviderName,
      });
    } else if (errorReasonI18nKey === 'chat.errorBanner.remoteCompactEncryptedContent') {
      displayError = t('chat.errorBanner.remoteCompactEncryptedContent');
      explain = buildChatErrorExplain('encryptedContent', t, {
        providerName: externalProviderName,
      });
    } else {
      if (canRetryQueueHead && agentKind === 'codex' && isLocalAuthSession
        && !localizedReasonError && preconditionMessage === undefined) {
        const hasInvalidMcpTransport = /\binvalid configuration:\s*invalid transport\s+in `mcp_servers\.[^`\r\n]+`/i.test(error)
          || /\bfailed to load configuration:[^\r\n]+[/\\]\.codex[/\\]config\.toml:\d+:\d+:\s*invalid transport\b/i.test(error);
        const hasMissingResumeProvider = inputNotDispatched
          && /^LAZY_CREATE_FAILED: Failed to resume Codex thread: Error: codex app-server thread\/resume error -32600: This chat uses model provider “[^”\r\n]+”, which is no longer configured\./.test(error);
        displayError = t(hasInvalidMcpTransport || hasMissingResumeProvider
          ? 'chat.errorBanner.messageNotSent' : 'newChat.pendingQueue.queued');
        showQueuedSendRecovery = true;
      } else if (!localizedReasonError && preconditionMessage?.replace(/^\[PRECONDITION_FAILED\]\s*/, '').trim()
        === '工作区检出未完成，已停止本轮任务。Git 无法读取检出所需的对象，请先补全本地仓库再重试。如果使用了部分克隆，请确认目标分支的文件内容已下载到本地') {
        displayError = t('chat.errorBanner.checkoutMissingObject');
      } else {
        displayError = localizedReasonError ?? t(inputNotDispatched && !isRecoverable
          ? 'chat.errorBanner.messageNotSent'
          : preconditionMessage === undefined ? 'chat.errorBanner.replyFailed' : 'ipcError.PRECONDITION_FAILED');
      }
    }
    hasSpecialGuidance = false;
  }
  const showUnwrappedRaw = !hasSpecialGuidance || isResponsesLiteParallelToolCallsError(error);
  const keepRemoteGuidance = !!remoteGuidance && [
    'REMOTE_AGENT_RESUME_UNAVAILABLE', 'REMOTE_AGENT_TIMEOUT', 'REMOTE_AGENT_LINK_BUSY',
    'REMOTE_AGENT_UNRESPONSIVE', 'REMOTE_AGENT_OFFLINE', 'REMOTE_AGENT_ACCESS_DENIED',
  ].includes(remoteErrorCode ?? '');
  if (sharedRecoveryReason && !keepRemoteGuidance && !remoteRunKey) {
    displayError = t(remoteAppNotRunningI18nKey(error) ?? `sharedTaskRecovery.reason.${sharedRecoveryReason}`);
    explain = undefined;
  }
  const canShowErrorDetails =
    codexStartupAuthBlocked ||
    isReconnectStalled ||
    piCloudContextRecovery ||
    certificateFailure ||
    isNetworkishError ||
    isOverloadError ||
    isStreamInterrupted ||
    showSavedInterruptedReply ||
    showUnwrappedRaw ||
    isCodexUsageLimitError ||
    Boolean(usageLimitResumeAt) ||
    isAccountUsageLimit ||
    terminalRateLimitRetryProgress ||
    isClaudeGatewayOpusPlanMismatch ||
    isClaudeSubscriptionOpusPlanMismatch ||
    isGatewayProxyTokenInvalid ||
    isImageInputUnsupportedError(error) ||
    isCodexAppServerForceRetired ||
    isCodexThreadStale ||
    isCodexFallbackMetadataStale ||
    isDefaultCodexDisconnected ||
    isCodexSharedAuthLinkUnavailable ||
    showInvalidEncryptedContentRecovery ||
    isOversizedHistoryError ||
    isCompanionRequestTooLarge ||
    isCodexRemoteAuthMissing ||
    isOpenAiConnectionExpired ||
    isCodexLocalOAuthAuthMissing ||
    isQuotaExhausted;

  const handleSwitchToClaudeSubscription = async (): Promise<void> => {
    if (!onSwitchToClaudeSubscription || switchingClaudeSubscription) return;
    setSwitchingClaudeSubscription(true);
    try {
      await onSwitchToClaudeSubscription();
    } catch (e) {
      const ipcErr = extractIpcError(e);
      const msg = ipcErr?.message ?? (e instanceof Error ? e.message : String(e));
      toast.error(t('chat.errorBanner.claudeSubscriptionSwitchFailed', { msg }));
    } finally {
      setSwitchingClaudeSubscription(false);
    }
  };

  const handleCodexSharedAuthLinkLogin = async (): Promise<void> => {
    if (sharedLinkLoginBusy) return;
    setSharedLinkLoginBusy(true);
    try {
      const mode = isDefaultCodexDisconnected && !openAiAuthState.oauthWritesBlocked ? 'browser' : 'local';
      const outcome = await triggerCodexLogin(mode);
      if (outcome === 'authenticated') await refreshOpenAiAuth();
      else if (outcome !== 'cancelled') toast.error(t('chatgptAuthRecovery.verificationFailed'));
    } catch {
      toast.error(t('chatgptAuthRecovery.verificationFailed'));
    } finally {
      setSharedLinkLoginBusy(false);
    }
  };

  const handleOpenAiRecovery = async (): Promise<void> => {
    if (openAiRecoveryBusy) return;
    if (independentOpenAiAccount && authProviderId) {
      setAccountReconnecting(true);
      try {
        const result = await window.electronAPI.maker.providerOAuthLogin(authProviderId);
        if (result.ok) refreshErrorProviders();
        else if (result.reason !== 'login_cancelled') {
          toast.error(t('settings.providers.wizard.authorizeFailed', { name: 'OpenAI' }));
        }
      } catch {
        toast.error(t('settings.providers.wizard.authorizeFailed', { name: 'OpenAI' }));
      } finally {
        setAccountReconnecting(false);
      }
      return;
    }
    if (openAiRecoveryCheck === 'failed') {
      await refreshOpenAiAuth();
      return;
    }
    if (openAiCredentialScope === 'system-shared') {
      try {
        const opened = await window.electronAPI.openChatGPTApp();
        if (!opened.success) toast.error(t('chatgptAuthRecovery.openAppFailed'));
      } catch {
        toast.error(t('chatgptAuthRecovery.openAppFailed'));
      }
      return;
    }
    promptCodexSessionExpired(error);
  };

  const handleSyncAuth = async (): Promise<void> => {
    if (!remoteHostId) return;
    setSyncing(true);
    try {
      const status = await window.electronAPI.remoteSsh.checkCodexAuth(remoteHostId);
      if (!status.localExists) {
        toast.error(t('settings.remote.toast.codexSyncNoLocal'));
        return;
      }
      const description = buildCodexSyncWarning(
        remoteHostId,
        status.remoteExists,
        status.remoteMtime,
        t,
      );
      const ok = await confirm({
        title: t('settings.remote.codexSync.confirmTitle'),
        description,
        confirmText: status.remoteExists
          ? t('settings.remote.codexSync.confirmOverwrite')
          : t('settings.remote.codexSync.confirmPush'),
        cancelText: t('settings.remote.add.cancel'),
        autoFocusConfirm: false,
      });
      if (!ok) return;

      const syncResult = await window.electronAPI.remoteSsh.syncCodexAuth(remoteHostId);
      if (!syncResult.daemonRestart.ok) {
        toast.error(t('chat.errorBanner.syncAuthDaemonRestartFailed'));
        return;
      }
      setSyncedSinceError(true);
      toast.success(t(syncResult.daemonRestart.deferred ? 'chat.errorBanner.syncAuthDeferred' : 'chat.errorBanner.syncAuthSuccess'));
    } catch (e) {
      const ipcErr = extractIpcError(e);
      const msg = ipcErr?.message ?? (e instanceof Error ? e.message : String(e));
      toast.error(t('chat.errorBanner.syncAuthFailed', { msg }));
    } finally {
      setSyncing(false);
    }
  };

  const omittedName = isRecoverable && errorReason === 'claude-image-omitted' ? omittedImageName(error) : null;
  if (omittedName !== null) {
    return (
      <ErrorNotice ref={bannerRef} className={cn('mx-auto', className)} style={style}
        tone="neutral" message={t('chat.errorBanner.imageOmitted', { name: omittedName })} onDismiss={onCancel} />
    );
  }

  if (errorReason === ACP_POLICY_REFUSAL_REASON) {
    return (
      <ErrorNotice
        ref={bannerRef}
        className={cn('mx-auto', className)}
        style={style}
        message={error.trim() || t('chat.errorBanner.acpPolicyRefusal')}
        onDismiss={onCancel}
      />
    );
  }

  if (errorReason === ACP_ACTION_REQUIRED_REASON) {
    const retry = retryText ? () => onRetry(retryText) : !isRecoverable ? onContinueAfterError : undefined;
    return (
      <PluginActionRequiredNotice
        noticeRef={bannerRef}
        className={cn('mx-auto', className)}
        style={style}
        message={error}
        details={error}
        onDismiss={onCancel}
        providerId={authProviderId}
        deviceId={agentDeviceId ?? deviceLinkDeviceId ?? undefined}
        canOpenPluginSettings={isLocalAuthSession}
        actionRequired={actionRequired}
        actions={retry && (
          <Button size="sm" compact loading={retrying} onClick={() => void executeRetry(retryText ?? null, retry)}
            title={t('chat.errorBanner.retryTitle')}>
            <RotateCcw size={12} />
            {t('chat.errorBanner.retry')}
          </Button>
        )}
      />
    );
  }

  return (
    <ErrorNotice
      ref={bannerRef}
      className={cn('mx-auto', className)}
      style={style}
      message={
        showingRetry ? <span role="status">{displayError}</span>
          : isAttachmentAccessDenied ? t('chat.errorBanner.attachmentAccessDeniedTitle') : displayError
      }
      description={
        isAttachmentSourceUnavailable
          ? t('chat.errorBanner.attachmentSourceUnavailableRecovery')
          : isAttachmentAccessDenied
          ? t('chat.errorBanner.attachmentAccessDeniedRecovery')
          : isWorkdirMissing
            ? t(
                canRetryQueueHead
                  ? 'chat.errorBanner.workdirMissingQueuedRecovery'
                  : 'chat.errorBanner.workdirMissingRecovery',
              )
          : isCodexFallbackMetadataStale
            ? t('chat.errorBanner.codexFallbackMetadataStaleRecovery')
            : showQueuedSendRecovery
              ? t('chat.errorBanner.queuedSendRecovery')
              : (showHistoryRecovery || showInvalidEncryptedContentRecovery) && onForkStripEncrypted
                ? t('chat.errorBanner.readableHistoryRecoveryDescription')
                : !pluginManagedSignIn && renderProviderErrorExplanation(error, displayError, t)
      }
      explain={!isAttachmentAccessDenied ? explain : undefined}
      details={!isAttachmentSourceUnavailable && !pluginManagedSignIn && canShowErrorDetails && preconditionMessage !== displayError
        ? toolLoopFailureDetails ?? preconditionMessage ?? error
        : undefined}
      onDiagnose={
        onDiagnose && !pluginManagedSignIn
          ? () => onDiagnose({ message: displayError, details: error, reason: errorReason })
          : undefined
      }
      onDismiss={onCancel}
      icon={
        showingRetry ? (
          <Spinner size={16} className="text-[var(--text-secondary)]" />
        ) : openAiConnectionRecoveredSinceError ? (
          <Check size={16} className="text-[var(--text-secondary)]" />
        ) : (
          <AlertCircle
            size={16}
            className={cn(
              isOpenAiConnectionExpired
                ? 'text-[var(--settings-integration-warning)]'
                : 'text-[var(--error-fg)]',
            )}
          />
        )
      }
      actions={showingRetry ? undefined : (
        <>
          {isLocalAuthSession && hasAutoReviewRecoveryActions(remoteErrorKey) && <AutoReviewRecoveryActions />}
          {pluginEngineSignInKey && <PluginEngineSignInAction engineKey={pluginEngineSignInKey} pluginInstanceId={pluginManagedSignIn?.ghostId} />}
          {reselectModel && (
            <Button size="sm" compact type="button" onClick={reselectModel}>
              {t(byokBindingRemoved || modelChangeRequired || acpModelNotOffered || piModelUnavailable ? 'chat.errorBanner.chooseAnotherModel' : 'chat.forkRecovery.selectModel')}
            </Button>
          )}
          {sharedRecoveryReason && onChooseComputer && !isRecoverable && (
            <Button size="sm" compact type="button" onClick={onChooseComputer}>
              {t('sharedTaskRecovery.choose')}
            </Button>
          )}
          {openAiReconnectRequired && (
            <Button
              size="sm"
              compact
              type="button"
              onClick={() => void handleOpenAiRecovery()}
              disabled={openAiRecoveryBusy}
              title={t(
                codexRecoveryActionKey(
                  openAiCredentialScope,
                  openAiRecoveryBusy ? 'checking' : openAiRecoveryCheck,
                ),
              )}
            >
              <Spinner icon={RefreshCw} size={12} spinning={openAiRecoveryBusy} />
              {t(
                codexRecoveryActionKey(
                  openAiCredentialScope,
                  openAiRecoveryBusy ? 'checking' : openAiRecoveryCheck,
                ),
              )}
            </Button>
          )}
          {isCodexLocalOAuthAuthMissing && !isOpenAiConnectionExpired && !openAiConnectionRecoveredSinceError && (
            <OpenAiConnectionSettingsAction providerId={authProviderId ?? 'openai'} />
          )}
          {localStartupAuthProvider && (
            <OpenAiConnectionSettingsAction providerId={localStartupAuthProvider} />
          )}
          {canReloginLocalCodex && (
            <Button
              size="sm"
              compact
              type="button"
              onClick={() => void handleCodexSharedAuthLinkLogin()}
              disabled={sharedLinkLoginBusy}
            >
              <Spinner icon={RefreshCw} size={12} spinning={sharedLinkLoginBusy} />
              {t('chatgptAuthRecovery.relogin')}
            </Button>
          )}
          {isClaudeGatewayOpusPlanMismatch && onSwitchToClaudeSubscription && (
            <Button
              size="sm"
              compact
              type="button"
              onClick={() => void handleSwitchToClaudeSubscription()}
              disabled={switchingClaudeSubscription}
              title={t('chat.errorBanner.switchClaudeSubscriptionTitle')}
            >
              <Spinner icon={RefreshCw} size={12} spinning={switchingClaudeSubscription} />
              {switchingClaudeSubscription
                ? t('chat.errorBanner.switchingClaudeSubscription')
                : t('chat.errorBanner.switchClaudeSubscription')}
            </Button>
          )}
          {isGatewayQuotaExhausted && onViewBalance && (
            <Button
              size="sm"
              compact
              type="button"
              data-split-pane-route-action=""
              onClick={onViewBalance}
              title={t('chat.errorBanner.viewBalanceTitle')}
            >
              <Wallet size={12} />
              {t('chat.errorBanner.viewBalance')}
            </Button>
          )}
          {isCodexRemoteAuthMissing && !syncedSinceError && (
            <Button
              size="sm"
              compact
              type="button"
              onClick={handleSyncAuth}
              disabled={syncing}
              title={t('chat.errorBanner.syncAuthTitle')}
            >
              <Spinner icon={RefreshCw} size={12} spinning={syncing} />
              {syncing ? t('chat.errorBanner.syncAuthSyncing') : t('chat.errorBanner.syncAuth')}
            </Button>
          )}
          {isSilentStopExhausted && onSilentStopContinue && (
            <Button
              size="sm"
              compact
              type="button"
              onClick={onSilentStopContinue}
              title={t('chat.errorBanner.silentStopContinueTitle')}
            >
              <Play size={12} />
              {t('chat.errorBanner.silentStopContinue')}
            </Button>
          )}
          {usageLimitResumeAt && (
            <span
              className="shrink-0 flex select-none items-center gap-1 text-xs text-[var(--text-secondary)]"
              title={geminiLimit === null ? t('chat.errorBanner.usageLimitAutoContinueTitle') : undefined}
            >
              <Timer size={12} />
              {geminiLimit !== null && usageLimitWait
                ? <GeminiRetryCountdown resumeAt={usageLimitWait.resumeAt} />
                : t('chat.errorBanner.usageLimitAutoContinueAt', { time: usageLimitResumeAt })}
            </span>
          )}
          {!usageLimitResumeAt && networkRecoveryWait && (
            <span
              className="shrink-0 flex select-none items-center gap-1 text-xs text-[var(--text-secondary)]"
              title={t('chat.errorBanner.networkRecoveryAutoContinueTitle')}
            >
              <Timer size={12} />
              {networkRecoveryWait.reason === 'remote-device'
                ? t('chat.errorBanner.networkRecoveryRemoteDeviceAutoContinue')
                : t('chat.errorBanner.networkRecoveryAutoContinue')}
            </span>
          )}
          {(manualReset.canReset || manualReset.canRetry) && (
            <Button
              size="sm"
              compact
              loading={manualReset.busy}
              onClick={() => void manualReset.reset()}
            >
              {manualReset.canRetry
                ? t('codexResets.retryReset')
                : t('codexResets.limitAction', {
                    count: resetSnapshot?.rateLimitResetCredits?.availableCount ?? 0,
                  })}
            </Button>
          )}
          {(usageLimitResumeAt || networkRecoveryWait) && onCancelUsageLimitWait && (
            <Button
              size="sm"
              compact
              type="button"
              onClick={onCancelUsageLimitWait}
              title={t('chat.errorBanner.usageLimitAutoContinueCancelTitle')}
            >
              {t('chat.errorBanner.usageLimitAutoContinueCancel')}
            </Button>
          )}
          {recoverySwitch && (providerGroupSwitch || switchRetryAction || isSessionOwnerRefused) && (
            <Button
              size="sm"
              compact
              type="button"
              className="min-w-0 max-w-full shrink"
              disabled={forkStripEncryptedRunning || retrying || copying}
              loading={switchingRecoverySource}
              onClick={() => void handleRecoverySwitch()}
              title={recoverySwitch.label}
            >
              <ArrowRightLeft size={12} className="shrink-0" />
              <span className="min-w-0 truncate">{recoverySwitch.label}</span>
            </Button>
          )}
          {safetyRefusalNeedsModelSwitch && onSwitchModelAndRetry && !isRecoverable && (
            <Button
              size="sm"
              compact
              type="button"
              disabled={forkStripEncryptedRunning || retrying || switchingRecoverySource}
              onClick={onSwitchModelAndRetry}
              title={t('chat.errorBanner.switchModelAndRetryTitle')}
            >
              <ArrowRightLeft size={12} className="shrink-0" />
              {t('chat.errorBanner.switchModelAndRetry')}
            </Button>
          )}
          {showCompactAndRecover && (
            <Button
              size="sm"
              compact
              type="button"
              disabled={forkStripEncryptedRunning || retrying || switchingRecoverySource}
              loading={recoveringCompact}
              onClick={() => void handleCompactAndRecover()}
              title={t('chat.errorBanner.compactAndRecoverCompanionTitle')}
            >
              <RefreshCw size={12} />
              {t('chat.errorBanner.compactAndRecoverCompanion')}
            </Button>
          )}
          {reserveHold && retryAction && (
            <Button
              size="sm"
              compact
              type="button"
              disabled={retrying || switchingRecoverySource}
              loading={releasingReserve}
              onClick={() => void handleUseReservedQuota()}
            >
              <Play size={12} />
              {t('subscriptionAccounts.reserve.use')}
            </Button>
          )}
          {retryAction && (
            <Button
              size="sm"
              compact
              variant={reserveHold ? 'secondary' : undefined}
              disabled={forkStripEncryptedRunning || switchingRecoverySource || releasingReserve}
              loading={retrying}
              onClick={() => void handleRetry()}
              title={continueWithText || compactLimit ? continueLabel : t((isReconnectStalled || continueSavedReply) ? 'chat.errorBanner.silentStopContinueTitle' : 'chat.errorBanner.retryTitle')}
            >
              {continueLabel ? <Play size={12} /> : <RotateCcw size={12} />}
              {continueLabel ?? t('chat.errorBanner.retry')}
            </Button>
          )}
          {isSessionOwnerRefused && onContinueInCopy && (
            <Button
              size="sm"
              compact
              type="button"
              variant="secondary"
              className="min-w-0 max-w-full shrink"
              data-split-pane-route-action=""
              disabled={retrying || switchingRecoverySource}
              loading={copying}
              onClick={() => void handleContinueInCopy()}
              title={t('chat.errorBanner.claudeSessionOwnerContinueInCopy')}
            >
              <Split size={14} strokeWidth={2} className="shrink-0" />
              <span className="min-w-0 truncate">{t('chat.errorBanner.claudeSessionOwnerContinueInCopy')}</span>
            </Button>
          )}
          {(showHistoryRecovery || showInvalidEncryptedContentRecovery) && onForkStripEncrypted && (
            <Button
              size="sm"
              compact
              variant="secondary"
              data-split-pane-route-action=""
              onClick={() => void onForkStripEncrypted()}
              loading={forkStripEncryptedRunning}
              title={t('chat.errorBanner.forkStripEncryptedTitle')}
            >
              <Split size={14} strokeWidth={2} />
              {t(
                showHistoryRecovery
                  ? 'chat.errorBanner.readableHistoryRecovery'
                  : 'chat.errorBanner.forkStripEncrypted',
              )}
            </Button>
          )}
        </>
      )}
    >
      {modelGroupRecoveryStop && <ModelGroupRecoveryDetails detail={modelGroupRecoveryStop} />}
    </ErrorNotice>
  );
}

function GeminiRetryCountdown({ resumeAt }: { resumeAt: number }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [resumeAt]);
  return <>{t('chat.geminiRateLimit.retryIn', { seconds: Math.max(0, Math.ceil((resumeAt - now) / 1000)) })}</>;
}
