import { useEffect, useMemo, useRef, useState } from 'react';
import { Animated, AppState, Easing, Pressable, StyleSheet, View } from 'react-native';
import {
  CircleAlert,
  FileText,
  Hand,
  Mic,
  MicOff,
  PhoneOff,
  RefreshCw,
  X,
} from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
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
  useMobileVoiceCallState,
} from './mobileVoiceCallStore';

const BAR_WEIGHTS = [0.45, 0.78, 1.0, 0.72, 0.42] as const;
const BAR_MIN_HEIGHT = 4;
const BAR_MAX_HEIGHT = 18;
const BAR_MIN_SCALE = BAR_MIN_HEIGHT / BAR_MAX_HEIGHT;
const CONTROL_BUTTON_SIZE = 36;
const WAVEFORM_BAR_WIDTH = 3;
const STATUS_DOT_SIZE = 8;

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

function resolvePreviewLine(
  snapshot: MobileVoiceCallSnapshot,
  fallbackHint: string,
): string {
  const live = snapshot.transcript.trim();
  if (live) return live;
  const turns = snapshot.callRecord?.turns;
  if (turns && turns.length > 0) {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const text = turns[i]?.text?.trim();
      if (text) return text;
    }
  }
  return fallbackHint;
}

function VoiceLevelBars({
  phase,
  level,
  muted,
  reconnecting,
  active,
}: {
  phase: MobileVoiceCallPhase;
  level: number;
  muted: boolean;
  reconnecting: boolean;
  active: boolean;
}) {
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
    // Pause waveform animations while the phone screen is locked/backgrounded (e.g. CarPlay
    // audio background mode) and always use transform scaleY with useNativeDriver: true so
    // animations never trigger JS-driven Fabric setNativeProps / ShadowTree commits.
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

export function MobileVoiceCallBar({ mode, onOpenSession }: Props) {
  const { t } = useTranslation();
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

  const canRetry =
    snapshot.phase === 'paused' ||
    (snapshot.phase === 'error' && snapshot.error !== 'unsupported_native');
  const canInterrupt =
    snapshot.phase === 'speaking' || snapshot.phase === 'preparing';
  const showErrorBanner = snapshot.phase === 'error';
  const showPausedBanner = snapshot.phase === 'paused';
  const showReconnectBanner = Boolean(snapshot.reconnecting) && !showErrorBanner;
  const showFarewellBanner = Boolean(snapshot.exitCountdown) && !showErrorBanner && !showPausedBanner;
  const showSpeakerFilteredNotice =
    snapshot.speakerFiltered && !showErrorBanner && !showPausedBanner && !showReconnectBanner && !showFarewellBanner;

  const statusLabel = t(resolvePhaseLabelKey(snapshot));
  const previewText = resolvePreviewLine(
    snapshot,
    snapshot.muted
      ? t('message.voiceCall.hint.muted')
      : t('message.voiceCall.hint.speakNow'),
  );
  const durationLabel = startedAtMs ? formatVoiceRecordingTime(durationSeconds) : '';

  const handlePrimaryPress = () => {
    if (mode === 'floating' && onOpenSession) {
      onOpenSession();
    } else {
      mobileVoiceCallStore.toggleTranscript();
    }
  };

  return (
    <View
      style={[
        styles.container,
        mode === 'floating' ? styles.containerFloating : styles.containerInline,
        showErrorBanner && styles.containerError,
      ]}
      testID={mode === 'floating' ? 'voiceCall.floatingBar' : 'voiceCall.inlineBar'}
      accessibilityLiveRegion="polite"
    >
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
        <View style={styles.mainRow}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              mode === 'floating'
                ? t('message.voiceCall.actions.openConversation')
                : t('message.voiceCall.actions.showTranscript')
            }
            onPress={handlePrimaryPress}
            style={({ pressed }) => [styles.infoArea, pressed && styles.infoAreaPressed]}
            testID="voiceCall.statusArea"
          >
            <VoiceLevelBars
              phase={snapshot.phase}
              level={snapshot.level}
              muted={snapshot.muted}
              reconnecting={Boolean(snapshot.reconnecting)}
              active={appActive}
            />
            <View style={styles.textColumn}>
              <View style={styles.titleLine}>
                <Text style={styles.primaryLabel} numberOfLines={1}>
                  {mode === 'floating'
                    ? t('message.voiceCall.inCallWith', { name: target.botName })
                    : statusLabel}
                </Text>
                {durationLabel ? (
                  <Text style={styles.durationLabel}>{durationLabel}</Text>
                ) : null}
              </View>
              <Text style={styles.previewLabel} numberOfLines={1} ellipsizeMode="tail">
                {mode === 'floating' ? statusLabel : previewText}
              </Text>
            </View>
          </Pressable>

          <View style={styles.actions}>
            {canInterrupt ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('message.voiceCall.actions.interrupt')}
                hitSlop={spacing.xs}
                onPress={() => mobileVoiceCallStore.interrupt()}
                style={({ pressed }) => [styles.iconButton, pressed && styles.iconButtonPressed]}
                testID="voiceCall.interruptButton"
              >
                <Hand
                  size={iconSize.md}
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
                hitSlop={spacing.xs}
                onPress={() => mobileVoiceCallStore.toggleMute()}
                style={({ pressed }) => [
                  styles.iconButton,
                  snapshot.muted && styles.iconButtonMuted,
                  pressed && styles.iconButtonPressed,
                ]}
                testID="voiceCall.muteButton"
              >
                {snapshot.muted ? (
                  <MicOff
                    size={iconSize.md}
                    strokeWidth={iconStroke.regular}
                    color={colors.destructive}
                  />
                ) : (
                  <Mic
                    size={iconSize.md}
                    strokeWidth={iconStroke.regular}
                    color={colors.textPrimary}
                  />
                )}
              </Pressable>
            ) : null}

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('message.voiceCall.actions.showTranscript')}
              hitSlop={spacing.xs}
              onPress={() => mobileVoiceCallStore.toggleTranscript()}
              style={({ pressed }) => [styles.iconButton, pressed && styles.iconButtonPressed]}
              testID="voiceCall.transcriptButton"
            >
              <FileText
                size={iconSize.md}
                strokeWidth={iconStroke.regular}
                color={colors.textSecondary}
              />
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('message.voiceCall.actions.end')}
              hitSlop={spacing.xs}
              onPress={() => mobileVoiceCallStore.endCall()}
              style={({ pressed }) => [
                styles.iconButton,
                styles.endButton,
                pressed && styles.iconButtonPressed,
              ]}
              testID="voiceCall.endButton"
            >
              <PhoneOff
                size={iconSize.md}
                strokeWidth={iconStroke.regular}
                color={colors.destructive}
              />
            </Pressable>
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
      alignItems: 'baseline',
      flexDirection: 'row',
      gap: spacing.sm,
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
