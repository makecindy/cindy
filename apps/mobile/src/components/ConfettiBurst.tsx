/**
 * One-shot celebratory confetti burst for mobile (docs/design-rules/exceptions/motion.md).
 *
 * Primary path: delegates to the local `CindyConfetti` native module (Core Animation
 * GPU layers on iOS `backboardd` = 0% app CPU; Choreographer batched Canvas on Android)
 * so zero React views or JS worklets are mounted.
 *
 * Fallback path (older native builds via OTA, or web): runs React Native's core
 * `Animated.timing(..., { useNativeDriver: true })` with pre-sampled piecewise-linear
 * interpolation tracks so zero per-frame JS/worklet code executes during flight.
 */
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  Platform,
  StyleSheet,
  View,
  useWindowDimensions,
  type ViewInstance,
} from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';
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
const FALLBACK_PHONE_PARTICLE_COUNT = 48;
const FALLBACK_WIDE_PARTICLE_COUNT = 72;
const WIDE_BREAKPOINT = 600;
const TILT_MIN_SPEED = 0.12;
const TILT_SPEED_RANGE = 0.14;
const TILT_SEGMENTS = Math.ceil(CONFETTI_TICKS * (TILT_MIN_SPEED + TILT_SPEED_RANGE));
const TILT_INPUT_RANGE = Array.from({ length: TILT_SEGMENTS + 1 }, (_, step) => step / TILT_SEGMENTS);
/** Denser early samples capture exponential air drag smoothly in native interpolation. */
const POSITION_INPUT_RANGE = [0, 0.05, 0.11, 0.19, 0.29, 0.41, 0.54, 0.68, 0.84, 1];

interface NativeConfettiModule {
  burst(id: string, x: number, y: number, durationMs: number, colors: string[]): Promise<boolean>;
  cancel(id: string): Promise<void>;
}

let burstSeq = 0;

function getNativeConfettiModule(): NativeConfettiModule | null {
  try {
    return requireOptionalNativeModule<NativeConfettiModule>('CindyConfetti');
  } catch {
    return null;
  }
}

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
  const count =
    viewportWidth >= WIDE_BREAKPOINT
      ? FALLBACK_WIDE_PARTICLE_COUNT
      : FALLBACK_PHONE_PARTICLE_COUNT;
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
      tiltSpeed: TILT_MIN_SPEED + random() * TILT_SPEED_RANGE,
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

const FallbackParticleView = memo(function FallbackParticleView({
  particle,
  originX,
  originY,
  progress,
}: {
  particle: ConfettiParticle;
  originX: number;
  originY: number;
  progress: Animated.Value;
}) {
  const animatedStyle = useMemo(() => {
    const cosAngle = Math.cos(particle.angle);
    const sinAngle = Math.sin(particle.angle);
    const halfW = particle.width / 2;
    const halfH = particle.height / 2;

    const xRange: number[] = [];
    const yRange: number[] = [];
    for (const fraction of POSITION_INPUT_RANGE) {
      const k = fraction * CONFETTI_TICKS;
      const travel = particle.velocity * (1 - Math.pow(DECAY, k)) * INV_ONE_MINUS_DECAY;
      const wobble = Math.cos(particle.wobblePhase + particle.wobbleSpeed * k) * particle.wobbleAmp;
      xRange.push(originX - halfW + cosAngle * travel + particle.driftX * k + wobble);
      yRange.push(originY - halfH + sinAngle * travel + GRAVITY_PER_TICK * k);
    }

    const spinEnd = particle.spinPhase + particle.spinSpeed * CONFETTI_TICKS;
    const tiltTravel = particle.tiltSpeed * CONFETTI_TICKS;
    return {
      opacity: progress.interpolate({
        inputRange: [0, 1],
        outputRange: [1, 0],
      }),
      transform: [
        {
          translateX: progress.interpolate({
            inputRange: POSITION_INPUT_RANGE,
            outputRange: xRange,
          }),
        },
        {
          translateY: progress.interpolate({
            inputRange: POSITION_INPUT_RANGE,
            outputRange: yRange,
          }),
        },
        {
          rotate: progress.interpolate({
            inputRange: [0, 1],
            outputRange: [`${particle.spinPhase}rad`, `${spinEnd}rad`],
          }),
        },
        {
          scaleY: progress.interpolate({
            inputRange: TILT_INPUT_RANGE,
            outputRange: TILT_INPUT_RANGE.map((fraction) => Math.cos(particle.tiltPhase + tiltTravel * fraction)),
          }),
        },
      ],
    };
  }, [originX, originY, particle, progress]);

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

function FallbackConfettiBurst({ origin, onDone, testID }: ConfettiBurstProps) {
  const { width: windowWidth } = useWindowDimensions();
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const initialOriginRef = useRef(origin);
  const containerRef = useRef<ViewInstance>(null);
  const [localOffset, setLocalOffset] = useState<{ x: number; y: number } | null>(() =>
    Platform.OS === 'ios' ? { x: 0, y: 0 } : null,
  );
  const progress = useRef(new Animated.Value(0)).current;

  const particles = useMemo(
    () => createConfettiParticles(initialOriginRef.current.x, windowWidth),
    // Snapshot once per burst mount; viewport changes mid-flight must not regenerate particles.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(() => {
    progress.setValue(0);
    const animation = Animated.timing(progress, {
      toValue: 1,
      duration: CONFETTI_DURATION_MS,
      easing: Easing.linear,
      useNativeDriver: true,
    });
    animation.start(({ finished }) => {
      if (finished) onDoneRef.current();
    });
    return () => {
      animation.stop();
    };
  }, [progress]);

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
        <FallbackParticleView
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

export function ConfettiBurst({
  origin,
  onDone,
  testID = 'inbox.confettiBurst',
}: ConfettiBurstProps) {
  const reduceMotion = useReduceMotionEnabled();
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const initialOriginRef = useRef(origin);

  const nativeModule = useMemo(
    () => (Platform.OS === 'ios' || Platform.OS === 'android' ? getNativeConfettiModule() : null),
    [],
  );
  const [fallbackActive, setFallbackActive] = useState(() => nativeModule === null);

  useEffect(() => {
    if (reduceMotion !== false) {
      onDoneRef.current();
      return;
    }
    if (!nativeModule || fallbackActive) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const burstId = `confetti-${++burstSeq}`;

    void nativeModule
      .burst(
        burstId,
        initialOriginRef.current.x,
        initialOriginRef.current.y,
        CONFETTI_DURATION_MS,
        [...CONFETTI_COLORS],
      )
      .then((started) => {
        if (cancelled) {
          void nativeModule.cancel(burstId).catch(() => {});
          return;
        }
        if (!started) {
          onDoneRef.current();
          return;
        }
        timer = setTimeout(() => {
          if (!cancelled) onDoneRef.current();
        }, CONFETTI_DURATION_MS);
      })
      .catch(() => {
        if (!cancelled) setFallbackActive(true);
      });

    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      void nativeModule.cancel(burstId).catch(() => {});
    };
  }, [fallbackActive, nativeModule, reduceMotion]);

  if (reduceMotion !== false) return null;

  if (fallbackActive) {
    return (
      <FallbackConfettiBurst
        origin={initialOriginRef.current}
        onDone={() => onDoneRef.current()}
        testID={testID}
      />
    );
  }

  // Native GPU layer draws directly on the active window; render zero React particle views.
  return null;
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
