import {
  UPLOAD_IMAGE_HARD_MAX_LONG_EDGE,
  UPLOAD_IMAGE_MAX_LONG_EDGE,
  UPLOAD_IMAGE_MAX_PIXELS,
  UPLOAD_IMAGE_MIN_SHORT_EDGE,
  planUploadImageResize,
} from '@cindy/maker-shared/upload-image-resize';
import { createLogger } from '../logger';

const log = createLogger('device-link:outboundImageCompress');

export const OUTBOUND_IMAGE_MAX_EDGE = UPLOAD_IMAGE_MAX_LONG_EDGE;
export const OUTBOUND_IMAGE_MIN_SHORT_EDGE = UPLOAD_IMAGE_MIN_SHORT_EDGE;
export const OUTBOUND_IMAGE_MAX_PIXELS = UPLOAD_IMAGE_MAX_PIXELS;
export const OUTBOUND_IMAGE_HARD_MAX_LONG_EDGE = UPLOAD_IMAGE_HARD_MAX_LONG_EDGE;
export const OUTBOUND_IMAGE_JPEG_QUALITY = 80;
export const OUTBOUND_IMAGE_RECOMPRESS_MIN_BYTES = 1024 * 1024;
export const OUTBOUND_IMAGE_INPUT_MAX_BYTES = 48 * 1024 * 1024;
const COMPRESS_TIMEOUT_MS = 5000;

export interface OutboundImagePlan {
  format: 'jpeg' | 'png';
  skipWithoutResize: boolean;
}

export function mayCompressOutboundImage(mimeType: string | undefined): boolean {
  return planOutboundImageCompression(mimeType, Number.MAX_SAFE_INTEGER) !== null;
}

export function planOutboundImageCompression(
  mimeType: string | undefined,
  size: number,
): OutboundImagePlan | null {
  if (mimeType === 'image/png') return { format: 'png', skipWithoutResize: true };
  if (mimeType === 'image/jpeg') {
    return {
      format: 'jpeg',
      skipWithoutResize: size > 0 && size <= OUTBOUND_IMAGE_RECOMPRESS_MIN_BYTES,
    };
  }
  return null;
}

export interface OutboundImageTransformInput {
  bytes: Buffer;
  maxEdge: number;
  minShortEdge?: number;
  maxPixels?: number;
  hardMaxLongEdge?: number;
  format: 'jpeg' | 'png';
  quality: number;
  skipWithoutResize: boolean;
}

export type OutboundImageTransform = (
  input: OutboundImageTransformInput,
) => Promise<Buffer | null>;

export interface OutboundImageCompressDeps {
  transform?: OutboundImageTransform;
}

export interface CompressedOutboundImage {
  bytes: Buffer;
  contentType: 'image/jpeg' | 'image/png';
  ext: 'jpg' | 'png';
}

export async function compressOutboundImage(
  bytes: Buffer,
  mimeType: string | undefined,
  deps: OutboundImageCompressDeps = {},
): Promise<CompressedOutboundImage | null> {
  const plan = planOutboundImageCompression(mimeType, bytes.byteLength);
  if (!plan) return null;
  const transform = deps.transform ?? transformSharp;

  let out: Buffer | null;
  try {
    out = await withSoftTimeout(
      transform({
        bytes,
        maxEdge: OUTBOUND_IMAGE_MAX_EDGE,
        minShortEdge: OUTBOUND_IMAGE_MIN_SHORT_EDGE,
        maxPixels: OUTBOUND_IMAGE_MAX_PIXELS,
        hardMaxLongEdge: OUTBOUND_IMAGE_HARD_MAX_LONG_EDGE,
        format: plan.format,
        quality: OUTBOUND_IMAGE_JPEG_QUALITY,
        skipWithoutResize: plan.skipWithoutResize,
      }),
      COMPRESS_TIMEOUT_MS,
    );
  } catch (err) {
    log.warn('outbound image compress failed, fallback to original bytes', {
      error: err instanceof Error ? err.message : String(err),
      mimeType,
      size: bytes.byteLength,
    });
    return null;
  }
  if (!out || out.byteLength <= 0 || out.byteLength >= bytes.byteLength) return null;
  return plan.format === 'png'
    ? { bytes: out, contentType: 'image/png', ext: 'png' }
    : { bytes: out, contentType: 'image/jpeg', ext: 'jpg' };
}

async function withSoftTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`compress timeout after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type SharpModule = (typeof import('sharp'))['default'];
let sharpInstance: SharpModule | null = null;
let sharpLoadAttempted = false;
function loadSharp(): SharpModule | null {
  if (sharpLoadAttempted) return sharpInstance;
  sharpLoadAttempted = true;
  try {
    const req: NodeJS.Require =
      typeof require !== 'undefined' ? require : (eval('require') as NodeJS.Require);
    sharpInstance = req('sharp') as SharpModule;
  } catch (err) {
    log.warn('sharp unavailable, outbound image compression disabled', {
      error: err instanceof Error ? err.message : String(err),
    });
    sharpInstance = null;
  }
  return sharpInstance;
}

async function transformSharp(input: OutboundImageTransformInput): Promise<Buffer | null> {
  const sharp = loadSharp();
  if (!sharp) return null;
  const image = sharp(input.bytes).rotate();
  const meta = await image.metadata();
  if (!meta.width || !meta.height) return null;
  const rotated = (meta.orientation ?? 0) >= 5;
  const width = rotated ? meta.height : meta.width;
  const height = rotated ? meta.width : meta.height;
  const resizeTarget = planUploadImageResize(width, height, {
    maxLongEdge: input.maxEdge,
    minShortEdge: input.minShortEdge,
    maxPixels: input.maxPixels,
    hardMaxLongEdge: input.hardMaxLongEdge,
  });
  if (!resizeTarget && input.skipWithoutResize) return null;
  const resized = resizeTarget
    ? image.resize({
      width: resizeTarget.longEdge,
      height: resizeTarget.longEdge,
      fit: 'inside',
      withoutEnlargement: true,
    })
    : image;
  return input.format === 'png'
    ? resized.png().toBuffer()
    : resized.jpeg({ quality: input.quality }).toBuffer();
}
