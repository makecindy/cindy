import { memo, useId, useLayoutEffect, useRef } from 'react';
import { StyleSheet } from 'react-native';
import Animated, {
  cancelAnimation, Easing, interpolate, ReduceMotion, useAnimatedProps, useAnimatedStyle,
  useReducedMotion, useSharedValue, withDelay, withRepeat, withSequence, withTiming,
} from 'react-native-reanimated';
import Svg, { Circle, Defs, LinearGradient, Stop } from 'react-native-svg';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import type { AvatarConnection } from '@/session/homeAvatarConnection';
import { useTheme } from '@/theme';
import {
  homeAvatarRingGeometry, iconStroke, motionDuration, motionEasing, resolveHomeAvatarRingPalette,
  type HomeAvatarRingStops,
} from '@/theme/tokens';
import { AVATAR_DIMENSION, MobileUserAvatar } from './MobileUserAvatar';

const ProgressCircle = Animated.createAnimatedComponent(Circle);
const trail = [
  { length: 0.30, opacity: 0.34, stop: 'deep' },
  { length: 0.19, opacity: 0.55, stop: 'core' },
  { length: 0.08, opacity: 1, stop: 'highlight' },
] as const;
// Stops run in the ring's -90° frame, so local top-left → bottom-right reads as visual bottom-left → top-right.
const ringOffsets = {
  connected: [0, 0.38, 0.74, 1],
  connecting: [0, 0.44, 0.78, 1],
} as const;
const sheenStops = [[0, 0], [0.56, 0], [0.86, 0.28], [1, 0.58]] as const;

function RingGradient({ id, stops, offsets }: {
  id: string;
  stops: HomeAvatarRingStops;
  offsets: readonly [number, number, number, number];
}) {
  return (
    <LinearGradient id={id} x1="8%" y1="8%" x2="92%" y2="92%">
      {([stops.deep, stops.core, stops.mid, stops.highlight]).map((color, index) =>
        <Stop key={offsets[index]} offset={offsets[index]} stopColor={color} />)}
    </LinearGradient>
  );
}

export const HomeConnectionAvatar = memo(function HomeConnectionAvatar({
  imageUrl, name, size, connection, visible,
}: {
  imageUrl?: string | null;
  name?: string | null;
  size: 'compact' | 'regular';
  connection: AvatarConnection;
  visible: boolean;
}) {
  const { colors, mode, colorBlindFriendly } = useTheme();
  const palette = resolveHomeAvatarRingPalette(mode, colorBlindFriendly);
  // Toolbar and drawer avatars can mount together; SVG paint ids are document-wide on some renderers.
  const gradientKey = useId().replace(/[^A-Za-z0-9_-]/g, '');
  const ids = {
    connected: `home-avatar-connected-${gradientKey}`,
    connecting: `home-avatar-connecting-${gradientKey}`,
    sheen: `home-avatar-sheen-${gradientKey}`,
  };
  const canAnimate = useLoopingAnimation(visible);
  const startupPreferenceNowDisabled = useReducedMotion() && canAnimate;
  const reduceMotion = startupPreferenceNowDisabled ? ReduceMotion.Never : ReduceMotion.System;
  const diameter = AVATAR_DIMENSION[size];
  const geometry = homeAvatarRingGeometry[size];
  const center = diameter / 2;
  const radius = center - geometry.stroke / 2;
  const circumference = 2 * Math.PI * radius;
  const sheenRadius = radius + geometry.sheenOffset;
  const sheenCircumference = 2 * Math.PI * sheenRadius;
  const sheenOpacity = palette.sheen.opacity;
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
  const sheenProgress = useAnimatedProps(() => ({
    strokeDashoffset: sheenCircumference * (1 - sweep.value),
    opacity: sweep.value > 0 ? sheenOpacity : 0,
  }));
  const circle = { cx: center, cy: center, r: radius, fill: 'none', strokeWidth: geometry.stroke } as const;
  const turned = { rotation: -90, originX: center, originY: center } as const;
  const sheen = { ...turned, cx: center, cy: center, r: sheenRadius, fill: 'none', strokeWidth: geometry.sheenStroke,
    stroke: `url(#${ids.sheen})`, strokeLinecap: 'round' } as const;
  return (
    <Animated.View pointerEvents="none" accessible={false} accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants" style={[styles.avatar, { width: diameter, height: diameter }, response]}>
      <MobileUserAvatar size={size} name={name} imageUrl={imageUrl} inset={geometry.inset} />
      <Svg width={diameter} height={diameter} style={StyleSheet.absoluteFill}>
        <Defs>
          <RingGradient id={ids.connected} stops={palette.connected} offsets={ringOffsets.connected} />
          <RingGradient id={ids.connecting} stops={palette.connecting} offsets={ringOffsets.connecting} />
          <LinearGradient id={ids.sheen} x1="18%" y1="18%" x2="94%" y2="94%">
            {sheenStops.map(([offset, opacity]) =>
              <Stop key={offset} offset={offset} stopColor={palette.sheen.color} stopOpacity={opacity} />)}
          </LinearGradient>
        </Defs>
        {offline ? (
          <Circle {...circle} stroke={colors.textTertiary} strokeWidth={iconStroke.thin} strokeLinecap="round"
            strokeDasharray={[circumference * 0.065, circumference * 0.06]} />
        ) : (
          <Circle {...circle} {...turned} stroke={`url(#${ids.connecting})`} opacity={0.28} />
        )}
        {connected && (canAnimate ? <>
          <ProgressCircle {...circle} {...turned} stroke={`url(#${ids.connected})`} strokeLinecap="round"
            strokeDasharray={[circumference, circumference]} animatedProps={progress} />
          <ProgressCircle {...sheen} strokeDasharray={[sheenCircumference, sheenCircumference]}
            animatedProps={sheenProgress} />
        </> : <>
          <Circle {...circle} {...turned} stroke={`url(#${ids.connected})`} />
          <Circle {...sheen} opacity={sheenOpacity} />
        </>)}
      </Svg>
      {waiting && <Animated.View style={[StyleSheet.absoluteFill, orbit]}>
        <Svg width={diameter} height={diameter}>
          {trail.map(({ length, opacity, stop }) => <Circle key={length} {...circle}
            stroke={palette.connecting[stop]} opacity={opacity} strokeLinecap="round"
            strokeDasharray={[circumference * length, circumference]}
            rotation={-90 - length * 360} originX={center} originY={center} />)}
        </Svg>
      </Animated.View>}
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  avatar: { alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
});
