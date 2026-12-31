import type { ImageDetail } from '../../shared/composerImagePreview.js';

const MIB = 1024 * 1024;
export const RENDER_OVERHEAD = 256 * MIB;
export const SYSTEM_RESERVE = 512 * MIB;

export function fullDecodeBytes(pixels: number, detail?: ImageDetail) {
  return RENDER_OVERHEAD + pixels * (detail ? 10 : 8);
}

export function progressiveDetailBytes(width: number, height: number, region: { width: number; height: number }) {
  const blocks = Math.ceil(width / 8) * Math.ceil(height / 8);
  const coefficients = blocks * 64 * 3 * 2;
  const crop = region.width * region.height * 4;
  return RENDER_OVERHEAD + coefficients + crop;
}
