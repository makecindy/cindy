export const UPLOAD_IMAGE_MAX_LONG_EDGE = 2048;
export const UPLOAD_IMAGE_MIN_SHORT_EDGE = 800;
export const UPLOAD_IMAGE_MAX_PIXELS = 12_000_000;
export const UPLOAD_IMAGE_HARD_MAX_LONG_EDGE = 16_384;

export interface UploadImageResizeLimits {
  maxLongEdge?: number;
  minShortEdge?: number;
  maxPixels?: number;
  hardMaxLongEdge?: number;
}

export interface UploadImageResizeTarget {
  width: number;
  height: number;
  longEdge: number;
}

function normalizePositiveDim(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function normalizePositiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

export function planUploadImageResize(
  width?: number | null,
  height?: number | null,
  limits: UploadImageResizeLimits = {},
): UploadImageResizeTarget | null {
  const w = normalizePositiveDim(width);
  const h = normalizePositiveDim(height);
  if (w <= 0 || h <= 0) return null;

  const hardMaxLongEdge = Math.max(1, Math.floor(
    normalizePositiveLimit(limits.hardMaxLongEdge, UPLOAD_IMAGE_HARD_MAX_LONG_EDGE),
  ));
  const maxLongEdge = Math.min(
    normalizePositiveLimit(limits.maxLongEdge, UPLOAD_IMAGE_MAX_LONG_EDGE),
    hardMaxLongEdge,
  );
  const minShortEdge = normalizePositiveLimit(limits.minShortEdge, UPLOAD_IMAGE_MIN_SHORT_EDGE);
  const maxPixels = Math.max(1, normalizePositiveLimit(limits.maxPixels, UPLOAD_IMAGE_MAX_PIXELS));

  const longEdge = Math.max(w, h);
  const shortEdge = Math.min(w, h);
  const totalPixels = w * h;
  if (longEdge <= maxLongEdge && totalPixels <= maxPixels) return null;

  let scale = maxLongEdge / longEdge;

  const shortFloor = Math.min(shortEdge, minShortEdge);
  if (shortEdge * scale < shortFloor) {
    scale = shortFloor / shortEdge;
  }

  if (totalPixels * scale * scale > maxPixels) {
    scale = Math.min(scale, Math.sqrt(maxPixels / totalPixels));
  }

  if (longEdge * scale > hardMaxLongEdge) {
    scale = Math.min(scale, hardMaxLongEdge / longEdge);
  }

  if (scale >= 1) return null;

  const roundedLong = Math.min(Math.max(1, Math.round(longEdge * scale)), hardMaxLongEdge);
  const shortUpperBound = Math.max(1, Math.ceil((shortEdge * roundedLong) / longEdge));
  const targetLong = Math.max(1, Math.min(roundedLong, Math.floor(maxPixels / shortUpperBound)));
  if (targetLong >= longEdge) return null;

  const targetShort = Math.max(1, Math.round((shortEdge * targetLong) / longEdge));
  return {
    width: w >= h ? targetLong : targetShort,
    height: h > w ? targetLong : targetShort,
    longEdge: targetLong,
  };
}
