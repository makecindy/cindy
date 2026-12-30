import { useEffect, useLayoutEffect, useState, type RefObject } from 'react';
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

const MAX_VISIBLE_REGIONS = 16;

export function visibleDetails(size: ImageDimensions, image: Rect, viewport: Rect, dpr: number): ImageDetail[] {
  const scale = image.width / size.width;
  if (!(scale > 0) || Math.max(image.width, image.height) * dpr <= LARGE_IMAGE_FIT_EDGE) return [];
  const startX = Math.max(0, (viewport.left - image.left) / scale);
  const startY = Math.max(0, (viewport.top - image.top) / scale);
  const endX = Math.min(size.width, (viewport.left + viewport.width - image.left) / scale);
  const endY = Math.min(size.height, (viewport.top + viewport.height - image.top) / scale);
  if (endX <= startX || endY <= startY) return [];
  for (let level = Math.max(0, Math.floor(Math.log2(1 / (scale * dpr)))); level <= 12; level++) {
    const step = DETAIL_TILE_EDGE * 2 ** level;
    const left = Math.floor(startX / step);
    const top = Math.floor(startY / step);
    const right = Math.ceil(endX / step);
    const bottom = Math.ceil(endY / step);
    if (Math.ceil((right - left) / MAX_DETAIL_TILES) * Math.ceil((bottom - top) / MAX_DETAIL_TILES) > MAX_VISIBLE_REGIONS) continue;
    const tiles: ImageDetail[] = [];
    for (let y = top; y < bottom; y += MAX_DETAIL_TILES) {
      for (let x = left; x < right; x += MAX_DETAIL_TILES) {
        tiles.push({ level, x, y, columns: Math.min(MAX_DETAIL_TILES, right - x), rows: Math.min(MAX_DETAIL_TILES, bottom - y) });
      }
    }
    const distance = (tile: ImageDetail) => Math.hypot(
      tile.x + tile.columns / 2 - (startX + endX) / (2 * step),
      tile.y + tile.rows / 2 - (startY + endY) / (2 * step),
    );
    return tiles.sort((a, b) => distance(a) - distance(b));
  }
  return [];
}

type Region = NonNullable<ReturnType<typeof detailRegion>>;

function clipRegion(region: Region, size: ImageDimensions) {
  const left = region.left / size.width * 100;
  const top = region.top / size.height * 100;
  const right = (region.left + region.width) / size.width * 100;
  const bottom = (region.top + region.height) / size.height * 100;
  return `${left}% ${top}%, ${right}% ${top}%, ${right}% ${bottom}%, ${left}% ${bottom}%, ${left}% ${top}%, 0 0`;
}

interface DetailPlan {
  base: HTMLImageElement;
  canHaveAlpha: boolean;
  tiles: { url: string; region: Region }[];
  revision: number;
}

function DetailTiles({ plan, size }: { plan: DetailPlan; size: ImageDimensions }) {
  const { base, tiles } = plan;
  const [loaded, setLoaded] = useState<boolean[]>([]);
  const holes = plan.canHaveAlpha ? tiles.filter((_, i) => loaded[i]).map(tile => clipRegion(tile.region, size)) : [];
  const clip = holes.length ? `polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, ${holes.join(', ')})` : '';
  useLayoutEffect(() => {
    if (!clip) return;
    const previous = base.style.clipPath;
    base.style.clipPath = clip;
    return () => { base.style.clipPath = previous; };
  }, [base, clip]);

  function complete(index: number, success: boolean) {
    setLoaded(current => current.length === index ? [...current, success] : current);
  }

  return tiles.slice(0, loaded.length + 1).map(({ url, region }, i) => loaded[i] === false ? null : (
    <img
      key={url}
      src={url}
      alt=""
      aria-hidden
      draggable={false}
      decoding="async"
      onLoad={() => complete(i, true)}
      onError={() => complete(i, false)}
      className="pointer-events-none absolute max-w-none"
      style={{
        visibility: loaded[i] ? 'visible' : 'hidden',
        left: region.left / size.width * 100 + '%', top: region.top / size.height * 100 + '%',
        width: region.width / size.width * 100 + '%', height: region.height / size.height * 100 + '%',
      }}
    />
  ));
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
  const [plan, setPlan] = useState<DetailPlan | null>(null);
  const { width, height } = size;
  useEffect(() => {
    if (dragging || scale <= 1) {
      setPlan(null);
      return;
    }
    let cancelled = false;
    const measure = () => {
      if (cancelled) return;
      const base = image.current;
      if (!base || !overlay.current || (base.naturalWidth === width && base.naturalHeight === height)) {
        setPlan(null);
        return;
      }
      const details = visibleDetails({ width, height }, base.getBoundingClientRect(),
        overlay.current.getBoundingClientRect(), window.devicePixelRatio || 1);
      const tiles = details.map(detail => ({
        url: composerImagePreviewUrl(source, detail), region: detailRegion(detail, width, height)!,
      }));
      const canHaveAlpha = source.endsWith('.png') || source.endsWith('.webp');
      setPlan(previous => tiles.length ? { base, canHaveAlpha, tiles, revision: (previous?.revision ?? 0) + 1 } : null);
    };
    const timer = setTimeout(() => {
      const transform = image.current?.parentElement?.getAnimations?.().find(
        animation => 'transitionProperty' in animation && animation.transitionProperty === 'transform',
      );
      if (transform) void transform.finished.then(measure, measure);
      else measure();
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [source, width, height, image, overlay, scale, translate.x, translate.y, viewport.width, viewport.height, dragging]);
  if (!plan || dragging || scale <= 1) return null;
  return <DetailTiles key={plan.revision} plan={plan} size={size} />;
}
