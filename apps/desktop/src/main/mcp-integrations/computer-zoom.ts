import { getSharp } from '../utils/lazySharp.js';

const PADDING = 0.2;
const MAX_ASPECT_DRIFT = 0.02;
const OUTPUT_EDGES = [1000, 700, 500] as const;
const TARGET_BYTES = 140_000;

export interface ZoomRegion {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface ZoomFrame {
  originX: number;
  originY: number;
  scaleX: number;
  scaleY: number;
}

export interface ZoomImage {
  data: string;
  width: number;
  height: number;
  frame: ZoomFrame;
}

export class ZoomRegionError extends Error {
  readonly outcomeUnknown = false;

  constructor(message: string, readonly code: 'INVALID_ARGS' | 'screenshot_context_missing') {
    super(message);
  }
}

export async function cropZoomRegion(
  file: string,
  region: ZoomRegion,
  observed: { width: number; height: number },
): Promise<ZoomImage> {
  const { x1, y1, x2, y2 } = region;
  if (!(x2 > x1) || !(y2 > y1)) {
    throw new ZoomRegionError('x2 must be greater than x1 and y2 must be greater than y1.', 'INVALID_ARGS');
  }
  const sharp = getSharp();
  const { width: nativeWidth, height: nativeHeight } = await sharp(file).metadata();
  const ratioX = nativeWidth / observed.width;
  const ratioY = nativeHeight / observed.height;
  if (Math.abs(ratioX / ratioY - 1) > MAX_ASPECT_DRIFT) {
    throw new ZoomRegionError('The window changed size since its last screenshot.', 'screenshot_context_missing');
  }
  const padX = (x2 - x1) * PADDING;
  const padY = (y2 - y1) * PADDING;
  const left = Math.max(0, Math.floor((x1 - padX) * ratioX));
  const top = Math.max(0, Math.floor((y1 - padY) * ratioY));
  const cropWidth = Math.min(nativeWidth, Math.ceil((x2 + padX) * ratioX)) - left;
  const cropHeight = Math.min(nativeHeight, Math.ceil((y2 + padY) * ratioY)) - top;
  if (cropWidth < 1 || cropHeight < 1 || x1 >= observed.width || y1 >= observed.height || x2 <= 0 || y2 <= 0) {
    throw new ZoomRegionError(
      `The region is outside the ${observed.width}x${observed.height} window screenshot.`,
      'INVALID_ARGS',
    );
  }
  const render = (edge: number) => sharp(file)
    .extract({ left, top, width: cropWidth, height: cropHeight })
    .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85 })
    .toBuffer({ resolveWithObject: true });
  let output = await render(OUTPUT_EDGES[0]);
  for (const edge of OUTPUT_EDGES.slice(1)) {
    if (output.data.length <= TARGET_BYTES) break;
    output = await render(edge);
  }
  return {
    data: output.data.toString('base64'),
    width: output.info.width,
    height: output.info.height,
    frame: {
      originX: left / ratioX,
      originY: top / ratioY,
      scaleX: cropWidth / ratioX / output.info.width,
      scaleY: cropHeight / ratioY / output.info.height,
    },
  };
}

const POINT_FIELDS = [['x', 'y'], ['from_x', 'from_y'], ['to_x', 'to_y']] as const;

export function mapZoomPoints(args: Record<string, unknown>, frame: ZoomFrame): Record<string, unknown> {
  const mapped = { ...args };
  for (const [x, y] of POINT_FIELDS) {
    if (typeof args[x] === 'number') mapped[x] = frame.originX + args[x] * frame.scaleX;
    if (typeof args[y] === 'number') mapped[y] = frame.originY + args[y] * frame.scaleY;
  }
  return mapped;
}
