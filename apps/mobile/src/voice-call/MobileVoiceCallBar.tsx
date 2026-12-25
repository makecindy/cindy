import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  AppState,
  Easing,
  I18nManager,
  Pressable,
  StyleSheet,
  View,
  type GestureResponderHandlers,
  type Insets,
} from 'react-native';
import {
  ArrowUp,
  ArrowUpRight,
  ChevronUp,
  CircleAlert,
  Hand,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  PhoneOff,
  RefreshCw,
  Square,
  X,
} from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { playHaptic, type HapticKind } from '@/platform/haptics';
import { formatVoiceRecordingTime } from '@/session/sessionDurationFormat';
import {
  fontWeight,
  iconSize,
  iconStroke,
  motionDuration,
  radius,
  spacing,
  textStyles,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';
import type {
  MobileVoiceCallErrorCode,
  MobileVoiceCallPhase,
  MobileVoiceCallSnapshot,
} from './MobileVoiceCallController';
import {
  mobileVoiceCallStore,
  useMobileVoiceCallLevel,
  useMobileVoiceCallState,
} from './mobileVoiceCallStore';
import { resolveMobileVoicePreviewLine } from './mobileVoicePreview';

const BAR_WEIGHTS = [0.45, 0.78, 1.0, 0.72, 0.42] as const;
const BAR_MIN_HEIGHT = 4;
const BAR_MAX_HEIGHT = 18;
const BAR_MIN_SCALE = BAR_MIN_HEIGHT / BAR_MAX_HEIGHT;
const CONTROL_BUTTON_SIZE = 36;
const FLOATING_CONTROL_BUTTON_SIZE = 32;
const WAVEFORM_BAR_WIDTH = 3;
const STATUS_DOT_SIZE = 8;

function withHaptic(kind: HapticKind, action: () => void): () => void {
  return () => {
    playHaptic(kind);
    action();
  };
}

function floatingControlHitSlop(afterControl: boolean, isLast: boolean): Insets {
  const start = afterControl ? spacing.xs : spacing.sm;
  const vertical = { bottom: spacing.sm, top: spacing.sm };
  if (!isLast) {
    return I18nManager.isRTL ? { ...vertical, right: start } : { ...vertical, left: start };
  }
  return I18nManager.isRTL
    ? { ...vertical, left: spacing.md, right: start }
    : { ...vertical, left: start, right: spacing.md };
}

function useIsAppActive(): boolean {
  const [active, setActive] = useState(() => AppState.currentState === 'active');
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      setActive(next === 'active');
    });
    return () => sub.remove();
  }, []);
  return active;
}

type Props = {
  mode: 'inline' | 'floating';
  onOpenSession?: () => void;
  onCollapse?: () => void;
  showGrabber?: boolean;
  dragPanHandlers?: GestureResponderHandlers;
  canStopTask?: boolean;
  stoppingTask?: boolean;
  onStopTask?: () => void;
};

function useCallDurationSeconds(startedAtMs: number | null, active: boolean): number {
  const [seconds, setSeconds] = useState(() =>
    startedAtMs ? Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)) : 0,
  );
  useEffect(() => {
    if (!startedAtMs) {
      setSeconds(0);
      return;
    }
    const update = () => {
      setSeconds(Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)));
    };
    update();
    if (!active) return;
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [startedAtMs, active]);
  return seconds;
}

function resolveErrorMessageKey(code: MobileVoiceCallErrorCode | null): string {
  switch (code) {
    case 'unsupported_native':
      return 'message.voiceCall.error.unsupportedNative';
    case 'unsupported_host':
      return 'message.voiceCall.error.unsupportedHost';
    case 'permission':
      return 'message.voiceCall.error.permission';
    case 'microphone':
      return 'message.voiceCall.error.microphone';
    case 'busy':
      return 'message.voiceCall.error.busy';
    case 'model_unavailable':
      return 'message.voiceCall.error.modelUnavailable';
    case 'host_offline':
      return 'message.voiceCall.error.hostOffline';
    case 'invalid_companion':
      return 'message.voiceCall.error.invalidCompanion';
    case 'invalid_session':
      return 'message.voiceCall.error.invalidSession';
    case 'connection':
    default:
      return 'message.voiceCall.error.connection';
  }
}

function resolvePhaseLabelKey(snapshot: MobileVoiceCallSnapshot): string {
  if (snapshot.reconnecting) return 'message.voiceCall.status.reconnectingShort';
  if (snapshot.muted && (snapshot.phase === 'listening' || snapshot.phase === 'thinking')) {
    return 'message.voiceCall.status.muted';
  }
  switch (snapshot.phase) {
    case 'connecting':
      return 'message.voiceCall.status.connecting';
    case 'microphone':
      return 'message.voiceCall.status.microphone';
    case 'listening':
      return 'message.voiceCall.status.listening';
    case 'thinking':
      return 'message.voiceCall.status.thinking';
    case 'preparing':
      return 'message.voiceCall.status.preparing';
    case 'speaking':
      return 'message.voiceCall.status.speaking';
    case 'paused':
      return 'message.voiceCall.status.paused';
    case 'error':
      return 'message.voiceCall.status.error';
    case 'idle':
    default:
      return 'message.voiceCall.title';
  }
}

function VoiceLevelBars({
  phase,
  muted,
  reconnecting,
  active,
}: {
  phase: MobileVoiceCallPhase;
  muted: boolean;
  reconnecting: boolean;
  active: boolean;
}) {
  const level = useMobileVoiceCallLevel();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const anims = useRef(BAR_WEIGHTS.map(() => new Animated.Value(BAR_MIN_SCALE))).current;

  const barColor = useMemo(() => {
    if (phase === 'error') return colors.statusError;
    if (reconnecting || phase === 'connecting' || phase === 'microphone' || phase === 'thinking' || phase === 'preparing' || phase === 'speaking') {
      return colors.statusAccent;
    }
    if (muted || phase === 'paused') return colors.textTertiary;
    return colors.statusReady;
  }, [colors, phase, muted, reconnecting]);

  useEffect(() => {
    if (!active) {
      anims.forEach((val) => val.stopAnimation());
      return undefined;
    }
    const isAnimatedIdle =
      reconnecting || phase === 'connecting' || phase === 'microphone' || phase === 'thinking' || phase === 'preparing';
    if (isAnimatedIdle) {
      const loops = anims.map((val, idx) =>
        Animated.loop(
          Animated.sequence([
            Animated.timing(val, {
              toValue: (BAR_MIN_HEIGHT + 8 * BAR_WEIGHTS[idx]!) / BAR_MAX_HEIGHT,
              duration: motionDuration.enter + idx * 45,
              easing: Easing.inOut(Easing.ease),
              useNativeDriver: true,
            }),
            Animated.timing(val, {
              toValue: BAR_MIN_SCALE,
              duration: motionDuration.enter + idx * 45,
              easing: Easing.inOut(Easing.ease),
              useNativeDriver: true,
            }),
          ]),
        ),
      );
      loops.forEach((loop) => loop.start());
      return () => {
        loops.forEach((loop) => loop.stop());
      };
    }

    const clamped = muted || phase === 'paused' || phase === 'error'
      ? 0
      : Math.max(0.08, Math.min(1, level));
    anims.forEach((val, idx) => {
      const targetScale =
        (BAR_MIN_HEIGHT + (BAR_MAX_HEIGHT - BAR_MIN_HEIGHT) * clamped * BAR_WEIGHTS[idx]!) /
        BAR_MAX_HEIGHT;
      Animated.timing(val, {
        toValue: targetScale,
        duration: motionDuration.instant,
        useNativeDriver: true,
      }).start();
    });
    return undefined;
  }, [active, anims, level, muted, phase, reconnecting]);

  return (
    <View style={styles.waveform} accessible={false}>
      {anims.map((scaleY, idx) => (
        <Animated.View
          key={idx}
          style={[
            styles.waveBar,
            { backgroundColor: barColor, transform: [{ scaleY }] },
          ]}
        />
      ))}
    </View>
  );
}

export function MobileVoiceCallPill({
  onExpand,
  panHandlers,
}: {
  onExpand: () => void;
  panHandlers?: GestureResponderHandlers;
}) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { target, snapshot, startedAtMs } = useMobileVoiceCallState();
  const appActive = useIsAppActive();

  const isLive =
    snapshot.phase === 'listening' ||
    snapshot.phase === 'thinking' ||
    snapshot.phase === 'preparing' ||
    snapshot.phase === 'speaking' ||
    snapshot.phase === 'connecting' ||
    snapshot.phase === 'microphone';

  const durationSeconds = useCallDurationSeconds(startedAtMs, isLive && appActive);

  if (!target || snapshot.phase === 'idle') return null;

  const durationLabel = startedAtMs
    ? formatVoiceRecordingTime(durationSeconds)
    : t(resolvePhaseLabelKey(snapshot));

  return (
    <View {...panHandlers}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('message.voiceCall.actions.expand')}
        onPress={withHaptic('selection', onExpand)}
        style={({ pressed }) => [styles.collapsedPill, pressed && styles.infoAreaPressed]}
        testID="voiceCall.collapsedPill"
      >
        <VoiceLevelBars
          phase={snapshot.phase}
          muted={snapshot.muted}
          reconnecting={Boolean(snapshot.reconnecting)}
          active={appActive}
        />
        <Text style={styles.collapsedPillLabel} numberOfLines={1}>
          {durationLabel}
        </Text>
        <Maximize2
          size={iconSize.xs}
          strokeWidth={iconStroke.regular}
          color={colors.textSecondary}
        />
      </Pressable>
    </View>
  );
}

export function MobileVoiceCallBar({
  mode,
  onOpenSession,
  onCollapse,
  showGrabber = true,
  dragPanHandlers,
  canStopTask = false,
  stoppingTask = false,
  onStopTask,
}: Props) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { target, snapshot, startedAtMs } = useMobileVoiceCallState();
  const appActive = useIsAppActive();

  const isLive =
    snapshot.phase === 'listening' ||
    snapshot.phase === 'thinking' ||
    snapshot.phase === 'preparing' ||
    snapshot.phase === 'speaking' ||
    snapshot.phase === 'connecting' ||
    snapshot.phase === 'microphone';

  const durationSeconds = useCallDurationSeconds(startedAtMs, isLive && appActive);

  if (!target || snapshot.phase === 'idle') return null;

  const isFloating = mode === 'floating';
  const actionIconSize = isFloating ? iconSize.sm : iconSize.md;
  const buttonStyle = isFloating ? styles.floatingIconButton : styles.iconButton;

  const canRetry =
    snapshot.phase === 'paused' ||
    (snapshot.phase === 'error' && snapshot.error !== 'unsupported_native');
  const canInterrupt =
    snapshot.phase === 'speaking' || snapshot.phase === 'preparing';
  const canFinishUtterance =
    !isFloating &&
    snapshot.mode === 'speech' &&
    snapshot.phase === 'listening' &&
    snapshot.transcript.trim().length > 0;
  const stopTaskShown = Boolean(canStopTask && onStopTask);
  const interruptShown = !canFinishUtterance && canInterrupt;
  const muteShown = isLive;
  const collapseShown = isFloating && Boolean(onCollapse);
  const controlHitSlop = (afterControl: boolean, isLast = false) =>
    isFloating ? floatingControlHitSlop(afterControl, isLast) : spacing.xs;
  const actionsHitSlop = isFloating ? floatingControlHitSlop(false, true) : undefined;
  const showErrorBanner = snapshot.phase === 'error';
  const showPausedBanner = snapshot.phase === 'paused';
  const showReconnectBanner = Boolean(snapshot.reconnecting) && !showErrorBanner;
  const showFarewellBanner = Boolean(snapshot.exitCountdown) && !showErrorBanner && !showPausedBanner;
  const showSpeakerFilteredNotice =
    snapshot.speakerFiltered && !showErrorBanner && !showPausedBanner && !showReconnectBanner && !showFarewellBanner;

  const statusLabel = t(resolvePhaseLabelKey(snapshot));
  const isOrdinarySession = target.kind === 'session' || !target.botId;
  const assistantLabel = isOrdinarySession ? 'Cindy' : target.botName;
  const preview = resolveMobileVoicePreviewLine({
    transcript: snapshot.transcript,
    callRecord: snapshot.callRecord,
    youLabel: t('message.voiceCall.you'),
    assistantLabel,
    fallbackHint: snapshot.muted
      ? t('message.voiceCall.hint.muted')
      : t('message.voiceCall.hint.tapForMore'),
    locale: i18n.resolvedLanguage ?? i18n.language,
  });
  const durationLabel = startedAtMs ? formatVoiceRecordingTime(durationSeconds) : '';

  const handlePrimaryPress = () => {
    if (isFloating && onOpenSession) {
      onOpenSession();
    } else {
      mobileVoiceCallStore.toggleTranscript();
    }
  };

  return (
    <View
      {...(isFloating ? dragPanHandlers : undefined)}
      style={[
        styles.container,
        isFloating ? styles.containerFloating : styles.containerInline,
        showErrorBanner && styles.containerError,
      ]}
      testID={isFloating ? 'voiceCall.floatingBar' : 'voiceCall.inlineBar'}
      accessibilityLiveRegion="polite"
    >
      {isFloating && showGrabber ? (
        <View style={styles.floatingGrabberRow} accessible={false}>
          <View style={styles.floatingGrabber} />
        </View>
      ) : null}

      {showErrorBanner ? (
        <View style={styles.bannerRow}>
          <CircleAlert
            size={iconSize.md}
            strokeWidth={iconStroke.regular}
            color={colors.statusError}
          />
          <Text style={styles.bannerErrorText} numberOfLines={2}>
            {t(resolveErrorMessageKey(snapshot.error))}
          </Text>
          {canRetry ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('message.voiceCall.actions.reconnect')}
              onPress={() => mobileVoiceCallStore.retryCall()}
              style={({ pressed }) => [styles.ctaPill, pressed && styles.ctaPillPressed]}
              testID="voiceCall.reconnectButton"
            >
              <RefreshCw
                size={iconSize.xs}
                strokeWidth={iconStroke.medium}
                color={colors.ctaText}
              />
              <Text style={styles.ctaPillLabel}>
                {t('message.voiceCall.actions.reconnect')}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('message.voiceCall.actions.dismiss')}
            hitSlop={spacing.sm}
            onPress={() => mobileVoiceCallStore.endCall()}
            style={({ pressed }) => [styles.bannerDismiss, pressed && styles.iconButtonPressed]}
            testID="voiceCall.dismissErrorButton"
          >
            <X
              size={iconSize.sm}
              strokeWidth={iconStroke.regular}
              color={colors.textSecondary}
            />
          </Pressable>
        </View>
      ) : null}

      {showPausedBanner ? (
        <View style={styles.bannerRow}>
          <View style={[styles.statusDot, { backgroundColor: colors.textTertiary }]} />
          <Text style={styles.bannerText} numberOfLines={2}>
            {t('message.voiceCall.notice.pausedInBackground')}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('message.voiceCall.actions.reconnect')}
            onPress={() => mobileVoiceCallStore.retryCall()}
            style={({ pressed }) => [styles.ctaPill, pressed && styles.ctaPillPressed]}
            testID="voiceCall.resumeButton"
          >
            <RefreshCw
              size={iconSize.xs}
              strokeWidth={iconStroke.medium}
              color={colors.ctaText}
            />
            <Text style={styles.ctaPillLabel}>
              {t('message.voiceCall.actions.reconnect')}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {showReconnectBanner && snapshot.reconnecting ? (
        <View style={styles.bannerRow}>
          <View style={[styles.statusDot, { backgroundColor: colors.statusAccent }]} />
          <Text style={styles.bannerText} numberOfLines={1}>
            {t('message.voiceCall.notice.reconnecting', {
              attempt: snapshot.reconnecting.attempt,
              max: snapshot.reconnecting.maxAttempts,
            })}
          </Text>
        </View>
      ) : null}

      {showFarewellBanner && snapshot.exitCountdown ? (
        <View style={styles.bannerRow}>
          <Text style={styles.bannerText} numberOfLines={1}>
            {t('message.voiceCall.exit.countdown', {
              seconds: snapshot.exitCountdown.secondsRemaining,
            })}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('message.voiceCall.exit.cancel')}
            onPress={() => mobileVoiceCallStore.cancelExitCountdown()}
            style={({ pressed }) => [styles.secondaryPill, pressed && styles.iconButtonPressed]}
            testID="voiceCall.cancelExitButton"
          >
            <Text style={styles.secondaryPillLabel}>
              {t('message.voiceCall.exit.cancel')}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {showSpeakerFilteredNotice ? (
        <View style={styles.bannerRow}>
          <Text style={styles.bannerSubtleText} numberOfLines={1}>
            {t('message.voiceCall.notice.speakerFiltered')}
          </Text>
        </View>
      ) : null}

      {!showErrorBanner ? (
        <View style={[styles.mainRow, isFloating && styles.mainRowFloating]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              isFloating
                ? t('message.voiceCall.actions.openConversation')
                : t('message.voiceCall.actions.showTranscript')
            }
            onPress={handlePrimaryPress}
            style={({ pressed }) => [styles.infoArea, pressed && styles.infoAreaPressed]}
            testID="voiceCall.statusArea"
          >
            <VoiceLevelBars
              phase={snapshot.phase}
              muted={snapshot.muted}
              reconnecting={Boolean(snapshot.reconnecting)}
              active={appActive}
            />
            <View style={styles.textColumn}>
              <View style={styles.titleLine}>
                <Text style={styles.primaryLabel} numberOfLines={1}>
                  {isFloating ? target.botName : statusLabel}
                </Text>
                {durationLabel ? (
                  <Text style={styles.durationLabel}>{durationLabel}</Text>
                ) : null}
                <View style={styles.cueContainer} accessible={false}>
                  {isFloating ? (
                    <ArrowUpRight
                      size={iconSize.xs}
                      strokeWidth={iconStroke.regular}
                      color={colors.textTertiary}
                    />
                  ) : (
                    <>
                      <Text style={styles.cueLabel} numberOfLines={1}>
                        {t('message.voiceCall.actions.more')}
                      </Text>
                      <ChevronUp
                        size={iconSize.xs}
                        strokeWidth={iconStroke.regular}
                        color={colors.textTertiary}
                      />
                    </>
                  )}
                </View>
              </View>
              <Text style={styles.previewLabel} numberOfLines={1} ellipsizeMode="tail">
                {isFloating ? (preview.hasSpeech ? preview.text : statusLabel) : preview.text}
              </Text>
            </View>
          </Pressable>

          <View hitSlop={actionsHitSlop} style={styles.actions}>
            {canStopTask && onStopTask ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('message.voiceCall.actions.stopTask')}
                hitSlop={controlHitSlop(false)}
                disabled={stoppingTask}
                onPress={onStopTask}
                style={({ pressed }) => [buttonStyle, pressed && styles.iconButtonPressed]}
                testID="voiceCall.stopTaskButton"
              >
                {stoppingTask ? (
                  <ActivityIndicator size="small" color={colors.textPrimary} />
                ) : (
                  <Square
                    size={iconSize.xs}
                    strokeWidth={iconStroke.regular}
                    color={colors.textPrimary}
                    fill={colors.textPrimary}
                  />
                )}
              </Pressable>
            ) : null}

            {canFinishUtterance ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('message.voiceCall.actions.sendUtterance')}
                hitSlop={spacing.xs}
                onPress={withHaptic('commit', () => mobileVoiceCallStore.finishUtterance())}
                style={({ pressed }) => [
                  buttonStyle,
                  styles.sendUtteranceButton,
                  pressed && styles.iconButtonPressed,
                ]}
                testID="voiceCall.finishUtteranceButton"
              >
                <ArrowUp
                  size={actionIconSize}
                  strokeWidth={iconStroke.medium}
                  color={colors.ctaText}
                />
              </Pressable>
            ) : canInterrupt ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('message.voiceCall.actions.interrupt')}
                hitSlop={controlHitSlop(stopTaskShown)}
                onPress={withHaptic('commit', () => mobileVoiceCallStore.interrupt())}
                style={({ pressed }) => [buttonStyle, pressed && styles.iconButtonPressed]}
                testID="voiceCall.interruptButton"
              >
                <Hand
                  size={actionIconSize}
                  strokeWidth={iconStroke.regular}
                  color={colors.textPrimary}
                />
              </Pressable>
            ) : null}

            {isLive ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  snapshot.muted
                    ? t('message.voiceCall.actions.unmute')
                    : t('message.voiceCall.actions.mute')
                }
                accessibilityState={{ selected: snapshot.muted }}
                hitSlop={controlHitSlop(stopTaskShown || interruptShown)}
                onPress={withHaptic('selection', () => mobileVoiceCallStore.toggleMute())}
                style={({ pressed }) => [
                  buttonStyle,
                  snapshot.muted && styles.iconButtonMuted,
                  pressed && styles.iconButtonPressed,
                ]}
                testID="voiceCall.muteButton"
              >
                {snapshot.muted ? (
                  <MicOff
                    size={actionIconSize}
                    strokeWidth={iconStroke.regular}
                    color={colors.destructive}
                  />
                ) : (
                  <Mic
                    size={actionIconSize}
                    strokeWidth={iconStroke.regular}
                    color={colors.textPrimary}
                  />
                )}
              </Pressable>
            ) : null}

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('message.voiceCall.actions.end')}
              hitSlop={controlHitSlop(stopTaskShown || interruptShown || muteShown, !collapseShown)}
              onPress={withHaptic('commit', () => mobileVoiceCallStore.endCall())}
              style={({ pressed }) => [
                buttonStyle,
                styles.endButton,
                pressed && styles.iconButtonPressed,
              ]}
              testID="voiceCall.endButton"
            >
              <PhoneOff
                size={actionIconSize}
                strokeWidth={iconStroke.regular}
                color={colors.destructive}
              />
            </Pressable>

            {isFloating && onCollapse ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('message.voiceCall.actions.collapse')}
                hitSlop={controlHitSlop(true, true)}
                onPress={withHaptic('selection', onCollapse)}
                style={({ pressed }) => [styles.collapseButton, pressed && styles.iconButtonPressed]}
                testID="voiceCall.collapseButton"
              >
                <Minimize2
                  size={iconSize.sm}
                  strokeWidth={iconStroke.regular}
                  color={colors.textSecondary}
                />
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    container: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      overflow: 'hidden',
    },
    containerInline: {
      width: '100%',
    },
    containerFloating: {
      maxWidth: 480,
      width: '100%',
    },
    containerError: {
      borderColor: colors.errorBorder,
    },
    floatingGrabberRow: {
      alignItems: 'center',
      paddingTop: 5,
    },
    floatingGrabber: {
      backgroundColor: colors.sheetGrabber,
      borderRadius: radius.pill,
      height: 3,
      width: 28,
    },
    collapsedPill: {
      alignItems: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: spacing.sm,
      height: 40,
      paddingHorizontal: spacing.md,
    },
    collapsedPillLabel: {
      ...textStyles.caption,
      color: colors.textPrimary,
      fontVariant: ['tabular-nums'],
      fontWeight: fontWeight.medium,
    },
    bannerRow: {
      alignItems: 'center',
      borderBottomColor: colors.border,
      borderBottomWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    statusDot: {
      borderRadius: radius.pill,
      height: STATUS_DOT_SIZE,
      width: STATUS_DOT_SIZE,
    },
    bannerErrorText: {
      ...textStyles.footnote,
      color: colors.errorText,
      flex: 1,
      fontWeight: fontWeight.medium,
    },
    bannerText: {
      ...textStyles.footnote,
      color: colors.textPrimary,
      flex: 1,
      fontWeight: fontWeight.medium,
    },
    bannerSubtleText: {
      ...textStyles.footnote,
      color: colors.textSecondary,
      flex: 1,
    },
    bannerDismiss: {
      alignItems: 'center',
      borderRadius: radius.pill,
      height: 28,
      justifyContent: 'center',
      width: 28,
    },
    ctaPill: {
      alignItems: 'center',
      backgroundColor: colors.cta,
      borderRadius: radius.pill,
      flexDirection: 'row',
      gap: spacing.xs,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
    },
    ctaPillPressed: {
      opacity: 0.82,
    },
    ctaPillLabel: {
      ...textStyles.caption,
      color: colors.ctaText,
      fontWeight: fontWeight.medium,
    },
    secondaryPill: {
      alignItems: 'center',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
    },
    secondaryPillLabel: {
      ...textStyles.caption,
      color: colors.textPrimary,
      fontWeight: fontWeight.medium,
    },
    mainRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.sm,
      minHeight: 56,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    mainRowFloating: {
      minHeight: 50,
      paddingHorizontal: spacing.md,
      paddingTop: spacing.xs,
      paddingBottom: spacing.sm,
    },
    infoArea: {
      alignItems: 'center',
      borderRadius: radius.control,
      flex: 1,
      flexDirection: 'row',
      gap: spacing.md,
      minWidth: 0,
      paddingVertical: spacing.xs,
    },
    infoAreaPressed: {
      opacity: 0.72,
    },
    waveform: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.xs,
      height: BAR_MAX_HEIGHT,
      justifyContent: 'center',
      width: 28,
    },
    waveBar: {
      borderRadius: radius.pill,
      height: BAR_MAX_HEIGHT,
      width: WAVEFORM_BAR_WIDTH,
    },
    textColumn: {
      flex: 1,
      gap: 2,
      minWidth: 0,
    },
    titleLine: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.xs,
    },
    primaryLabel: {
      ...textStyles.bodySmall,
      color: colors.textPrimary,
      flexShrink: 1,
      fontWeight: fontWeight.medium,
    },
    durationLabel: {
      ...textStyles.caption,
      color: colors.textTertiary,
      fontVariant: ['tabular-nums'],
    },
    cueContainer: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 2,
      marginLeft: 'auto',
    },
    cueLabel: {
      ...textStyles.caption,
      color: colors.textTertiary,
    },
    previewLabel: {
      ...textStyles.footnote,
      color: colors.textSecondary,
    },
    actions: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.xs,
    },
    iconButton: {
      alignItems: 'center',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      height: CONTROL_BUTTON_SIZE,
      justifyContent: 'center',
      width: CONTROL_BUTTON_SIZE,
    },
    floatingIconButton: {
      alignItems: 'center',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      height: FLOATING_CONTROL_BUTTON_SIZE,
      justifyContent: 'center',
      width: FLOATING_CONTROL_BUTTON_SIZE,
    },
    collapseButton: {
      alignItems: 'center',
      borderRadius: radius.control,
      height: FLOATING_CONTROL_BUTTON_SIZE,
      justifyContent: 'center',
      width: 24,
    },
    sendUtteranceButton: {
      backgroundColor: colors.cta,
    },
    iconButtonMuted: {
      borderColor: colors.borderStrong,
      borderWidth: StyleSheet.hairlineWidth,
    },
    endButton: {
      backgroundColor: colors.surfaceChip,
    },
    iconButtonPressed: {
      opacity: 0.7,
    },
  });
