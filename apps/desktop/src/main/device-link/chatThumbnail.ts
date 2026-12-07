/**
 * chatThumbnail.ts — Shared static-image WebP thumbnail rendering and bounded
 * in-memory preview cache for both `mediaFetch.ts` (`device-link:media:fetch`)
 * and `filePeer.ts` (`device-link:file-peer` `open.preview`).
 *
 * Pure Node.js (zero Electron imports) so shared Host/Desktop paths remain
 * safe under `electron-import-guard`.
 */
import path from 'node:path';
import { createLogger } from '../logger.js';
import { getSharp, type SharpModule } from '../utils/lazySharp.js';

const log = createLogger('device-link:chatThumbnail');

/** 缩略图最长边:手机聊天气泡最宽 ~360pt@3x≈1080px,1024 足够清晰;点开查看器仍取原图。 */
export const THUMB_MAX_EDGE = 1024;
/** 缩略图 webp 质量。 */
export const THUMB_WEBP_QUALITY = 80;
/** 输入文件大小上限:超过不缩直接走原图路径,解码成本失控(对齐 file-browser thumbnail)。 */
export const THUMB_INPUT_MAX_BYTES = 48 * 1024 * 1024;
/** 渲染软超时:超时放弃缩图走原图路径,别让病态大图把 invoke 挂住(对齐 file-browser thumbnail)。 */
export const THUMB_RENDER_TIMEOUT_MS = 5000;

/** 可缩图的静态光栅图片 mime(gif 动图缩成静帧是语义损失,svg 本身极小,都不缩)。 */
const THUMBNAILABLE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const THUMBNAILABLE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

export interface ChatThumbnailRenderOptions {
  maxEdge?: number;
  quality?: number;
  mimeType?: string;
}

/** 缩略图渲染实现(可注入,单测可替换);null = 放弃走原图路径。 */
export type ChatThumbnailRenderer<Input extends string | Buffer = string> = (
  input: Input,
  options?: ChatThumbnailRenderOptions,
) => Promise<Buffer | null>;

/** mime(缺省时按扩展名)判断是否值得缩图。 */
export function canThumbnailImage(absPath: string, mimeType: string | undefined): boolean {
  if (mimeType) return THUMBNAILABLE_MIMES.has(mimeType);
  return THUMBNAILABLE_EXTS.has(path.extname(absPath).toLowerCase());
}

let sharpWarned = false;
function tryLoadSharp(): SharpModule | null {
  try {
    return getSharp();
  } catch (err) {
    if (!sharpWarned) {
      sharpWarned = true;
      log.warn('sharp unavailable, chat media thumbnails disabled', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return null;
  }
}

/** 渲染软超时:超时抛错由调用方回退原图路径;后台 sharp 任务跑完即弃,无副作用。 */
export async function withThumbnailRenderTimeout<T>(
  work: Promise<T>,
  ms = THUMB_RENDER_TIMEOUT_MS,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`thumbnail render timeout after ${ms}ms`)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 默认缩略图渲染:sharp 读盘 → 避开动图 WebP → EXIF 转正 → fit-inside 降采样 → webp。 */
export async function renderChatThumbnailSharp(
  input: string | Buffer,
  options: ChatThumbnailRenderOptions = {},
): Promise<Buffer | null> {
  const sharp = tryLoadSharp();
  if (!sharp) return null;
  const maxEdge = options.maxEdge ?? THUMB_MAX_EDGE;
  const quality = options.quality ?? THUMB_WEBP_QUALITY;
  const isWebp =
    options.mimeType === 'image/webp' ||
    (typeof input === 'string'
      ? path.extname(input).toLowerCase() === '.webp'
      : input.toString('latin1', 0, 4) === 'RIFF' && input.toString('latin1', 8, 12) === 'WEBP');
  const image = sharp(input);
  if (isWebp) {
    const metadata = await image.metadata();
    if ((metadata.pages ?? 1) > 1) return null;
  }
  return image
    .rotate()
    .resize({
      width: maxEdge,
      height: maxEdge,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .webp({ quality })
    .toBuffer();
}

export const PREVIEW_CACHE_MAX_ENTRIES = 32;
export const PREVIEW_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const PREVIEW_CACHE_TTL_MS = 5 * 60_000;

export interface ImagePreviewCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
  ttlMs?: number;
  now?: () => number;
}

export interface ImagePreviewCache {
  get(key: string): Buffer | undefined;
  set(key: string, bytes: Buffer): boolean;
  clear(): void;
  size(): number;
  bytes(): number;
}

interface PreviewCacheEntry {
  bytes: Buffer;
  createdAt: number;
}

/**
 * Bounded LRU + TTL cache for rendered WebP preview buffers.
 * Entries are keyed by source identity + preview dimensions/format and automatically
 * swept when TTL elapses or memory/entry caps are reached.
 */
export function createImagePreviewCache(
  options: ImagePreviewCacheOptions = {},
): ImagePreviewCache {
  const maxEntries = options.maxEntries ?? PREVIEW_CACHE_MAX_ENTRIES;
  const maxBytes = options.maxBytes ?? PREVIEW_CACHE_MAX_BYTES;
  const ttlMs = options.ttlMs ?? PREVIEW_CACHE_TTL_MS;
  const now = options.now ?? Date.now;

  const entries = new Map<string, PreviewCacheEntry>();
  let totalBytes = 0;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;

  const deleteKey = (key: string) => {
    const existing = entries.get(key);
    if (!existing) return;
    entries.delete(key);
    totalBytes = Math.max(0, totalBytes - existing.bytes.byteLength);
  };

  const pruneExpired = () => {
    if (entries.size === 0) return;
    const cutoff = now() - ttlMs;
    for (const [key, entry] of [...entries]) {
      if (entry.createdAt <= cutoff) deleteKey(key);
    }
  };

  const scheduleExpiry = () => {
    if (expiryTimer !== undefined) {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }
    if (entries.size === 0) return;
    let nextExpiry = Number.POSITIVE_INFINITY;
    for (const entry of entries.values()) {
      const expiresAt = entry.createdAt + ttlMs;
      if (expiresAt < nextExpiry) nextExpiry = expiresAt;
    }
    if (!Number.isFinite(nextExpiry)) return;
    expiryTimer = setTimeout(() => {
      expiryTimer = undefined;
      pruneExpired();
      scheduleExpiry();
    }, Math.max(0, nextExpiry - now()));
    expiryTimer.unref?.();
  };

  return {
    get(key) {
      pruneExpired();
      const entry = entries.get(key);
      if (!entry) {
        scheduleExpiry();
        return undefined;
      }
      // LRU touch: move to tail of Map iteration order without resetting TTL.
      entries.delete(key);
      entries.set(key, entry);
      scheduleExpiry();
      return entry.bytes;
    },

    set(key, bytes) {
      pruneExpired();
      if (bytes.byteLength === 0 || bytes.byteLength > maxBytes || maxEntries <= 0) {
        scheduleExpiry();
        return false;
      }
      deleteKey(key);
      while (entries.size >= maxEntries || totalBytes + bytes.byteLength > maxBytes) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        deleteKey(oldest);
      }
      if (entries.size >= maxEntries || totalBytes + bytes.byteLength > maxBytes) {
        scheduleExpiry();
        return false;
      }
      entries.set(key, { bytes, createdAt: now() });
      totalBytes += bytes.byteLength;
      scheduleExpiry();
      return true;
    },

    clear() {
      entries.clear();
      totalBytes = 0;
      if (expiryTimer !== undefined) {
        clearTimeout(expiryTimer);
        expiryTimer = undefined;
      }
    },

    size() {
      pruneExpired();
      scheduleExpiry();
      return entries.size;
    },

    bytes() {
      pruneExpired();
      scheduleExpiry();
      return totalBytes;
    },
  };
}
