export const LIGHTBOX_MIN_SCALE = 1;
export const LIGHTBOX_MAX_SCALE = 4;
export const LIGHTBOX_DOUBLE_TAP_SCALE = 2.5;
export const LIGHTBOX_ZOOM_EPS = 0.01;
export const LIGHTBOX_DISMISS_DISTANCE = 120;
export const LIGHTBOX_DISMISS_VELOCITY = 800;
export const LIGHTBOX_TAP_MAX_DISTANCE = 12;
export const LIGHTBOX_RUBBER_BAND_COEFFICIENT = 0.55;
const LIGHTBOX_UNDER_ZOOM_RANGE = LIGHTBOX_MIN_SCALE * 0.5;
const LIGHTBOX_OVER_ZOOM_RANGE = LIGHTBOX_MAX_SCALE * 0.5;

export function lightboxRubberBand(overshoot: number, dimension: number): number {
  'worklet';
  if (overshoot <= 0 || dimension <= 0) return 0;
  return (1 - 1 / ((overshoot * LIGHTBOX_RUBBER_BAND_COEFFICIENT) / dimension + 1)) * dimension;
}

export function lightboxRubberBandInverse(distance: number, dimension: number): number {
  'worklet';
  if (distance <= 0 || dimension <= 0) return 0;
  const ratio = Math.min(distance / dimension, 0.999);
  return (dimension / LIGHTBOX_RUBBER_BAND_COEFFICIENT) * (1 / (1 - ratio) - 1);
}

export function rubberBandLightboxScale(rawScale: number, maxScale = LIGHTBOX_MAX_SCALE): number {
  'worklet';
  if (rawScale < LIGHTBOX_MIN_SCALE) {
    return LIGHTBOX_MIN_SCALE - lightboxRubberBand(LIGHTBOX_MIN_SCALE - rawScale, LIGHTBOX_UNDER_ZOOM_RANGE);
  }
  if (rawScale > maxScale) {
    return maxScale + lightboxRubberBand(rawScale - maxScale, LIGHTBOX_OVER_ZOOM_RANGE);
  }
  return rawScale;
}

export function unrubberLightboxScale(scale: number, maxScale = LIGHTBOX_MAX_SCALE): number {
  'worklet';
  if (scale < LIGHTBOX_MIN_SCALE) {
    return LIGHTBOX_MIN_SCALE - lightboxRubberBandInverse(LIGHTBOX_MIN_SCALE - scale, LIGHTBOX_UNDER_ZOOM_RANGE);
  }
  if (scale > maxScale) {
    return maxScale + lightboxRubberBandInverse(scale - maxScale, LIGHTBOX_OVER_ZOOM_RANGE);
  }
  return scale;
}

export function isLightboxZoomed(scale: number): boolean {
  'worklet';
  return scale > LIGHTBOX_MIN_SCALE + LIGHTBOX_ZOOM_EPS;
}

export function lightboxContainedSize(
  containerWidth: number,
  containerHeight: number,
  naturalWidth: number,
  naturalHeight: number,
): { width: number; height: number } {
  'worklet';
  if (containerWidth <= 0 || containerHeight <= 0 || naturalWidth <= 0 || naturalHeight <= 0) {
    return { width: containerWidth, height: containerHeight };
  }
  const fit = Math.min(containerWidth / naturalWidth, containerHeight / naturalHeight);
  return { width: naturalWidth * fit, height: naturalHeight * fit };
}

export function lightboxPanOverflow(
  containerSize: number,
  displayedSize: number,
  scale: number,
): number {
  'worklet';
  const size = displayedSize <= 0 ? containerSize : displayedSize;
  return Math.max(0, (size * scale - containerSize) / 2);
}

export function clampLightboxTranslation(
  value: number,
  containerSize: number,
  scale: number,
  displayedSize?: number,
): number {
  'worklet';
  const overflow = lightboxPanOverflow(
    containerSize,
    displayedSize == null ? containerSize : displayedSize,
    scale,
  );
  if (value < -overflow) return -overflow;
  if (value > overflow) return overflow;
  return value;
}

export function reclampLightboxPan(
  translateX: number,
  translateY: number,
  containerWidth: number,
  containerHeight: number,
  scale: number,
  displayedWidth: number,
  displayedHeight: number,
): { x: number; y: number } {
  'worklet';
  return {
    x: clampLightboxTranslation(translateX, containerWidth, scale, displayedWidth),
    y: clampLightboxTranslation(translateY, containerHeight, scale, displayedHeight),
  };
}

export function lightboxPinchOrigin(focal: number, containerSize: number): number {
  'worklet';
  return focal - containerSize / 2;
}

export function lightboxPinchAnchor(
  focal: number,
  containerSize: number,
  translate: number,
  scale: number,
): number {
  'worklet';
  if (scale <= 0) return lightboxPinchOrigin(focal, containerSize);
  return (lightboxPinchOrigin(focal, containerSize) - translate) / scale;
}

export function bakeLightboxOrigin(translate: number, origin: number, scale: number): number {
  'worklet';
  return translate + origin * (1 - scale);
}

export function compensateLightboxOrigin(translate: number, origin: number, scale: number): number {
  'worklet';
  return translate - origin * (1 - scale);
}

export function rubberBandLightboxTranslation(
  value: number,
  containerSize: number,
  scale: number,
  displayedSize: number,
): number {
  'worklet';
  const overflow = lightboxPanOverflow(containerSize, displayedSize, scale);
  if (value > overflow) return overflow + lightboxRubberBand(value - overflow, containerSize);
  if (value < -overflow) return -overflow - lightboxRubberBand(-overflow - value, containerSize);
  return value;
}

export function unrubberLightboxTranslation(
  value: number,
  containerSize: number,
  scale: number,
  displayedSize: number,
): number {
  'worklet';
  const overflow = lightboxPanOverflow(containerSize, displayedSize, scale);
  if (value > overflow) return overflow + lightboxRubberBandInverse(value - overflow, containerSize);
  if (value < -overflow) return -overflow - lightboxRubberBandInverse(-overflow - value, containerSize);
  return value;
}

export function lightboxPinchTranslation(
  startTranslate: number,
  anchor: number,
  startScale: number,
  scale: number,
  focalDelta: number,
  containerSize: number,
  displayedSize: number,
): number {
  'worklet';
  const anchored = startTranslate + anchor * (startScale - scale);
  const finger = unrubberLightboxTranslation(anchored, containerSize, scale, displayedSize) + focalDelta;
  const visual = rubberBandLightboxTranslation(finger, containerSize, scale, displayedSize);
  return compensateLightboxOrigin(visual, anchor, scale);
}

export function rubberBandLightboxVisualPan(
  translateX: number,
  translateY: number,
  originX: number,
  originY: number,
  containerWidth: number,
  containerHeight: number,
  scale: number,
  displayedWidth: number,
  displayedHeight: number,
): { x: number; y: number } {
  'worklet';
  return {
    x: compensateLightboxOrigin(
      rubberBandLightboxTranslation(
        bakeLightboxOrigin(translateX, originX, scale),
        containerWidth,
        scale,
        displayedWidth,
      ),
      originX,
      scale,
    ),
    y: compensateLightboxOrigin(
      rubberBandLightboxTranslation(
        bakeLightboxOrigin(translateY, originY, scale),
        containerHeight,
        scale,
        displayedHeight,
      ),
      originY,
      scale,
    ),
  };
}

export function unrubberLightboxVisualPan(
  translateX: number,
  translateY: number,
  originX: number,
  originY: number,
  containerWidth: number,
  containerHeight: number,
  scale: number,
  displayedWidth: number,
  displayedHeight: number,
): { x: number; y: number } {
  'worklet';
  return {
    x: compensateLightboxOrigin(
      unrubberLightboxTranslation(
        bakeLightboxOrigin(translateX, originX, scale),
        containerWidth,
        scale,
        displayedWidth,
      ),
      originX,
      scale,
    ),
    y: compensateLightboxOrigin(
      unrubberLightboxTranslation(
        bakeLightboxOrigin(translateY, originY, scale),
        containerHeight,
        scale,
        displayedHeight,
      ),
      originY,
      scale,
    ),
  };
}

export function dragLightboxVisualPan(
  translateX: number,
  translateY: number,
  deltaX: number,
  deltaY: number,
  originX: number,
  originY: number,
  containerWidth: number,
  containerHeight: number,
  scale: number,
  displayedWidth: number,
  displayedHeight: number,
): { x: number; y: number } {
  'worklet';
  const raw = unrubberLightboxVisualPan(
    translateX,
    translateY,
    originX,
    originY,
    containerWidth,
    containerHeight,
    scale,
    displayedWidth,
    displayedHeight,
  );
  return rubberBandLightboxVisualPan(
    raw.x + deltaX,
    raw.y + deltaY,
    originX,
    originY,
    containerWidth,
    containerHeight,
    scale,
    displayedWidth,
    displayedHeight,
  );
}

export const LIGHTBOX_FLING_MIN_VELOCITY = 50;

export type LightboxPanRelease =
  | { kind: 'settle'; to: number }
  | { kind: 'fling'; min: number; max: number }
  | { kind: 'none' };

export function lightboxPanRelease(
  value: number,
  velocity: number,
  containerSize: number,
  scale: number,
  displayedSize: number,
): LightboxPanRelease {
  'worklet';
  const overflow = lightboxPanOverflow(containerSize, displayedSize, scale);
  if (value > overflow) return { kind: 'settle', to: overflow };
  if (value < -overflow) return { kind: 'settle', to: -overflow };
  if (Math.abs(velocity) < LIGHTBOX_FLING_MIN_VELOCITY) return { kind: 'none' };
  return { kind: 'fling', min: -overflow, max: overflow };
}

export function lightboxPinchSettle(input: {
  maxScale?: number;
  scale: number;
  translateX: number;
  translateY: number;
  focalX: number;
  focalY: number;
  containerWidth: number;
  containerHeight: number;
  displayedWidth: number;
  displayedHeight: number;
}): { scale: number; x: number; y: number } {
  'worklet';
  if (!isLightboxZoomed(input.scale)) return { scale: LIGHTBOX_MIN_SCALE, x: 0, y: 0 };
  const scale = Math.min(input.scale, input.maxScale ?? LIGHTBOX_MAX_SCALE);
  let x = input.translateX;
  let y = input.translateY;
  if (scale !== input.scale) {
    const ratio = scale / input.scale;
    x = input.focalX - (input.focalX - input.translateX) * ratio;
    y = input.focalY - (input.focalY - input.translateY) * ratio;
  }
  return {
    scale,
    x: clampLightboxTranslation(x, input.containerWidth, scale, input.displayedWidth),
    y: clampLightboxTranslation(y, input.containerHeight, scale, input.displayedHeight),
  };
}

export function lightboxDoubleTapTranslate(
  tap: number,
  containerSize: number,
  targetScale: number,
): number {
  'worklet';
  if (!isLightboxZoomed(targetScale)) return 0;
  return lightboxPinchOrigin(tap, containerSize) * (1 - targetScale);
}

export function shouldDismissLightbox(
  translationY: number,
  velocityY: number,
  scale: number = LIGHTBOX_MIN_SCALE,
): boolean {
  'worklet';
  if (isLightboxZoomed(scale)) return false;
  return Math.abs(translationY) > LIGHTBOX_DISMISS_DISTANCE
    || Math.abs(velocityY) > LIGHTBOX_DISMISS_VELOCITY;
}

export function lightboxBackgroundOpacity(translationY: number, containerHeight: number): number {
  'worklet';
  if (containerHeight <= 0) return 1;
  const progress = Math.min(1, Math.abs(translationY) / (containerHeight / 2));
  return 1 - progress * 0.7;
}

export function isTallLightboxImage(width: number, height: number): boolean {
  'worklet';
  return width > 0 && height > 3 * width;
}

export function lightboxReadingScale(width: number, displayedWidth: number, displayedHeight: number): number {
  'worklet';
  if (!isTallLightboxImage(displayedWidth, displayedHeight)) return LIGHTBOX_DOUBLE_TAP_SCALE;
  return Math.max(LIGHTBOX_DOUBLE_TAP_SCALE, width / displayedWidth);
}

export function nextDoubleTapScale(currentScale: number, target = LIGHTBOX_DOUBLE_TAP_SCALE): number {
  'worklet';
  return isLightboxZoomed(currentScale) ? LIGHTBOX_MIN_SCALE : target;
}

export function lightboxPageIndex(offsetX: number, pageWidth: number, pageCount: number): number {
  if (pageWidth <= 0 || pageCount <= 0) return 0;
  const index = Math.round(offsetX / pageWidth);
  return Math.min(Math.max(index, 0), pageCount - 1);
}

export function lightboxInitialIndex(urls: readonly string[], initialUrl: string): number {
  const target = initialUrl.trim();
  const index = urls.findIndex((url) => url.trim() === target);
  return index >= 0 ? index : 0;
}

export function lightboxPageLabel(index: number, count: number): string | null {
  if (count <= 1) return null;
  return `${index + 1} / ${count}`;
}

export interface LightboxImageLayers {
  showPreview: boolean;
  showSpinner: boolean;
  showFailure: boolean;
}

export function lightboxImageLayers(input: {
  fullUri: string | null;
  previewUri: string | null;
  fullLoaded: boolean;
  previewFailed?: boolean;
  fullFailedTerminally?: boolean;
}): LightboxImageLayers {
  if (input.fullUri && input.fullLoaded) {
    return { showPreview: false, showSpinner: false, showFailure: false };
  }
  if (input.previewUri && !input.previewFailed) {
    return { showPreview: true, showSpinner: false, showFailure: false };
  }
  if (input.fullFailedTerminally) {
    return { showPreview: false, showSpinner: false, showFailure: true };
  }
  return { showPreview: false, showSpinner: true, showFailure: false };
}

export function canShareLightboxImage(displayUri: string | null): boolean {
  if (!displayUri) return false;
  return displayUri.startsWith('file://') || displayUri.startsWith('http://') || displayUri.startsWith('https://');
}
