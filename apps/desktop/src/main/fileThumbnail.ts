import { nativeImage } from 'electron';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { getSensitiveMediaBlocklist, isPathAllowedAgainst } from './filePathPolicy';
import { createLogger } from './logger';

const log = createLogger('fileThumbnail');

const MIN_PX = 16;
const MAX_PX = 128;

const TIMEOUT_MS = 4000;

const WINDOWS_MARKDOWN_EXTS = new Set(['.md', '.markdown', '.mdown', '.mkd', '.mdx']);

const CACHE_LIMIT = 512;

const CACHE_BYTES_BUDGET = 24 * 1024 * 1024;

const POSITIVE_TTL_MS = 10 * 60_000;

const NEGATIVE_TTL_MS = 60_000;

const MAX_CONCURRENT = 4;

interface CacheEntry {
  dataUrl: string | null;
  at: number;
}

const cache = new Map<string, CacheEntry>();
let cacheBytes = 0;
const inFlight = new Map<string, Promise<FileThumbnailResult | null>>();

interface Waiter {
  grant: () => void;
}

let running = 0;
const waiters: Waiter[] = [];

async function acquireSlot(timeoutMs: number): Promise<boolean> {
  if (running < MAX_CONCURRENT) {
    running += 1;
    return true;
  }
  return new Promise<boolean>((resolve) => {
    const waiter: Waiter = { grant: () => undefined };
    const timer = setTimeout(() => {
      const idx = waiters.indexOf(waiter);
      if (idx >= 0) waiters.splice(idx, 1);
      resolve(false);
    }, timeoutMs);
    waiter.grant = () => {
      clearTimeout(timer);
      resolve(true);
    };
    waiters.push(waiter);
  });
}

function releaseSlot(): void {
  const next = waiters.shift();
  if (next) {
    next.grant();
    return;
  }
  running -= 1;
}

function dropEntry(key: string): boolean {
  const entry = cache.get(key);
  if (!entry) return false;
  cacheBytes -= entry.dataUrl?.length ?? 0;
  cache.delete(key);
  return true;
}

function evictOldest(): void {
  const oldest = cache.keys().next();
  if (!oldest.done) dropEntry(oldest.value);
}

function cacheGet(key: string): string | null | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  const ttl = hit.dataUrl === null ? NEGATIVE_TTL_MS : POSITIVE_TTL_MS;
  if (Date.now() - hit.at > ttl) {
    dropEntry(key);
    return undefined;
  }
  cache.delete(key);
  cache.set(key, hit);
  return hit.dataUrl;
}

function cacheSet(key: string, value: string | null): void {
  const existed = dropEntry(key);
  if (!existed && cache.size >= CACHE_LIMIT) evictOldest();
  cache.set(key, { dataUrl: value, at: Date.now() });
  cacheBytes += value?.length ?? 0;
  while (cacheBytes > CACHE_BYTES_BUDGET && cache.size > 1) evictOldest();
}

export function __clearFileThumbnailCacheForTest(): void {
  cache.clear();
  cacheBytes = 0;
  inFlight.clear();
  running = 0;
  waiters.length = 0;
}

export interface FileThumbnailParams {
  path: string;
  size: number;
  revalidate?: boolean;
}

export interface FileThumbnailResult {
  dataUrl: string | null;
  byteSize: number;
}

export async function readFileThumbnail(
  params: FileThumbnailParams,
): Promise<FileThumbnailResult | null> {
  const absPath = typeof params?.path === 'string' ? params.path : '';
  const size = Number(params?.size);
  if (!absPath || !path.isAbsolute(absPath)) return null;
  if (!Number.isFinite(size) || size < MIN_PX || size > MAX_PX) return null;
  if (!isPathAllowedAgainst(absPath, getSensitiveMediaBlocklist())) return null;

  let realPath: string;
  try {
    realPath = await fs.realpath(absPath);
  } catch {
    return null;
  }
  if (!isPathAllowedAgainst(realPath, getSensitiveMediaBlocklist())) return null;

  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(realPath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;

  const key = `${realPath}::${stat.dev}::${stat.ino}::${stat.mtimeMs}::${stat.size}::${Math.round(size)}`;
  const byteSize = stat.size;
  if (
    process.platform === 'win32' &&
    WINDOWS_MARKDOWN_EXTS.has(path.extname(realPath).toLowerCase())
  ) {
    return { dataUrl: null, byteSize };
  }
  const cached = cacheGet(key);
  if (cached !== undefined && !(params?.revalidate && cached !== null)) {
    return { dataUrl: cached, byteSize };
  }

  const pending = inFlight.get(key);
  if (pending) return pending;

  const sameTarget = async (): Promise<boolean> => {
    try {
      const after = await fs.stat(realPath);
      return (
        after.ino === stat.ino &&
        after.dev === stat.dev &&
        after.mtimeMs === stat.mtimeMs &&
        after.size === stat.size
      );
    } catch {
      return false;
    }
  };

  const task = (async (): Promise<FileThumbnailResult> => {
    const gotSlot = await acquireSlot(TIMEOUT_MS);
    if (!gotSlot) {
      inFlight.delete(key);
      log.debug('thumbnail slot wait timed out', { ext: path.extname(realPath) });
      return { dataUrl: null, byteSize };
    }
    let native: Promise<Electron.NativeImage>;
    try {
      native = nativeImage.createThumbnailFromPath(realPath, {
        width: Math.round(size),
        height: Math.round(size),
      });
    } catch (err) {
      releaseSlot();
      inFlight.delete(key);
      cacheSet(key, null);
      log.debug('thumbnail api unavailable', { error: String(err) });
      return { dataUrl: null, byteSize };
    }

    let encoded: string | null | undefined;
    const encodeOnce = (image: Electron.NativeImage | null | undefined): string | null => {
      if (encoded === undefined) encoded = !image || image.isEmpty() ? null : image.toDataURL();
      return encoded;
    };

    void native
      .then(async (image) => {
        if (!(await sameTarget())) {
          log.debug('thumbnail target changed under us', { ext: path.extname(realPath) });
          return;
        }
        cacheSet(key, encodeOnce(image));
      })
      .catch((err) => {
        cacheSet(key, null);
        log.debug('thumbnail unavailable', { ext: path.extname(realPath), error: String(err) });
      })
      .finally(() => {
        releaseSlot();
        inFlight.delete(key);
      });

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const image = await Promise.race([
        native,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('thumbnail timeout')), TIMEOUT_MS);
        }),
      ]);
      if (!(await sameTarget())) return { dataUrl: null, byteSize };
      return { dataUrl: encodeOnce(image), byteSize };
    } catch {
      return { dataUrl: null, byteSize };
    } finally {
      if (timer) clearTimeout(timer);
    }
  })();
  inFlight.set(key, task);
  return task;
}
