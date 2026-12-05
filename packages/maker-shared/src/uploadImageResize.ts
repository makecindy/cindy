/**
 * uploadImageResize.ts — 上传前图片降采样目标尺寸计算（Mobile 与 Desktop 共享单一真源）。
 * ---------------------------------------------------------------------------
 * 普通照片与单屏截图（长宽比 ≤ 2048 / 800 = 2.56:1，覆盖 4:3、16:9、19.5:9、20:9、
 * 21:9）仍按长边 2048 等比缩放，不增加普通图片的上传体积与延迟。
 *
 * 超长截图 / 宽幅全景（如 1080×20000）若无视长宽比一律把长边压到 2048，短边会缩到
 * ~100px 导致文字完全不可读。这里按四段连续约束计算缩放比例：
 *  1. 长边 ≤ maxLongEdge(2048) 且总像素未超限 → 不缩（返回 null）；
 *  2. 先按 maxLongEdge 缩放；若缩放后短边低于 min(origShort, minShortEdge(800))，
 *     则放宽到保住短边下限（绝不放大窄图）；
 *  3. 总像素上限 maxPixels(12_000_000) 兜底上传体积与解码内存；
 *  4. 单边硬上限 hardMaxLongEdge(16_384) 兜底移动端 GPU / WebP 编码器边界。
 */

/** 普通照片与单屏截图的长边上限（px）。 */
export const UPLOAD_IMAGE_MAX_LONG_EDGE = 2048;
/** 长图 / 全景降采样时保留的短边下限（px），保证截图文字可读；不放大原图短边。 */
export const UPLOAD_IMAGE_MIN_SHORT_EDGE = 800;
/** 超长图降采样后的总像素上限（width × height），控制体积与解码内存。 */
export const UPLOAD_IMAGE_MAX_PIXELS = 12_000_000;
/** 极端长宽比的单边硬上限（px，对齐常见移动端 GPU 纹理与编码器上限）。 */
export const UPLOAD_IMAGE_HARD_MAX_LONG_EDGE = 16_384;

export interface UploadImageResizeLimits {
  maxLongEdge?: number;
  minShortEdge?: number;
  maxPixels?: number;
  hardMaxLongEdge?: number;
}

export interface UploadImageResizeTarget {
  width: number;
  height: number;
  /** 目标长边像素；供 sharp fit-inside 或 manipulator 单边缩放使用，对 EXIF 旋转不敏感。 */
  longEdge: number;
}

function normalizePositiveDim(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function normalizePositiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * 计算上传前降采样目标尺寸；尺寸缺失、无效或无需缩放时返回 null。
 */
export function planUploadImageResize(
  width?: number | null,
  height?: number | null,
  limits: UploadImageResizeLimits = {},
): UploadImageResizeTarget | null {
  const w = normalizePositiveDim(width);
  const h = normalizePositiveDim(height);
  if (w <= 0 || h <= 0) return null;

  const hardMaxLongEdge = Math.max(1, Math.floor(
    normalizePositiveLimit(limits.hardMaxLongEdge, UPLOAD_IMAGE_HARD_MAX_LONG_EDGE),
  ));
  const maxLongEdge = Math.min(
    normalizePositiveLimit(limits.maxLongEdge, UPLOAD_IMAGE_MAX_LONG_EDGE),
    hardMaxLongEdge,
  );
  const minShortEdge = normalizePositiveLimit(limits.minShortEdge, UPLOAD_IMAGE_MIN_SHORT_EDGE);
  const maxPixels = Math.max(1, normalizePositiveLimit(limits.maxPixels, UPLOAD_IMAGE_MAX_PIXELS));

  const longEdge = Math.max(w, h);
  const shortEdge = Math.min(w, h);
  const totalPixels = w * h;
  if (longEdge <= maxLongEdge && totalPixels <= maxPixels) return null;

  // 1) 普通长宽比：把长边压到 maxLongEdge。
  let scale = maxLongEdge / longEdge;

  // 2) 长图 / 全景保护：短边不低于 min(shortEdge, minShortEdge)，避免文字被压糊且不放大。
  const shortFloor = Math.min(shortEdge, minShortEdge);
  if (shortEdge * scale < shortFloor) {
    scale = shortFloor / shortEdge;
  }

  // 3) 总像素上限兜底：避免极端长图上传体积和解码内存失控。
  if (totalPixels * scale * scale > maxPixels) {
    scale = Math.min(scale, Math.sqrt(maxPixels / totalPixels));
  }

  // 4) 单边硬上限兜底：避免超出移动端 GPU / 编码器单边限制。
  if (longEdge * scale > hardMaxLongEdge) {
    scale = Math.min(scale, hardMaxLongEdge / longEdge);
  }

  if (scale >= 1) return null;

  const roundedLong = Math.min(Math.max(1, Math.round(longEdge * scale)), hardMaxLongEdge);
  // 调用方只传长边，编码器可能把短边向上取整。先用短边的整数上界限制长边，
  // 再按收紧后的长边重算短边，保证两边的乘积不超过像素预算。
  const shortUpperBound = Math.max(1, Math.ceil((shortEdge * roundedLong) / longEdge));
  const targetLong = Math.max(1, Math.min(roundedLong, Math.floor(maxPixels / shortUpperBound)));
  if (targetLong >= longEdge) return null;

  const targetShort = Math.max(1, Math.round((shortEdge * targetLong) / longEdge));
  return {
    width: w >= h ? targetLong : targetShort,
    height: h > w ? targetLong : targetShort,
    longEdge: targetLong,
  };
}
