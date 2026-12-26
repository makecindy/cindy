import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewInstance,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Hand, Mic, MicOff, PhoneOff, RefreshCw, SlidersHorizontal, X } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { formatVoiceRecordingTime } from '@/session/sessionDurationFormat';
import {
  fontWeight,
  iconSize,
  iconStroke,
  radius,
  spacing,
  textStyles,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';
import {
  mobileVoiceCallStore,
  useMobileVoiceCallState,
} from './mobileVoiceCallStore';

const TRANSCRIPT_LIVE_EDGE_DISTANCE = 32;
const TRANSCRIPT_RELEASE_QUIET_MS = 120;

function clearTranscriptReleaseTimer(follow: { releaseTimer: ReturnType<typeof setTimeout> | null }) {
  if (follow.releaseTimer === null) return;
  clearTimeout(follow.releaseTimer);
  follow.releaseTimer = null;
}

export function MobileVoiceCallTranscriptSheet() {
  const { target, transcriptOpen } = useMobileVoiceCallState();
  const [mounted, setMounted] = useState(transcriptOpen);

  useEffect(() => {
    if (!target) {
      setMounted(false);
      return;
    }
    if (transcriptOpen) {
      setMounted(true);
    } else if (Platform.OS !== 'ios') {
      setMounted(false);
    }
  }, [target, transcriptOpen]);

  if (!target || (!transcriptOpen && !mounted)) return null;
  return <MobileVoiceCallTranscriptSheetContent onDismissed={() => setMounted(false)} />;
}

function MobileVoiceCallTranscriptSheetContent({
  onDismissed,
}: {
  onDismissed: () => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const { target, snapshot, transcriptOpen, startedAtMs } = useMobileVoiceCallState();
  const scrollRef = useRef<ScrollViewInstance>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const android = Platform.OS === 'android';
  const followDevice = android ? target?.deviceId : undefined;
  const followSession = android ? target?.sessionId : undefined;
  const liveCall = android ? snapshot.callId : null;
  const [confirmedCall, setConfirmedCall] = useState(liveCall);
  if (liveCall !== null && liveCall !== confirmedCall) setConfirmedCall(liveCall);
  const follow = useMemo(() => ({
    active: transcriptOpen,
    atLatest: true,
    drag: false,
    momentum: false,
    released: false,
    releaseTimer: null as ReturnType<typeof setTimeout> | null,
    pending: false,
  }), [transcriptOpen, followDevice, followSession, confirmedCall]);
  useLayoutEffect(() => {
    follow.active = transcriptOpen;
    return () => {
      follow.active = false;
      clearTranscriptReleaseTimer(follow);
    };
  }, [follow, transcriptOpen]);

  const isLive =
    snapshot.phase === 'listening' ||
    snapshot.phase === 'thinking' ||
    snapshot.phase === 'preparing' ||
    snapshot.phase === 'speaking' ||
    snapshot.phase === 'connecting' ||
    snapshot.phase === 'microphone';

  useEffect(() => {
    if (!transcriptOpen || !startedAtMs) {
      setElapsedSeconds(0);
      return;
    }
    const update = () => {
      setElapsedSeconds(Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)));
    };
    update();
    if (!isLive) return;
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [transcriptOpen, startedAtMs, isLive]);

  const turns = snapshot.callRecord?.turns ?? [];
  const handoffsList = snapshot.callRecord?.handoffs ?? [];
  const liveDraft = snapshot.transcript.trim();

  const { handoffsByTurnId, leftoverHandoffs } = useMemo(() => {
    const byTurnId = new Map(handoffsList.map((handoff) => [handoff.inputId, handoff]));
    const attachedIds = new Set(turns.map((turn) => turn.id));
    return {
      handoffsByTurnId: byTurnId,
      leftoverHandoffs: handoffsList.filter((handoff) => !attachedIds.has(handoff.inputId)),
    };
  }, [turns, handoffsList]);

  useEffect(() => {
    if (android || !transcriptOpen) return;
    const timer = setTimeout(() => {
      scrollRef.current?.scrollToEnd({ animated: true });
    }, 40);
    return () => clearTimeout(timer);
  }, [android, transcriptOpen, turns.length, handoffsList.length, liveDraft]);

  useLayoutEffect(() => {
    if (!android || !transcriptOpen) return;
    follow.pending = false;
    const timer = setTimeout(() => {
      if (!follow.active) return;
      if (follow.drag || follow.momentum || follow.released) {
        follow.pending = true;
      } else if (follow.atLatest) {
        scrollRef.current?.scrollToEnd({ animated: true });
      }
    }, 40);
    return () => clearTimeout(timer);
  }, [android, follow, transcriptOpen, turns.length, handoffsList.length, liveDraft]);

  const readLiveEdge = ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = nativeEvent;
    const remaining = contentSize.height - layoutMeasurement.height - Math.max(0, contentOffset.y);
    if (layoutMeasurement.height <= 0 || !Number.isFinite(remaining)) return false;
    follow.atLatest = remaining <= TRANSCRIPT_LIVE_EDGE_DISTANCE;
    return true;
  };
  const interruptTranscriptMomentum = () => {
    clearTranscriptReleaseTimer(follow);
    follow.momentum = false;
    follow.released = false;
    follow.pending = false;
  };
  const cancelTranscriptDrag = () => {
    follow.drag = false;
    interruptTranscriptMomentum();
  };
  const beginTranscriptDrag = () => {
    if (!follow.active) return;
    follow.drag = true;
    interruptTranscriptMomentum();
  };
  const settleTranscriptRelease = (atLiveEdge: boolean) => {
    const shouldCatchUp = follow.pending && atLiveEdge;
    interruptTranscriptMomentum();
    if (shouldCatchUp) scrollRef.current?.scrollToEnd({ animated: true });
  };
  const awaitNativeTranscriptMomentum = (edgeMeasured: boolean) => {
    clearTranscriptReleaseTimer(follow);
    follow.releaseTimer = setTimeout(() => {
      if (follow.active && follow.released) settleTranscriptRelease(edgeMeasured && follow.atLatest);
    }, TRANSCRIPT_RELEASE_QUIET_MS);
  };
  const observeTranscriptScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (!follow.active || (!follow.drag && !follow.momentum && !follow.released)) return;
    if (readLiveEdge(event) && follow.released) awaitNativeTranscriptMomentum(true);
  };
  const endTranscriptDrag = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (!follow.active || !follow.drag) return;
    const edgeMeasured = readLiveEdge(event);
    follow.drag = false;
    follow.released = true;
    awaitNativeTranscriptMomentum(edgeMeasured);
  };
  const beginTranscriptMomentum = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (!follow.active || !follow.released) return;
    clearTranscriptReleaseTimer(follow);
    follow.released = false;
    follow.momentum = true;
    readLiveEdge(event);
  };
  const endTranscriptMomentum = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (!follow.active || (!follow.momentum && !follow.released)) return;
    settleTranscriptRelease(readLiveEdge(event) && follow.atLatest);
  };

  if (!target) return null;

  const canInterrupt = snapshot.phase === 'speaking' || snapshot.phase === 'preparing';
  const canReconnect =
    snapshot.phase === 'paused' ||
    (snapshot.phase === 'error' && snapshot.error !== 'unsupported_native');

  const modelLabel =
    snapshot.modelName === 'Cindy Realtime'
      ? t('message.voiceCall.settings.cindyStandard')
      : snapshot.modelName === 'Cindy Realtime Pro'
        ? t('message.voiceCall.settings.cindyPro')
        : snapshot.modelName;

  const isOrdinarySession = target.kind === 'session' || !target.botId;
  const headerTitle = isOrdinarySession
    ? target.botName
    : t('message.voiceCall.inCallWith', { name: target.botName });
  const assistantSpeakerLabel = isOrdinarySession
    ? 'Cindy'
    : target.botName;

  const openVoiceSettings = () => {
    mobileVoiceCallStore.openSettings(Platform.OS === 'ios');
  };

  return (
    <Modal
      visible={transcriptOpen}
      animationType="slide"
      presentationStyle="pageSheet"
      onDismiss={
        Platform.OS === 'ios'
          ? () => {
              mobileVoiceCallStore.finishTranscriptDismiss();
              onDismissed();
            }
          : undefined
      }
      onRequestClose={() => mobileVoiceCallStore.closeTranscript()}
    >
      <View style={[styles.root, { paddingTop: spacing.md, paddingBottom: Math.max(insets.bottom, spacing.lg) }]}>
        <View style={styles.grabber} />
        <View style={styles.header}>
          <View style={styles.headerTitleGroup}>
            <Text style={styles.headerTitle} numberOfLines={1}>
              {headerTitle}
            </Text>
            <View style={styles.metaRow}>
              {startedAtMs ? (
                <Text style={styles.metaText}>{formatVoiceRecordingTime(elapsedSeconds)}</Text>
              ) : null}
              {modelLabel ? (
                <View style={styles.modelPill} testID="voiceCall.modelPill">
                  <Text style={styles.modelPillText} numberOfLines={1}>
                    {modelLabel}
                  </Text>
                </View>
              ) : null}
            </View>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('message.voiceCall.settings.open')}
            hitSlop={spacing.sm}
            onPress={openVoiceSettings}
            style={({ pressed }) => [styles.settingsButton, pressed && styles.pressed]}
            testID="voiceCall.openSettings"
          >
            <SlidersHorizontal
              size={iconSize.sm}
              strokeWidth={iconStroke.regular}
              color={colors.textPrimary}
            />
            <Text style={styles.settingsButtonLabel} numberOfLines={1}>
              {t('settings.title')}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('message.voiceCall.actions.hideTranscript')}
            hitSlop={spacing.sm}
            onPress={() => mobileVoiceCallStore.closeTranscript()}
            style={({ pressed }) => [styles.closeButton, pressed && styles.pressed]}
            testID="voiceCall.transcriptClose"
          >
            <X size={iconSize.md} strokeWidth={iconStroke.regular} color={colors.textSecondary} />
          </Pressable>
        </View>

        {snapshot.reconnecting ? (
          <View style={styles.noticeStrip}>
            <Text style={styles.noticeText}>
              {t('message.voiceCall.notice.reconnecting', {
                attempt: snapshot.reconnecting.attempt,
                max: snapshot.reconnecting.maxAttempts,
              })}
            </Text>
          </View>
        ) : null}

        <ScrollView
          ref={scrollRef}
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
          onTouchStart={android ? interruptTranscriptMomentum : undefined}
          onTouchCancel={android ? cancelTranscriptDrag : undefined}
          onScroll={android ? observeTranscriptScroll : undefined}
          scrollEventThrottle={android ? 32 : undefined}
          onScrollBeginDrag={android ? beginTranscriptDrag : undefined}
          onScrollEndDrag={android ? endTranscriptDrag : undefined}
          onMomentumScrollBegin={android ? beginTranscriptMomentum : undefined}
          onMomentumScrollEnd={android ? endTranscriptMomentum : undefined}
        >
          {turns.length === 0 && handoffsList.length === 0 && !liveDraft ? (
            <View style={styles.emptyState}>
              <Text style={styles.emptyText}>
                {t('message.voiceCall.transcriptEmpty')}
              </Text>
            </View>
          ) : (
            <>
              {turns.map((turn) => {
                const handoff = handoffsByTurnId.get(turn.id);
                const text = turn.text.trim() ? turn.text : handoff?.text;
                if (!text?.trim() && !handoff) return null;
                return (
                  <TranscriptTurnRow
                    key={turn.id}
                    styles={styles}
                    speakerLabel={
                      turn.role === 'user' ? t('message.voiceCall.you') : assistantSpeakerLabel
                    }
                    text={text ?? null}
                    handoffLabel={
                      handoff ? t(`message.voiceCall.handoff.${handoff.state}`) : null
                    }
                    failedLabel={
                      turn.failed && turn.role === 'user' ? t('message.voiceCall.sendFailed') : null
                    }
                  />
                );
              })}

              {leftoverHandoffs.map((handoff) => (
                <TranscriptTurnRow
                  key={handoff.id}
                  styles={styles}
                  speakerLabel={t('message.voiceCall.you')}
                  text={handoff.text}
                  handoffLabel={t(`message.voiceCall.handoff.${handoff.state}`)}
                  failedLabel={null}
                />
              ))}

              {liveDraft ? (
                <View style={[styles.turnBlock, styles.liveTurnBlock]}>
                  <Text style={styles.speakerLabel}>
                    {t('message.voiceCall.transcriptLiveSpeaker')}
                  </Text>
                  <Text style={styles.turnBody}>{liveDraft}</Text>
                </View>
              ) : null}
            </>
          )}
        </ScrollView>

        <View style={styles.footer}>
          {canReconnect ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('message.voiceCall.actions.reconnect')}
              onPress={() => mobileVoiceCallStore.retryCall()}
              style={({ pressed }) => [styles.footerCta, pressed && styles.pressed]}
            >
              <RefreshCw
                size={iconSize.md}
                strokeWidth={iconStroke.regular}
                color={colors.ctaText}
              />
              <Text style={styles.footerCtaLabel}>
                {t('message.voiceCall.actions.reconnect')}
              </Text>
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
              onPress={() => mobileVoiceCallStore.toggleMute()}
              style={({ pressed }) => [styles.footerButton, pressed && styles.pressed]}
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
              <Text style={snapshot.muted ? styles.footerDestructiveLabel : styles.footerLabel}>
                {snapshot.muted
                  ? t('message.voiceCall.actions.unmute')
                  : t('message.voiceCall.actions.mute')}
              </Text>
            </Pressable>
          ) : null}

          {canInterrupt ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('message.voiceCall.actions.interrupt')}
              onPress={() => mobileVoiceCallStore.interrupt()}
              style={({ pressed }) => [styles.footerButton, pressed && styles.pressed]}
            >
              <Hand
                size={iconSize.md}
                strokeWidth={iconStroke.regular}
                color={colors.textPrimary}
              />
              <Text style={styles.footerLabel}>
                {t('message.voiceCall.actions.interrupt')}
              </Text>
            </Pressable>
          ) : null}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('message.voiceCall.actions.end')}
            onPress={() => mobileVoiceCallStore.endCall()}
            style={({ pressed }) => [styles.footerButton, pressed && styles.pressed]}
          >
            <PhoneOff
              size={iconSize.md}
              strokeWidth={iconStroke.regular}
              color={colors.destructive}
            />
            <Text style={styles.footerDestructiveLabel}>
              {t('message.voiceCall.actions.end')}
            </Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

type TranscriptTurnRowStyles = ReturnType<typeof makeStyles>;

const TranscriptTurnRow = memo(function TranscriptTurnRow({
  styles,
  speakerLabel,
  text,
  handoffLabel,
  failedLabel,
}: {
  styles: TranscriptTurnRowStyles;
  speakerLabel: string;
  text: string | null;
  handoffLabel: string | null;
  failedLabel: string | null;
}) {
  return (
    <View style={styles.turnBlock}>
      <Text style={styles.speakerLabel}>{speakerLabel}</Text>
      {text ? (
        <Text selectable style={styles.turnBody}>
          {text}
        </Text>
      ) : null}
      {handoffLabel ? (
        <View style={styles.handoffPill}>
          <Text style={styles.handoffLabel}>{handoffLabel}</Text>
        </View>
      ) : failedLabel ? (
        <Text style={styles.handoffLabel}>{failedLabel}</Text>
      ) : null}
    </View>
  );
});

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    root: {
      backgroundColor: colors.surface,
      flex: 1,
    },
    grabber: {
      alignSelf: 'center',
      backgroundColor: colors.sheetGrabber,
      borderRadius: radius.pill,
      height: 4,
      marginBottom: spacing.sm,
      width: 36,
    },
    header: {
      alignItems: 'center',
      borderBottomColor: colors.border,
      borderBottomWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: spacing.md,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    headerTitleGroup: {
      flex: 1,
      gap: spacing.xs,
      minWidth: 0,
    },
    headerTitle: {
      ...textStyles.subtitle,
      color: colors.textPrimary,
      fontWeight: fontWeight.semibold,
    },
    metaRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.sm,
    },
    metaText: {
      ...textStyles.caption,
      color: colors.textTertiary,
      fontVariant: ['tabular-nums'],
    },
    modelPill: {
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      maxWidth: '75%',
      paddingHorizontal: spacing.sm,
      paddingVertical: 2,
    },
    modelPillText: {
      ...textStyles.caption,
      color: colors.textSecondary,
    },
    settingsButton: {
      alignItems: 'center',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      flexDirection: 'row',
      gap: spacing.xs,
      height: 36,
      paddingHorizontal: spacing.md,
    },
    settingsButtonLabel: {
      ...textStyles.footnote,
      color: colors.textPrimary,
      fontWeight: fontWeight.medium,
    },
    closeButton: {
      alignItems: 'center',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      height: 36,
      justifyContent: 'center',
      width: 36,
    },
    noticeStrip: {
      backgroundColor: colors.surfaceElevated,
      borderBottomColor: colors.border,
      borderBottomWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
    },
    noticeText: {
      ...textStyles.footnote,
      color: colors.textPrimary,
      fontWeight: fontWeight.medium,
    },
    scroll: {
      flex: 1,
    },
    scrollContent: {
      flexGrow: 1,
      gap: spacing.lg,
      padding: spacing.lg,
    },
    emptyState: {
      alignItems: 'center',
      flex: 1,
      justifyContent: 'center',
      paddingVertical: spacing.xxl,
    },
    emptyText: {
      ...textStyles.bodySmall,
      color: colors.textSecondary,
      textAlign: 'center',
    },
    turnBlock: {
      gap: spacing.xs,
    },
    liveTurnBlock: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      padding: spacing.md,
    },
    speakerLabel: {
      ...textStyles.footnote,
      color: colors.textSecondary,
      fontWeight: fontWeight.medium,
    },
    turnBody: {
      ...textStyles.bodyLarge,
      color: colors.textPrimary,
    },
    handoffPill: {
      alignSelf: 'flex-start',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      marginTop: spacing.xs,
      paddingHorizontal: spacing.sm,
      paddingVertical: 2,
    },
    handoffLabel: {
      ...textStyles.caption,
      color: colors.textSecondary,
    },
    footer: {
      borderTopColor: colors.border,
      borderTopWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.sm,
      justifyContent: 'center',
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.md,
    },
    footerButton: {
      alignItems: 'center',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      flexDirection: 'row',
      gap: spacing.xs,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
    },
    footerCta: {
      alignItems: 'center',
      backgroundColor: colors.cta,
      borderRadius: radius.pill,
      flexDirection: 'row',
      gap: spacing.xs,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
    },
    footerLabel: {
      ...textStyles.bodySmall,
      color: colors.textPrimary,
      fontWeight: fontWeight.medium,
    },
    footerCtaLabel: {
      ...textStyles.bodySmall,
      color: colors.ctaText,
      fontWeight: fontWeight.medium,
    },
    footerDestructiveLabel: {
      ...textStyles.bodySmall,
      color: colors.destructive,
      fontWeight: fontWeight.medium,
    },
    pressed: {
      opacity: 0.72,
    },
  });
