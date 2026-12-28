import { useEffect, useRef, useState } from 'react';
import { Animated, Easing, StyleSheet, View } from 'react-native';

import { Text } from '@/components/AppText';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { useThemedStyles, type ThemeColors } from '@/theme';
import {
  fontWeight,
  lineHeight,
  motionDuration,
  motionEasing,
  radius,
  spacing,
  typeScale,
} from '@/theme/tokens';

const SESSION_TRANSIENT_NOTICE_MS = 1500;
export const SESSION_TRANSIENT_NOTICE_READ_MS = 3000;

export interface SessionTransientNoticeValue {
  id: number;
  message: string;
  durationMs?: number;
}

export function SessionTransientNotice({
  notice,
  onDismiss,
  top,
}: {
  notice: SessionTransientNoticeValue | null;
  onDismiss: () => void;
  top: number;
}) {
  const styles = useThemedStyles(makeStyles);
  const reduceMotion = useReduceMotionEnabled();
  const animate = reduceMotion === false;
  const opacity = useRef(new Animated.Value(0)).current;
  const [rendered, setRendered] = useState<SessionTransientNoticeValue | null>(notice);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  useEffect(() => {
    if (!notice) return;
    setRendered(notice);
    opacity.stopAnimation();
    if (animate) {
      Animated.timing(opacity, {
        toValue: 1,
        duration: motionDuration.fast,
        easing: Easing.bezier(...motionEasing.out),
        useNativeDriver: true,
      }).start();
    } else {
      opacity.setValue(1);
    }
    const timer = setTimeout(() => onDismissRef.current(), notice.durationMs ?? SESSION_TRANSIENT_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [animate, notice, opacity]);

  useEffect(() => {
    if (notice || !rendered) return;
    if (!animate) {
      opacity.setValue(0);
      setRendered(null);
      return;
    }
    Animated.timing(opacity, {
      toValue: 0,
      duration: motionDuration.instant,
      easing: Easing.bezier(...motionEasing.in),
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (finished) setRendered(null);
    });
  }, [animate, notice, opacity, rendered]);

  if (!rendered) return null;
  return (
    <View pointerEvents="none" style={[styles.host, { top }]}>
      <Animated.View
        accessibilityLiveRegion="polite"
        accessibilityRole="alert"
        style={[styles.pill, { opacity }]}
        testID="session.transientNotice"
      >
        <Text style={styles.text}>{rendered.message}</Text>
      </Animated.View>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  host: {
    alignItems: 'center',
    left: 0,
    paddingHorizontal: spacing.lg,
    position: 'absolute',
    right: 0,
  },
  pill: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  text: {
    color: colors.textPrimary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
});
