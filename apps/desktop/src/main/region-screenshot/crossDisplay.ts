import {
  displayUnion, intersectRegion, regionSelectionToImageCrop, REGION_SCREENSHOT_MAX_SIDE,
  type CrossDisplayFrame, type RegionRect,
} from '../../shared/regionScreenshot';
import type { DisplayCapture } from './session';

export function crossDisplayPlan(source: DisplayCapture, captures: DisplayCapture[], raw: unknown) {
  if (!raw || typeof raw !== 'object') return null;
  const { x, y, width, height } = raw as RegionRect;
  if (![x, y, width, height].every(Number.isFinite) || width < 1 || height < 1) return null;
  const origin = source.display.bounds;
  const rect = { x: x + origin.x, y: y + origin.y, width, height };
  const desktop = displayUnion(captures.map(c => c.display.bounds));
  if (rect.x < desktop.x || rect.y < desktop.y || rect.x + width > desktop.x + desktop.width
    || rect.y + height > desktop.y + desktop.height) return null;
  const parts = captures.flatMap(capture => {
    const b = capture.display.bounds;
    const local = intersectRegion({ ...rect, x: rect.x - b.x, y: rect.y - b.y }, b);
    return local ? [{ capture, local }] : [];
  });
  if (!parts.length || (parts.length === 1 && parts[0].capture === source)) return null;
  if (parts.length > 1 && !parts.some(part => part.capture === source)) return null;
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
