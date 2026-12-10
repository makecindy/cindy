export const PORTRAIT_FINGERPRINT_SAMPLE_SIZE = 64;
export const PORTRAIT_FINGERPRINT_GRID = 8;
export const PORTRAIT_FINGERPRINT_BYTES = PORTRAIT_FINGERPRINT_GRID * PORTRAIT_FINGERPRINT_GRID * 3;
export const PORTRAIT_DETAIL_GRID = 24;
export const PORTRAIT_DETAIL_BYTES = PORTRAIT_DETAIL_GRID * PORTRAIT_DETAIL_GRID * 3;
export const PORTRAIT_MATCH_MAX_DISTANCE = 10;
export const PORTRAIT_MATCH_MIN_MARGIN = 6;
export const PORTRAIT_MATCH_MAX_CELL_DEVIATION = 32;
export const PORTRAIT_FINGERPRINT_TABLE_VERSION = 4;
export const PORTRAIT_SIGNATURE_CHARS = 32;
export const PORTRAIT_SIGNATURE_SIZE = 256;
export const PORTRAIT_SIGNATURE_MAX_PIXELS = PORTRAIT_SIGNATURE_SIZE * PORTRAIT_SIGNATURE_SIZE * 4;

export type PortraitSignatureOrigin = 'picker' | 'host-default';

export interface PortraitSignatureEntry {
  signature: string;
  origin: PortraitSignatureOrigin;
}

const TRANSPARENT_BACKDROP = 128;

export interface PortraitFingerprintEntry {
  index: number;
  source: string;
  fingerprint: string;
  detail: string;
  signatures?: readonly PortraitSignatureEntry[];
}

export interface PortraitFingerprintTable {
  version: number;
  entries: readonly PortraitFingerprintEntry[];
}

export interface PortraitFingerprintSample {
  coarse: Uint8Array;
  detail: Uint8Array;
}

export const ANIMATED_PORTRAIT_SOURCE = 'animated';

export interface PortraitMatch {
  index: number;
  source: string;
  distance: number;
  margin: number;
}

function portraitGrid(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  grid: number,
): Uint8Array {
  if (width < grid || height < grid || rgba.length < width * height * 4) {
    throw new Error('Portrait sample too small');
  }
  const sums = new Float64Array(grid * grid * 3);
  const counts = new Float64Array(grid * grid);
  for (let y = 0; y < height; y++) {
    const row = Math.min(grid - 1, Math.floor((y * grid) / height));
    for (let x = 0; x < width; x++) {
      const column = Math.min(grid - 1, Math.floor((x * grid) / width));
      const cell = row * grid + column;
      const offset = (y * width + x) * 4;
      const alpha = rgba[offset + 3] / 255;
      for (let channel = 0; channel < 3; channel++) {
        sums[cell * 3 + channel] += rgba[offset + channel] * alpha + TRANSPARENT_BACKDROP * (1 - alpha);
      }
      counts[cell] += 1;
    }
  }
  const fingerprint = new Uint8Array(grid * grid * 3);
  for (let index = 0; index < fingerprint.length; index++) {
    fingerprint[index] = Math.round(sums[index] / counts[Math.floor(index / 3)]);
  }
  return fingerprint;
}

export function portraitFingerprint(rgba: ArrayLike<number>, width: number, height: number): Uint8Array {
  return portraitGrid(rgba, width, height, PORTRAIT_FINGERPRINT_GRID);
}

export function portraitDetailFingerprint(rgba: ArrayLike<number>, width: number, height: number): Uint8Array {
  return portraitGrid(rgba, width, height, PORTRAIT_DETAIL_GRID);
}

export function portraitFingerprintSample(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
): PortraitFingerprintSample {
  return {
    coarse: portraitFingerprint(rgba, width, height),
    detail: portraitDetailFingerprint(rgba, width, height),
  };
}

export function portraitDistance(left: Uint8Array, right: Uint8Array): number {
  if (left.length !== PORTRAIT_FINGERPRINT_BYTES || right.length !== PORTRAIT_FINGERPRINT_BYTES) {
    throw new Error('Fingerprint size mismatch');
  }
  let total = 0;
  for (let index = 0; index < PORTRAIT_FINGERPRINT_BYTES; index++) total += Math.abs(left[index] - right[index]);
  return total / PORTRAIT_FINGERPRINT_BYTES;
}

export function portraitMaxCellDeviation(left: Uint8Array, right: Uint8Array): number {
  if (left.length !== PORTRAIT_DETAIL_BYTES || right.length !== PORTRAIT_DETAIL_BYTES) {
    throw new Error('Fingerprint size mismatch');
  }
  let deviation = 0;
  for (let index = 0; index < PORTRAIT_DETAIL_BYTES; index++) {
    deviation = Math.max(deviation, Math.abs(left[index] - right[index]));
  }
  return deviation;
}

export function encodePortraitFingerprint(fingerprint: Uint8Array): string {
  let binary = '';
  for (const byte of fingerprint) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function decodePortraitFingerprint(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function hexOf(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

export async function portraitPixelSignature(
  width: number,
  height: number,
  rgba: ArrayLike<number>,
): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return null;
  if (width * height > PORTRAIT_SIGNATURE_MAX_PIXELS) return null;
  if (rgba.length < width * height * 4) return null;
  const payload = new Uint8Array(8 + width * height * 4);
  const header = new DataView(payload.buffer);
  header.setUint32(0, width);
  header.setUint32(4, height);
  for (let index = 0; index < payload.length - 8; index++) payload[index + 8] = rgba[index];
  const digest = await subtle.digest('SHA-256', payload);
  return hexOf(new Uint8Array(digest)).slice(0, PORTRAIT_SIGNATURE_CHARS);
}

export function findByPortraitSignature(
  table: PortraitFingerprintTable,
  signature: string,
): PortraitFingerprintEntry | null {
  for (const entry of table.entries) {
    for (const signed of entry.signatures ?? []) {
      if (signed.signature === signature) return entry;
    }
  }
  return null;
}

export function matchPortraitFingerprint(
  sample: PortraitFingerprintSample,
  table: PortraitFingerprintTable,
): PortraitMatch | null {
  const nearestByIndex = new Map<number, { source: string; distance: number; detail: string }>();
  for (const entry of table.entries) {
    const distance = portraitDistance(sample.coarse, decodePortraitFingerprint(entry.fingerprint));
    const previous = nearestByIndex.get(entry.index);
    if (!previous || distance < previous.distance) {
      nearestByIndex.set(entry.index, { source: entry.source, distance, detail: entry.detail });
    }
  }
  const ranked = [...nearestByIndex.entries()].sort((left, right) => left[1].distance - right[1].distance);
  const [best, runnerUp] = ranked;
  if (!best || best[1].distance > PORTRAIT_MATCH_MAX_DISTANCE) return null;
  const margin = runnerUp ? runnerUp[1].distance - best[1].distance : Number.POSITIVE_INFINITY;
  if (margin < PORTRAIT_MATCH_MIN_MARGIN) return null;
  const deviation = portraitMaxCellDeviation(sample.detail, decodePortraitFingerprint(best[1].detail));
  if (deviation > PORTRAIT_MATCH_MAX_CELL_DEVIATION) return null;
  return { index: best[0], source: best[1].source, distance: best[1].distance, margin };
}
