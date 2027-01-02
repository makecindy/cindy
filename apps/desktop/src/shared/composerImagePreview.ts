export const LONG_IMAGE_RATIO = 3;
export const COMPOSER_IMAGE_PREVIEW_LONG_EDGE = 1024;
export const LARGE_IMAGE_PIXELS = 16 * 1024 * 1024;
export const LARGE_IMAGE_MAX_PIXELS = 320_000_000;
export const LARGE_IMAGE_THUMB_EDGE = 256;
export const LARGE_IMAGE_FIT_EDGE = 2048;
export const DETAIL_TILE_EDGE = 512;
export const MAX_DETAIL_TILES = 4;

const PREVIEWABLE_BLOB = /^cindy-media:\/\/blobs\/[0-9a-f]{64}\.(?:png|jpe?g|webp)$/;
const PREVIEW_QUERY = /^\?composer-preview=(1|thumb|fit|detail-(\d{1,2})-(\d{1,4})-(\d{1,4})-([1-4])-([1-4]))$/;

export interface ImageDetail {
  level: number;
  x: number;
  y: number;
  columns: number;
  rows: number;
}

export type PreviewKind = '1' | 'thumb' | 'fit' | ImageDetail;

export function isLargeImage(size: { width: number; height: number }): boolean {
  return size.width * size.height >= LARGE_IMAGE_PIXELS;
}

export function composerImagePreviewUrl(source: string, kind: PreviewKind = '1'): string {
  if (!PREVIEWABLE_BLOB.test(source)) return source;
  const value = typeof kind === 'string' ? kind :
    ['detail', kind.level, kind.x, kind.y, kind.columns, kind.rows].join('-');
  return source + '?composer-preview=' + value;
}

export function parseComposerImagePreview(url: string): { source: string; kind: PreviewKind } | null {
  const index = url.indexOf('?');
  if (index < 0) return null;
  const source = url.slice(0, index);
  if (!PREVIEWABLE_BLOB.test(source)) return null;
  const match = PREVIEW_QUERY.exec(url.slice(index));
  if (!match) return null;
  const [, value, level, x, y, columns, rows] = match;
  if (value === '1' || value === 'thumb' || value === 'fit') return { source, kind: value };
  if (+level > 12) return null;
  return { source, kind: { level: +level, x: +x, y: +y, columns: +columns, rows: +rows } };
}

export function composerImagePreviewSource(url: string): string | null {
  return parseComposerImagePreview(url)?.source ?? null;
}

export function detailRegion(detail: ImageDetail, width: number, height: number) {
  const step = DETAIL_TILE_EDGE * 2 ** detail.level;
  const left = detail.x * step;
  const top = detail.y * step;
  if (left >= width || top >= height) return null;
  return {
    left, top,
    width: Math.min(detail.columns * step, width - left),
    height: Math.min(detail.rows * step, height - top),
  };
}
