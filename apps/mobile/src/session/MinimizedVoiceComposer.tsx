import { useEffect, useRef, useState } from 'react';
import { Animated, Pressable, ScrollView, StyleSheet, View, type ScrollViewInstance } from 'react-native';
import { ArrowUp, ChevronUp, Mic, X } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { playHaptic } from '@/platform/haptics';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, lineHeight, radius, typeScale } from '@/theme/tokens';
import {
  ComposerToolbarSpacer,
  MOBILE_COMPOSER_DRAFT_TEXT_STYLE,
  MOBILE_COMPOSER_INPUT_LINE_HEIGHT,
  VoiceMicWaveCaret,
} from './MobileComposerInputRow';
import { insertVoiceTranscriptDraftWithRange, type MobileVoiceSelection } from './mobileVoiceInput';
import type { MinimizedVoiceOverlay } from './useMinimizedVoiceOverlay';

export type VoiceDraftSnapshot = { initialDraft: string; initialSelection: MobileVoiceSelection };

function getVoiceDraft(recording: MinimizedVoiceOverlay, draft: string, snapshot: VoiceDraftSnapshot | null) {
  const original = snapshot?.initialDraft ?? draft;
  const selection = snapshot?.initialSelection ?? { start: original.length, end: original.length };
  const transcript = recording.settled + recording.pending;
  const { draft: combined, insertion } = insertVoiceTranscriptDraftWithRange(original, transcript, selection);
  const end = insertion?.end ?? Math.max(0, Math.min(original.length, selection.start));
  const pendingStart = insertion == null
    ? end
    : Math.min(end, insertion.start + Math.max(0, recording.settled.length - (transcript.length - transcript.trimStart().length)));
  return { combined, end, pendingStart };
}

export function MinimizedVoiceTranscript({
  recording,
  draft,
  snapshot,
}: {
  recording: MinimizedVoiceOverlay;
  draft: string;
  snapshot: VoiceDraftSnapshot | null;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const scroll = useRef<ScrollViewInstance | null>(null);
  const { combined, end, pendingStart } = getVoiceDraft(recording, draft, snapshot);
  const caret = <VoiceMicWaveCaret barsOnly color={colors.textPrimary} testID="minimizedVoice.caret" />;
  return (
    <ScrollView
      ref={scroll}
      bounces={false}
      keyboardShouldPersistTaps="handled"
      onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: false })}
      style={styles.transcriptScroll}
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
          <Text style={styles.transcript}>
            {combined.slice(0, pendingStart)}
            <Text style={styles.pending}>{combined.slice(pendingStart, end)}</Text>
            {caret}
            {combined.slice(end)}
          </Text>
        ) : (
          <View style={styles.listeningRow}>
            {caret}
            <Text style={[styles.transcript, styles.listening]}>{t('composer.holdToTalk.listeningInComposer')}</Text>
          </View>
        )}
      </Pressable>
    </ScrollView>
  );
}

export function MinimizedVoiceToolbar({ recording, draft }: { recording: MinimizedVoiceOverlay; draft: string }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const reduceMotion = useReduceMotionEnabled();
  const pulse = useRef(new Animated.Value(1)).current;
  const [elapsed, setElapsed] = useState(() => Math.floor((Date.now() - recording.startedAtMs) / 1000));
  const disabled = !(draft.trim() || (recording.settled + recording.pending).trim());
  const seconds = Math.min(Math.ceil(recording.limitSeconds), Math.max(0, elapsed));
  const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

  useEffect(() => {
    const update = () => setElapsed(Math.floor((Date.now() - recording.startedAtMs) / 1000));
    update();
    const timer = setInterval(update, 200);
    return () => clearInterval(timer);
  }, [recording.startedAtMs]);

  useEffect(() => {
    if (reduceMotion !== false) return;
    const animation = Animated.loop(Animated.sequence([
      Animated.timing(pulse, { toValue: 0.5, duration: 700, useNativeDriver: true, isInteraction: false }),
      Animated.timing(pulse, { toValue: 1, duration: 700, useNativeDriver: true, isInteraction: false }),
    ]));
    animation.start();
    return () => {
      animation.stop();
      pulse.setValue(1);
    };
  }, [pulse, reduceMotion]);

  const run = (action: () => void) => {
    playHaptic('selection');
    action();
  };

  return (
    <View style={styles.actions}>
      <Pressable accessibilityRole="button" accessibilityLabel={t('composer.holdToTalk.cancel')}
        onPress={() => run(recording.cancel)} style={styles.target} testID="minimizedVoice.cancel">
        <View style={[styles.chip, styles.circle]}>
          <X color={colors.textPrimary} size={iconSize.md} />
        </View>
      </Pressable>
      {recording.expandable !== false ? (
        <Pressable accessibilityRole="button" onPress={() => run(recording.expand)}
          style={[styles.target, styles.expandTarget]} testID="minimizedVoice.expand">
          <View style={[styles.chip, styles.pill]}>
            <ChevronUp color={colors.textPrimary} size={iconSize.sm} />
            <Text numberOfLines={1} style={styles.label}>{t('composer.holdToTalk.expand')}</Text>
          </View>
        </Pressable>
      ) : null}
      <ComposerToolbarSpacer />
      <Pressable accessibilityRole="button" accessibilityLabel={t('session.common.voiceStopRecording')}
        accessibilityValue={{ text: clock }} onPress={() => run(recording.stop)}
        style={styles.target} testID="minimizedVoice.stop">
        <View style={[styles.pill, styles.recording]}>
          <Animated.View style={[styles.dot, { opacity: pulse }]} />
          <Mic color={colors.statusRecording} size={iconSize.sm} />
          <Text style={[styles.label, styles.clock]}>{clock}</Text>
        </View>
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel={t('composer.holdToTalk.send')}
        accessibilityState={{ disabled }} disabled={disabled} onPress={() => run(recording.send)}
        style={styles.target} testID="minimizedVoice.send">
        <View style={[styles.circle, styles.send, disabled && styles.disabled]}>
          <ArrowUp color={disabled ? colors.textTertiary : colors.ctaText} size={iconSize.md} />
        </View>
      </Pressable>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  transcriptScroll: { maxHeight: MOBILE_COMPOSER_INPUT_LINE_HEIGHT * 5 },
  transcript: {
    color: colors.textPrimary,
    fontSize: MOBILE_COMPOSER_DRAFT_TEXT_STYLE.fontSize,
    lineHeight: MOBILE_COMPOSER_INPUT_LINE_HEIGHT,
  },
  pending: { color: colors.textTertiary },
  listeningRow: { alignItems: 'center', flexDirection: 'row', gap: 4 },
  listening: { color: colors.textSecondary },
  actions: { alignItems: 'center', flexDirection: 'row', flex: 1, marginHorizontal: -5 },
  target: { alignItems: 'center', justifyContent: 'center', minHeight: 44, minWidth: 44 },
  expandTarget: { flexShrink: 1 },
  circle: { alignItems: 'center', borderRadius: radius.pill, height: 34, justifyContent: 'center', width: 34 },
  pill: {
    alignItems: 'center',
    borderRadius: radius.pill,
    flexDirection: 'row',
    gap: 5,
    minHeight: 34,
    paddingHorizontal: 10,
  },
  chip: { backgroundColor: colors.surfaceChip },
  label: { color: colors.textPrimary, fontSize: typeScale.footnote, fontWeight: fontWeight.medium, lineHeight: lineHeight.caption, flexShrink: 1 },
  clock: { fontVariant: ['tabular-nums'] },
  recording: { backgroundColor: colors.voiceRecordingChip, borderColor: colors.voiceRecordingChipBorder, borderWidth: 1 },
  dot: { backgroundColor: colors.statusRecording, borderRadius: radius.pill, height: 8, width: 8 },
  send: { backgroundColor: colors.cta },
  disabled: { backgroundColor: colors.surfaceChip },
});
