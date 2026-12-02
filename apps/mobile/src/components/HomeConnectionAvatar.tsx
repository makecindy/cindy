import { memo, useLayoutEffect, useRef } from 'react';
import { StyleSheet } from 'react-native';
import Animated, {
  cancelAnimation, Easing, interpolate, ReduceMotion, useAnimatedProps, useAnimatedStyle,
  useReducedMotion, useSharedValue, withDelay, withRepeat, withSequence, withTiming,
} from 'react-native-reanimated';
import Svg, { Circle } from 'react-native-svg';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import type { AvatarConnection } from '@/session/homeAvatarConnection';
import { useTheme } from '@/theme';
import { iconStroke, motionDuration, motionEasing } from '@/theme/tokens';
import { AVATAR_DIMENSION, MobileUserAvatar } from './MobileUserAvatar';

const ProgressCircle = Animated.createAnimatedComponent(Circle);
const trail = [
  { length: 0.30, opacity: 0.34 },
  { length: 0.19, opacity: 0.55 },
  { length: 0.08, opacity: 1 },
] as const;

export const HomeConnectionAvatar = memo(function HomeConnectionAvatar({
  imageUrl, name, size, connection, visible,
}: {
  imageUrl?: string | null;
  name?: string | null;
  size: 'compact' | 'regular';
  connection: AvatarConnection;
  visible: boolean;
}) {
  const { colors } = useTheme();
  const canAnimate = useLoopingAnimation(visible);
  const startupPreferenceNowDisabled = useReducedMotion() && canAnimate;
  const reduceMotion = startupPreferenceNowDisabled ? ReduceMotion.Never : ReduceMotion.System;
  const diameter = AVATAR_DIMENSION[size];
  const center = diameter / 2;
  const radius = center - iconStroke.regular / 2;
  const circumference = 2 * Math.PI * radius;
  const connected = connection === 'connected';
  const offline = connection === 'offline';
  const waiting = !offline && !connected;
  const wasConnected = useRef(connected);
  const turn = useSharedValue(0);
  const sweep = useSharedValue(connected ? 1 : 0);
  const scale = useSharedValue(1);

  useLayoutEffect(() => {
    const justConnected = connected && !wasConnected.current;
    wasConnected.current = connected;
    const move = Easing.bezier(...motionEasing.move);
    const out = Easing.bezier(...motionEasing.out);
    turn.value = 0;
    scale.value = 1;
    sweep.value = connected ? 1 : 0;
    if (canAnimate && waiting) {
      turn.value = withRepeat(withTiming(1, {
        duration: motionDuration.spinnerCycle, easing: move, reduceMotion,
      }), -1, false, undefined, reduceMotion);
    } else if (canAnimate && justConnected) {
      sweep.value = 0;
      sweep.value = withTiming(1, { duration: motionDuration.enter, easing: move, reduceMotion });
      scale.value = withDelay(motionDuration.enter, withSequence(reduceMotion,
        withTiming(0.94, { duration: motionDuration.instant, easing: move, reduceMotion }),
        withTiming(1.025, { duration: motionDuration.fast, easing: out, reduceMotion }),
        withTiming(1, { duration: motionDuration.base, easing: move, reduceMotion }),
      ), reduceMotion);
    }
    return () => {
      cancelAnimation(turn);
      cancelAnimation(sweep);
      cancelAnimation(scale);
    };
  }, [canAnimate, connected, reduceMotion, scale, sweep, turn, waiting]);

  const orbit = useAnimatedStyle(() => ({
    transform: [{ rotate: `${turn.value * 360}deg` }],
    opacity: canAnimate ? interpolate(turn.value, [0, 0.5, 1], [0.72, 1, 0.72]) : 1,
  }));
  const response = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  const progress = useAnimatedProps(() => ({
    strokeDashoffset: circumference * (1 - sweep.value),
    opacity: sweep.value > 0 ? 1 : 0,
  }));
  const circle = { cx: center, cy: center, r: radius, fill: 'none', strokeWidth: iconStroke.regular } as const;
  return (
    <Animated.View pointerEvents="none" accessible={false} accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants" style={[styles.avatar, { width: diameter, height: diameter }, response]}>
      <MobileUserAvatar size={size} name={name} imageUrl={imageUrl} inset={3.5} />
      <Svg width={diameter} height={diameter} style={StyleSheet.absoluteFill}>
        {offline ? (
          <Circle {...circle} stroke={colors.textTertiary} strokeWidth={iconStroke.thin} strokeLinecap="round"
            strokeDasharray={[circumference * 0.065, circumference * 0.06]} />
        ) : (
          <Circle {...circle} stroke={colors.warningFg} opacity={0.28} />
        )}
        {connected && (canAnimate
          ? <ProgressCircle {...circle} stroke={colors.statusDone} strokeLinecap="round"
              rotation={-90} originX={center} originY={center}
              strokeDasharray={[circumference, circumference]} animatedProps={progress} />
          : <Circle {...circle} stroke={colors.statusDone} />)}
      </Svg>
      {waiting && <Animated.View style={[StyleSheet.absoluteFill, orbit]}>
        <Svg width={diameter} height={diameter}>
          {trail.map(({ length, opacity }) => <Circle key={length} {...circle} stroke={colors.warningFg}
            opacity={opacity} strokeLinecap="round" strokeDasharray={[circumference * length, circumference]}
            rotation={-90 - length * 360} originX={center} originY={center} />)}
        </Svg>
      </Animated.View>}
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  avatar: { alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
});
