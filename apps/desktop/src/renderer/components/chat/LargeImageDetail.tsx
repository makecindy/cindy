import { useEffect, useState, type RefObject } from 'react';
import {
  composerImagePreviewUrl, detailRegion, DETAIL_TILE_EDGE, LARGE_IMAGE_FIT_EDGE, MAX_DETAIL_TILES,
  type ImageDetail,
} from '../../../shared/composerImagePreview';
import type { ImageDimensions } from './imageDisplaySize';

export function orientedSize(size: ImageDimensions, display: ImageDimensions) {
  return display.width !== display.height && (size.width > size.height) !== (display.width > display.height)
    ? { width: size.height, height: size.width } : size;
}

export function usePreviewDimensions(source: string | undefined, revision = 0) {
  const [result, setResult] = useState<{
    source: string; revision: number; size: ImageDimensions | 'failed';
  }>();
  const target = source && composerImagePreviewUrl(source) !== source ? source : undefined;
  useEffect(() => {
    if (!target || !window.electronAPI?.readImagePreviewSize) return;
    let active = true;
    void window.electronAPI.readImagePreviewSize({ url: target }).then(
      size => { if (active) setResult({ source: target, revision, size }); },
      () => { if (active) setResult({ source: target, revision, size: 'failed' }); },
    );
    return () => { active = false; };
  }, [target, revision]);
  if (!target || !window.electronAPI?.readImagePreviewSize) return null;
  return result?.source === target && result.revision === revision ? result.size : undefined;
}

type Rect = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>;

export function visibleDetail(size: ImageDimensions, image: Rect, viewport: Rect, dpr: number): ImageDetail | null {
  const scale = image.width / size.width;
  if (!(scale > 0) || Math.max(image.width, image.height) * dpr <= LARGE_IMAGE_FIT_EDGE) return null;
  const startX = Math.max(0, (viewport.left - image.left) / scale);
  const startY = Math.max(0, (viewport.top - image.top) / scale);
  const endX = Math.min(size.width, (viewport.left + viewport.width - image.left) / scale);
  const endY = Math.min(size.height, (viewport.top + viewport.height - image.top) / scale);
  if (endX <= startX || endY <= startY) return null;
  for (let level = Math.max(0, Math.floor(Math.log2(1 / (scale * dpr)))); level <= 12; level++) {
    const step = DETAIL_TILE_EDGE * 2 ** level;
    const x = Math.floor(startX / step);
    const y = Math.floor(startY / step);
    const columns = Math.ceil(endX / step) - x;
    const rows = Math.ceil(endY / step) - y;
    if (columns <= MAX_DETAIL_TILES && rows <= MAX_DETAIL_TILES) return { level, x, y, columns, rows };
  }
  return null;
}

export function LargeImageDetail({ source, size, image, overlay, scale, translate, viewport, dragging }: {
  source: string;
  size: ImageDimensions;
  image: RefObject<HTMLImageElement | null>;
  overlay: RefObject<HTMLDivElement | null>;
  scale: number;
  translate: { x: number; y: number };
  viewport: ImageDimensions;
  dragging: boolean;
}) {
  const [detail, setDetail] = useState<ImageDetail | null>(null);
  const [failed, setFailed] = useState<string>();
  useEffect(() => {
    if (dragging || scale <= 1) {
      setDetail(null);
      return;
    }
    const timer = setTimeout(() => {
      if (image.current && overlay.current) {
        setDetail(visibleDetail(size, image.current.getBoundingClientRect(),
          overlay.current.getBoundingClientRect(), window.devicePixelRatio || 1));
      }
    }, 150);
    return () => clearTimeout(timer);
  }, [source, size, image, overlay, scale, translate, viewport, dragging]);
  if (!detail || scale <= 1) return null;
  const region = detailRegion(detail, size.width, size.height);
  const url = composerImagePreviewUrl(source, detail);
  if (!region || failed === url) return null;
  return (
    <img
      key={url}
      src={url}
      alt=""
      aria-hidden
      draggable={false}
      decoding="async"
      onError={() => setFailed(url)}
      className="pointer-events-none absolute max-w-none"
      style={{
        left: region.left / size.width * 100 + '%', top: region.top / size.height * 100 + '%',
        width: region.width / size.width * 100 + '%', height: region.height / size.height * 100 + '%',
      }}
    />
  );
}
