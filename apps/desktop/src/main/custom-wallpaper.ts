import { dialog, type BrowserWindow } from 'electron';
import sharp from 'sharp';

import { readBoundedFileNoFollow } from './utils/readBoundedFile.js';
import { throwIpcError } from './utils/ipcValidate.js';
import { ingestClientWallpaper } from './cindy-media/ingest.js';
import { recycleClientWallpapers } from './cindy-media/recycler.js';
import { withClientWallpaperLock } from './cindy-media/clientWallpaperLock.js';
import {
  customWallpaperStore,
  readReferencedClientWallpaperUrls,
} from './custom-wallpaper-settings.js';
import {
  clearCompanionCustomWallpaperUrl,
  deleteCompanionWallpaperEntry,
  setCompanionCustomWallpaperUrl,
} from './companion-wallpaper-settings.js';
import type { CompanionWallpaperMap } from '../shared/companionWallpapers.js';
import { sniffMediaMime } from './cindy-media/sniffMediaMime.js';
import { createLogger } from './logger.js';
import type { PluginAppearanceSource } from '../shared/pluginAppearance.js';

const log = createLogger('custom-wallpaper');
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

/** Decode real raster bytes, apply orientation, strip metadata and retain a static 4K preview. */
export async function prepareWallpaperImage(bytes: Buffer): Promise<Buffer> {
  if (!bytes.length || bytes.length > MAX_BYTES)
    throwIpcError('INVALID_PARAMS', 'Choose a PNG, JPEG or WebP image up to 20 MB');
  try {
    const image = sharp(bytes, { limitInputPixels: 40_000_000 });
    const metadata = await image.metadata();
    if (!['png', 'jpeg', 'webp'].includes(metadata.format ?? ''))
      throw new Error('Unsupported image');
    return await image
      .rotate()
      .resize({ width: 3840, height: 3840, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 90 })
      .toBuffer();
  } catch {
    throwIpcError('INVALID_PARAMS', 'Choose a valid PNG, JPEG or WebP image up to 40 megapixels');
  }
}

/** Paths come only from this native picker, never from the renderer or remote peers. */
async function pickAndPrepareCustomWallpaper(
  parent: BrowserWindow,
): Promise<{ buffer: Buffer; mimeType: 'image/webp' | 'video/mp4' } | null> {
  const selected = await dialog.showOpenDialog(parent, {
    properties: ['openFile'],
    filters: [
      { name: 'PNG / JPEG / WebP / MP4', extensions: ['png', 'jpg', 'jpeg', 'webp', 'mp4'] },
    ],
  });
  if (selected.canceled || !selected.filePaths[0]) return null;
  let bytes: Buffer;
  try {
    const read = await readBoundedFileNoFollow(selected.filePaths[0], MAX_VIDEO_BYTES, {
      nonBlocking: true,
      // Reject known oversized images before allocating their full contents.
      // Unknown prefixes retain the outer limit (e.g. a large ftyp box);
      // full-byte sniffing and image decoding still validate them below.
      maxBytesForPrefix: (prefix) =>
        sniffMediaMime(prefix)?.startsWith('image/') ? MAX_BYTES : MAX_VIDEO_BYTES,
    });
    if (!read) throw new Error('Unreadable wallpaper');
    bytes = read;
  } catch {
    throwIpcError('INVALID_PARAMS', 'Choose a local image up to 20 MB or MP4 video up to 100 MB');
  }
  const isVideo = sniffMediaMime(bytes) === 'video/mp4';
  const buffer = isVideo ? bytes : await prepareWallpaperImage(bytes);
  return { buffer, mimeType: isVideo ? 'video/mp4' : 'image/webp' };
}

/** Paths come only from this native picker, never from the renderer or remote peers. */
export async function importCustomWallpaper(parent: BrowserWindow): Promise<boolean> {
  const prepared = await pickAndPrepareCustomWallpaper(parent);
  if (!prepared) return false;
  return withClientWallpaperLock(async () => {
    const media = await ingestClientWallpaper(prepared);
    try {
      await customWallpaperStore.writePatchAtomic({ url: media.url, fallbackUrl: undefined, pluginSource: undefined });
    } catch (error) {
      // A reported failure may follow publication: re-read durable references.
      // Unreadable references defer cleanup rather than risking the current media.
      await recycleUnusedWallpapers();
      throw error;
    }
    await recycleUnusedWallpapers();
    return true;
  });
}

export async function removeCustomWallpaper(): Promise<void> {
  return withClientWallpaperLock(async () => {
    await customWallpaperStore.resetAtomic();
    await recycleUnusedWallpapers();
  });
}

/** Reuses the exact app custom wallpaper picker, validation, media store and lock for a buddy. */
export async function importCompanionCustomWallpaper(
  parent: BrowserWindow,
  key: string,
): Promise<CompanionWallpaperMap | null> {
  const prepared = await pickAndPrepareCustomWallpaper(parent);
  if (!prepared) return null;
  return withClientWallpaperLock(async () => {
    const media = await ingestClientWallpaper(prepared);
    let next: CompanionWallpaperMap;
    try {
      next = await setCompanionCustomWallpaperUrl(key, media.url);
    } catch (error) {
      await recycleUnusedWallpapers();
      throw error;
    }
    await recycleUnusedWallpapers();
    return next;
  });
}

export async function removeCompanionCustomWallpaper(key: string): Promise<CompanionWallpaperMap> {
  return withClientWallpaperLock(async () => {
    const next = await clearCompanionCustomWallpaperUrl(key);
    await recycleUnusedWallpapers();
    return next;
  });
}

export async function deleteCompanionWallpaper(key: string): Promise<CompanionWallpaperMap> {
  return withClientWallpaperLock(async () => {
    const next = await deleteCompanionWallpaperEntry(key);
    await recycleUnusedWallpapers();
    return next;
  });
}

/** Resource bytes have already passed the plugin ownership and media guards. */
export async function savePluginWallpaper(bytes: Buffer, options: {
  fallback?: Buffer; pluginSource: PluginAppearanceSource; assertCurrent(): void;
  commit(publish: () => void): Promise<void>;
}): Promise<{ url: string; fallbackUrl?: string }> {
  return withClientWallpaperLock(async () => {
    options.assertCurrent();
    const media = await ingestClientWallpaper({ buffer: bytes, mimeType: sniffMediaMime(bytes) === 'video/mp4' ? 'video/mp4' : 'image/webp' });
    const previous = customWallpaperStore.read();
    let published = false;
    try {
      const fallback = options.fallback ? await ingestClientWallpaper({ buffer: options.fallback, mimeType: 'image/webp' }) : undefined;
      options.assertCurrent();
      // The existing media lock serializes wallpaper writers. Publish synchronously
      // inside the appearance owner's CAS, then recycle only after both files commit.
      await options.commit(() => {
        options.assertCurrent();
        published = true;
        customWallpaperStore.writePatch({ url: media.url, fallbackUrl: fallback?.url, pluginSource: options.pluginSource });
      });
      await recycleUnusedWallpapers();
      return { url: media.url, ...(fallback ? { fallbackUrl: fallback.url } : {}) };
    } catch (failure) {
      if (published) {
        try {
          customWallpaperStore.writePatch({ ...previous, fallbackUrl: previous.fallbackUrl, pluginSource: previous.pluginSource });
        } catch {
          log.warn('Plugin wallpaper rollback failed; media cleanup deferred');
          throw failure;
        }
      }
      await recycleUnusedWallpapers(); throw failure;
    }
  });
}

export async function revokePluginWallpaper(isCurrent: (source: PluginAppearanceSource) => boolean): Promise<boolean> {
  return withClientWallpaperLock(async () => {
    const source = customWallpaperStore.read().pluginSource;
    if (!source || isCurrent(source)) return false;
    await customWallpaperStore.resetAtomic();
    await recycleUnusedWallpapers();
    return true;
  });
}

async function recycleUnusedWallpapers(): Promise<void> {
  try {
    const keep = readReferencedClientWallpaperUrls();
    await recycleClientWallpapers(keep, '.webp');
    await recycleClientWallpapers(keep, '.mp4');
  } catch {
    log.warn('Unused client wallpaper cleanup deferred');
  }
}

/** Appearance changes release theme references through the same media owner. */
export async function recycleAppearanceWallpapers(): Promise<void> {
  try { await withClientWallpaperLock(recycleUnusedWallpapers); }
  catch { log.warn('Unused client wallpaper cleanup deferred'); }
}
