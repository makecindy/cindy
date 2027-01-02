import path from 'node:path';
import { hdrTransferOf, readIccCicp } from '../hdrAvatarToSdr.js';
import { createLogger } from '../logger.js';
import { getSharp, type SharpModule } from '../utils/lazySharp.js';
import { scheduleUnrefDeadline } from '../utils/scheduleDeadline';

const log = createLogger('device-link:chatThumbnail');

export const THUMB_MAX_EDGE = 1024;
export const THUMB_WEBP_QUALITY = 80;
export const THUMB_INPUT_MAX_BYTES = 48 * 1024 * 1024;
export const THUMB_RENDER_TIMEOUT_MS = 5000;

const THUMBNAILABLE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const THUMBNAILABLE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

export interface ChatThumbnailRenderOptions {
  maxEdge?: number;
  quality?: number;
  mimeType?: string;
  skipHdr?: boolean;
}

export type ChatThumbnailRenderer<Input extends string | Buffer = string> = (
  input: Input,
  options?: ChatThumbnailRenderOptions,
) => Promise<Buffer | null>;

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
  if (isWebp || options.skipHdr) {
    const metadata = await image.metadata();
    if (isWebp && (metadata.pages ?? 1) > 1) return null;
    if (options.skipHdr && (
      hdrTransferOf(readIccCicp(metadata.icc)) ||
      (metadata.format === 'jpeg' && metadata.gainMap)
    )) return null;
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

export function createImagePreviewCache(
  options: ImagePreviewCacheOptions = {},
): ImagePreviewCache {
  const maxEntries = options.maxEntries ?? PREVIEW_CACHE_MAX_ENTRIES;
  const maxBytes = options.maxBytes ?? PREVIEW_CACHE_MAX_BYTES;
  const ttlMs = options.ttlMs ?? PREVIEW_CACHE_TTL_MS;
  const now = options.now ?? (() => performance.now());

  const entries = new Map<string, PreviewCacheEntry>();
  let totalBytes = 0;
  let expiryTimer: (() => void) | undefined;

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
      expiryTimer();
      expiryTimer = undefined;
    }
    if (entries.size === 0) return;
    let nextExpiry = Number.POSITIVE_INFINITY;
    for (const entry of entries.values()) {
      const expiresAt = entry.createdAt + ttlMs;
      if (expiresAt < nextExpiry) nextExpiry = expiresAt;
    }
    if (!Number.isFinite(nextExpiry)) return;
    expiryTimer = scheduleUnrefDeadline(() => {
      expiryTimer = undefined;
      pruneExpired();
      scheduleExpiry();
    }, nextExpiry, now);
  };

  return {
    get(key) {
      pruneExpired();
      const entry = entries.get(key);
      if (!entry) {
        scheduleExpiry();
        return undefined;
      }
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
        expiryTimer();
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
