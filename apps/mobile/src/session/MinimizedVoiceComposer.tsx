import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Pressable, ScrollView, StyleSheet, View, type ScrollViewInstance, type StyleProp, type ViewStyle,
} from 'react-native';
import { ArrowUp, ChevronUp, X } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { PaperPlaneIcon } from '@/components/PaperPlaneIcon';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { playHaptic } from '@/platform/haptics';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { iconSize, iconStroke, radius, typeScale } from '@/theme/tokens';
import { COMPOSER_TEXT_HORIZONTAL_PADDING, COMPOSER_TEXT_VERTICAL_PADDING } from './composerTextMetrics';
import { COMPOSER_TEXT_PADDING_BOTTOM, COMPOSER_TEXT_PADDING_TOP } from './composerTextPlatformMetrics';
import {
  ComposerToolbarSpacer,
  MOBILE_COMPOSER_CONTROL_SIZE,
  MOBILE_COMPOSER_DRAFT_TEXT_STYLE,
  MOBILE_COMPOSER_INPUT_LINE_HEIGHT,
  VoiceMicWaveCaret,
} from './MobileComposerInputRow';
import type { MinimizedVoiceOverlay } from './useMinimizedVoiceOverlay';
import { composeVoiceDraft, type VoiceDraftSnapshot } from './voiceDraftText';
import { formatVoiceRecordingTime, VoiceRecordingPillContent, voiceRecordingPillWidth } from './VoiceRecordingPill';

const CONTROL_HIT_SLOP = { bottom: 8, left: 3, right: 3, top: 8 };

export function MinimizedVoiceTranscript({
  recording,
  draft,
  snapshot,
  nativeInput = false,
}: {
  nativeInput?: boolean;
  recording: MinimizedVoiceOverlay;
  draft: string;
  snapshot: VoiceDraftSnapshot | null;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const scroll = useRef<ScrollViewInstance | null>(null);
  const { combined, end, pendingStart } = composeVoiceDraft(recording, snapshot ?? {
    initialDraft: draft,
    initialSelection: { start: draft.length, end: draft.length },
  });
  const caret = <VoiceMicWaveCaret color={colors.textPrimary} testID="minimizedVoice.caret" />;
  return (
    <ScrollView
      ref={scroll}
      bounces={false}
      keyboardShouldPersistTaps="handled"
      onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: false })}
      style={[styles.transcriptScroll, nativeInput ? styles.nativeInset : styles.inset]}
      testID="minimizedVoice.scroll"
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('composer.holdToTalk.edit')}
        accessibilityValue={{ text: combined || t('composer.holdToTalk.listening') }}
        onPress={recording.edit}
        testID="minimizedVoice.edit"
      >
        {combined ? (
          <Text style={[styles.transcript, nativeInput && styles.nativeText]}>
            {combined.slice(0, pendingStart)}
            <Text style={styles.pending}>{combined.slice(pendingStart, end)}</Text>
            {caret}
            {combined.slice(end)}
          </Text>
        ) : (
          <View style={styles.listeningRow}>
            {caret}
            <Text style={[styles.transcript, nativeInput && styles.nativeText, styles.listening]}>{t('composer.holdToTalk.listeningInComposer')}</Text>
          </View>
        )}
      </Pressable>
    </ScrollView>
  );
}

function MinimizedVoiceButton({ children, disabled, label, onPress, style, testID, value }: {
  children: ReactNode;
  disabled?: boolean;
  label: string;
  onPress(): void;
  style: StyleProp<ViewStyle>;
  testID: string;
  value?: string;
}) {
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={disabled ? { disabled } : undefined}
      accessibilityValue={value ? { text: value } : undefined}
      disabled={disabled}
      hitSlop={CONTROL_HIT_SLOP}
      onPress={() => {
        playHaptic('selection');
        onPress();
      }}
      style={({ pressed }) => [style, pressed && mobileInteractionStyles.pressed]}
      testID={testID}
    >
      {children}
    </Pressable>
  );
}

export function MinimizedVoiceToolbar({ recording, draft, plain = false }: {
  recording: MinimizedVoiceOverlay;
  draft: string;
  plain?: boolean;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [elapsed, setElapsed] = useState(() => Math.floor((Date.now() - recording.startedAtMs) / 1000));
  const disabled = !(draft.trim() || (recording.settled + recording.pending).trim());
  const clock = formatVoiceRecordingTime(Math.min(Math.ceil(recording.limitSeconds), Math.max(0, elapsed)));
  const toolStyle = [styles.control, !plain && styles.chip];
  const toolIconSize = plain ? iconSize.lg : iconSize.sm;
  const sendColor = disabled ? colors.textSecondary : colors.ctaText;

  useEffect(() => {
    const update = () => setElapsed(Math.floor((Date.now() - recording.startedAtMs) / 1000));
    update();
    const timer = setInterval(update, 200);
    return () => clearInterval(timer);
  }, [recording.startedAtMs]);

  return (
    <>
      <MinimizedVoiceButton label={t('composer.holdToTalk.cancel')} onPress={recording.cancel}
        style={toolStyle} testID="minimizedVoice.cancel">
        <X color={colors.textSecondary} size={toolIconSize} strokeWidth={iconStroke.regular} />
      </MinimizedVoiceButton>
      {recording.expandable !== false ? (
        <MinimizedVoiceButton label={t('composer.holdToTalk.expand')} onPress={recording.expand}
          style={toolStyle} testID="minimizedVoice.expand">
          <ChevronUp color={colors.textSecondary} size={toolIconSize} strokeWidth={iconStroke.regular} />
        </MinimizedVoiceButton>
      ) : null}
      <ComposerToolbarSpacer />
      <MinimizedVoiceButton label={t('session.common.voiceStopRecording')} onPress={recording.stop}
        style={[styles.control, styles.recording, { width: voiceRecordingPillWidth(clock) }]}
        testID="minimizedVoice.stop" value={clock}>
        <VoiceRecordingPillContent label={clock} />
      </MinimizedVoiceButton>
      <MinimizedVoiceButton disabled={disabled} label={t('composer.holdToTalk.send')} onPress={recording.send}
        style={[styles.control, styles.send, disabled && styles.sendDisabled]} testID="minimizedVoice.send">
        {plain
          ? <ArrowUp color={sendColor} size={iconSize.action} strokeWidth={iconStroke.regular} />
          : <PaperPlaneIcon color={sendColor} size={iconSize.lg} />}
      </MinimizedVoiceButton>
    </>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  transcriptScroll: { maxHeight: MOBILE_COMPOSER_INPUT_LINE_HEIGHT * 5 },
  inset: {
    marginBottom: COMPOSER_TEXT_PADDING_BOTTOM,
    marginHorizontal: COMPOSER_TEXT_HORIZONTAL_PADDING,
    marginTop: COMPOSER_TEXT_PADDING_TOP,
  },
  nativeInset: { marginVertical: COMPOSER_TEXT_VERTICAL_PADDING },
  transcript: { ...MOBILE_COMPOSER_DRAFT_TEXT_STYLE, color: colors.textPrimary },
  nativeText: { fontSize: typeScale.bodyLarge, lineHeight: MOBILE_COMPOSER_INPUT_LINE_HEIGHT },
  pending: { color: colors.textTertiary },
  listeningRow: { alignItems: 'center', flexDirection: 'row', minHeight: MOBILE_COMPOSER_INPUT_LINE_HEIGHT },
  listening: { color: colors.textPlaceholder },
  control: {
    alignItems: 'center',
    borderRadius: radius.pill,
    height: MOBILE_COMPOSER_CONTROL_SIZE,
    justifyContent: 'center',
    width: MOBILE_COMPOSER_CONTROL_SIZE,
  },
  chip: {
    backgroundColor: colors.sheetActionSurface,
    borderColor: colors.sheetActionBorder,
    borderWidth: StyleSheet.hairlineWidth,
  },
  recording: {
    backgroundColor: colors.surfaceChip,
    borderColor: colors.borderStrong,
    borderWidth: StyleSheet.hairlineWidth,
  },
  send: {
    backgroundColor: colors.cta,
    borderColor: colors.cta,
    borderWidth: StyleSheet.hairlineWidth,
  },
  sendDisabled: { backgroundColor: colors.surfaceChip, borderColor: colors.border },
});
