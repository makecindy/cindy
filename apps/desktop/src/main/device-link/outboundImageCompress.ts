import {
  UPLOAD_IMAGE_HARD_MAX_LONG_EDGE,
  UPLOAD_IMAGE_MAX_LONG_EDGE,
  UPLOAD_IMAGE_MAX_PIXELS,
  UPLOAD_IMAGE_MIN_SHORT_EDGE,
  planUploadImageResize,
} from '@cindy/maker-shared/upload-image-resize';
import { readPngHdrChunks } from '../hdrAvatarToSdr';
import { createLogger } from '../logger';

const log = createLogger('device-link:outboundImageCompress');

export const OUTBOUND_IMAGE_MAX_EDGE = UPLOAD_IMAGE_MAX_LONG_EDGE;
export const OUTBOUND_IMAGE_MIN_SHORT_EDGE = UPLOAD_IMAGE_MIN_SHORT_EDGE;
export const OUTBOUND_IMAGE_MAX_PIXELS = UPLOAD_IMAGE_MAX_PIXELS;
export const OUTBOUND_IMAGE_HARD_MAX_LONG_EDGE = UPLOAD_IMAGE_HARD_MAX_LONG_EDGE;
export const OUTBOUND_IMAGE_JPEG_QUALITY = 80;
export const OUTBOUND_IMAGE_RECOMPRESS_MIN_BYTES = 1024 * 1024;
export const OUTBOUND_IMAGE_PNG_TO_JPEG_MIN_BYTES = 400 * 1024;
export const OUTBOUND_IMAGE_INPUT_MAX_BYTES = 48 * 1024 * 1024;
const COMPRESS_TIMEOUT_MS = 5000;

export interface OutboundImagePlan {
  format: 'jpeg' | 'png';
  skipWithoutResize: boolean;
  convertOpaquePngToJpeg?: boolean;
}

export function mayCompressOutboundImage(mimeType: string | undefined): boolean {
  return planOutboundImageCompression(mimeType, Number.MAX_SAFE_INTEGER) !== null;
}

export function planOutboundImageCompression(
  mimeType: string | undefined,
  size: number,
): OutboundImagePlan | null {
  if (mimeType === 'image/png') {
    return {
      format: 'png',
      skipWithoutResize: size > 0 && size <= OUTBOUND_IMAGE_PNG_TO_JPEG_MIN_BYTES,
      convertOpaquePngToJpeg: true,
    };
  }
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
  convertOpaquePngToJpeg?: boolean;
}

export interface OutboundImageTransformOutput {
  bytes: Buffer;
  format: 'jpeg' | 'png';
}

export type OutboundImageTransform = (
  input: OutboundImageTransformInput,
) => Promise<Buffer | OutboundImageTransformOutput | null>;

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

  let out: Buffer | OutboundImageTransformOutput | null;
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
        ...(plan.convertOpaquePngToJpeg ? { convertOpaquePngToJpeg: true } : {}),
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
  if (!out) return null;
  const outBytes = Buffer.isBuffer(out) ? out : out.bytes;
  const outFormat = Buffer.isBuffer(out) ? plan.format : out.format;
  if (outBytes.byteLength <= 0 || outBytes.byteLength >= bytes.byteLength) return null;
  return outFormat === 'png'
    ? { bytes: outBytes, contentType: 'image/png', ext: 'png' }
    : { bytes: outBytes, contentType: 'image/jpeg', ext: 'jpg' };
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

function isAnimatedPng(bytes: Buffer): boolean {
  if (
    bytes.length < 8
    || bytes.readUInt32BE(0) !== 0x89504e47
    || bytes.readUInt32BE(4) !== 0x0d0a1a0a
  ) {
    return false;
  }
  return readPngHdrChunks(bytes).animated;
}

async function isOpaquePng(
  image: ReturnType<SharpModule>,
  hasAlpha: boolean | undefined,
  depth: string | undefined,
): Promise<boolean> {
  if (hasAlpha === false) return true;
  if (hasAlpha !== true) return false;
  const stats = await image.clone().stats();
  if (typeof stats.isOpaque === 'boolean') return stats.isOpaque;
  if (depth !== 'uchar') return false;
  const alphaChannel = stats.channels.at(-1);
  return alphaChannel !== undefined && alphaChannel.min === 255 && alphaChannel.max === 255;
}

async function transformSharp(
  input: OutboundImageTransformInput,
): Promise<OutboundImageTransformOutput | null> {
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
  let outputFormat: 'jpeg' | 'png' = input.format;
  if (input.format === 'png' && input.convertOpaquePngToJpeg) {
    if (!isAnimatedPng(input.bytes) && (await isOpaquePng(image, meta.hasAlpha, meta.depth))) {
      outputFormat = 'jpeg';
    } else if (!resizeTarget) {
      return null;
    }
  }
  const resized = resizeTarget
    ? image.resize({
      width: resizeTarget.longEdge,
      height: resizeTarget.longEdge,
      fit: 'inside',
      withoutEnlargement: true,
    })
    : image;
  const bytes = outputFormat === 'png'
    ? await resized.png().toBuffer()
    : await resized.jpeg({ quality: input.quality }).toBuffer();
  return { bytes, format: outputFormat };
}
