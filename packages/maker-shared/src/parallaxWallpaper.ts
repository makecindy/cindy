export interface ParallaxLayerMotion {
  bobX?: number;
  bobY?: number;
  bobXFreq?: number;
  bobYFreq?: number;
  rotDeg?: number;
  rotFreq?: number;
  rotPivot?: readonly [number, number];
  alphaPulse?: number;
  pulseFreq?: number;
  phase?: number;
}

export interface ParallaxLayerSpec {
  file: string;
  z: number;
  blur?: number;
  opacity?: number;
  motion?: ParallaxLayerMotion;
}

export interface ParallaxCameraSpec {
  maxOffsetX: number;
  maxOffsetY: number;
  maxTiltDeg: number;
  dollyZ: number;
  breatheAmplitude: number;
  breathePeriodSec: number;
}

export interface ParallaxWallpaperScene {
  version: 1;
  width: number;
  height: number;
  focus: number;
  focalLength: number;
  baseZoom: number;
  poster?: string;
  camera: ParallaxCameraSpec;
  layers: readonly ParallaxLayerSpec[];
}

export interface ParallaxInput {
  x: number;
  y: number;
}

export interface ParallaxLayerTransform {
  translateX: number;
  translateY: number;
  scale: number;
  rotateDeg: number;
  opacity: number;
}

export interface ParallaxTiltSample {
  rollRad: number;
  pitchRad: number;
}

export interface AdaptiveTiltState {
  initialized: boolean;
  baseRollRad: number;
  basePitchRad: number;
  x: number;
  y: number;
}

export interface AdaptiveTiltConfig {
  maxRollRad?: number;
  maxPitchRad?: number;
  baselineTauSec?: number;
  smoothingResponse?: number;
  deadzoneRad?: number;
}

export type ParallaxFileMode = 'relative' | 'cindy-media' | 'either';

export const PARALLAX_WALLPAPER_MAX_LAYERS = 8;
export const PARALLAX_WALLPAPER_MAX_SCENE_BYTES = 64 * 1024;
export const PARALLAX_WALLPAPER_DEFAULT_WIDTH = 1920;
export const PARALLAX_WALLPAPER_DEFAULT_HEIGHT = 1080;
export const PARALLAX_WALLPAPER_DEFAULT_FOCAL_LENGTH = 1400;
export const PARALLAX_WALLPAPER_DEFAULT_BASE_ZOOM = 1.08;
export const PARALLAX_WALLPAPER_MIN_INTENSITY = 0;
export const PARALLAX_WALLPAPER_MAX_INTENSITY = 2;
export const PARALLAX_WALLPAPER_DEFAULT_INTENSITY = 1;

export const PARALLAX_WALLPAPER_DEFAULT_CAMERA: ParallaxCameraSpec = {
  maxOffsetX: 28,
  maxOffsetY: 16,
  maxTiltDeg: 0.6,
  dollyZ: 24,
  breatheAmplitude: 0.18,
  breathePeriodSec: 14,
};

const RELATIVE_ASSET_RE = /^(?:layers\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:webp|png|jpg|jpeg)$/i;
const CANONICAL_WALLPAPER_WEBP_RE = /^cindy-media:\/\/client-wallpaper\/[0-9a-f]{64}\.webp$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function isSafeRelativeParallaxAssetPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    RELATIVE_ASSET_RE.test(value) &&
    !value.includes('..') &&
    !value.includes('\\')
  );
}

export function isCanonicalClientWallpaperWebpUrl(value: unknown): value is string {
  return typeof value === 'string' && CANONICAL_WALLPAPER_WEBP_RE.test(value);
}

function isValidLayerFile(value: unknown, mode: ParallaxFileMode): value is string {
  if (mode === 'relative') return isSafeRelativeParallaxAssetPath(value);
  if (mode === 'cindy-media') return isCanonicalClientWallpaperWebpUrl(value);
  return isSafeRelativeParallaxAssetPath(value) || isCanonicalClientWallpaperWebpUrl(value);
}

function parseLayerMotion(raw: unknown): ParallaxLayerMotion | undefined {
  if (!isRecord(raw)) return undefined;
  const bobX = finiteNumber(raw.bobX ?? raw.bob_x);
  const bobY = finiteNumber(raw.bobY ?? raw.bob_y);
  const bobXFreq = finiteNumber(raw.bobXFreq ?? raw.bob_x_freq);
  const bobYFreq = finiteNumber(raw.bobYFreq ?? raw.bob_y_freq);
  const rotDeg = finiteNumber(raw.rotDeg ?? raw.rot_deg);
  const rotFreq = finiteNumber(raw.rotFreq ?? raw.rot_freq);
  const alphaPulse = finiteNumber(raw.alphaPulse ?? raw.alpha_pulse);
  const pulseFreq = finiteNumber(raw.pulseFreq ?? raw.pulse_freq);
  const phase = finiteNumber(raw.phase);
  const rawPivot = raw.rotPivot ?? raw.rot_pivot;
  let rotPivot: readonly [number, number] | undefined;
  if (
    Array.isArray(rawPivot) &&
    rawPivot.length === 2 &&
    finiteNumber(rawPivot[0]) !== undefined &&
    finiteNumber(rawPivot[1]) !== undefined
  ) {
    rotPivot = [clamp(rawPivot[0] as number, 0, 1), clamp(rawPivot[1] as number, 0, 1)];
  }
  const motion: ParallaxLayerMotion = {
    ...(bobX !== undefined ? { bobX: clamp(bobX, -40, 40) } : {}),
    ...(bobY !== undefined ? { bobY: clamp(bobY, -40, 40) } : {}),
    ...(bobXFreq !== undefined ? { bobXFreq: clamp(bobXFreq, 0, 6) } : {}),
    ...(bobYFreq !== undefined ? { bobYFreq: clamp(bobYFreq, 0, 6) } : {}),
    ...(rotDeg !== undefined ? { rotDeg: clamp(rotDeg, -4, 4) } : {}),
    ...(rotFreq !== undefined ? { rotFreq: clamp(rotFreq, 0, 6) } : {}),
    ...(rotPivot ? { rotPivot } : {}),
    ...(alphaPulse !== undefined ? { alphaPulse: clamp(alphaPulse, 0, 0.5) } : {}),
    ...(pulseFreq !== undefined ? { pulseFreq: clamp(pulseFreq, 0, 6) } : {}),
    ...(phase !== undefined ? { phase: clamp(phase, -Math.PI * 4, Math.PI * 4) } : {}),
  };
  return Object.keys(motion).length > 0 ? motion : undefined;
}

function parseCamera(raw: unknown): ParallaxCameraSpec {
  const value = isRecord(raw) ? raw : {};
  const maxOffsetX = finiteNumber(value.maxOffsetX ?? value.max_offset_x ?? value.amp_x);
  const maxOffsetY = finiteNumber(value.maxOffsetY ?? value.max_offset_y ?? value.amp_y);
  const maxTiltDeg = finiteNumber(value.maxTiltDeg ?? value.max_tilt_deg ?? value.yaw_deg);
  const dollyZ = finiteNumber(value.dollyZ ?? value.dolly_z);
  const breatheAmplitude = finiteNumber(value.breatheAmplitude ?? value.breathe_amplitude);
  const breathePeriodSec = finiteNumber(value.breathePeriodSec ?? value.breathe_period_sec);
  return {
    maxOffsetX: clamp(
      maxOffsetX ?? PARALLAX_WALLPAPER_DEFAULT_CAMERA.maxOffsetX,
      0,
      96,
    ),
    maxOffsetY: clamp(
      maxOffsetY ?? PARALLAX_WALLPAPER_DEFAULT_CAMERA.maxOffsetY,
      0,
      72,
    ),
    maxTiltDeg: clamp(
      Math.abs(maxTiltDeg ?? PARALLAX_WALLPAPER_DEFAULT_CAMERA.maxTiltDeg),
      0,
      3,
    ),
    dollyZ: clamp(dollyZ ?? PARALLAX_WALLPAPER_DEFAULT_CAMERA.dollyZ, 0, 120),
    breatheAmplitude: clamp(
      breatheAmplitude ?? PARALLAX_WALLPAPER_DEFAULT_CAMERA.breatheAmplitude,
      0,
      1,
    ),
    breathePeriodSec: clamp(
      breathePeriodSec ?? PARALLAX_WALLPAPER_DEFAULT_CAMERA.breathePeriodSec,
      4,
      60,
    ),
  };
}

export function parseParallaxWallpaperScene(
  raw: unknown,
  options: { fileMode?: ParallaxFileMode } = {},
): ParallaxWallpaperScene | null {
  if (!isRecord(raw)) return null;
  if (raw.version !== undefined && raw.version !== 1) return null;
  if (!Array.isArray(raw.layers) || raw.layers.length === 0 || raw.layers.length > PARALLAX_WALLPAPER_MAX_LAYERS) {
    return null;
  }
  const fileMode = options.fileMode ?? 'either';
  const layers: ParallaxLayerSpec[] = [];
  for (const item of raw.layers) {
    if (!isRecord(item) || !isValidLayerFile(item.file, fileMode)) return null;
    const z = finiteNumber(item.z);
    if (z === undefined || z <= 0) return null;
    const blur = finiteNumber(item.blur ?? item.blur_sigma);
    const opacity = finiteNumber(item.opacity);
    const motion = parseLayerMotion(item.motion);
    layers.push({
      file: item.file,
      z: clamp(z, 200, 10000),
      ...(blur !== undefined && blur > 0 ? { blur: clamp(blur, 0, 12) } : {}),
      ...(opacity !== undefined && opacity < 1 ? { opacity: clamp(opacity, 0, 1) } : {}),
      ...(motion ? { motion } : {}),
    });
  }
  const width = Math.round(clamp(finiteNumber(raw.width) ?? PARALLAX_WALLPAPER_DEFAULT_WIDTH, 320, 7680));
  const height = Math.round(clamp(finiteNumber(raw.height) ?? PARALLAX_WALLPAPER_DEFAULT_HEIGHT, 320, 7680));
  const focus = clamp(finiteNumber(raw.focus) ?? 0.5, 0, 1);
  const focalLength = clamp(
    finiteNumber(raw.focalLength ?? raw.focal_length) ?? PARALLAX_WALLPAPER_DEFAULT_FOCAL_LENGTH,
    400,
    4000,
  );
  const baseZoom = clamp(
    finiteNumber(raw.baseZoom ?? raw.base_zoom) ?? PARALLAX_WALLPAPER_DEFAULT_BASE_ZOOM,
    1.02,
    1.4,
  );
  const poster = isValidLayerFile(raw.poster, fileMode) ? raw.poster : undefined;
  return {
    version: 1,
    width,
    height,
    focus,
    focalLength,
    baseZoom,
    ...(poster ? { poster } : {}),
    camera: parseCamera(raw.camera),
    layers,
  };
}

export function extractParallaxSceneWebpUrls(scene: ParallaxWallpaperScene): string[] {
  const urls = new Set<string>();
  if (scene.poster && isCanonicalClientWallpaperWebpUrl(scene.poster)) {
    urls.add(scene.poster);
  }
  for (const layer of scene.layers) {
    if (isCanonicalClientWallpaperWebpUrl(layer.file)) {
      urls.add(layer.file);
    }
  }
  return [...urls];
}

export function clampParallaxIntensity(
  value: number,
  fallback = PARALLAX_WALLPAPER_DEFAULT_INTENSITY,
): number {
  if (!Number.isFinite(value)) return fallback;
  return clamp(value, PARALLAX_WALLPAPER_MIN_INTENSITY, PARALLAX_WALLPAPER_MAX_INTENSITY);
}

export function computeDepthFactor(focalLength: number, z: number): number {
  if (!Number.isFinite(focalLength) || !Number.isFinite(z) || z <= 0) return 1;
  return clamp(focalLength / z, 0.25, 2.5);
}

export function computeSafeLayerScale(
  scene: ParallaxWallpaperScene,
  layer: ParallaxLayerSpec,
  intensity = PARALLAX_WALLPAPER_DEFAULT_INTENSITY,
): number {
  const scaleFactor = clampParallaxIntensity(intensity);
  if (scaleFactor <= 0) return 1;
  const depth = computeDepthFactor(scene.focalLength, layer.z);
  const motion = layer.motion;
  const maxTravelX =
    (scene.camera.maxOffsetX * (1 + scene.camera.breatheAmplitude) * depth +
      Math.abs(motion?.bobX ?? 0)) *
    scaleFactor;
  const maxTravelY =
    (scene.camera.maxOffsetY * (1 + scene.camera.breatheAmplitude) * depth +
      Math.abs(motion?.bobY ?? 0)) *
    scaleFactor;
  const rotRad = (Math.abs(motion?.rotDeg ?? 0) * scaleFactor * Math.PI) / 180;
  const rotPaddingX = scene.height * Math.sin(rotRad) * 0.5;
  const rotPaddingY = scene.width * Math.sin(rotRad) * 0.5;
  const dollyMargin = (scene.camera.dollyZ * scaleFactor) / Math.max(layer.z, 200);
  const scaleX = 1 + (2 * (maxTravelX + rotPaddingX)) / Math.max(scene.width, 1);
  const scaleY = 1 + (2 * (maxTravelY + rotPaddingY)) / Math.max(scene.height, 1);
  const required = Math.max(scaleX, scaleY) + dollyMargin + 0.015;
  const effectiveBaseZoom = 1 + (scene.baseZoom - 1) * Math.min(1, scaleFactor);
  return Math.max(effectiveBaseZoom, clamp(required, 1.02, 1.65));
}

export function computeParallaxLayerTransform(
  scene: ParallaxWallpaperScene,
  layer: ParallaxLayerSpec,
  input: ParallaxInput,
  timeSec: number,
  viewportWidth: number,
  viewportHeight: number,
  intensity = PARALLAX_WALLPAPER_DEFAULT_INTENSITY,
): ParallaxLayerTransform {
  const scaleFactor = clampParallaxIntensity(intensity);
  const nx = clamp(input.x, -1, 1);
  const ny = clamp(input.y, -1, 1);
  const period = Math.max(scene.camera.breathePeriodSec, 4);
  const theta = (2 * Math.PI * (Number.isFinite(timeSec) ? timeSec : 0)) / period;
  const breathe = scene.camera.breatheAmplitude;
  const camX = scene.camera.maxOffsetX * scaleFactor * (nx + breathe * Math.sin(theta));
  const camY = scene.camera.maxOffsetY * scaleFactor * (ny + breathe * 0.65 * Math.sin(theta * 2));
  const camZ =
    scene.camera.dollyZ * scaleFactor * (0.5 - 0.5 * Math.cos(theta)) * (breathe > 0 ? 1 : 0);
  const depth = computeDepthFactor(scene.focalLength, layer.z);
  const coverScale = Math.max(
    Math.max(viewportWidth, 1) / Math.max(scene.width, 1),
    Math.max(viewportHeight, 1) / Math.max(scene.height, 1),
  );
  const motion = layer.motion;
  const phase = motion?.phase ?? 0;
  const bobX = motion?.bobX
    ? motion.bobX * scaleFactor * Math.cos((motion.bobXFreq ?? 1) * theta + phase)
    : 0;
  const bobY = motion?.bobY
    ? motion.bobY * scaleFactor * Math.sin((motion.bobYFreq ?? 2) * theta + phase)
    : 0;
  const rotDeg = motion?.rotDeg
    ? motion.rotDeg * scaleFactor * Math.sin((motion.rotFreq ?? 1) * theta + phase)
    : 0;
  const pulseAmp = motion?.alphaPulse ? Math.min(0.5, motion.alphaPulse * scaleFactor) : 0;
  const pulse = pulseAmp
    ? 1 - pulseAmp + pulseAmp * (0.5 + 0.5 * Math.sin((motion?.pulseFreq ?? 3) * theta + phase))
    : 1;
  const baseOpacity = layer.opacity ?? 1;
  const safeScale = computeSafeLayerScale(scene, layer, scaleFactor);
  const dollyZoom = 1 + camZ / Math.max(layer.z, 200);
  return {
    translateX: (-camX * depth + bobX) * coverScale,
    translateY: (-camY * depth + bobY) * coverScale,
    scale: safeScale * dollyZoom,
    rotateDeg: rotDeg,
    opacity: clamp(baseOpacity * pulse, 0, 1),
  };
}

export function dampParallaxInput(
  current: ParallaxInput,
  target: ParallaxInput,
  dtSec: number,
  response = 7,
): ParallaxInput {
  const dt = clamp(dtSec, 0, 0.25);
  const alpha = 1 - Math.exp(-Math.max(response, 0.1) * dt);
  return {
    x: current.x + (clamp(target.x, -1, 1) - current.x) * alpha,
    y: current.y + (clamp(target.y, -1, 1) - current.y) * alpha,
  };
}

export function createAdaptiveTiltState(): AdaptiveTiltState {
  return {
    initialized: false,
    baseRollRad: 0,
    basePitchRad: 0,
    x: 0,
    y: 0,
  };
}

function applyDeadzone(delta: number, deadzone: number): number {
  const abs = Math.abs(delta);
  if (abs <= deadzone) return 0;
  return Math.sign(delta) * (abs - deadzone);
}

export function stepAdaptiveTilt(
  sample: ParallaxTiltSample,
  previous: AdaptiveTiltState,
  dtSec: number,
  config: AdaptiveTiltConfig = {},
): { input: ParallaxInput; state: AdaptiveTiltState } {
  const roll = Number.isFinite(sample.rollRad) ? sample.rollRad : previous.baseRollRad;
  const pitch = Number.isFinite(sample.pitchRad) ? sample.pitchRad : previous.basePitchRad;
  if (!previous.initialized) {
    const state: AdaptiveTiltState = {
      initialized: true,
      baseRollRad: roll,
      basePitchRad: pitch,
      x: 0,
      y: 0,
    };
    return { input: { x: 0, y: 0 }, state };
  }
  const dt = clamp(dtSec, 0, 0.25);
  const maxRollRad = Math.max(config.maxRollRad ?? 0.36, 0.05);
  const maxPitchRad = Math.max(config.maxPitchRad ?? 0.3, 0.05);
  const baselineTauSec = Math.max(config.baselineTauSec ?? 3.5, 0.5);
  const smoothingResponse = Math.max(config.smoothingResponse ?? 8, 0.5);
  const deadzoneRad = clamp(config.deadzoneRad ?? 0.012, 0, 0.1);

  const baseAlpha = 1 - Math.exp(-dt / baselineTauSec);
  const baseRollRad = previous.baseRollRad + (roll - previous.baseRollRad) * baseAlpha;
  const basePitchRad = previous.basePitchRad + (pitch - previous.basePitchRad) * baseAlpha;

  const deltaRoll = applyDeadzone(roll - baseRollRad, deadzoneRad);
  const deltaPitch = applyDeadzone(pitch - basePitchRad, deadzoneRad);
  const target: ParallaxInput = {
    x: Math.tanh(deltaRoll / maxRollRad),
    y: Math.tanh(deltaPitch / maxPitchRad),
  };
  const smoothed = dampParallaxInput(
    { x: previous.x, y: previous.y },
    target,
    dt,
    smoothingResponse,
  );
  return {
    input: smoothed,
    state: {
      initialized: true,
      baseRollRad,
      basePitchRad,
      x: smoothed.x,
      y: smoothed.y,
    },
  };
}
