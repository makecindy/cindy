import {
  intersectRegion, rectContains, rectFromDrag, regionSelectionToImageCrop, REGION_SCREENSHOT_MAX_SIDE,
  type CrossDisplayDrag, type CrossDisplayFrame, type RegionPoint,
} from '../../shared/regionScreenshot';
import type { DisplayCapture } from './session';

function isPoint(value: unknown): value is RegionPoint {
  return !!value && typeof value === 'object' && 'x' in value && 'y' in value
    && Number.isFinite(value.x) && Number.isFinite(value.y);
}

export function crossDisplayPlan(source: DisplayCapture, captures: DisplayCapture[], raw: unknown) {
  if (!raw || typeof raw !== 'object') return null;
  const { anchor, cursor, square } = raw as Partial<CrossDisplayDrag>;
  if (!isPoint(anchor) || !isPoint(cursor) || typeof square !== 'boolean') return null;
  const origin = source.display.bounds;
  if (!rectContains({ ...origin, x: 0, y: 0 }, anchor) || rectContains(origin, cursor)) return null;
  const bounds = captures.map(({ display }) => display.bounds);
  if (!bounds.some(rect => rectContains(rect, cursor))) return null;
  const left = Math.min(...bounds.map(rect => rect.x));
  const top = Math.min(...bounds.map(rect => rect.y));
  const rect = rectFromDrag(
    { x: anchor.x + origin.x - left, y: anchor.y + origin.y - top },
    { x: cursor.x - left, y: cursor.y - top },
    { width: Math.max(...bounds.map(b => b.x + b.width)) - left, height: Math.max(...bounds.map(b => b.y + b.height)) - top },
    square,
  );
  rect.x += left;
  rect.y += top;
  if (rect.width < 4 || rect.height < 4) return null;
  const parts = captures.flatMap(capture => {
    const b = capture.display.bounds;
    const local = intersectRegion({ ...rect, x: rect.x - b.x, y: rect.y - b.y }, b);
    return local ? [{ capture, local }] : [];
  });
  if (parts.length < 2 || !parts.some(part => part.capture === source)) return null;
  const scale = Math.min(Math.max(...parts.map(part => part.capture.display.scaleFactor)),
    REGION_SCREENSHOT_MAX_SIDE / Math.max(rect.width, rect.height),
    Math.sqrt(32_000_000 / (rect.width * rect.height)));
  const size = { width: Math.floor(rect.width * scale), height: Math.floor(rect.height * scale) };
  if (!size.width || !size.height) return null;
  return { rect, parts, size };
}

export function cropCrossDisplayFrame({ rect, parts, size }: NonNullable<ReturnType<typeof crossDisplayPlan>>): CrossDisplayFrame | null {
  const tiles: CrossDisplayFrame['tiles'] = [];
  const px = (x: number) => Math.round((x - rect.x) * size.width / rect.width);
  const py = (y: number) => Math.round((y - rect.y) * size.height / rect.height);
  for (const { capture: { display, image, previewProfile }, local } of parts) {
    const mapping = regionSelectionToImageCrop(local, display.bounds, image.getSize(), display.scaleFactor);
    if (!mapping) return null;
    const left = display.bounds.x + local.x;
    const top = display.bounds.y + local.y;
    const x = px(left), y = py(top);
    const width = px(left + local.width) - x, height = py(top + local.height) - y;
    if (!width || !height) continue;
    const cropped = image.crop(mapping.crop);
    const downsize = mapping.crop.width > width && mapping.crop.height > height;
    const tile = downsize ? cropped.resize({ width, height, quality: 'best' }) : cropped;
    const pixels = tile.toBitmap();
    const tileSize = downsize ? { width, height } : mapping.crop;
    if (pixels.byteLength !== tileSize.width * tileSize.height * 4) return null;
    tiles.push({
      image: {
        width: tileSize.width, height: tileSize.height,
        data: pixels.buffer instanceof ArrayBuffer && pixels.byteOffset === 0 && pixels.byteLength === pixels.buffer.byteLength
          ? new Uint8Array(pixels.buffer) : new Uint8Array(pixels),
      },
      destination: { x, y, width, height },
      profile: previewProfile,
    });
  }
  return tiles.length >= 2 ? { ...size, tiles } : null;
}
