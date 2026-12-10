import { Animated, Easing, View } from 'react-native';
import { useEffect, useRef, useState } from 'react';
import { Text } from '@/components/AppText';
import { formatVoiceRecordingTime } from './sessionDurationFormat';
export { formatVoiceRecordingTime } from './sessionDurationFormat';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { lineHeight, radius, typeScale } from '@/theme/tokens';
import { MOBILE_COMPOSER_CONTROL_SIZE } from '@/session/MobileComposerInputRow';

export const MOBILE_VOICE_RECORDING_PILL_WIDTH = 72;
export const MOBILE_VOICE_RECORDING_PILL_WIDTH_WIDE = 80;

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
    const timer = setInterval(() => {
      setSeconds((current) => current + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [counting, expanded]);

  const label = expanded ? formatVoiceRecordingTime(seconds) : null;
  const pillWidth = label === null
    ? MOBILE_COMPOSER_CONTROL_SIZE
    : label.length > 4
      ? MOBILE_VOICE_RECORDING_PILL_WIDTH_WIDE
      : MOBILE_VOICE_RECORDING_PILL_WIDTH;

  return { label, pillWidth };
}

export function VoiceRecordingPillContent({ label, testID }: { label: string; testID?: string }) {
  const styles = useThemedStyles(makeVoiceRecordingPillStyles);
  const pulse = useRef(new Animated.Value(1)).current;
  const reduceMotion = useReduceMotionEnabled();

  useEffect(() => {
    if (reduceMotion !== false) {
      pulse.setValue(1);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, {
          duration: 1000,
          easing: Easing.inOut(Easing.ease),
          toValue: 0.5,
          useNativeDriver: true,
        }),
        Animated.timing(pulse, {
          duration: 1000,
          easing: Easing.inOut(Easing.ease),
          toValue: 1,
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [pulse, reduceMotion]);

  return (
    <View pointerEvents="none" style={styles.pillContent} testID={testID}>
      <Animated.View style={[styles.recordingDot, { opacity: pulse }]} />
      <Text style={styles.timeText}>{label}</Text>
    </View>
  );
}

const makeVoiceRecordingPillStyles = (colors: ThemeColors) => ({
  pillContent: {
    alignItems: 'center' as const,
    flexDirection: 'row' as const,
    gap: 6,
    justifyContent: 'center' as const,
  },
  recordingDot: {
    backgroundColor: colors.statusRecording,
    borderRadius: radius.pill,
    height: 8,
    width: 8,
  },
  timeText: {
    color: colors.textPrimary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontVariant: ['tabular-nums' as const],
  },
});
