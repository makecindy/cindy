import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Dimensions, Easing, Platform, StyleSheet, View } from 'react-native';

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

function scheduleTabletDismiss(onDismiss: () => void) {
  const startedAt = performance.now();
  let active = true;
  const dismiss = () => {
    if (!active) return;
    active = false;
    onDismiss();
  };
  let timer = setTimeout(dismiss, SESSION_TRANSIENT_NOTICE_MS);
  void AccessibilityInfo.getRecommendedTimeoutMillis(SESSION_TRANSIENT_NOTICE_MS).then((ms) => {
    if (!active || !Number.isFinite(ms) || ms <= SESSION_TRANSIENT_NOTICE_MS) return;
    clearTimeout(timer);
    const remaining = ms - (performance.now() - startedAt);
    timer = setTimeout(dismiss, Math.max(0, Math.ceil(remaining)));
  }, () => undefined);
  return () => {
    active = false;
    clearTimeout(timer);
  };
}

export interface SessionTransientNoticeValue {
  id: number;
  message: string;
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
  const screen = notice && Platform.OS === 'android' ? Dimensions.get('screen') : null;
  const androidTablet = screen !== null && Math.min(screen.width, screen.height) >= 600;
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
    if (androidTablet) return;
    const timer = setTimeout(() => onDismissRef.current(), SESSION_TRANSIENT_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [androidTablet, animate, notice, opacity]);

  useEffect(() => {
    if (!notice || !androidTablet) return;
    return scheduleTabletDismiss(() => onDismissRef.current());
  }, [androidTablet, notice]);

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
