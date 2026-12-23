import { BOT_AVATAR_MAX_BYTES } from '../../shared/botAvatarValue';
import { blobToBase64Payload } from './annotationBurnIn';
import { base64ToUint8Array } from './fileTypeInference';
import { createLogger } from './logger';

const log = createLogger('AnimatedUpload');

const ANIMATION_FLAG = 0x02;
const METADATA_FLAGS = 0x0c;
const ICC_FLAG = 0x20;
const FRAME_HEADER_BYTES = 16;
const ORIENTATION_TAG = 0x0112;
const FRAME_LAYOUTS: ReadonlySet<string> = new Set(['VP8 ', 'VP8L', 'ALPH,VP8 ']);
const MISPLACED_CHUNKS: ReadonlySet<string> = new Set(['VP8X', 'VP8 ', 'VP8L', 'ALPH']);
const SUGGESTED_MAX_FRAMES = 300;
const SUGGESTED_MAX_TOTAL_PIXELS = 64_000_000;
const KEPT_CHUNKS: ReadonlySet<string> = new Set(['VP8X', 'ICCP', 'ANIM', 'ANMF']);
const FAILURE_CODES: ReadonlySet<string> = new Set([
  'AbortError',
  'DataError',
  'EncodingError',
  'InvalidStateError',
  'NotFoundError',
  'NotReadableError',
  'NotSupportedError',
  'OperationError',
  'QuotaExceededError',
  'SecurityError',
]);

type PrepareStage = 'parse' | 'open' | 'tracks' | 'frames' | 'rewrite';

interface WebpChunk {
  id: string;
  raw: Uint8Array;
  data: Uint8Array;
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

function isWebp(bytes: Uint8Array): boolean {
  return ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP';
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function readChunks(bytes: Uint8Array): WebpChunk[] | null {
  const view = viewOf(bytes);
  const chunks: WebpChunk[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) return null;
    const dataEnd = offset + 8 + view.getUint32(offset + 4, true);
    const end = dataEnd + (dataEnd - offset) % 2;
    if (end > bytes.length || (end > dataEnd && bytes[dataEnd] !== 0)) return null;
    chunks.push({
      id: ascii(bytes, offset, offset + 4),
      raw: bytes.subarray(offset, end),
      data: bytes.subarray(offset + 8, dataEnd),
    });
    offset = end;
  }
  return chunks;
}

function isPlainFrame({ data }: WebpChunk): boolean {
  if (data.length < FRAME_HEADER_BYTES) return false;
  const parts = readChunks(data.subarray(FRAME_HEADER_BYTES));
  return !!parts && FRAME_LAYOUTS.has(parts.map(({ id }) => id).join());
}

function keepsOrientation({ data }: WebpChunk): boolean {
  const tiff = ascii(data, 0, 6) === 'Exif\0\0' ? data.subarray(6) : data;
  const order = ascii(tiff, 0, 2);
  if (tiff.length < 8 || (order !== 'II' && order !== 'MM')) return false;
  const little = order === 'II';
  const view = viewOf(tiff);
  const directory = view.getUint32(4, little);
  if (view.getUint16(2, little) !== 42 || directory + 2 > tiff.length) return false;
  const entries = directory + 2;
  const count = view.getUint16(directory, little);
  if (entries + count * 12 > tiff.length) return false;
  for (let entry = entries; entry < entries + count * 12; entry += 12) {
    if (view.getUint16(entry, little) === ORIENTATION_TAG && view.getUint16(entry + 8, little) !== 1) return false;
  }
  return true;
}

export function stripAnimatedWebpMetadata(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 12 || !isWebp(bytes) || viewOf(bytes).getUint32(4, true) + 8 !== bytes.length) return null;
  const chunks = readChunks(bytes.subarray(12));
  const header = chunks?.[0];
  if (!chunks || header?.id !== 'VP8X' || header.data.length !== 10) return null;
  const flags = header.data[0];
  const body = chunks.slice(1);
  const frames = body.filter(({ id }) => id === 'ANMF');
  const controls = body.filter(({ id }) => id === 'ANIM');
  const profiles = body.filter(({ id }) => id === 'ICCP');
  if (!(flags & ANIMATION_FLAG) || body.some(({ id }) => MISPLACED_CHUNKS.has(id))) return null;
  if (controls.length !== 1 || controls[0].data.length !== 6) return null;
  if (frames.length < 2 || body.indexOf(controls[0]) > body.indexOf(frames[0]) || !frames.every(isPlainFrame)) return null;
  if (profiles.length !== (flags & ICC_FLAG ? 1 : 0)) return null;
  if (!body.filter(({ id }) => id === 'EXIF').every(keepsOrientation)) return null;

  const kept = chunks.filter(({ id }) => KEPT_CHUNKS.has(id));
  if (kept.length === chunks.length && !(flags & METADATA_FLAGS)) return bytes;
  const output = new Uint8Array(12 + kept.reduce((total, { raw }) => total + raw.length, 0));
  output.set(bytes.subarray(0, 12));
  viewOf(output).setUint32(4, output.length - 8, true);
  let offset = 12;
  for (const { raw } of kept) {
    output.set(raw, offset);
    offset += raw.length;
  }
  output[20] = flags & ~METADATA_FLAGS;
  return output;
}

function exceedsDecodeBudget(bytes: Uint8Array): boolean {
  if (bytes.length < 30 || ascii(bytes, 12, 16) !== 'VP8X') return false;
  const view = viewOf(bytes);
  const width = 1 + (view.getUint32(24, true) & 0xffffff);
  const height = 1 + (view.getUint32(26, true) >>> 8);
  let frames = 0;
  for (let offset = 12; offset + 8 <= bytes.length;) {
    if (ascii(bytes, offset, offset + 4) === 'ANMF') {
      frames += 1;
      if (frames > SUGGESTED_MAX_FRAMES || frames * width * height > SUGGESTED_MAX_TOTAL_PIXELS) return true;
    }
    const size = view.getUint32(offset + 4, true);
    offset += 8 + size + size % 2;
  }
  return false;
}

async function decodesAsAnimation(
  data: Uint8Array<ArrayBuffer>,
  signal: AbortSignal,
  enter: (stage: PrepareStage) => void,
): Promise<boolean> {
  if (signal.aborted) return false;
  enter('open');
  const decoder = new ImageDecoder({ data, type: 'image/webp' });
  const stop = () => decoder.close();
  signal.addEventListener('abort', stop, { once: true });
  try {
    enter('tracks');
    await decoder.tracks.ready;
    enter('frames');
    const frames = decoder.tracks.selectedTrack?.frameCount ?? 0;
    for (let frameIndex = 0; frameIndex < frames && !signal.aborted; frameIndex += 1) {
      const { image } = await decoder.decode({ frameIndex });
      image.close();
    }
    return frames > 1 && !signal.aborted;
  } finally {
    signal.removeEventListener('abort', stop);
    if (!signal.aborted) decoder.close();
  }
}

interface PreparedUpload {
  dataUrl: string;
  animated: boolean;
}

function failureCode(error: unknown): string {
  return error instanceof DOMException && FAILURE_CODES.has(error.name) ? error.name : 'UNKNOWN';
}

export async function prepareAnimatedUpload(dataUrl: string, signal: AbortSignal): Promise<PreparedUpload | null> {
  let stage: PrepareStage = 'parse';
  const enter = (next: PrepareStage) => {
    stage = next;
  };
  try {
    return await prepareUpload(dataUrl, signal, enter);
  } catch (error) {
    if (!signal.aborted) {
      log.warn('animation not kept', { operation: 'prepare-animated-upload', stage, code: failureCode(error) });
    }
    return null;
  }
}

async function prepareUpload(
  dataUrl: string,
  signal: AbortSignal,
  enter: (stage: PrepareStage) => void,
): Promise<PreparedUpload | null> {
  const payload = dataUrl.indexOf(',') + 1;
  const bytes = base64ToUint8Array(dataUrl.slice(payload));
  if (!isWebp(bytes)) return { dataUrl, animated: false };
  if (bytes.length <= BOT_AVATAR_MAX_BYTES && exceedsDecodeBudget(bytes)) return null;
  const stripped = stripAnimatedWebpMetadata(bytes);
  if (!stripped || typeof ImageDecoder === 'undefined') return null;
  if (stripped.length <= BOT_AVATAR_MAX_BYTES) {
    if (exceedsDecodeBudget(stripped) || !(await decodesAsAnimation(new Uint8Array(stripped), signal, enter))) return null;
  }
  if (stripped === bytes) return { dataUrl, animated: true };
  enter('rewrite');
  const cleaned = await blobToBase64Payload(new Blob([new Uint8Array(stripped)]));
  return { dataUrl: dataUrl.slice(0, payload) + cleaned, animated: true };
}

export async function hasWebpAnimation(bytes: Uint8Array<ArrayBuffer>): Promise<boolean | undefined> {
  if (!isWebp(bytes)) return false;
  if (typeof ImageDecoder === 'undefined') return undefined;
  const decoder = new ImageDecoder({ data: bytes, type: 'image/webp' });
  try {
    await decoder.tracks.ready;
    const count = decoder.tracks.selectedTrack?.frameCount;
    return count ? count > 1 : undefined;
  } finally {
    decoder.close();
  }
}
