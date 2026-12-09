export const PORTRAIT_FINGERPRINT_SAMPLE_SIZE = 64;
export const PORTRAIT_FINGERPRINT_GRID = 8;
export const PORTRAIT_FINGERPRINT_BYTES = PORTRAIT_FINGERPRINT_GRID * PORTRAIT_FINGERPRINT_GRID * 3;
export const PORTRAIT_MATCH_MAX_DISTANCE = 10;
export const PORTRAIT_MATCH_MIN_MARGIN = 6;

const TRANSPARENT_BACKDROP = 128;

export interface PortraitFingerprintEntry {
  index: number;
  source: string;
  fingerprint: string;
}

export interface PortraitFingerprintTable {
  version: number;
  entries: readonly PortraitFingerprintEntry[];
}

export const ANIMATED_PORTRAIT_SOURCE = 'animated';

export interface PortraitMatch {
  index: number;
  source: string;
  distance: number;
  margin: number;
}

export function portraitFingerprint(rgba: ArrayLike<number>, width: number, height: number): Uint8Array {
  if (width < PORTRAIT_FINGERPRINT_GRID || height < PORTRAIT_FINGERPRINT_GRID || rgba.length < width * height * 4) {
    throw new Error('Portrait sample too small');
  }
  const sums = new Float64Array(PORTRAIT_FINGERPRINT_BYTES);
  const counts = new Float64Array(PORTRAIT_FINGERPRINT_GRID * PORTRAIT_FINGERPRINT_GRID);
  for (let y = 0; y < height; y++) {
    const row = Math.min(PORTRAIT_FINGERPRINT_GRID - 1, Math.floor((y * PORTRAIT_FINGERPRINT_GRID) / height));
    for (let x = 0; x < width; x++) {
      const column = Math.min(PORTRAIT_FINGERPRINT_GRID - 1, Math.floor((x * PORTRAIT_FINGERPRINT_GRID) / width));
      const cell = row * PORTRAIT_FINGERPRINT_GRID + column;
      const offset = (y * width + x) * 4;
      const alpha = rgba[offset + 3] / 255;
      for (let channel = 0; channel < 3; channel++) {
        sums[cell * 3 + channel] += rgba[offset + channel] * alpha + TRANSPARENT_BACKDROP * (1 - alpha);
      }
      counts[cell] += 1;
    }
  }
  const fingerprint = new Uint8Array(PORTRAIT_FINGERPRINT_BYTES);
  for (let index = 0; index < PORTRAIT_FINGERPRINT_BYTES; index++) {
    fingerprint[index] = Math.round(sums[index] / counts[Math.floor(index / 3)]);
  }
  return fingerprint;
}

export function portraitDistance(left: Uint8Array, right: Uint8Array): number {
  if (left.length !== PORTRAIT_FINGERPRINT_BYTES || right.length !== PORTRAIT_FINGERPRINT_BYTES) {
    throw new Error('Fingerprint size mismatch');
  }
  let total = 0;
  for (let index = 0; index < PORTRAIT_FINGERPRINT_BYTES; index++) total += Math.abs(left[index] - right[index]);
  return total / PORTRAIT_FINGERPRINT_BYTES;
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

export function matchPortraitFingerprint(
  fingerprint: Uint8Array,
  table: PortraitFingerprintTable,
): PortraitMatch | null {
  const nearestByIndex = new Map<number, { source: string; distance: number }>();
  for (const entry of table.entries) {
    const distance = portraitDistance(fingerprint, decodePortraitFingerprint(entry.fingerprint));
    const previous = nearestByIndex.get(entry.index);
    if (!previous || distance < previous.distance) nearestByIndex.set(entry.index, { source: entry.source, distance });
  }
  const ranked = [...nearestByIndex.entries()].sort((left, right) => left[1].distance - right[1].distance);
  const [best, runnerUp] = ranked;
  if (!best || best[1].distance > PORTRAIT_MATCH_MAX_DISTANCE) return null;
  const margin = runnerUp ? runnerUp[1].distance - best[1].distance : Number.POSITIVE_INFINITY;
  if (margin < PORTRAIT_MATCH_MIN_MARGIN) return null;
  return { index: best[0], source: best[1].source, distance: best[1].distance, margin };
}
