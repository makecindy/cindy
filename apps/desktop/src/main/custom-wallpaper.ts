import { dialog, type BrowserWindow } from 'electron';
import path from 'node:path';
import { wallpaperPlaylist } from './wallpaper-playlist-store.js';
import { nextPlaylistKey, isPlaylistBuiltin, type PlaylistAction, type WallpaperPlaylist } from '../shared/wallpaperPlaylist.js';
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
import {
  ingestPreparedWallpaperCore,
  prepareParallaxWallpaperFile,
  prepareWallpaperFileCore,
  prepareWallpaperImageCore,
  type PreparedWallpaper,
} from './customWallpaperCore.js';

export { prepareParallaxWallpaperFile, type PreparedWallpaper };
export const prepareWallpaperImage = prepareWallpaperImageCore;

const log = createLogger('custom-wallpaper');

async function pickAndPrepareCustomWallpaper(
  parent: BrowserWindow,
): Promise<PreparedWallpaper | null> {
  const paths = await pickWallpaperPaths(parent, false);
  return paths.length ? prepareWallpaperFileCore(paths[0]) : null;
}

async function pickWallpaperPaths(parent: BrowserWindow, multiple: boolean): Promise<string[]> {
  const selected = await dialog.showOpenDialog(parent, {
    properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
    filters: [
      {
        name: 'PNG / JPEG / WebP / MP4 / Parallax Scene',
        extensions: ['png', 'jpg', 'jpeg', 'webp', 'mp4', 'json'],
      },
    ],
  });
  return selected.canceled ? [] : selected.filePaths;
}

export async function importCustomWallpaper(parent: BrowserWindow): Promise<boolean> {
  const prepared = await pickAndPrepareCustomWallpaper(parent);
  if (!prepared) return false;
  return withClientWallpaperLock(async () => {
    const media = await ingestPreparedWallpaperCore(prepared, ingestClientWallpaper);
    try {
      await customWallpaperStore.writePatchAtomic({
        url: media.url,
        fallbackUrl: media.fallbackUrl,
        pluginSource: undefined,
      });
    } catch (error) {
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

export async function importCompanionCustomWallpaper(
  parent: BrowserWindow,
  key: string,
): Promise<CompanionWallpaperMap | null> {
  const prepared = await pickAndPrepareCustomWallpaper(parent);
  if (!prepared) return null;
  return withClientWallpaperLock(async () => {
    const media = await ingestPreparedWallpaperCore(prepared, ingestClientWallpaper);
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
    await recycleClientWallpapers(keep, '.json');
  } catch {
    log.warn('Unused client wallpaper cleanup deferred');
  }
}

export async function recycleAppearanceWallpapers(): Promise<void> {
  try { await withClientWallpaperLock(recycleUnusedWallpapers); }
  catch { log.warn('Unused client wallpaper cleanup deferred'); }
}

export async function changeWallpaperPlaylist(action: PlaylistAction, parent?: BrowserWindow): Promise<WallpaperPlaylist> {
  if (action.type === 'get') return wallpaperPlaylist.readStrict();
  let files: string[] = [];
  if (action.type === 'import') {
    if (!parent) throwIpcError('INVALID_PARAMS', 'Wallpaper picker requires a window');
    files = await pickWallpaperPaths(parent, true);
    if (!files.length) return wallpaperPlaylist.readStrict();
  }
  return withClientWallpaperLock(async () => {
    const additions: WallpaperPlaylist['entries'] = [];
    try {
      for (const file of files) {
        const media = await ingestPreparedWallpaperCore(
          await prepareWallpaperFileCore(file),
          ingestClientWallpaper,
        );
        additions.push({ key: media.url, name: path.basename(file) });
      }
      if (action.type === 'add') {
        if (!isPlaylistBuiltin(action.id)) throw new Error('Invalid built-in wallpaper');
        additions.push({ key: action.id, name: '' });
      }
      return await wallpaperPlaylist.updateAtomic(({ value }) => {
        switch (action.type) {
          case 'add':
          case 'import': {
            const entries = new Map(value.entries.map(entry => [entry.key, entry]));
            for (const entry of additions) entries.set(entry.key, entry);
            return { entries: [...entries.values()] };
          }
          case 'remove': {
            const entries = value.entries.filter(entry => entry.key !== action.key);
            return { entries, current: value.current === action.key ? entries[0]?.key ?? null : value.current };
          }
          case 'stop': return { current: null, trigger: 'manual' };
          case 'next': return { current: nextPlaylistKey(value) };
          case 'trigger': return { trigger: action.value, current: value.current ?? nextPlaylistKey(value) };
          case 'order': return { order: action.value };
          case 'minutes': return { minutes: action.value };
          default: throw new Error('Invalid wallpaper playlist action');
        }
      });
    } finally {
      if (files.length || action.type === 'remove') await recycleUnusedWallpapers();
    }
  });
}

export function advanceAutomaticWallpaper(trigger: 'interval' | 'startup'): Promise<WallpaperPlaylist> {
  return wallpaperPlaylist.updateAtomic(({ value }) =>
    value.trigger === trigger && value.current && value.entries.length > 1
      ? { current: nextPlaylistKey(value) } : null);
}
