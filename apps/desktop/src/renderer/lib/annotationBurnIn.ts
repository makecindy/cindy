import { parseBase64DataUrl } from '@cindy/maker-shared';
import type { AnnotationRegion } from '@cindy/maker-shared/image-annotation';
import { annotationCropMark, annotationInkMarks } from '@cindy/maker-shared/image-annotation-marks';
import {
  annotationRegionsFor,
  cropBox,
  cropRegion,
  drawAnnotationMarks,
  loadAnnotationFonts,
} from '@/components/chat/annotationMarks';
import type { AnnotationStroke } from '@/components/chat/lightboxAnnotations';
import type { AttachedFile } from '@/lib/fileTypes';
import { createLogger } from '@/lib/logger';

const log = createLogger('AnnotationBurnIn');

export class AnnotationBurnInError extends Error {
  constructor(
    readonly fileName: string,
    readonly cause?: unknown,
  ) {
    super(`annotation burn-in failed: ${fileName}`);
    this.name = 'AnnotationBurnInError';
  }
}

export function isAnnotationBurnInError(error: unknown): error is AnnotationBurnInError {
  return (
    error instanceof AnnotationBurnInError ||
    (error instanceof Error && error.name === 'AnnotationBurnInError')
  );
}

export interface MaterializeAnnotatedOptions {
  stripAnnotationMeta?: boolean;
  burnFailure?: 'fallback' | 'abort';
  onFallback?: (failedCount: number) => void;
}

export function annotatedFileName(
  originalName: string | undefined,
  ext: string,
  nowMs: number,
): string {
  const name = (originalName ?? '').split(/[\\/]/).pop() ?? '';
  const dot = name.lastIndexOf('.');
  const stem = (dot > 0 ? name.slice(0, dot) : dot === 0 ? '' : name)
    .replace(/-annotated$/i, '')
    .trim();
  if (!stem || /^annotated-\d+$/i.test(stem)) return `annotated-${nowMs}${ext}`;
  return `${stem}-annotated${ext}`;
}

function cleanImageMime(mime: string): string {
  return mime.split(';')[0].trim();
}

const IMAGE_MAX_BYTES = 100 * 1024 * 1024;

function assertDataUrlWithinLimit(estimatedBytes: number): void {
  if (estimatedBytes > IMAGE_MAX_BYTES) {
    throw new Error('图片过大');
  }
}

export function xdtFileUrlToPath(url: string): string | null {
  if (!url.startsWith('xdt-file://')) return null;
  try {
    return new URL(url).searchParams.get('path');
  } catch {
    return null;
  }
}

export async function loadImageSourceBase64(
  src: string,
): Promise<{ base64: string; mimeType: string }> {
  if (src.startsWith('xdt-image://') || src.startsWith('cindy-media://')) {
    return window.electronAPI.readCachedImageAsBase64({ url: src });
  }
  const base64Match = parseBase64DataUrl(src, /^data:(image\/[a-z0-9+.-]+);base64$/i);
  if (base64Match) {
    assertDataUrlWithinLimit((base64Match.payload.length * 3) / 4);
    return { base64: base64Match.payload, mimeType: base64Match.header[1] };
  }
  if (/^data:image\//i.test(src)) {
    assertDataUrlWithinLimit(src.length);
    const blob = await (await fetch(src)).blob();
    return {
      base64: await blobToBase64Payload(blob),
      mimeType: cleanImageMime(blob.type || 'image/png'),
    };
  }
  if (
    xdtFileUrlToPath(src) !== null ||
    /^https?:\/\//.test(src) ||
    src.startsWith('cindy-remote-media://')
  ) {
    const res = await window.electronAPI.readImageBytes({ url: src });
    return { base64: res.base64, mimeType: cleanImageMime(res.mimeType) };
  }
  throw new Error(`unsupported image source: ${src.slice(0, 32)}`);
}

export function isImageBytesReachable(src: string): boolean {
  return (
    src.startsWith('xdt-image://') ||
    src.startsWith('cindy-media://') ||
    xdtFileUrlToPath(src) !== null ||
    /^data:image\//i.test(src) ||
    /^https?:\/\//.test(src) ||
    src.startsWith('cindy-remote-media://')
  );
}

export interface BurnedAnnotationImage {
  blob: Blob;
  mimeType: string;
  regions: AnnotationRegion[];
  crop?: AnnotationRegion;
}

export async function burnInAnnotations(
  source: { base64: string; mimeType: string },
  strokes: readonly AnnotationStroke[],
  outMimeOverride?: 'image/png' | 'image/jpeg',
  options?: { applyCrop?: boolean },
): Promise<BurnedAnnotationImage> {
  const image = new Image();
  image.src = `data:${source.mimeType};base64,${source.base64}`;
  await image.decode();
  await loadAnnotationFonts(strokes);

  const size = { width: image.naturalWidth, height: image.naturalHeight };
  const hasCrop = options?.applyCrop === true && annotationCropMark(strokes) !== undefined;
  if (hasCrop && (size.width < 1 || size.height < 1)) {
    throw new Error('invalid image dimensions');
  }
  const crop = options?.applyCrop ? cropBox(strokes, size) : null;
  if (hasCrop && !crop && !isFullFrameCrop(strokes, size)) {
    throw new Error('invalid crop area');
  }
  const canvas = document.createElement('canvas');
  canvas.width = crop?.width ?? size.width;
  canvas.height = crop?.height ?? size.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas unavailable');
  if (crop) ctx.translate(-crop.x, -crop.y);
  ctx.drawImage(image, 0, 0, size.width, size.height);
  drawAnnotationMarks(ctx, strokes, size);

  const outMime =
    outMimeOverride ?? (source.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png');
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, outMime, 0.92),
  );
  if (!blob) throw new Error('encode failed');
  return {
    blob,
    mimeType: outMime,
    regions: annotationRegionsFor(strokes, size, crop),
    ...(crop ? { crop: cropRegion(crop, size) } : {}),
  };
}

export function needsAnnotationMaterialize(files?: readonly AttachedFile[]): boolean {
  return Boolean(
    files?.some(
      (f) =>
        f.category === 'image' &&
        !f.annotated &&
        ((f.annotationStrokes?.length ?? 0) > 0 ||
          (f.cacheUrlShared === true && Boolean(f.url))),
    ),
  );
}

export async function materializeAnnotatedAttachmentsForSend(
  files: readonly AttachedFile[] | undefined,
  sessionId: string,
  opts?: MaterializeAnnotatedOptions,
): Promise<AttachedFile[] | undefined> {
  if (!needsAnnotationMaterialize(files)) {
    return files ? [...files] : undefined;
  }
  if (opts?.burnFailure === 'abort' || files!.some(hasAnnotationCrop)) {
    return materializeOrAbort(files!, sessionId, opts ?? {});
  }
  let fallbackCount = 0;
  const materialized = await Promise.all(
    files!.map(async (f): Promise<AttachedFile> => {
      const strokes = f.annotationStrokes;
      if (f.category !== 'image' || f.annotated) return f;
      if (!strokes || strokes.length === 0) {
        if (f.cacheUrlShared && f.url) {
          return (await privatizeSharedAttachment(f, sessionId)) ?? f;
        }
        return f;
      }
      try {
        const burned = await burnAttachment(f, strokes);
        return await persistBurnedAttachment(f, burned, sessionId, opts);
      } catch (err) {
        log.warn('burn-in failed, sending original image without annotations', {
          name: f.name,
          error: err instanceof Error ? err.message : String(err),
        });
        fallbackCount += 1;
        const stripped: AttachedFile = {
          ...f,
          annotated: undefined,
          annotationSourceUrl: undefined,
          annotationStrokes: undefined,
          annotationImageSize: undefined,
          annotationRegions: undefined,
          annotationCrop: undefined,
        };
        if (f.cacheUrlShared && f.url) {
          return (await privatizeSharedAttachment(stripped, sessionId)) ?? stripped;
        }
        return stripped;
      }
    }),
  );
  if (fallbackCount > 0) {
    try {
      opts?.onFallback?.(fallbackCount);
    } catch (notifyError) {
      log.warn('burn-in fallback notify failed', {
        error: notifyError instanceof Error ? notifyError.message : String(notifyError),
      });
    }
  }
  return materialized;
}

function needsBurn(f: AttachedFile): boolean {
  return f.category === 'image' && !f.annotated && (f.annotationStrokes?.length ?? 0) > 0;
}

function hasAnnotationCrop(f: AttachedFile): boolean {
  return needsBurn(f) && annotationCropMark(f.annotationStrokes) !== undefined;
}

function isFullFrameCrop(
  marks: readonly AnnotationStroke[],
  size: { width: number; height: number },
): boolean {
  const crop = annotationCropMark(marks);
  if (!crop || crop.points.length < 2 || annotationInkMarks(marks).length === 0) return false;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of crop.points) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
    minX = Math.min(minX, point.x * size.width);
    minY = Math.min(minY, point.y * size.height);
    maxX = Math.max(maxX, point.x * size.width);
    maxY = Math.max(maxY, point.y * size.height);
  }
  if (
    Math.min(size.width, maxX) <= Math.max(0, minX) ||
    Math.min(size.height, maxY) <= Math.max(0, minY)
  ) {
    return false;
  }
  const x = Math.max(0, Math.floor(minX));
  const y = Math.max(0, Math.floor(minY));
  const width = Math.min(size.width, Math.ceil(maxX)) - x;
  const height = Math.min(size.height, Math.ceil(maxY)) - y;
  return x === 0 && y === 0 && width >= size.width && height >= size.height;
}

async function burnAttachment(
  f: AttachedFile,
  strokes: readonly AnnotationStroke[],
): Promise<BurnedAnnotationImage> {
  const source = f.url
    ? await loadImageSourceBase64(f.url)
    : f.base64
      ? { base64: f.base64, mimeType: f.mimeType }
      : null;
  if (!source) throw new Error('annotation source unavailable');
  return burnInAnnotations(source, strokes, undefined, { applyCrop: true });
}

async function persistBurnedAttachment(
  f: AttachedFile,
  burned: BurnedAnnotationImage,
  sessionId: string,
  opts: MaterializeAnnotatedOptions | undefined,
): Promise<AttachedFile> {
  const { blob, mimeType } = burned;
  const ext = mimeType === 'image/jpeg' ? '.jpg' : '.png';
  const name = annotatedFileName(f.originalName ?? f.name, ext, Date.now());
  const annotationRegions = {
    ...(burned.regions.length > 0 && !f.baseAnnotated ? { annotationRegions: burned.regions } : {}),
    ...(burned.crop ? { annotationCrop: burned.crop } : {}),
  };
  if (f.url) {
    const cached = await window.electronAPI.cacheImageFromBuffer({
      sessionId,
      buffer: new Uint8Array(await blob.arrayBuffer()),
      mimeType,
      suggestedName: name,
    });
    return {
      ...f,
      url: cached.url,
      name,
      originalName: name,
      ext,
      mimeType,
      size: blob.size,
      annotated: true,
      sourceDeviceId: undefined,
      remoteTargetDeviceId: undefined,
      remoteMediaUrl: undefined,
      remoteStagedPath: undefined,
      remoteMaterializedSourceUrl: undefined,
      remoteMaterializedSourcePath: undefined,
      ...annotationRegions,
      ...(opts?.stripAnnotationMeta
        ? { annotationSourceUrl: undefined, annotationStrokes: undefined, annotationImageSize: undefined }
        : { annotationSourceUrl: f.url }),
    };
  }
  return {
    ...f,
    base64: await blobToBase64Payload(blob),
    name,
    originalName: name,
    ext,
    mimeType,
    size: blob.size,
    annotated: true,
    sourceDeviceId: undefined,
    remoteTargetDeviceId: undefined,
    remoteMediaUrl: undefined,
    remoteStagedPath: undefined,
    remoteMaterializedSourceUrl: undefined,
    remoteMaterializedSourcePath: undefined,
    ...annotationRegions,
  };
}

async function materializeOrAbort(
  files: readonly AttachedFile[],
  sessionId: string,
  opts: MaterializeAnnotatedOptions,
): Promise<AttachedFile[]> {
  const burns = await Promise.allSettled(
    files.map((f) => (needsBurn(f) ? burnAttachment(f, f.annotationStrokes!) : null)),
  );
  const burnFailure = burns.findIndex((result) => result.status === 'rejected');
  if (burnFailure >= 0) {
    const reason = (burns[burnFailure] as PromiseRejectedResult).reason;
    log.warn('burn-in failed, aborting send', {
      name: files[burnFailure].name,
      error: reason instanceof Error ? reason.message : String(reason),
    });
    throw new AnnotationBurnInError(files[burnFailure].name, reason);
  }
  const persisted = await Promise.allSettled(
    files.map(async (f, i): Promise<AttachedFile> => {
      const burned = (burns[i] as PromiseFulfilledResult<BurnedAnnotationImage | null>).value;
      if (burned) return persistBurnedAttachment(f, burned, sessionId, opts);
      if (
        f.category === 'image' &&
        !f.annotated &&
        !needsBurn(f) &&
        f.cacheUrlShared &&
        f.url
      ) {
        return (await privatizeSharedAttachment(f, sessionId)) ?? f;
      }
      return f;
    }),
  );
  const persistFailure = persisted.findIndex((result) => result.status === 'rejected');
  if (persistFailure < 0) {
    return persisted.map((result) => (result as PromiseFulfilledResult<AttachedFile>).value);
  }
  const createdUrls = persisted.flatMap((result, i) =>
    result.status === 'fulfilled' && result.value.url && result.value.url !== files[i].url
      ? [result.value.url]
      : [],
  );
  if (createdUrls.length > 0) {
    void Promise.resolve()
      .then(() => window.electronAPI.cleanupCachedImages(createdUrls))
      .catch((cleanupError: unknown) => {
        log.warn('cleanup aborted burn-in outputs failed', {
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      });
  }
  const reason = (persisted[persistFailure] as PromiseRejectedResult).reason;
  log.warn('burn-in persist failed, aborting send', {
    name: files[persistFailure].name,
    error: reason instanceof Error ? reason.message : String(reason),
  });
  throw new AnnotationBurnInError(files[persistFailure].name, reason);
}

async function privatizeSharedAttachment(
  f: AttachedFile,
  sessionId: string,
): Promise<AttachedFile | null> {
  if (!f.url) return null;
  try {
    const meta = await window.electronAPI.cacheMediaForSession({
      url: f.url,
      sessionId,
    });
    const preservedName = f.originalName || f.name || meta.name;
    return {
      ...f,
      url: meta.url,
      name: preservedName,
      originalName: preservedName,
      ext: meta.ext,
      mimeType: meta.mimeType,
      size: meta.size,
      cacheUrlShared: undefined,
      sourceDeviceId: undefined,
      remoteTargetDeviceId: undefined,
      remoteMediaUrl: undefined,
      remoteStagedPath: undefined,
      remoteMaterializedSourceUrl: undefined,
      remoteMaterializedSourcePath: undefined,
    };
  } catch (err) {
    log.warn('privatizing shared attachment failed, sending as-is', {
      name: f.name,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export function blobToBase64Payload(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      const idx = result.indexOf(',');
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
