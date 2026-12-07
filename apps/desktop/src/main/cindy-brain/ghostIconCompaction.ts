import { createHash } from 'node:crypto';
import {
  GHOST_ICON_MAX_BYTES,
  GHOST_ICON_PORTABLE_MAX_BYTES,
  GHOST_ICON_REMOTE_MAX_DATA_URL_CHARS,
  ghostIconMimeType,
} from '../../shared/ghost.js';
import { getSharp, type SharpModule } from '../utils/lazySharp.js';

const ICON_DATA_URL_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;
const MAX_DATA_URL_PREFIX_CHARS = 'data:image/jpeg;base64,'.length;
const COMPACT_ICON_MAX_INPUT_PIXELS = 16_777_216;
const COMPACT_ICON_TIMEOUT_SECONDS = 3;
const COMPACT_CACHE_MAX_ENTRIES = 96;
const LIST_FRAME_PROBE_MAX_PAGES = 8;
const LIST_FRAME_PROBE_EDGE = 32;

/**
 * 远程插件列表（`maker:remote-resources:list`）单条图标缩略图预算：
 * 列表行与详情头部最大渲染 54–72pt（@3x 约 162–216px），12 KiB / 16 KiB data URL 内的
 * WebP 缩略图保留透明通道且清晰度充足，可避免多插件列表单次回包膨胀至数百 KB。
 */
export const REMOTE_PLUGIN_LIST_ICON_MAX_BYTES = 12 * 1024;
export const REMOTE_PLUGIN_LIST_ICON_MAX_DATA_URL_CHARS = 16 * 1024;

const PNG_ATTEMPTS: ReadonlyArray<{ maxEdge: number; colours: number }> = [
  { maxEdge: 512, colours: 256 },
  { maxEdge: 384, colours: 256 },
  { maxEdge: 256, colours: 256 },
  { maxEdge: 256, colours: 128 },
  { maxEdge: 192, colours: 128 },
  { maxEdge: 128, colours: 128 },
];

const WEBP_ATTEMPTS: ReadonlyArray<{ maxEdge: number; quality: number }> = [
  { maxEdge: 256, quality: 82 },
  { maxEdge: 192, quality: 72 },
  { maxEdge: 128, quality: 68 },
];

const LIST_WEBP_ATTEMPTS: ReadonlyArray<{ maxEdge: number; quality: number }> = [
  { maxEdge: 192, quality: 80 },
  { maxEdge: 160, quality: 76 },
  { maxEdge: 128, quality: 72 },
  { maxEdge: 96, quality: 68 },
  { maxEdge: 96, quality: 55 },
];

const compactedIconCache = new Map<string, string>();
const inFlightCompactions = new Map<string, Promise<string | null>>();

function tryLoadSharp(): SharpModule | null {
  try {
    return getSharp();
  } catch {
    return null;
  }
}

function maxRawBytesForDataUrlChars(maxChars: number): number {
  const payloadChars = Math.max(0, maxChars - MAX_DATA_URL_PREFIX_CHARS);
  return Math.floor(payloadChars / 4) * 3;
}

function cacheCompactedIcon(key: string, dataUrl: string): void {
  compactedIconCache.delete(key);
  compactedIconCache.set(key, dataUrl);
  while (compactedIconCache.size > COMPACT_CACHE_MAX_ENTRIES) {
    const oldest = compactedIconCache.keys().next().value;
    if (oldest === undefined) break;
    compactedIconCache.delete(oldest);
  }
}

export interface CompactedIconResult {
  bytes: Buffer;
  mimeType: 'image/png' | 'image/webp';
}

async function listPreviewPage(sharp: SharpModule, rawBytes: Buffer, timeoutSeconds: number): Promise<number | null> {
  const inputOptions = { failOn: 'error', limitInputPixels: COMPACT_ICON_MAX_INPUT_PIXELS } as const;
  const { pages, width, height, pageHeight, hasAlpha } = await sharp(rawBytes, inputOptions).metadata();
  if (!pages || pages <= 1 || !hasAlpha) return 0;

  // Decode pages separately: shrinking a stacked strip can bleed across frame boundaries.
  const framePixels = width * (pageHeight ?? height);
  const maxPages = Math.min(pages, LIST_FRAME_PROBE_MAX_PAGES);
  const deadline = performance.now() + timeoutSeconds * 1_000;
  // Later frames may be composited from earlier frames. Bound cumulative decode work.
  let decodedPixels = 0;
  for (let page = 0; page < maxPages; page += 1) {
    decodedPixels += framePixels * (page + 1);
    const remainingMs = deadline - performance.now();
    if (decodedPixels > COMPACT_ICON_MAX_INPUT_PIXELS || remainingMs <= 0) break;
    const { data, info } = await sharp(rawBytes, { ...inputOptions, page })
      .resize(LIST_FRAME_PROBE_EDGE, LIST_FRAME_PROBE_EDGE, { fit: 'inside', withoutEnlargement: true })
      .toColourspace('srgb')
      .ensureAlpha()
      .raw()
      .timeout({ seconds: Math.ceil(remainingMs / 1_000) })
      .toBuffer({ resolveWithObject: true });
    for (let offset = info.channels - 1; offset < data.length; offset += info.channels) {
      if (data[offset] !== 0) return page;
    }
  }
  return null;
}

/**
 * 将超出跨端预算的插件图标压缩/缩放到指定字节上限内（默认 180 KiB），保留透明通道。
 * 优先输出带调色板量化的 PNG，仍超限时降级为 WebP；sharp 不可用或解码失败返回 null。
 */
export async function compactIconBuffer(
  rawBytes: Buffer,
  options?: { maxBytes?: number; timeoutSeconds?: number; preferWebp?: boolean },
): Promise<CompactedIconResult | null> {
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > GHOST_ICON_MAX_BYTES) return null;
  const maxBytes = options?.maxBytes ?? GHOST_ICON_PORTABLE_MAX_BYTES;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return null;
  const sharp = tryLoadSharp();
  if (!sharp) return null;
  const timeoutSeconds = Math.max(1, options?.timeoutSeconds ?? COMPACT_ICON_TIMEOUT_SECONDS);

  try {
    if (options?.preferWebp) {
      const page = await listPreviewPage(sharp, rawBytes, timeoutSeconds);
      if (page === null) return null;
      for (const attempt of LIST_WEBP_ATTEMPTS) {
        const encoded = await sharp(rawBytes, {
          failOn: 'error',
          limitInputPixels: COMPACT_ICON_MAX_INPUT_PIXELS,
          page,
        })
          .rotate()
          .resize(attempt.maxEdge, attempt.maxEdge, {
            fit: 'inside',
            withoutEnlargement: true,
          })
          .webp({ quality: attempt.quality, effort: 4 })
          .timeout({ seconds: timeoutSeconds })
          .toBuffer();
        if (encoded.byteLength > 0 && encoded.byteLength <= maxBytes) {
          return { bytes: encoded, mimeType: 'image/webp' };
        }
      }
      return null;
    }

    for (const attempt of PNG_ATTEMPTS) {
      const encoded = await sharp(rawBytes, {
        failOn: 'error',
        limitInputPixels: COMPACT_ICON_MAX_INPUT_PIXELS,
      })
        .rotate()
        .resize(attempt.maxEdge, attempt.maxEdge, {
          fit: 'inside',
          withoutEnlargement: true,
        })
        .png({
          compressionLevel: 9,
          palette: true,
          colours: attempt.colours,
          effort: 7,
        })
        .timeout({ seconds: timeoutSeconds })
        .toBuffer();
      if (encoded.byteLength > 0 && encoded.byteLength <= maxBytes) {
        return { bytes: encoded, mimeType: 'image/png' };
      }
    }

    for (const attempt of WEBP_ATTEMPTS) {
      const encoded = await sharp(rawBytes, {
        failOn: 'error',
        limitInputPixels: COMPACT_ICON_MAX_INPUT_PIXELS,
      })
        .rotate()
        .resize(attempt.maxEdge, attempt.maxEdge, {
          fit: 'inside',
          withoutEnlargement: true,
        })
        .webp({ quality: attempt.quality, effort: 4 })
        .timeout({ seconds: timeoutSeconds })
        .toBuffer();
      if (encoded.byteLength > 0 && encoded.byteLength <= maxBytes) {
        return { bytes: encoded, mimeType: 'image/webp' };
      }
    }
  } catch {
    return null;
  }

  return null;
}

async function compactBytesToDataUrl(
  rawBytes: Buffer,
  maxDataUrlChars: number,
  targetRawBytes: number,
  preferWebp = false,
): Promise<string | null> {
  const effectiveRawBudget = Math.min(targetRawBytes, maxRawBytesForDataUrlChars(maxDataUrlChars));
  if (effectiveRawBudget <= 0) return null;
  const key = createHash('sha256')
    .update(rawBytes)
    .update(`\0${effectiveRawBudget}\0${maxDataUrlChars}\0${preferWebp ? 'list-webp' : 'portable'}`)
    .digest('hex');
  const cached = compactedIconCache.get(key);
  if (cached !== undefined) {
    compactedIconCache.delete(key);
    compactedIconCache.set(key, cached);
    return cached;
  }
  const existing = inFlightCompactions.get(key);
  if (existing) return existing;

  const task = (async () => {
    const compacted = await compactIconBuffer(rawBytes, {
      maxBytes: effectiveRawBudget,
      preferWebp,
    });
    if (!compacted) return null;
    const dataUrl = `data:${compacted.mimeType};base64,${compacted.bytes.toString('base64')}`;
    if (dataUrl.length > maxDataUrlChars) return null;
    cacheCompactedIcon(key, dataUrl);
    return dataUrl;
  })();

  inFlightCompactions.set(key, task);
  try {
    return await task;
  } finally {
    if (inFlightCompactions.get(key) === task) {
      inFlightCompactions.delete(key);
    }
  }
}

/**
 * 安装/检视包时将图标字节转为 data URL。未超远端字符上限时零开销直通；
 * 超限时自动压缩到跨端预算（≤ 180 KiB / ≤ 256,000 字符），失败时保留原 data URL 兜底。
 */
export async function buildCompactIconDataUrl(
  iconPath: string,
  data: Buffer,
  options?: { maxDataUrlChars?: number; targetRawBytes?: number },
): Promise<string | null> {
  const mime = ghostIconMimeType(iconPath);
  if (!mime) return null;
  const original = `data:${mime};base64,${data.toString('base64')}`;
  const maxDataUrlChars = options?.maxDataUrlChars ?? GHOST_ICON_REMOTE_MAX_DATA_URL_CHARS;
  if (original.length <= maxDataUrlChars) return original;
  const targetRawBytes = options?.targetRawBytes ?? GHOST_ICON_PORTABLE_MAX_BYTES;
  const compacted = await compactBytesToDataUrl(data, maxDataUrlChars, targetRawBytes);
  return compacted ?? original;
}

/**
 * 向手机端/远端投影前对已有图标 data URL 做按需压缩兜底：
 * - ≤ 256,000 字符直接原样返回（不触发解码，不加载 sharp）
 * - > 256,000 字符（如存量已安装的大图标插件 receipt）按内容哈希去重压缩到 ≤ 180 KiB，
 *   确保已发行的旧版手机端与新版手机端均可正常渲染；压缩不可用时保留原值供新版手机端兜底。
 */
export async function compactIconDataUrlForRemote(
  iconDataUrl: string | undefined,
  options?: { maxDataUrlChars?: number; targetRawBytes?: number },
): Promise<string | undefined> {
  if (!iconDataUrl) return iconDataUrl;
  const maxDataUrlChars = options?.maxDataUrlChars ?? GHOST_ICON_REMOTE_MAX_DATA_URL_CHARS;
  if (iconDataUrl.length <= maxDataUrlChars) return iconDataUrl;
  const match = ICON_DATA_URL_RE.exec(iconDataUrl);
  if (!match) return iconDataUrl;
  const rawBytes = Buffer.from(match[1], 'base64');
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > GHOST_ICON_MAX_BYTES) return iconDataUrl;
  const targetRawBytes = options?.targetRawBytes ?? GHOST_ICON_PORTABLE_MAX_BYTES;
  const compacted = await compactBytesToDataUrl(rawBytes, maxDataUrlChars, targetRawBytes);
  return compacted ?? iconDataUrl;
}

/**
 * 远程插件列表（`maker:remote-resources:list`）按需压成 WebP 缩略图：
 * - ≤ 16 KiB 字符直接原样透传（零开销，不加载 sharp）
 * - > 16 KiB 字符的栅格图标按内容哈希去重压成 ≤ 12 KiB / ≤ 16 KiB data URL 的 WebP（保留透明通道）
 * - 绝不放大体积；sharp 不可用或压缩失败时回退到 `compactIconDataUrlForRemote`。
 */
export async function compactIconDataUrlForRemoteList(
  iconDataUrl: string | undefined,
  options?: { maxDataUrlChars?: number; targetRawBytes?: number },
): Promise<string | undefined> {
  if (!iconDataUrl) return iconDataUrl;
  const maxDataUrlChars = options?.maxDataUrlChars ?? REMOTE_PLUGIN_LIST_ICON_MAX_DATA_URL_CHARS;
  if (iconDataUrl.length <= maxDataUrlChars) return iconDataUrl;
  const match = ICON_DATA_URL_RE.exec(iconDataUrl);
  if (!match) return compactIconDataUrlForRemote(iconDataUrl);
  const rawBytes = Buffer.from(match[1], 'base64');
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > GHOST_ICON_MAX_BYTES) {
    return compactIconDataUrlForRemote(iconDataUrl);
  }
  const targetRawBytes = options?.targetRawBytes ?? REMOTE_PLUGIN_LIST_ICON_MAX_BYTES;
  const compacted = await compactBytesToDataUrl(rawBytes, maxDataUrlChars, targetRawBytes, true);
  if (compacted && compacted.length < iconDataUrl.length) return compacted;
  return compactIconDataUrlForRemote(iconDataUrl);
}

/** Test-only helper to clear the in-memory compacted icon cache. */
export function resetCompactedIconCacheForTest(): void {
  compactedIconCache.clear();
  inFlightCompactions.clear();
}
