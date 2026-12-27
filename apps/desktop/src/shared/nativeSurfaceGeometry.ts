export interface NativeSurfaceRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const MAX_CSS_EDGE = 32_768;
const MAX_CSS_SIZE = 16_384;

export function readNativeSurfaceRect(value: unknown): NativeSurfaceRect | null {
  if (!value || typeof value !== 'object') return null;
  const { x, y, width, height } = value as Partial<NativeSurfaceRect>;
  if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number'
    || ![x, y, width, height].every(Number.isFinite)
    || width < 0 || height < 0 || width > MAX_CSS_SIZE || height > MAX_CSS_SIZE
    || [x, y, x + width, y + height].some(edge => Math.abs(edge) > MAX_CSS_EDGE)) return null;
  return { x, y, width, height };
}

export function intersectNativeSurfaceRects(a: NativeSurfaceRect, b: NativeSurfaceRect): NativeSurfaceRect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

export function toNativeSurfaceBounds(
  css: NativeSurfaceRect,
  zoom: number,
  content: Pick<NativeSurfaceRect, 'width' | 'height'>,
): NativeSurfaceRect | null {
  if (!readNativeSurfaceRect(css) || !Number.isFinite(zoom) || zoom <= 0
    || !Number.isSafeInteger(content.width) || !Number.isSafeInteger(content.height)
    || content.width <= 0 || content.height <= 0) return null;
  const x = Math.ceil(Math.max(0, css.x * zoom));
  const y = Math.ceil(Math.max(0, css.y * zoom));
  const right = Math.floor(Math.min(content.width, (css.x + css.width) * zoom));
  const bottom = Math.floor(Math.min(content.height, (css.y + css.height) * zoom));
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}
