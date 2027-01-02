import { remoteModelWindowPair, remoteModelVersionMismatch } from '@cindy/maker-shared/agent-input-projection';
import type { PresenceSnapshot } from '@cindy/device-link';
import { isProviderShareAgentDeviceId } from './providerShareAgentDevice';
import { ACP_ACTION_REQUIRED_REASON, ACP_POLICY_REFUSAL_REASON } from '@cindy/maker-shared/error-redaction';
import { pluginEngineHarnessName } from '@cindy/maker-shared/branding';
import { useDeadlineNow } from '@/hooks/useDeadlineNow';
import type { MobilePluginEngine } from './pluginEngines';
import { useBoundByokLoginMessage } from './boundByokLogin';
import { AutoContinueNotice } from './AutoContinueNotice';
import { AgentErrorDetails } from './AgentErrorDetails';
import { resolveMobileErrorExplain } from './chatErrorExplain';
import { NoticeExplainButton } from './NoticeExplainSheet';
import { ErrorNotice, ErrorNoticeAction } from '@/components/ErrorNotice';
import { ReadableHistoryRecovery } from './ReadableHistoryRecovery';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  View,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import type { ReactNode } from 'react';
import { isProviderSafetyRefusalError, parseGeminiInputRateLimit } from '@cindy/maker-shared/error-redaction';
import {
  hasBlockingQueueInteractionLock,
  isExecutionPausedLocks,
  isHiddenPendingQueueClientId,
  isQueueEffectivelyPaused,
} from '@cindy/maker-shared/queue';
import { Text } from '@/components/AppText';
import { Pause, Play } from 'lucide-react-native';
import { describeAgentAuthError } from '@/device-link/remoteStatus';
import type { InputProjection } from '@/session/types';
import type { ErrorDiagnosisSource } from '@/session/errorDiagnosisPrompt';
import { inputProjectionErrorNotice } from '@/session/inputProjectionError';
import { describeNonRetryableAgentError, hasInputAttachments, localizeAgentError, localizeTurnOutcomeUnknown, requiresAgentErrorConfigurationChange, thirdPartyLimitKind, unclassifiedAgentErrorI18nKey } from '@/session/agentErrorI18n';
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';
import { radius, spacing, typeScale } from '@/theme/tokens';

export interface InlineQueueSectionProps {
  boundByokLoginEngine?: MobilePluginEngine | null;
  onRecoverHistory?: () => void;
  projection: InputProjection;
  isRunning?: boolean;
  sessionSource?: string | null;
  currentModel?: string | null;
  pendingModel?: string | null;
  hostDeviceId?: string;
  agentDeviceId?: string | null;
  getPresenceSnapshots?: () => readonly Pick<PresenceSnapshot, 'deviceId' | 'online' | 'appVersion'>[];
  providerId?: string | null;
  providerName?: string | null;
  busy?: boolean;
  readOnlyReason?: string | null;
  onResume(): void;
  onRetryError(): void;
  onContinueAfterError?(): void;
  onClearError(): void;
  onCancelUsageLimitWait?(): void;
  onChangeModel?(): void;
  onDiagnose?(error: ErrorDiagnosisSource): void;
  modelGroupSwitchOffer?: { label: string; onPress(): void } | null;
  reserveOffer?: { message: string; onPress(): void } | null;
  onSwitchModelAndRetry?: () => void;
  modelSwitchedSinceRefusal?: boolean;
}

export function InlineQueueSection({
  boundByokLoginEngine,
  onRecoverHistory,
  projection,
  isRunning,
  sessionSource,
  currentModel,
  pendingModel,
  hostDeviceId,
  agentDeviceId,
  getPresenceSnapshots,
  providerId,
  providerName,
  busy,
  readOnlyReason,
  onResume,
  onRetryError,
  onContinueAfterError,
  onClearError,
  onCancelUsageLimitWait,
  onChangeModel,
  onDiagnose,
  modelGroupSwitchOffer,
  reserveOffer,
  onSwitchModelAndRetry,
  modelSwitchedSinceRefusal,
}: InlineQueueSectionProps) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t, i18n } = useTranslation();

  const pluginLoginMessage = useBoundByokLoginMessage(boundByokLoginEngine, projection.errorReason, projection.error, providerId);
  const pendingQueue = projection.pendingQueue;
  const hasVisiblePendingQueue = (pendingQueue ?? []).some(
    (item) => !isHiddenPendingQueueClientId(item.clientId),
  );
  const onlyHiddenPendingQueue = Array.isArray(pendingQueue) && pendingQueue.length > 0 && !hasVisiblePendingQueue;
  const executionPaused = isExecutionPausedLocks(projection.queueInteractionLocks);
  const effectiveQueuePaused = isQueueEffectivelyPaused(projection);
  const hasBlockingQueueLock = hasBlockingQueueInteractionLock(projection.queueInteractionLocks);
  const showPausedBanner = (projection.queuePaused && !onlyHiddenPendingQueue)
    || (executionPaused && hasVisiblePendingQueue);
  const visibleQueue = (pendingQueue ?? []).filter((item) => !isHiddenPendingQueueClientId(item.clientId));
  const heldCount = projection.queueHoldPerMessage === true
    ? visibleQueue.filter((item) => item.held === true).length
    : 0;
  const showHeldNotice = heldCount > 0
    && heldCount === visibleQueue.length
    && !effectiveQueuePaused
    && !projection.queueAbortPending;
  const showSteerUnsupportedNotice = projection.steerUnsupported === true
    && hasVisiblePendingQueue
    && isRunning === true
    && !effectiveQueuePaused
    && !projection.queueAbortPending;

  const hasBanner = !!projection.error
    || !!projection.credentialSwitchWait
    || projection.queueAbortPending
    || showPausedBanner
    || showHeldNotice
    || showSteerUnsupportedNotice;
  if (!hasBanner) return null;

  const controlsDisabled = busy || !!readOnlyReason;
  const errorDisabledReason = readOnlyReason
    || (busy ? t('message.queuePresentation.row.busy') : null);
  const isPolicyRefusal = projection.errorReason === ACP_POLICY_REFUSAL_REASON;
  const isProviderSafetyRefusal = isProviderSafetyRefusalError(projection.error ?? '', projection.errorReason);
  const safetyRefusalNeedsModelSwitch = isProviderSafetyRefusal && !modelSwitchedSinceRefusal;
  const baseRetryable = projection.tailRecovery
    ? projection.tailRecovery.action === 'retry'
      || (projection.tailRecovery.action === 'continue' && describeNonRetryableAgentError(projection.error ?? '', projection.errorReason) === null)
    : !requiresAgentErrorConfigurationChange(projection.error ?? '')
      && (!!projection.errorRetryText || describeNonRetryableAgentError(projection.error ?? '', projection.errorReason) === null);
  const retryable = !isPolicyRefusal && !safetyRefusalNeedsModelSwitch && baseRetryable;
  const showSwitchModelAndRetry = !isPolicyRefusal && safetyRefusalNeedsModelSwitch && Boolean(onSwitchModelAndRetry);
  const retryDisabledReason = errorDisabledReason
    || (!projection.errorRetryText && !onContinueAfterError ? t('message.queue.noRetryContent') : null);
  const { key: projectionErrorKey, windowRefusal } =
    projection.errorReason !== ACP_ACTION_REQUIRED_REASON && !isPolicyRefusal && projection.error
      ? inputProjectionErrorNotice(projection.error, projection)
      : { key: null, windowRefusal: null };
  const modelPair = remoteModelWindowPair(windowRefusal, currentModel, pendingModel);
  const versions = windowRefusal && (modelPair || !windowRefusal.to) && hostDeviceId && agentDeviceId
    && !isProviderShareAgentDeviceId(agentDeviceId)
    ? remoteModelVersionMismatch(getPresenceSnapshots?.(), hostDeviceId, agentDeviceId) : null;
  const failedInput = (projection.recovery as { item?: { chatMessage?: unknown } } | null | undefined)?.item;
  const localizedAgentError = localizeTurnOutcomeUnknown(
    projection.errorReason, hasInputAttachments(failedInput) || hasInputAttachments(failedInput?.chatMessage),
  ) ?? localizeAgentError(
    projection.errorReason,
    projection.toolLoop ?? null,
    projection.error ?? '',
    projection.outputLimit,
    projection.reconnectHandoff,
    {
      providerId, providerName, actionRequired: projection.actionRequired,
      networkRecoveryWait: projection.networkRecoveryWait,
      queuedModelUnavailable: projectionErrorKey === 'models.unified.draftModelUnavailable',
      ...(boundByokLoginEngine ? { pluginEngineName: pluginEngineHarnessName(boundByokLoginEngine) } : {}),
    },
  );
  const usageLimitResumeAt = projection.error && projection.usageLimitWait
    ? formatUsageLimitResumeAt(projection.usageLimitWait.resumeAt, i18n.resolvedLanguage || i18n.language)
    : null;
  const errorExplain =
    projection.errorReason !== ACP_ACTION_REQUIRED_REASON && !isPolicyRefusal && projection.error
      ? resolveMobileErrorExplain(
        {
          message: projection.error,
          reason: projection.errorReason,
          providerId,
          providerName,
          hasUsageLimitWait: Boolean(usageLimitResumeAt),
        },
        t,
      )
    : null;
  const unclassifiedErrorKey = projection.error
    ? unclassifiedAgentErrorI18nKey(projection.error, sessionSource)
    : null;
  const projectionError = projection.error
    ? reserveOffer?.message ?? localizedAgentError
      ?? (projectionErrorKey
        ? modelPair + t(projectionErrorKey) + (versions ? '\n' + t('message.queue.remoteModelVersions', versions) : '')
        : (describeAgentAuthError(projection.error) ?? t(
          usageLimitResumeAt && unclassifiedErrorKey === 'session.tail.replyFailed'
            ? 'session.tail.usageLimitReached'
            : unclassifiedErrorKey ?? 'session.tail.replyFailed',
        )))
    : null;

  const effectiveModelGroupSwitchOffer = isPolicyRefusal ? null : modelGroupSwitchOffer;
  const autoContinue = !!projection.error && !isPolicyRefusal && !pluginLoginMessage && Boolean(usageLimitResumeAt || projection.networkRecoveryWait);
  const minuteLimit = usageLimitResumeAt && projection.error && parseGeminiInputRateLimit(projection.error) !== null;
  const changeModel = effectiveModelGroupSwitchOffer
    ? { ...effectiveModelGroupSwitchOffer, testID: 'queue.inline.modelGroupSwitchButton' }
    : usageLimitResumeAt && !minuteLimit && onChangeModel
      ? { label: t('session.screen.changeModel'), onPress: onChangeModel, testID: 'queue.inline.changeModelButton' }
      : undefined;
  const queueErrorChangeModel = !autoContinue && !effectiveModelGroupSwitchOffer && !pluginLoginMessage && !localizedAgentError
    && (windowRefusal || projectionErrorKey === 'models.unified.draftModelUnavailable')
    && onChangeModel
    ? { label: t('session.screen.changeModel'), onPress: onChangeModel, testID: 'queue.inline.changeModelButton' }
    : undefined;
  const suggestion = usageLimitResumeAt && onChangeModel && !effectiveModelGroupSwitchOffer && retryable
    && projection.errorRetryText && thirdPartyLimitKind(projection.error ?? '', projection.errorReason) === 'gemini-suggested'
    ? t('session.tail.geminiSwitchSuggestion') : undefined;
  const diagnose = onDiagnose ? () => onDiagnose({
    message: projectionError ?? '',
    details: projection.error ?? '',
    reason: projection.errorReason,
  }) : undefined;
  const explainButton = errorExplain ? <NoticeExplainButton content={errorExplain} /> : undefined;
  const errorActions = (<>
    {!autoContinue && effectiveModelGroupSwitchOffer ? <ErrorNoticeAction
      primary
      disabled={!!errorDisabledReason}
      busy={busy}
      hint={errorDisabledReason ?? undefined}
      label={effectiveModelGroupSwitchOffer.label}
      onPress={effectiveModelGroupSwitchOffer.onPress}
      testID="queue.inline.modelGroupSwitchButton"
    /> : null}
    {queueErrorChangeModel ? <ErrorNoticeAction
      primary
      disabled={!!errorDisabledReason}
      busy={busy}
      hint={errorDisabledReason ?? undefined}
      label={queueErrorChangeModel.label}
      onPress={queueErrorChangeModel.onPress}
      testID={queueErrorChangeModel.testID}
    /> : null}
    {showSwitchModelAndRetry && onSwitchModelAndRetry ? <ErrorNoticeAction
      primary={!modelGroupSwitchOffer}
      disabled={!!errorDisabledReason}
      busy={busy}
      hint={errorDisabledReason ?? undefined}
      label={t('session.tail.switchModelAndRetry')}
      onPress={onSwitchModelAndRetry}
      testID="queue.inline.switchModelAndRetryButton"
    /> : null}
    {reserveOffer && retryable ? <ErrorNoticeAction
      primary
      disabled={!!retryDisabledReason}
      busy={busy}
      hint={retryDisabledReason ?? undefined}
      label={t('models.reserve.use')}
      onPress={reserveOffer.onPress}
      testID="queue.inline.useReserveButton"
    /> : null}
    {retryable ? <ErrorNoticeAction
      primary={!autoContinue && !modelGroupSwitchOffer && !queueErrorChangeModel && !reserveOffer}
      disabled={!!retryDisabledReason}
      busy={busy}
      hint={retryDisabledReason ?? undefined}
      label={t(projection.errorReason === 'codex_reconnect_stalled' || (!projection.errorRetryText && !!onContinueAfterError)
        ? 'session.tail.continueTask' : 'message.queue.retrySend')}
      onPress={projection.errorRetryText ? onRetryError : (onContinueAfterError ?? onRetryError)}
      testID="queue.inline.retryButton"
    /> : null}
    {onRecoverHistory ? <ReadableHistoryRecovery onRecover={onRecoverHistory} busy={busy} disabled={controlsDisabled} /> : null}
  </>);

  const pausedRow = showPausedBanner && !projection.queueAbortPending ? (
    <View style={autoContinue ? styles.queueFooter : styles.banner} testID="queue.inline.pausedBanner">
      <Pause color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
      <Text style={styles.bannerText}>{t(autoContinue ? 'session.recovery.followingPaused' : 'message.queue.paused')}</Text>
      <QueueTouchButton
        accessibilityLabel={t('message.queue.resumeSendQueue')}
        busy={busy}
        disabled={controlsDisabled || hasBlockingQueueLock}
        disabledReason={readOnlyReason ?? (hasBlockingQueueLock ? t('message.queuePresentation.row.interactionLocked') : null)}
        hitSlop={autoContinue ? undefined : { top: 7, bottom: 7 }}
        onPress={onResume}
        style={autoContinue ? styles.queueAction : styles.resumePill}
        testID="queue.inline.resumeButton"
      >
        {!autoContinue ? <Play color={colors.ctaText} fill={colors.ctaText} size={iconSize.xs} strokeWidth={iconStroke.regular} /> : null}
        <Text style={autoContinue ? styles.queueActionText : styles.resumePillText}>{t(autoContinue ? 'message.queue.resumeSendQueue' : 'message.queue.resume')}</Text>
      </QueueTouchButton>
    </View>
  ) : null;

  return (
    <View style={styles.container} testID="queue.inline.section">
      {projection.error && autoContinue ? (
        <AutoContinueNotice
          key={projection.errorInstanceId ?? projection.errorPersistId ?? projection.sessionId}
          footer={pausedRow}
          title={projectionError ?? ''}
          testID={usageLimitResumeAt ? 'queue.inline.usageLimitWait' : 'queue.inline.networkRecoveryWait'}
          status={usageLimitResumeAt && projection.usageLimitWait
            ? <RetryStatus deadline={projection.usageLimitWait.resumeAt} countdown={!!minuteLimit}
                label={t('message.queue.usageLimitAutoContinueAt', { time: usageLimitResumeAt })} />
            : <RetryStatus deadline={projection.networkRecoveryWait?.expiresAt}
                label={projection.networkRecoveryWait?.reason === 'remote-device'
                  ? t('message.queue.networkRecoveryRemoteDeviceAutoContinue')
                  : t('message.queue.networkRecoveryAutoContinue')} />}
          busy={busy}
          disabledReason={errorDisabledReason}
          changeModel={changeModel}
          cancel={onCancelUsageLimitWait ? {
            label: t('message.queue.usageLimitAutoContinueCancel'),
            onPress: onCancelUsageLimitWait,
            testID: usageLimitResumeAt ? 'queue.inline.cancelUsageLimitWaitButton' : 'queue.inline.cancelNetworkRecoveryWaitButton',
          } : undefined}
          message={projection.error}
          suggestion={suggestion}
          detailActions={<>
            {errorActions}
            {suggestion ? null : explainButton}
            {retryable && retryDisabledReason && !errorDisabledReason
              ? <Text style={styles.disabledHint}>{retryDisabledReason}</Text> : null}
          </>}
          onDiagnose={diagnose}
        />
      ) : projection.error ? (
        <ErrorNotice
          message={pluginLoginMessage ?? projectionError ?? ''}
          testID="queue.inline.error"
          description={onRecoverHistory ? t('session.tail.readableHistoryRecoveryDescription') : undefined}
          onDismiss={onClearError}
          dismissLabel={t('session.tail.dismissNotice')}
          dismissTestID="queue.inline.clearErrorButton"
          dismissDisabled={!!errorDisabledReason}
          dismissBusy={busy}
          dismissHint={errorDisabledReason ?? undefined}
        >
          {pluginLoginMessage ? <View style={styles.errorActions}>{errorActions}</View> : <AgentErrorDetails
            message={projection.error}
            explainButton={explainButton}
            onDiagnose={diagnose}
            actions={errorActions}
          />}
          {retryable && retryDisabledReason ? (
            <Text style={styles.disabledHint} testID="queue.inline.errorDisabledReason">
              {retryDisabledReason}
            </Text>
          ) : null}
        </ErrorNotice>
      ) : null}

      {projection.credentialSwitchWait ? (
        <View style={styles.banner} testID="queue.inline.credentialSwitchWaitBanner">
          <ActivityIndicator color={colors.textTertiary} size="small" />
          <Text style={styles.bannerText}>{t('message.queue.credentialSwitchWait')}</Text>
        </View>
      ) : null}

      {projection.queueAbortPending ? (
        <View style={styles.banner} testID="queue.inline.abortBanner">
          <ActivityIndicator color={colors.textTertiary} size="small" />
          <Text style={styles.bannerText}>{t('message.queue.aborting')}</Text>
        </View>
      ) : showPausedBanner && !autoContinue ? pausedRow : showHeldNotice ? (
        <View style={styles.banner} testID="queue.inline.heldNotice">
          <Pause color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          <Text style={styles.bannerText}>{t('message.queue.heldCount', { n: heldCount })}</Text>
        </View>
      ) : showSteerUnsupportedNotice ? (
        <Text style={styles.steerUnsupportedNotice} testID="queue.inline.steerUnsupportedNotice">
          {t('message.queue.steerUnsupportedNotice')}
        </Text>
      ) : null}
    </View>
  );
}

function formatUsageLimitResumeAt(resumeAt: number, language: string): string | null {
  if (!Number.isFinite(resumeAt)) return null;
  const date = new Date(resumeAt);
  if (!Number.isFinite(date.getTime())) return null;
  const sameDay = date.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(
    language,
    sameDay
      ? { hour: '2-digit', minute: '2-digit' }
      : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' },
  ).format(date);
}

function QueueTouchButton({
  accessibilityLabel,
  busy = false,
  children,
  disabled = false,
  disabledReason,
  hitSlop,
  onPress,
  style,
  testID,
}: {
  accessibilityLabel: string;
  busy?: boolean;
  children: ReactNode;
  disabled?: boolean;
  disabledReason?: string | null;
  hitSlop?: PressableProps['hitSlop'];
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const interactionDisabled = disabled || !onPress;
  return (
    <Pressable
      accessibilityHint={disabledReason ?? undefined}
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ busy: busy || undefined, disabled: interactionDisabled }}
      disabled={interactionDisabled}
      hitSlop={hitSlop}
      onPress={interactionDisabled ? undefined : onPress}
      style={({ pressed }) => [
        style,
        pressed && styles.pressed,
        interactionDisabled && styles.disabled,
      ]}
      testID={testID}
    >
      {children}
    </Pressable>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    container: { gap: spacing.sm, paddingTop: spacing.sm, width: '100%' },
    banner: {
      alignItems: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    bannerText: {
      color: colors.textSecondary,
      flex: 1,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      minWidth: 0,
    },
    queueFooter: {
      flexDirection: 'row', alignItems: 'center', gap: spacing.sm, borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border, paddingTop: spacing.xs,
    },
    queueAction: { maxWidth: '48%', minHeight: 44, minWidth: 44, justifyContent: 'center', alignItems: 'center' },
    queueActionText: { color: colors.textPrimary, fontSize: typeScale.footnote, fontWeight: fontWeight.medium, lineHeight: lineHeight.caption, textAlign: 'center' },
    resumePill: {
      alignItems: 'center',
      backgroundColor: colors.cta,
      borderRadius: radius.pill,
      flexDirection: 'row',
      gap: 4,
      justifyContent: 'center',
      minHeight: 30,
      paddingHorizontal: spacing.md,
    },
    resumePillText: {
      color: colors.ctaText,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    disabledHint: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    steerUnsupportedNotice: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      paddingHorizontal: spacing.xs,
    },
    errorActions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
    pressed: { opacity: 0.72 },
    disabled: { opacity: 0.42 },
  });

function RetryStatus({ deadline, countdown, label }: { deadline?: number; countdown?: boolean; label: string }) {
  const { t } = useTranslation();
  const now = useDeadlineNow(deadline, countdown ? 1000 : 3600_000);
  if (deadline == null || !Number.isFinite(deadline)) return <>{label}</>;
  if (now >= deadline) return <>{t('session.recovery.checking')}</>;
  return <>{countdown ? t('chat.geminiRateLimit.retryIn', { seconds: Math.ceil((deadline - now) / 1000) }) : label}</>;
}
