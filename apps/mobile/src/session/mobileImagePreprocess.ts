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
export const MOBILE_IMAGE_ORIGINAL_JPEG_QUALITY = 0.95;
export const MOBILE_IMAGE_UPLOAD_SKIP_BYTES = 400 * 1024;
export const MOBILE_IMAGE_PREPROCESS_MAX_BYTES = 30 * 1024 * 1024;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const PNG_IHDR_OFFSET = 8;
const PNG_IHDR_DATA_LENGTH = 13;
const PNG_COLOR_TYPE_OFFSET = 25;
const PNG_FIRST_CHUNK_AFTER_IHDR = 33;
const PNG_MAX_CHUNK_LENGTH = 0x7fffffff;
const PNG_HEADER_INITIAL_BYTES = 4096;
const PNG_FALLBACK_PREFIX_BYTES = 65536;
const PNG_MAX_HEADER_CHUNKS = 64;
const PNG_MAX_HEADER_SCAN_BYTES = 2 * 1024 * 1024;
const CHUNK_IHDR = 0x49484452;
const CHUNK_ACTL = 0x6163544c;
const CHUNK_TRNS = 0x74524e53;
const CHUNK_IDAT = 0x49444154;
const CHUNK_IEND = 0x49454e44;

export interface MobilePngHeaderInfo {
  animated: boolean;
  hasAlpha: boolean | null;
}

export interface MobilePngAlphaProbeHandle {
  offset: number | null;
  readBytes(length: number): Promise<Uint8Array>;
  close(): void;
}

export interface MobilePngAlphaProbeDeps {
  openFile?: (uri: string) => Promise<MobilePngAlphaProbeHandle> | MobilePngAlphaProbeHandle;
  readPrefixBytes?: (uri: string, length: number) => Promise<Uint8Array>;
}

type PngPrefixInspection =
  | { status: 'animated' }
  | { status: 'static'; hasAlpha: boolean | null }
  | { status: 'invalid' }
  | { status: 'continue'; nextOffset: number; chunksScanned: number; hasAlpha: boolean | null };

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24)
      | (bytes[offset + 1]! << 16)
      | (bytes[offset + 2]! << 8)
      | bytes[offset + 3]!)
    >>> 0
  );
}

function inspectPngPrefix(bytes: Uint8Array): PngPrefixInspection {
  if (bytes.byteLength < PNG_FIRST_CHUNK_AFTER_IHDR) return { status: 'invalid' };
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return { status: 'invalid' };
  }
  if (readUint32BE(bytes, PNG_IHDR_OFFSET) !== PNG_IHDR_DATA_LENGTH) return { status: 'invalid' };
  if (readUint32BE(bytes, PNG_IHDR_OFFSET + 4) !== CHUNK_IHDR) return { status: 'invalid' };

  const colorType = bytes[PNG_COLOR_TYPE_OFFSET];
  let hasAlpha: boolean | null = colorType === 4 || colorType === 6
    ? true
    : colorType === 0 || colorType === 2
      ? false
      : null;

  let offset = PNG_FIRST_CHUNK_AFTER_IHDR;
  let chunksScanned = 0;
  while (offset + 8 <= bytes.byteLength && chunksScanned < PNG_MAX_HEADER_CHUNKS) {
    const length = readUint32BE(bytes, offset);
    const type = readUint32BE(bytes, offset + 4);
    if (type === CHUNK_ACTL) return { status: 'animated' };
    if (type === CHUNK_TRNS) hasAlpha = true;
    if (type === CHUNK_IDAT || type === CHUNK_IEND) return { status: 'static', hasAlpha };
    if (length > PNG_MAX_CHUNK_LENGTH) return { status: 'invalid' };
    const nextOffset = offset + 12 + length;
    if (nextOffset <= offset || nextOffset > PNG_MAX_HEADER_SCAN_BYTES) return { status: 'invalid' };
    chunksScanned += 1;
    offset = nextOffset;
  }
  if (chunksScanned >= PNG_MAX_HEADER_CHUNKS || offset > PNG_MAX_HEADER_SCAN_BYTES) {
    return { status: 'invalid' };
  }
  return { status: 'continue', nextOffset: offset, chunksScanned, hasAlpha };
}

export function detectPngHeaderFromBytes(bytes: Uint8Array): MobilePngHeaderInfo | null {
  const result = inspectPngPrefix(bytes);
  if (result.status === 'animated') return { animated: true, hasAlpha: null };
  if (result.status === 'static') return { animated: false, hasAlpha: result.hasAlpha };
  return null;
}

export function detectPngAlphaFromBytes(bytes: Uint8Array): boolean | null {
  const header = detectPngHeaderFromBytes(bytes);
  if (!header || header.animated) return null;
  return header.hasAlpha;
}

type PngProbePhase = 'open' | 'read' | 'close' | 'readPrefix';

const PNG_PROBE_DIAGNOSTIC_CODE_PATTERN = /^[A-Z0-9_:-]{1,48}$/i;
const lastPngProbeFailureCode = new Map<PngProbePhase, string>();

function classifyPngProbeDiagnosticCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && PNG_PROBE_DIAGNOSTIC_CODE_PATTERN.test(code)) {
      return code;
    }
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string' && PNG_PROBE_DIAGNOSTIC_CODE_PATTERN.test(name)) {
      return name;
    }
  }
  return 'PNG_PROBE_ERROR';
}

function reportPngProbeDiagnostic(phase: PngProbePhase, error: unknown): void {
  const code = classifyPngProbeDiagnosticCode(error);
  if (lastPngProbeFailureCode.get(phase) === code) return;
  lastPngProbeFailureCode.set(phase, code);
  console.warn('[mobile-image-preprocess]', {
    operation: 'probePngHeader',
    phase,
    code,
  });
}

export async function probePngHeader(
  uri: string,
  deps: MobilePngAlphaProbeDeps = {},
): Promise<MobilePngHeaderInfo | null> {
  let phase: 'open' | 'read' | 'readPrefix' = 'open';
  try {
    let result: MobilePngHeaderInfo | null = null;
    if (!deps.readPrefixBytes && (deps.openFile || uri.startsWith('file://'))) {
      phase = 'open';
      const handle = deps.openFile
        ? await deps.openFile(uri)
        : await openPngProbeHandleNative(uri);
      lastPngProbeFailureCode.delete('open');
      try {
        phase = 'read';
        handle.offset = 0;
        const prefix = await handle.readBytes(PNG_HEADER_INITIAL_BYTES);
        const inspected = inspectPngPrefix(prefix);
        if (inspected.status === 'animated') {
          result = { animated: true, hasAlpha: null };
        } else if (inspected.status === 'static') {
          result = { animated: false, hasAlpha: inspected.hasAlpha };
        } else if (inspected.status === 'continue') {
          let offset = inspected.nextOffset;
          let chunksScanned = inspected.chunksScanned;
          let hasAlpha = inspected.hasAlpha;
          while (chunksScanned < PNG_MAX_HEADER_CHUNKS && offset <= PNG_MAX_HEADER_SCAN_BYTES) {
            handle.offset = offset;
            const header = await handle.readBytes(8);
            if (header.byteLength < 8) break;
            const length = readUint32BE(header, 0);
            const type = readUint32BE(header, 4);
            if (type === CHUNK_ACTL) {
              result = { animated: true, hasAlpha: null };
              break;
            }
            if (type === CHUNK_TRNS) hasAlpha = true;
            if (type === CHUNK_IDAT || type === CHUNK_IEND) {
              result = { animated: false, hasAlpha };
              break;
            }
            if (length > PNG_MAX_CHUNK_LENGTH) break;
            const nextOffset = offset + 12 + length;
            if (nextOffset <= offset || nextOffset > PNG_MAX_HEADER_SCAN_BYTES) break;
            offset = nextOffset;
            chunksScanned += 1;
          }
        }
        lastPngProbeFailureCode.delete('read');
      } finally {
        try {
          handle.close();
          lastPngProbeFailureCode.delete('close');
        } catch (closeError) {
          reportPngProbeDiagnostic('close', closeError);
        }
      }
    } else {
      phase = 'readPrefix';
      const bytes = deps.readPrefixBytes
        ? await deps.readPrefixBytes(uri, PNG_FALLBACK_PREFIX_BYTES)
        : await readPngPrefixBase64Native(uri, PNG_FALLBACK_PREFIX_BYTES);
      lastPngProbeFailureCode.delete('readPrefix');
      result = detectPngHeaderFromBytes(bytes);
    }
    return result;
  } catch (error) {
    reportPngProbeDiagnostic(phase, error);
    return null;
  }
}

export async function probePngHasAlpha(
  uri: string,
  deps: MobilePngAlphaProbeDeps = {},
): Promise<boolean | null> {
  const header = await probePngHeader(uri, deps);
  if (!header || header.animated) return null;
  return header.hasAlpha;
}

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
  input: Pick<MobileImagePreprocessInput, 'mimeType' | 'size' | 'width' | 'height'> & {
    pngHasAlpha?: boolean | null;
    pngAnimated?: boolean;
  },
): MobileImagePreprocessPlan | null {
  const mime = (input.mimeType ?? '').trim().toLowerCase();
  if (mime === 'image/gif') return null;
  if (mime === 'image/png' && input.pngAnimated === true) return null;
  if (input.size > MOBILE_IMAGE_PREPROCESS_MAX_BYTES) return null;

  const resize = planMobileImageLongEdgeResize(input.width, input.height);
  const needsResize = resize !== null;
  const isBig = input.size > MOBILE_IMAGE_UPLOAD_SKIP_BYTES;

  if (mime === 'image/png' && input.pngHasAlpha === false) {
    if (!needsResize && !isBig) return null;
    return {
      resize,
      format: 'jpeg',
      compress: MOBILE_IMAGE_UPLOAD_JPEG_QUALITY,
    };
  }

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
  probePngHeader?: (uri: string) => Promise<MobilePngHeaderInfo | null>;
  probePngHasAlpha?: (uri: string) => Promise<boolean | null>;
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
  const mime = (input.mimeType ?? '').trim().toLowerCase();
  const shouldProbePng = mime === 'image/png'
    && input.size <= MOBILE_IMAGE_PREPROCESS_MAX_BYTES
    && (
      input.size > MOBILE_IMAGE_UPLOAD_SKIP_BYTES
      || planMobileImageLongEdgeResize(input.width, input.height) !== null
    );
  const pngHeader = shouldProbePng
    ? deps.probePngHeader
      ? await deps.probePngHeader(input.uri)
      : deps.probePngHasAlpha
        ? { animated: false, hasAlpha: await deps.probePngHasAlpha(input.uri) }
        : await probePngHeader(input.uri)
    : undefined;
  const plan = planMobileImageUploadPreprocess({
    ...input,
    pngHasAlpha: pngHeader?.hasAlpha,
    pngAnimated: pngHeader?.animated,
  });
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

async function openPngProbeHandleNative(uri: string): Promise<MobilePngAlphaProbeHandle> {
  const { File } = await import('expo-file-system');
  return new File(uri).open();
}

async function readPngPrefixBase64Native(uri: string, length: number): Promise<Uint8Array> {
  const FileSystem = await import('expo-file-system/legacy');
  const encoded = await FileSystem.readAsStringAsync(uri, {
    encoding: FileSystem.EncodingType.Base64,
    position: 0,
    length,
  });
  const { fromBase64Url } = await import('@cindy/agent-net/portable');
  return fromBase64Url(encoded.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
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
