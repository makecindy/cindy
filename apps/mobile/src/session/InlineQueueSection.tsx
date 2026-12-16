import { ACP_ACTION_REQUIRED_REASON } from '@cindy/maker-shared/error-redaction';
import { pluginEngineHarnessName } from '@cindy/maker-shared/branding';
import { useDeadlineNow } from '@/hooks/useDeadlineNow';
import type { MobilePluginEngine } from './pluginEngines';
import { useBoundByokLoginMessage } from './boundByokLogin';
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
import { inputProjectionErrorI18nKey } from '@/session/inputProjectionError';
import { describeNonRetryableAgentError, localizeAgentError, requiresAgentErrorConfigurationChange, unclassifiedAgentErrorI18nKey } from '@/session/agentErrorI18n';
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
  providerId?: string | null;
  providerName?: string | null;
  busy?: boolean;
  readOnlyReason?: string | null;
  onResume(): void;
  onRetryError(): void;
  onContinueAfterError?(): void;
  onClearError(): void;
  onCancelUsageLimitWait?(): void;
  onDiagnose?(error: ErrorDiagnosisSource): void;
  modelGroupSwitchOffer?: { label: string; onPress(): void } | null;
  onSwitchModelAndRetry?: () => void;
  modelSwitchedSinceRefusal?: boolean;
}

export function InlineQueueSection({
  boundByokLoginEngine,
  onRecoverHistory,
  projection,
  isRunning,
  sessionSource,
  providerId,
  providerName,
  busy,
  readOnlyReason,
  onResume,
  onRetryError,
  onContinueAfterError,
  onClearError,
  onCancelUsageLimitWait,
  onDiagnose,
  modelGroupSwitchOffer,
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
  const showSteerUnsupportedNotice = projection.steerUnsupported === true
    && hasVisiblePendingQueue
    && isRunning === true
    && !effectiveQueuePaused
    && !projection.queueAbortPending;

  const hasBanner = !!projection.error
    || !!projection.credentialSwitchWait
    || projection.queueAbortPending
    || showPausedBanner
    || showSteerUnsupportedNotice;
  if (!hasBanner) return null;

  const controlsDisabled = busy || !!readOnlyReason;
  const errorDisabledReason = readOnlyReason
    || (busy ? t('message.queuePresentation.row.busy') : null);
  const isProviderSafetyRefusal = isProviderSafetyRefusalError(projection.error ?? '', projection.errorReason);
  const safetyRefusalNeedsModelSwitch = isProviderSafetyRefusal && !modelSwitchedSinceRefusal;
  const baseRetryable = projection.tailRecovery
    ? projection.tailRecovery.action === 'retry'
      || (projection.tailRecovery.action === 'continue' && describeNonRetryableAgentError(projection.error ?? '', projection.errorReason) === null)
    : !requiresAgentErrorConfigurationChange(projection.error ?? '')
      && (!!projection.errorRetryText || describeNonRetryableAgentError(projection.error ?? '', projection.errorReason) === null);
  const retryable = !safetyRefusalNeedsModelSwitch && baseRetryable;
  const showSwitchModelAndRetry = safetyRefusalNeedsModelSwitch && Boolean(onSwitchModelAndRetry);
  const retryDisabledReason = errorDisabledReason
    || (!projection.errorRetryText && !onContinueAfterError ? t('message.queue.noRetryContent') : null);
  const localizedAgentError = localizeAgentError(
    projection.errorReason,
    projection.toolLoop ?? null,
    projection.error ?? '',
    projection.outputLimit,
    projection.reconnectHandoff,
    {
      providerId, providerName, actionRequired: projection.actionRequired,
      ...(boundByokLoginEngine ? { pluginEngineName: pluginEngineHarnessName(boundByokLoginEngine) } : {}),
    },
  );
  const projectionErrorKey = projection.errorReason !== ACP_ACTION_REQUIRED_REASON && projection.error
    ? inputProjectionErrorI18nKey(projection.error, projection)
    : null;
  const usageLimitResumeAt = projection.error && projection.usageLimitWait
    ? formatUsageLimitResumeAt(projection.usageLimitWait.resumeAt, i18n.resolvedLanguage || i18n.language)
    : null;
  const errorExplain = projection.errorReason !== ACP_ACTION_REQUIRED_REASON && projection.error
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
    ? localizedAgentError
      ?? (projectionErrorKey
        ? t(projectionErrorKey)
        : (describeAgentAuthError(projection.error) ?? t(
          usageLimitResumeAt && unclassifiedErrorKey === 'session.tail.replyFailed'
            ? 'session.tail.usageLimitReached'
            : unclassifiedErrorKey ?? 'session.tail.replyFailed',
        )))
    : null;

  const errorActions = (<>
    {modelGroupSwitchOffer ? <ErrorNoticeAction
      primary
      disabled={!!errorDisabledReason}
      busy={busy}
      hint={errorDisabledReason ?? undefined}
      label={modelGroupSwitchOffer.label}
      onPress={modelGroupSwitchOffer.onPress}
      testID="queue.inline.modelGroupSwitchButton"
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
    {retryable ? <ErrorNoticeAction
      primary={!modelGroupSwitchOffer}
      disabled={!!retryDisabledReason}
      busy={busy}
      hint={retryDisabledReason ?? undefined}
      label={t(projection.errorReason === 'codex_reconnect_stalled' ? 'session.tail.continueTask' : 'message.queue.retrySend')}
      onPress={projection.errorRetryText ? onRetryError : (onContinueAfterError ?? onRetryError)}
      testID="queue.inline.retryButton"
    /> : null}
    {onRecoverHistory ? <ReadableHistoryRecovery onRecover={onRecoverHistory} busy={busy} disabled={controlsDisabled} /> : null}
  </>);

  return (
    <View style={styles.container} testID="queue.inline.section">
      {projection.error ? (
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
            explainButton={errorExplain ? <NoticeExplainButton content={errorExplain} /> : undefined}
            onDiagnose={onDiagnose
            ? () => onDiagnose({
              message: projectionError ?? '',
              details: projection.error ?? '',
              reason: projection.errorReason,
            })
            : undefined} actions={errorActions} />}
          {retryable && retryDisabledReason ? (
            <Text style={styles.disabledHint} testID="queue.inline.errorDisabledReason">
              {retryDisabledReason}
            </Text>
          ) : null}
          {usageLimitResumeAt ? (
            <View style={styles.errorActions} testID="queue.inline.usageLimitWait">
              <Text style={styles.disabledHint}>
                {projection.usageLimitWait && parseGeminiInputRateLimit(projection.error) !== null
                  ? <GeminiRetryCountdown resumeAt={projection.usageLimitWait.resumeAt} />
                  : t('message.queue.usageLimitAutoContinueAt', { time: usageLimitResumeAt })}
              </Text>
              {onCancelUsageLimitWait ? (
                <ActionPill
                  busy={busy}
                  disabled={!!errorDisabledReason}
                  disabledReason={errorDisabledReason}
                  label={t('message.queue.usageLimitAutoContinueCancel')}
                  onPress={onCancelUsageLimitWait}
                  testID="queue.inline.cancelUsageLimitWaitButton"
                />
              ) : null}
            </View>
          ) : projection.networkRecoveryWait ? (
            <View style={styles.errorActions} testID="queue.inline.networkRecoveryWait">
              <Text style={styles.disabledHint}>
                {projection.networkRecoveryWait.reason === 'remote-device'
                  ? t('message.queue.networkRecoveryRemoteDeviceAutoContinue')
                  : t('message.queue.networkRecoveryAutoContinue')}
              </Text>
              {onCancelUsageLimitWait ? (
                <ActionPill
                  busy={busy}
                  disabled={!!errorDisabledReason}
                  disabledReason={errorDisabledReason}
                  label={t('message.queue.usageLimitAutoContinueCancel')}
                  onPress={onCancelUsageLimitWait}
                  testID="queue.inline.cancelNetworkRecoveryWaitButton"
                />
              ) : null}
            </View>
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
      ) : showPausedBanner ? (
        <View style={styles.banner} testID="queue.inline.pausedBanner">
          <Pause color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          <Text style={styles.bannerText}>{t('message.queue.paused')}</Text>
          <QueueTouchButton
            accessibilityLabel={t('message.queue.resumeSendQueue')}
            busy={busy}
            disabled={controlsDisabled || hasBlockingQueueLock}
            disabledReason={readOnlyReason ?? (hasBlockingQueueLock ? t('message.queuePresentation.row.interactionLocked') : null)}
            onPress={onResume}
            style={styles.resumePill}
            testID="queue.inline.resumeButton"
          >
            <Play color={colors.ctaText} fill={colors.ctaText} size={iconSize.xs} strokeWidth={iconStroke.regular} />
            <Text style={styles.resumePillText}>{t('message.queue.resume')}</Text>
          </QueueTouchButton>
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
  const sameDay = date.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(
    language,
    sameDay
      ? { hour: '2-digit', minute: '2-digit' }
      : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' },
  ).format(date);
}

function ActionPill({
  busy,
  disabled,
  disabledReason,
  label,
  onPress,
  testID,
}: {
  busy?: boolean;
  disabled?: boolean;
  disabledReason?: string | null;
  label: string;
  onPress(): void;
  testID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <QueueTouchButton
      accessibilityLabel={label}
      busy={busy}
      disabled={disabled}
      disabledReason={disabledReason}
      onPress={onPress}
      style={styles.actionPill}
      testID={testID}
    >
      <Text style={styles.actionPillText}>{label}</Text>
    </QueueTouchButton>
  );
}

function QueueTouchButton({
  accessibilityLabel,
  busy = false,
  children,
  disabled = false,
  disabledReason,
  onPress,
  style,
  testID,
}: {
  accessibilityLabel: string;
  busy?: boolean;
  children: ReactNode;
  disabled?: boolean;
  disabledReason?: string | null;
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
    actionPill: {
      alignItems: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: 6,
      justifyContent: 'center',
      minHeight: 36,
      paddingHorizontal: spacing.md,
    },
    actionPillText: {
      color: colors.textPrimary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    pressed: { opacity: 0.72 },
    disabled: { opacity: 0.42 },
  });

function GeminiRetryCountdown({ resumeAt }: { resumeAt: number }) {
  const { t } = useTranslation();
  const now = useDeadlineNow(resumeAt);
  return <>{t('chat.geminiRateLimit.retryIn', { seconds: Math.max(0, Math.ceil((resumeAt - now) / 1000)) })}</>;
}
