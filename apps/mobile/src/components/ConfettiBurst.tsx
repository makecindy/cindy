/**
 * One-shot celebratory confetti burst for mobile (docs/design-rules/exceptions/motion.md).
 * Mirrors desktop's canvas-confetti Star preset on the Reanimated UI thread so it ships
 * over OTA without new native dependencies, respects Reduce Motion, and never blocks input.
 */
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Platform, StyleSheet, View, useWindowDimensions, type ViewInstance } from 'react-native';
import Animated, {
  Easing,
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { FullWindowOverlay } from 'react-native-screens';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { CONFETTI_COLORS } from '@/theme/confettiPalette';
import { radius } from '@/theme/tokens';

/** Matches canvas-confetti Star preset: 140 ticks at ~60Hz (~2.33s). */
export const CONFETTI_TICKS = 140;
export const CONFETTI_DURATION_MS = 2300;
const DECAY = 0.9;
const INV_ONE_MINUS_DECAY = 1 / (1 - DECAY);
const GRAVITY_PER_TICK = 4.4;
const PHONE_PARTICLE_COUNT = 72;
const WIDE_PARTICLE_COUNT = 108;
const WIDE_BREAKPOINT = 600;

type ConfettiShape = 'ribbon' | 'square' | 'circle';

interface ConfettiParticle {
  angle: number;
  velocity: number;
  driftX: number;
  wobbleAmp: number;
  wobblePhase: number;
  wobbleSpeed: number;
  tiltPhase: number;
  tiltSpeed: number;
  spinPhase: number;
  spinSpeed: number;
  width: number;
  height: number;
  shape: ConfettiShape;
  color: string;
}

export interface ConfettiBurstProps {
  /** Launch point in window coordinates. */
  origin: { x: number; y: number };
  onDone: () => void;
  testID?: string;
}

export function createConfettiParticles(
  originX: number,
  viewportWidth: number,
  random = Math.random,
): ConfettiParticle[] {
  const count = viewportWidth >= WIDE_BREAKPOINT ? WIDE_PARTICLE_COUNT : PHONE_PARTICLE_COUNT;
  // Scale initial radial speed to viewport width so phone bursts fan across the screen
  // without most particles immediately exiting the edges.
  const baseVelocity = Math.max(15, Math.min(28, viewportWidth * 0.056));
  const edgeRatio = viewportWidth > 0 ? originX / viewportWidth : 0.5;
  // Gentle inward drift when launching near the left/right screen bezel (e.g. swipe Done button).
  const edgeDriftX = edgeRatio > 0.8 ? -0.9 : edgeRatio < 0.2 ? 0.9 : 0;

  const particles: ConfettiParticle[] = [];
  for (let i = 0; i < count; i += 1) {
    const angle = random() * Math.PI * 2;
    const velocity = baseVelocity * 0.45 + random() * baseVelocity;
    const shapeRoll = random();
    const shape: ConfettiShape = shapeRoll < 0.52 ? 'ribbon' : shapeRoll < 0.8 ? 'square' : 'circle';
    const scale = 0.82 + random() * 0.45;
    const width = Math.round((shape === 'ribbon' ? 9 : shape === 'square' ? 7 : 6) * scale);
    const height = Math.round((shape === 'ribbon' ? 5 : shape === 'square' ? 7 : 6) * scale);
    particles.push({
      angle,
      velocity,
      driftX: edgeDriftX * (0.4 + random() * 0.8) + (random() - 0.5) * 0.5,
      wobbleAmp: 5 + random() * 6,
      wobblePhase: random() * Math.PI * 2,
      wobbleSpeed: Math.min(0.11, random() * 0.1 + 0.05),
      tiltPhase: random() * Math.PI * 2,
      tiltSpeed: 0.12 + random() * 0.14,
      spinPhase: random() * Math.PI * 2,
      spinSpeed: (random() - 0.5) * 0.24,
      width,
      height,
      shape,
      color: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
    });
  }
  return particles;
}

const ParticleView = memo(function ParticleView({
  particle,
  originX,
  originY,
  progress,
}: {
  particle: ConfettiParticle;
  originX: number;
  originY: number;
  progress: SharedValue<number>;
}) {
  const cosAngle = Math.cos(particle.angle);
  const sinAngle = Math.sin(particle.angle);
  const halfW = particle.width / 2;
  const halfH = particle.height / 2;

  const animatedStyle = useAnimatedStyle(() => {
    const p = progress.get();
    const k = p * CONFETTI_TICKS;
    const travel = particle.velocity * (1 - Math.pow(DECAY, k)) * INV_ONE_MINUS_DECAY;
    const wobble = Math.cos(particle.wobblePhase + particle.wobbleSpeed * k) * particle.wobbleAmp;
    const x = originX - halfW + cosAngle * travel + particle.driftX * k + wobble;
    const y = originY - halfH + sinAngle * travel + GRAVITY_PER_TICK * k;
    const tilt = Math.cos(particle.tiltPhase + particle.tiltSpeed * k);
    const spin = particle.spinPhase + particle.spinSpeed * k;
    const opacity = p >= 1 ? 0 : Math.max(0, 1 - p);
    return {
      opacity,
      transform: [
        { translateX: x },
        { translateY: y },
        { rotateZ: `${spin}rad` },
        { scaleY: tilt },
      ],
    };
  });

  return (
    <Animated.View
      pointerEvents="none"
      style={[
        styles.particle,
        {
          width: particle.width,
          height: particle.height,
          backgroundColor: particle.color,
        },
        particle.shape === 'circle' && styles.circle,
        animatedStyle,
      ]}
    />
  );
});

export function ConfettiBurst({ origin, onDone, testID = 'inbox.confettiBurst' }: ConfettiBurstProps) {
  const reduceMotion = useReduceMotionEnabled();
  const { width: windowWidth } = useWindowDimensions();
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const initialOriginRef = useRef(origin);
  const containerRef = useRef<ViewInstance>(null);
  const [localOffset, setLocalOffset] = useState<{ x: number; y: number } | null>(() =>
    Platform.OS === 'ios' ? { x: 0, y: 0 } : null,
  );
  const progress = useSharedValue(0);

  const particles = useMemo(
    () => createConfettiParticles(initialOriginRef.current.x, windowWidth),
    // Snapshot once per burst mount; viewport changes mid-flight must not regenerate particles.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(() => {
    if (reduceMotion !== false) {
      onDoneRef.current();
      return;
    }
    const finish = () => onDoneRef.current();
    progress.set(0);
    progress.set(
      withTiming(
        1,
        { duration: CONFETTI_DURATION_MS, easing: Easing.linear },
        (finished) => {
          'worklet';
          if (finished) scheduleOnRN(finish);
        },
      ),
    );
    return () => {
      cancelAnimation(progress);
    };
  }, [progress, reduceMotion]);

  if (reduceMotion !== false) return null;

  const offset = localOffset ?? { x: 0, y: 0 };
  const originX = initialOriginRef.current.x - offset.x;
  const originY = initialOriginRef.current.y - offset.y;

  const content = (
    <View
      ref={containerRef}
      collapsable={false}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      testID={testID}
      onLayout={
        Platform.OS === 'ios'
          ? undefined
          : () => {
              containerRef.current?.measureInWindow((x, y) => {
                setLocalOffset((prev) => (prev && prev.x === x && prev.y === y ? prev : { x, y }));
              });
            }
      }
      style={styles.overlay}
    >
      {particles.map((particle, index) => (
        <ParticleView
          key={index}
          particle={particle}
          originX={originX}
          originY={originY}
          progress={progress}
        />
      ))}
    </View>
  );

  if (Platform.OS === 'ios') {
    return (
      <FullWindowOverlay unstable_accessibilityContainerViewIsModal={false}>
        {content}
      </FullWindowOverlay>
    );
  }

  return content;
}

const styles = StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFill,
    overflow: 'visible',
    zIndex: 9999,
  },
  particle: {
    position: 'absolute',
    left: 0,
    top: 0,
  },
  circle: {
    borderRadius: radius.pill,
  },
});
