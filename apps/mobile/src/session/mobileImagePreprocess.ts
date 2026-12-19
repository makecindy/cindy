import {
  UPLOAD_IMAGE_HARD_MAX_LONG_EDGE,
  UPLOAD_IMAGE_MAX_LONG_EDGE,
  UPLOAD_IMAGE_MAX_PIXELS,
  UPLOAD_IMAGE_MIN_SHORT_EDGE,
  planUploadImageResize,
} from '@cindy/maker-shared/upload-image-resize';
import { deleteGeneratedImage, MobileImageWorkCancelledError, runMobileImageWork } from './mobileImageWorkQueue';

export interface MobileImagePreprocessInput {
  uri: string;
  name: string;
  mimeType?: string;
  size: number;
  width?: number | null;
  height?: number | null;
}

export interface MobileImagePreprocessOutput {
  uri: string;
  name: string;
  mimeType?: string;
  size: number;
}

export type MobileImageResizeTarget = { width: number } | { height: number };

export interface MobileImagePreprocessPlan {
  resize: MobileImageResizeTarget | null;
  format: 'jpeg' | 'png';
  compress: number;
}

export const MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE = UPLOAD_IMAGE_MAX_LONG_EDGE;
export const MOBILE_IMAGE_UPLOAD_MIN_SHORT_EDGE = UPLOAD_IMAGE_MIN_SHORT_EDGE;
export const MOBILE_IMAGE_UPLOAD_MAX_PIXELS = UPLOAD_IMAGE_MAX_PIXELS;
export const MOBILE_IMAGE_UPLOAD_HARD_MAX_LONG_EDGE = UPLOAD_IMAGE_HARD_MAX_LONG_EDGE;
export const MOBILE_IMAGE_UPLOAD_JPEG_QUALITY = 0.8;
export const MOBILE_IMAGE_UPLOAD_SKIP_BYTES = 400 * 1024;
export const MOBILE_IMAGE_PREPROCESS_MAX_BYTES = 30 * 1024 * 1024;

export function planMobileImageLongEdgeResize(
  width?: number | null,
  height?: number | null,
): MobileImageResizeTarget | null {
  const target = planUploadImageResize(width, height);
  if (!target) return null;
  return target.width >= target.height
    ? { width: target.longEdge }
    : { height: target.longEdge };
}

export function planMobileImageUploadPreprocess(
  input: Pick<MobileImagePreprocessInput, 'mimeType' | 'size' | 'width' | 'height'>,
): MobileImagePreprocessPlan | null {
  const mime = (input.mimeType ?? '').trim().toLowerCase();
  if (mime === 'image/gif') return null;
  if (input.size > MOBILE_IMAGE_PREPROCESS_MAX_BYTES) return null;

  const resize = planMobileImageLongEdgeResize(input.width, input.height);
  const needsResize = resize !== null;
  const isBig = input.size > MOBILE_IMAGE_UPLOAD_SKIP_BYTES;

  if (mime === 'image/png' || mime === 'image/webp') {
    if (!needsResize) return null;
    return {
      resize,
      format: 'png',
      compress: 1,
    };
  }

  if (!needsResize && !isBig) return null;
  return {
    resize,
    format: 'jpeg',
    compress: MOBILE_IMAGE_UPLOAD_JPEG_QUALITY,
  };
}

export function renameForMobileImagePreprocess(name: string, format: 'jpeg' | 'png'): string {
  const targetExt = format === 'png' ? 'png' : 'jpg';
  const dotIdx = name.lastIndexOf('.');
  const base = dotIdx > 0 ? name.slice(0, dotIdx) : name;
  return `${base}.${targetExt}`;
}

export type MobileImageManipulateRunner = (
  uri: string,
  plan: MobileImagePreprocessPlan,
) => Promise<{ uri: string }>;

export interface MobileImagePreprocessDeps {
  signal?: AbortSignal;
  run?: MobileImageManipulateRunner;
  statSize?: (uri: string) => Promise<number>;
}

export async function preprocessMobileImageForUpload(
  input: MobileImagePreprocessInput,
  deps: MobileImagePreprocessDeps = {},
): Promise<MobileImagePreprocessOutput> {
  const original: MobileImagePreprocessOutput = {
    uri: input.uri,
    name: input.name,
    mimeType: input.mimeType,
    size: input.size,
  };
  const plan = planMobileImageUploadPreprocess(input);
  if (!plan) return original;
  const signal = process.env.EXPO_OS === 'android' ? deps.signal : undefined;
  let generatedUri: string | undefined;
  try {
    const run = deps.run ?? runManipulateNative;
    const result = await runMobileImageWork(input.uri, signal, () => run(input.uri, plan));
    generatedUri = result.uri;
    const statSize = deps.statSize ?? statSizeNative;
    const size = await statSize(result.uri);
    if (!signal?.aborted && Number.isFinite(size) && size > 0 && (input.size <= 0 || size < input.size)) {
      return {
        uri: result.uri,
        name: renameForMobileImagePreprocess(input.name, plan.format),
        mimeType: plan.format === 'png' ? 'image/png' : 'image/jpeg',
        size,
      };
    }
  } catch (error) {
    if (error instanceof MobileImageWorkCancelledError) {
      await deleteGeneratedImage(generatedUri, input.uri);
      throw error;
    }
  }
  await deleteGeneratedImage(generatedUri, input.uri);
  if (signal?.aborted) throw new MobileImageWorkCancelledError();
  return original;
}

async function runManipulateNative(
  uri: string,
  plan: MobileImagePreprocessPlan,
): Promise<{ uri: string }> {
  const { ImageManipulator, SaveFormat } = await import('expo-image-manipulator');
  const context = ImageManipulator.manipulate(uri);
  try {
    if (plan.resize) context.resize(plan.resize);
    const rendered = await context.renderAsync();
    try {
      const saved = await rendered.saveAsync({
        compress: plan.compress,
        format: plan.format === 'png' ? SaveFormat.PNG : SaveFormat.JPEG,
      });
      return { uri: saved.uri };
    } finally {
      rendered.release();
    }
  } finally {
    context.release();
  }
}

async function statSizeNative(uri: string): Promise<number> {
  const { statMobileAttachmentFileSize } = await import('@/session/mobileAttachmentUpload');
  return statMobileAttachmentFileSize(uri);
}
