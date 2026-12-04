import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet } from 'react-native';
import Animated, {
  cancelAnimation, Easing, ReduceMotion, useAnimatedStyle,
  useReducedMotion, useSharedValue, withDelay, withRepeat, withSequence, withTiming,
} from 'react-native-reanimated';
import Svg, { Circle, Defs, LinearGradient, RadialGradient, Stop } from 'react-native-svg';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import type { AvatarConnection } from '@/session/homeAvatarConnection';
import { useTheme } from '@/theme';
import {
  homeAvatarRingGeometry, motionDuration, motionEasing, radius as radiusTokens, resolveHomeAvatarRingPalette,
} from '@/theme/tokens';
import { AVATAR_DIMENSION, MobileUserAvatar } from './MobileUserAvatar';

// Keeps the comet mounted while it finishes fading out on connect, mirroring Desktop SendButton.
const COMET_SETTLE_MS = motionDuration.base * 2;
const COMET_SEGMENTS = 20;
const COMET_START_DEG = -238;
const COMET_SPAN_DEG = 252;
const COMET_OVERLAP_DEG = 2.2;
const SHEEN_STOPS = [[0, 0], [0.56, 0], [0.84, 0.24], [1, 0.56]] as const;

interface CometSegment {
  key: number;
  color: string;
  alpha: number;
  startDeg: number;
  spanDeg: number;
  isHead: boolean;
}

function parseHexRgb(hex: string): readonly [number, number, number] {
  const clean = hex.replace('#', '');
  const value = parseInt(clean, 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function toHexByte(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
}

function sampleSpectrum(spectrum: readonly string[], u: number): string {
  if (spectrum.length === 1) return spectrum[0]!;
  const clamped = Math.max(0, Math.min(1, u));
  const scaled = clamped * (spectrum.length - 1);
  const idx = Math.min(spectrum.length - 2, Math.floor(scaled));
  const frac = scaled - idx;
  const [r0, g0, b0] = parseHexRgb(spectrum[idx]!);
  const [r1, g1, b1] = parseHexRgb(spectrum[idx + 1]!);
  return `#${toHexByte(r0 + (r1 - r0) * frac)}${toHexByte(g0 + (g1 - g0) * frac)}${toHexByte(b0 + (b1 - b0) * frac)}`;
}

function cometAlphaEnvelope(t: number): number {
  if (t < 0.14) return 0.16 + (t / 0.14) * 0.40;
  if (t < 0.50) return 0.56 + ((t - 0.14) / 0.36) * 0.32;
  if (t <= 0.94) return 0.88 + ((t - 0.50) / 0.44) * 0.12;
  return 1 - ((t - 0.94) / 0.06) * 0.78;
}

function buildCometSegments(spectrum: readonly string[]): readonly CometSegment[] {
  const stepDeg = COMET_SPAN_DEG / COMET_SEGMENTS;
  const segments: CometSegment[] = [];
  for (let i = 0; i < COMET_SEGMENTS; i += 1) {
    const t = (i + 0.5) / COMET_SEGMENTS;
    segments.push({
      key: i,
      color: sampleSpectrum(spectrum, Math.min(1, t / 0.94)),
      alpha: cometAlphaEnvelope(t),
      startDeg: COMET_START_DEG + i * stepDeg,
      spanDeg: stepDeg + (i < COMET_SEGMENTS - 1 ? COMET_OVERLAP_DEG : 0),
      isHead: i === COMET_SEGMENTS - 1,
    });
  }
  return segments;
}

export const HomeConnectionAvatar = memo(function HomeConnectionAvatar({
  imageUrl, name, size, connection, visible, surface = 'plain',
}: {
  imageUrl?: string | null;
  name?: string | null;
  size: 'compact' | 'regular';
  connection: AvatarConnection;
  visible: boolean;
  /** `glass` lets monogram initials sit directly on the iOS Liquid Glass disc without a double backing circle. */
  surface?: 'glass' | 'plain';
}) {
  const { colors, mode, colorBlindFriendly } = useTheme();
  const palette = resolveHomeAvatarRingPalette(mode, colorBlindFriendly);
  // Toolbar and drawer avatars can mount together; SVG paint ids are document-wide on some renderers.
  const gradientKey = useId().replace(/[^A-Za-z0-9_-]/g, '');
  const ids = {
    connectedRim: `home-avatar-connected-${gradientKey}`,
    connectedWash: `home-avatar-wash-${gradientKey}`,
    connectedSpot: `home-avatar-spot-${gradientKey}`,
    sheen: `home-avatar-sheen-${gradientKey}`,
    cometBloom: `home-avatar-bloom-${gradientKey}`,
  };
  const canAnimate = useLoopingAnimation(visible);
  const startupPreferenceNowDisabled = useReducedMotion() && canAnimate;
  const reduceMotion = startupPreferenceNowDisabled ? ReduceMotion.Never : ReduceMotion.System;
  const diameter = AVATAR_DIMENSION[size];
  const geometry = homeAvatarRingGeometry[size];
  const center = diameter / 2;
  const connectedRadius = center - geometry.connectedRim / 2;
  const sheenRadius = connectedRadius + geometry.sheenOffset;
  const cometRadius = center - geometry.cometRim / 2;
  const cometCircumference = 2 * Math.PI * cometRadius;
  const washInnerRadius = center - geometry.washInnerOffset;
  const washInnerCircumference = 2 * Math.PI * washInnerRadius;
  const washOuterRadius = center - geometry.washOuterOffset;
  const washOuterCircumference = 2 * Math.PI * washOuterRadius;
  const offlineRadius = center - geometry.offlineStroke / 2;
  const offlineCircumference = 2 * Math.PI * offlineRadius;
  const connected = connection === 'connected';
  const offline = connection === 'offline';
  const waiting = !offline && !connected;
  const hasPhoto = Boolean(imageUrl);

  // Derive settling in the same commit that clears waiting so the comet keeps turning as it fades out.
  const [prevWaiting, setPrevWaiting] = useState(waiting);
  const [settling, setSettling] = useState(false);
  if (prevWaiting !== waiting) {
    setPrevWaiting(waiting);
    setSettling(prevWaiting && connected && canAnimate);
  } else if (settling && (!connected || !canAnimate)) {
    setSettling(false);
  }
  useEffect(() => {
    if (!settling) return undefined;
    const timer = setTimeout(() => setSettling(false), COMET_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [settling]);

  const showComet = waiting || settling;
  const wasConnected = useRef(connected);
  const turn = useSharedValue(0);
  const cometAlpha = useSharedValue(waiting ? 1 : 0);
  const connectedAlpha = useSharedValue(connected ? 1 : 0);
  const scale = useSharedValue(1);

  useLayoutEffect(() => {
    const justConnected = connected && !wasConnected.current;
    wasConnected.current = connected;
    const move = Easing.bezier(...motionEasing.move);
    const out = Easing.bezier(...motionEasing.out);

    if (waiting) {
      scale.value = 1;
      connectedAlpha.value = 0;
      cometAlpha.value = 1;
      if (canAnimate) {
        turn.value = 0;
        turn.value = withRepeat(withTiming(1, {
          duration: motionDuration.homeAvatarBeamCycle, easing: Easing.linear, reduceMotion,
        }), -1, false, undefined, reduceMotion);
      } else {
        cancelAnimation(turn);
        turn.value = 0;
      }
    } else if (connected && canAnimate && justConnected) {
      cometAlpha.value = withTiming(0, { duration: COMET_SETTLE_MS, easing: out, reduceMotion });
      connectedAlpha.value = 0;
      connectedAlpha.value = withTiming(1, { duration: motionDuration.enter, easing: move, reduceMotion });
      scale.value = withDelay(motionDuration.instant, withSequence(reduceMotion,
        withTiming(0.95, { duration: motionDuration.instant, easing: move, reduceMotion }),
        withTiming(1.025, { duration: motionDuration.fast, easing: out, reduceMotion }),
        withTiming(1, { duration: motionDuration.base, easing: move, reduceMotion }),
      ), reduceMotion);
    } else {
      cancelAnimation(turn);
      turn.value = 0;
      scale.value = 1;
      cometAlpha.value = 0;
      connectedAlpha.value = connected ? 1 : 0;
    }
    return () => {
      cancelAnimation(scale);
      cancelAnimation(cometAlpha);
      cancelAnimation(connectedAlpha);
    };
  }, [canAnimate, cometAlpha, connected, connectedAlpha, reduceMotion, scale, turn, waiting]);

  // Stop the infinite comet loop once settling completes so idle avatars burn zero frames.
  useEffect(() => {
    if (!showComet) {
      cancelAnimation(turn);
      turn.value = 0;
    }
  }, [showComet, turn]);

  // Cancel any in-flight rotation on unmount only; putting this cleanup in the showComet
  // effect above would cancel a newly started loop right after useLayoutEffect on false → true.
  useEffect(() => () => {
    cancelAnimation(turn);
  }, [turn]);

  const cometSegments = useMemo(() => buildCometSegments(palette.comet.spectrum), [palette.comet.spectrum]);
  const response = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  const connectedStyle = useAnimatedStyle(() => ({ opacity: connectedAlpha.value }));
  const cometStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${turn.value * 360}deg` }],
    opacity: cometAlpha.value,
  }));

  const headArcSpan = cometCircumference * (26 / 360);
  return (
    <Animated.View
      pointerEvents="none"
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.avatar, { width: diameter, height: diameter }, response]}
    >
      <MobileUserAvatar
        size={size}
        name={name}
        imageUrl={imageUrl}
        inset={geometry.inset}
        bordered={false}
        transparentSurface={surface === 'glass'}
        dimImage={offline}
      />

      {connected && (
        <Animated.View style={[StyleSheet.absoluteFill, connectedStyle]}>
          <Svg width={diameter} height={diameter} style={StyleSheet.absoluteFill}>
            <Defs>
              <LinearGradient id={ids.connectedRim} x1="12%" y1="88%" x2="88%" y2="12%">
                <Stop offset={0} stopColor={palette.connected.deep} />
                <Stop offset={0.38} stopColor={palette.connected.core} />
                <Stop offset={0.74} stopColor={palette.connected.mid} />
                <Stop offset={1} stopColor={palette.connected.highlight} />
              </LinearGradient>
              <RadialGradient id={ids.connectedWash} cx="50%" cy="50%" r="50%">
                <Stop offset={0} stopColor={palette.connected.core} stopOpacity={0} />
                <Stop offset={0.68} stopColor={palette.connected.core} stopOpacity={0} />
                <Stop offset={0.82} stopColor={palette.connected.mid} stopOpacity={0.28} />
                <Stop offset={0.93} stopColor={palette.connected.core} stopOpacity={0.66} />
                <Stop offset={1} stopColor={palette.connected.highlight} stopOpacity={0.92} />
              </RadialGradient>
              <RadialGradient id={ids.connectedSpot} cx="78%" cy="20%" r="52%">
                <Stop offset={0} stopColor={palette.connected.highlight} stopOpacity={0.45} />
                <Stop offset={0.65} stopColor={palette.connected.core} stopOpacity={0.14} />
                <Stop offset={1} stopColor={palette.connected.deep} stopOpacity={0} />
              </RadialGradient>
              <LinearGradient id={ids.sheen} x1="18%" y1="18%" x2="94%" y2="94%">
                {SHEEN_STOPS.map(([offset, opacity]) => (
                  <Stop key={offset} offset={offset} stopColor={palette.sheen.color} stopOpacity={opacity} />
                ))}
              </LinearGradient>
            </Defs>
            <Circle cx={center} cy={center} r={center} fill={`url(#${ids.connectedWash})`} opacity={palette.connected.washOpacity} />
            <Circle cx={center} cy={center} r={center} fill={`url(#${ids.connectedSpot})`} opacity={palette.connected.washOpacity * 0.45} />
            <Circle
              cx={center}
              cy={center}
              r={connectedRadius}
              fill="none"
              stroke={`url(#${ids.connectedRim})`}
              strokeWidth={geometry.connectedRim}
              opacity={palette.connected.rimOpacity}
            />
            <Circle
              cx={center}
              cy={center}
              r={sheenRadius}
              fill="none"
              stroke={`url(#${ids.sheen})`}
              strokeWidth={geometry.sheenStroke}
              strokeLinecap="round"
              opacity={palette.sheen.opacity}
              rotation={-90}
              originX={center}
              originY={center}
            />
          </Svg>
        </Animated.View>
      )}

      {showComet && (
        <Animated.View style={[StyleSheet.absoluteFill, cometStyle]}>
          <Svg width={diameter} height={diameter} style={StyleSheet.absoluteFill}>
            <Defs>
              <RadialGradient id={ids.cometBloom} cx="50%" cy="6%" r="36%">
                <Stop offset={0} stopColor={palette.comet.headRim} stopOpacity={0.55} />
                <Stop offset={0.48} stopColor={palette.comet.headBloom} stopOpacity={0.44} />
                <Stop offset={1} stopColor={palette.comet.headBloom} stopOpacity={0} />
              </RadialGradient>
            </Defs>
            {cometSegments.map((seg) => (
              <Circle
                key={`wo-${seg.key}`}
                cx={center}
                cy={center}
                r={washOuterRadius}
                fill="none"
                stroke={seg.color}
                strokeWidth={geometry.washOuterStroke}
                opacity={seg.alpha * palette.comet.washOpacity * 0.30}
                strokeDasharray={[washOuterCircumference * (seg.spanDeg / 360), washOuterCircumference]}
                rotation={-90 + seg.startDeg}
                originX={center}
                originY={center}
              />
            ))}
            {cometSegments.map((seg) => (
              <Circle
                key={`wi-${seg.key}`}
                cx={center}
                cy={center}
                r={washInnerRadius}
                fill="none"
                stroke={seg.color}
                strokeWidth={geometry.washInnerStroke}
                opacity={seg.alpha * palette.comet.washOpacity * 0.64}
                strokeDasharray={[washInnerCircumference * (seg.spanDeg / 360), washInnerCircumference]}
                rotation={-90 + seg.startDeg}
                originX={center}
                originY={center}
              />
            ))}
            <Circle cx={center} cy={center} r={center} fill={`url(#${ids.cometBloom})`} opacity={palette.comet.headBloomOpacity} />
            {cometSegments.map((seg) => (
              <Circle
                key={`rim-${seg.key}`}
                cx={center}
                cy={center}
                r={cometRadius}
                fill="none"
                stroke={seg.color}
                strokeWidth={geometry.cometRim}
                strokeLinecap={seg.isHead ? 'round' : 'butt'}
                opacity={seg.alpha * palette.comet.rimOpacity}
                strokeDasharray={[cometCircumference * (seg.spanDeg / 360), cometCircumference]}
                rotation={-90 + seg.startDeg}
                originX={center}
                originY={center}
              />
            ))}
            <Circle
              cx={center}
              cy={center}
              r={cometRadius}
              fill="none"
              stroke={palette.comet.headRim}
              strokeWidth={geometry.cometRim}
              strokeLinecap="round"
              opacity={palette.comet.headRimOpacity}
              strokeDasharray={[headArcSpan, cometCircumference]}
              rotation={-108}
              originX={center}
              originY={center}
            />
          </Svg>
        </Animated.View>
      )}

      {offline && (
        <Svg width={diameter} height={diameter} style={StyleSheet.absoluteFill}>
          {hasPhoto && (
            <Circle
              cx={center}
              cy={center}
              r={offlineRadius}
              fill="none"
              stroke={palette.offlinePhoto.halo}
              strokeWidth={geometry.offlineHaloStroke}
              strokeLinecap="round"
              strokeDasharray={[offlineCircumference * 0.065, offlineCircumference * 0.06]}
            />
          )}
          <Circle
            cx={center}
            cy={center}
            r={offlineRadius}
            fill="none"
            stroke={hasPhoto ? palette.offlinePhoto.dash : colors.textTertiary}
            strokeWidth={geometry.offlineStroke}
            strokeLinecap="round"
            strokeDasharray={[offlineCircumference * 0.065, offlineCircumference * 0.06]}
          />
        </Svg>
      )}
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  avatar: {
    alignItems: 'center',
    borderRadius: radiusTokens.pill,
    flexShrink: 0,
    justifyContent: 'center',
    overflow: 'hidden',
  },
});
