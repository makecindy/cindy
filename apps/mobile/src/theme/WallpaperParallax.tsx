import { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import { useIsFocused } from 'expo-router/react-navigation';
import Animated, {
  IOSReferenceFrame,
  SensorType,
  useAnimatedReaction,
  useAnimatedSensor,
  useAnimatedStyle,
  useSharedValue,
  type SharedValue,
} from 'react-native-reanimated';
import {
  PARALLAX_WALLPAPER_DEFAULT_INTENSITY,
  clampParallaxIntensity,
  computeDepthFactor,
  computeSafeLayerScale,
  type ParallaxWallpaperScene,
} from '@cindy/maker-shared/parallax-wallpaper';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import type { MobileParallaxLayerAsset, MobileParallaxSceneAsset } from './wallpaper';

const MAX_ROLL_RAD = 0.36;
const MAX_PITCH_RAD = 0.3;
const BASELINE_TAU_SEC = 3.5;
const SMOOTHING_RESPONSE = 8;
const DEADZONE_RAD = 0.012;

interface TiltWorkletState {
  initialized: boolean;
  baseRollRad: number;
  basePitchRad: number;
  x: number;
  y: number;
  lastMs: number;
}

function ParallaxLayerImage({
  asset,
  scene,
  layerIndex,
  width,
  height,
  intensity,
  tilt,
}: {
  asset: MobileParallaxLayerAsset;
  scene: ParallaxWallpaperScene;
  layerIndex: number;
  width: number;
  height: number;
  intensity: number;
  tilt: SharedValue<TiltWorkletState>;
}) {
  const spec = scene.layers[layerIndex];
  const depth = computeDepthFactor(scene.focalLength, asset.z);
  const safeScale = spec ? computeSafeLayerScale(scene, spec, intensity) : scene.baseZoom;
  const coverScale = Math.max(
    Math.max(width, 1) / Math.max(scene.width, 1),
    Math.max(height, 1) / Math.max(scene.height, 1),
  );
  const travelX = scene.camera.maxOffsetX * intensity * depth * coverScale;
  const travelY = scene.camera.maxOffsetY * intensity * depth * coverScale;
  const opacity = asset.opacity ?? 1;

  const animatedStyle = useAnimatedStyle(() => {
    'worklet';
    return {
      opacity,
      transform: [
        { translateX: -tilt.value.x * travelX },
        { translateY: -tilt.value.y * travelY },
        { scale: safeScale },
      ],
    };
  }, [opacity, safeScale, travelX, travelY]);

  return (
    <Animated.Image
      accessible={false}
      resizeMode="cover"
      source={asset.source}
      blurRadius={asset.blur}
      style={[StyleSheet.absoluteFill, animatedStyle]}
    />
  );
}

function ActiveGyroParallax({
  sceneAsset,
  width,
  height,
  intensity,
}: {
  sceneAsset: MobileParallaxSceneAsset;
  width: number;
  height: number;
  intensity: number;
}) {
  const rotation = useAnimatedSensor(SensorType.ROTATION, {
    interval: 'auto',
    adjustToInterfaceOrientation: true,
    iosReferenceFrame: IOSReferenceFrame.XArbitraryZVertical,
  });

  const tilt = useSharedValue<TiltWorkletState>({
    initialized: false,
    baseRollRad: 0,
    basePitchRad: 0,
    x: 0,
    y: 0,
    lastMs: 0,
  });

  useEffect(() => () => {
    rotation.unregister();
  }, [rotation]);

  useAnimatedReaction(
    () => {
      'worklet';
      return {
        roll: rotation.sensor.value.roll,
        pitch: rotation.sensor.value.pitch,
      };
    },
    (sample) => {
      'worklet';
      if (!rotation.isAvailable) return;
      const roll = Number.isFinite(sample.roll) ? sample.roll : 0;
      const pitch = Number.isFinite(sample.pitch) ? sample.pitch : 0;
      const nowMs = Date.now();
      const prev = tilt.value;
      if (!prev.initialized) {
        tilt.value = {
          initialized: true,
          baseRollRad: roll,
          basePitchRad: pitch,
          x: 0,
          y: 0,
          lastMs: nowMs,
        };
        return;
      }
      const rawDt = prev.lastMs > 0 ? (nowMs - prev.lastMs) / 1000 : 1 / 60;
      const dt = Math.min(0.05, Math.max(0.008, rawDt));
      const baseAlpha = 1 - Math.exp(-dt / BASELINE_TAU_SEC);
      const baseRollRad = prev.baseRollRad + (roll - prev.baseRollRad) * baseAlpha;
      const basePitchRad = prev.basePitchRad + (pitch - prev.basePitchRad) * baseAlpha;

      const rawRollDelta = roll - baseRollRad;
      const rawPitchDelta = pitch - basePitchRad;
      const rollDelta =
        Math.abs(rawRollDelta) <= DEADZONE_RAD
          ? 0
          : Math.sign(rawRollDelta) * (Math.abs(rawRollDelta) - DEADZONE_RAD);
      const pitchDelta =
        Math.abs(rawPitchDelta) <= DEADZONE_RAD
          ? 0
          : Math.sign(rawPitchDelta) * (Math.abs(rawPitchDelta) - DEADZONE_RAD);

      const targetX = Math.tanh(rollDelta / MAX_ROLL_RAD);
      const targetY = Math.tanh(pitchDelta / MAX_PITCH_RAD);
      const smoothAlpha = 1 - Math.exp(-SMOOTHING_RESPONSE * dt);
      tilt.value = {
        initialized: true,
        baseRollRad,
        basePitchRad,
        x: prev.x + (targetX - prev.x) * smoothAlpha,
        y: prev.y + (targetY - prev.y) * smoothAlpha,
        lastMs: nowMs,
      };
    },
    [rotation.isAvailable],
  );

  return (
    <View testID="wallpaper.parallax" style={StyleSheet.absoluteFill} pointerEvents="none">
      {sceneAsset.layers.map((layer, index) => (
        <ParallaxLayerImage
          key={index}
          asset={layer}
          scene={sceneAsset.scene}
          layerIndex={index}
          width={width}
          height={height}
          intensity={intensity}
          tilt={tilt}
        />
      ))}
    </View>
  );
}

export function WallpaperParallax({
  sceneAsset,
  width,
  height,
  intensity = PARALLAX_WALLPAPER_DEFAULT_INTENSITY,
}: {
  sceneAsset: MobileParallaxSceneAsset;
  width: number;
  height: number;
  intensity?: number;
}) {
  const focused = useIsFocused();
  const play = useLoopingAnimation(focused);
  const effectiveIntensity = clampParallaxIntensity(intensity);
  if (!play || effectiveIntensity <= 0 || width <= 0 || height <= 0) return null;
  return (
    <ActiveGyroParallax
      sceneAsset={sceneAsset}
      width={width}
      height={height}
      intensity={effectiveIntensity}
    />
  );
}
