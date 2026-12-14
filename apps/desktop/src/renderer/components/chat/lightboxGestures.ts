export interface LightboxViewport {
  scale: number;
  tx: number;
  ty: number;
}

export interface LightboxPoint {
  cx: number;
  cy: number;
}

export const LIGHTBOX_MIN_SCALE = 0.2;
export const LIGHTBOX_MAX_SCALE = 8;
export const LIGHTBOX_ZOOM_STEP = 1.2;
export const LIGHTBOX_ZOOM_WHEEL_SENSITIVITY = 0.01;
export const LIGHTBOX_WHEEL_DELTA_CLAMP = 40;
export const LIGHTBOX_WHEEL_IDLE_MS = 120;

const WHEEL_DELTA_PIXEL = 0;
const WHEEL_DELTA_LINE = 1;
const WHEEL_DELTA_PAGE = 2;
const WHEEL_LINE_HEIGHT_PX = 16;
const WHEEL_PAGE_HEIGHT_PX = 800;

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

export function clampScale(
  value: number,
  min = LIGHTBOX_MIN_SCALE,
  max = LIGHTBOX_MAX_SCALE,
) {
  return clamp(value, min, max);
}

export function normalizeWheelDelta(delta: number, deltaMode: number) {
  if (deltaMode === WHEEL_DELTA_LINE) return delta * WHEEL_LINE_HEIGHT_PX;
  if (deltaMode === WHEEL_DELTA_PAGE) return delta * WHEEL_PAGE_HEIGHT_PX;
  return delta;
}

export function wheelZoomFactor(
  deltaY: number,
  deltaMode: number = WHEEL_DELTA_PIXEL,
  sensitivity = LIGHTBOX_ZOOM_WHEEL_SENSITIVITY,
  maxDelta = LIGHTBOX_WHEEL_DELTA_CLAMP,
) {
  const normalizedDeltaY = normalizeWheelDelta(deltaY, deltaMode);
  const clampedDeltaY = clamp(normalizedDeltaY, -maxDelta, maxDelta);
  return Math.exp(-clampedDeltaY * sensitivity);
}

export function zoomAtPoint(
  viewport: LightboxViewport,
  point: LightboxPoint,
  factor: number,
  min = LIGHTBOX_MIN_SCALE,
  max = LIGHTBOX_MAX_SCALE,
): LightboxViewport {
  const nextScale = clampScale(viewport.scale * factor, min, max);
  if (nextScale === viewport.scale) return viewport;

  const ratio = nextScale / viewport.scale;
  return {
    scale: nextScale,
    tx: point.cx - (point.cx - viewport.tx) * ratio,
    ty: point.cy - (point.cy - viewport.ty) * ratio,
  };
}

export type WheelInputSource = 'mouse' | 'trackpad';

export interface WheelSample {
  deltaMode: number;
  deltaX: number;
  deltaY: number;
  shiftKey: boolean;
  wheelDeltaY?: number;
}

export const WHEEL_SOURCE_IDLE_MS = 250;

export function classifyWheelSample(e: WheelSample): WheelInputSource {
  if (e.deltaMode !== WHEEL_DELTA_PIXEL) return 'mouse';
  if (e.deltaX !== 0 && !e.shiftKey) return 'trackpad';
  if (!Number.isInteger(e.deltaY)) return 'mouse';
  const legacy = e.wheelDeltaY;
  if (typeof legacy === 'number' && legacy !== 0) {
    if (legacy % 120 === 0) return 'mouse';
    if (legacy === -3 * e.deltaY) return 'trackpad';
  }
  return 'mouse';
}

export function createWheelSourceTracker(idleMs = WHEEL_SOURCE_IDLE_MS) {
  let source: WheelInputSource | null = null;
  let lastAt = Number.NEGATIVE_INFINITY;
  return (e: WheelSample, now: number): WheelInputSource => {
    if (source === null || now - lastAt > idleMs) {
      source = classifyWheelSample(e);
    } else if (source === 'mouse' && e.deltaMode === WHEEL_DELTA_PIXEL && e.deltaX !== 0 && !e.shiftKey) {
      source = 'trackpad';
    }
    lastAt = now;
    return source;
  };
}

export type ImageLightboxWheelIntent = 'zoom' | 'pan' | 'none';

export function imageLightboxWheelIntent(
  event: { ctrlKey: boolean; metaKey: boolean; deltaX: number; deltaY: number },
  source: WheelInputSource,
  scale: number,
): ImageLightboxWheelIntent {
  if (event.ctrlKey || event.metaKey || source === 'mouse') {
    return event.deltaY === 0 ? 'none' : 'zoom';
  }
  if (scale <= 1 || (event.deltaX === 0 && event.deltaY === 0)) return 'none';
  return 'pan';
}
