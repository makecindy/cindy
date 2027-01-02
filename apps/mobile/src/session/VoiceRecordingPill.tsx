import { Animated, Easing, View } from 'react-native';
import { useEffect, useRef, useState } from 'react';
import { Text } from '@/components/AppText';
import { formatVoiceRecordingTime } from './sessionDurationFormat';
export { formatVoiceRecordingTime } from './sessionDurationFormat';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { lineHeight, motionDuration, motionEasing, radius, typeScale } from '@/theme/tokens';
import { MOBILE_COMPOSER_CONTROL_SIZE } from '@/session/MobileComposerInputRow';
import { subscribeVoiceRecordingLevel } from '@/session/voiceRecordingLevel';

export const MOBILE_VOICE_RECORDING_PILL_WIDTH = 72;
export const MOBILE_VOICE_RECORDING_PILL_WIDTH_WIDE = 80;

export function voiceRecordingPillWidth(label: string): number {
  return label.length > 4 ? MOBILE_VOICE_RECORDING_PILL_WIDTH_WIDE : MOBILE_VOICE_RECORDING_PILL_WIDTH;
}

export interface MobileVoiceRecordingTimerInput {
  expanded: boolean;
  counting: boolean;
}

export interface MobileVoiceRecordingTimer {
  label: string | null;
  pillWidth: number;
}

export function useMobileVoiceRecordingTimer(
  { expanded, counting }: MobileVoiceRecordingTimerInput,
): MobileVoiceRecordingTimer {
  const [seconds, setSeconds] = useState(0);

  useEffect(() => {
    if (!counting) {
      if (!expanded) setSeconds(0);
      return;
    }
    setSeconds(0);
    const startedAt = performance.now();
    const timer = setInterval(() => {
      setSeconds(Math.floor((performance.now() - startedAt) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [counting, expanded]);

  const label = expanded ? formatVoiceRecordingTime(seconds) : null;
  const pillWidth = label === null ? MOBILE_COMPOSER_CONTROL_SIZE : voiceRecordingPillWidth(label);

  return { label, pillWidth };
}

const BAR_HEIGHT = 16;
const BAR_REST_SCALE = 0.14;
const BAR_START_SCALE = 0.85;

function useVoiceRecordingBars() {
  const bars = useRef([0, 1, 2].map(() => new Animated.Value(BAR_REST_SCALE))).current;
  const still = useReduceMotionEnabled() !== false;

  useEffect(() => {
    const move = (bar: Animated.Value, toValue: number, duration: number) => Animated.timing(bar, {
      duration,
      easing: Easing.bezier(...motionEasing.out),
      isInteraction: false,
      toValue,
      useNativeDriver: true,
    });
    const intro = still ? null : Animated.parallel(bars.map((bar, index) => Animated.sequence([
      Animated.delay(index * motionDuration.instant),
      move(bar, BAR_START_SCALE, motionDuration.enter),
      move(bar, BAR_REST_SCALE, motionDuration.enter * 2),
    ])));
    intro?.start();
    let waitingForSound = true;
    let levels = bars.map(() => 0);
    const unsubscribe = subscribeVoiceRecordingLevel((level) => {
      if (waitingForSound) {
        if (level <= 0) return;
        waitingForSound = false;
        intro?.stop();
      }
      levels = [...levels.slice(1), Math.max(0, Math.min(1, level))];
      bars.forEach((bar, index) => {
        const scale = BAR_REST_SCALE + (1 - BAR_REST_SCALE) * levels[index];
        if (still) bar.setValue(scale);
        else move(bar, scale, motionDuration.instant).start();
      });
    });
    return () => {
      unsubscribe();
      intro?.stop();
    };
  }, [bars, still]);

  return bars;
}

export function VoiceRecordingPillContent({ label, testID }: { label: string; testID?: string }) {
  const styles = useThemedStyles(makeVoiceRecordingPillStyles);
  const bars = useVoiceRecordingBars();

  return (
    <View pointerEvents="none" style={styles.pillContent} testID={testID}>
      <View style={styles.bars}>
        {bars.map((scaleY, index) => (
          <Animated.View key={index} style={[styles.bar, { transform: [{ scaleY }] }]} />
        ))}
      </View>
      <Text style={styles.timeText}>{label}</Text>
    </View>
  );
}

const makeVoiceRecordingPillStyles = (colors: ThemeColors) => ({
  pillContent: {
    alignItems: 'center' as const,
    flexDirection: 'row' as const,
    gap: 7,
    justifyContent: 'center' as const,
  },
  bars: {
    alignItems: 'center' as const,
    flexDirection: 'row' as const,
    gap: 2,
    height: BAR_HEIGHT,
  },
  bar: {
    backgroundColor: colors.statusRecording,
    borderRadius: radius.pill,
    height: BAR_HEIGHT,
    width: 2.5,
  },
  timeText: {
    color: colors.textPrimary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontVariant: ['tabular-nums' as const],
  },
});
