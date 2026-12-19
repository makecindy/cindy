import { wallpaperRequests, recycleAfterCommit, bindCompanionWallpaperCommands, withProfileWallpaperLock } from './companionWallpaperCommandsCore.js';
import fs from 'node:fs';
import path from 'node:path';

import { normalizeCustomWallpaperUrl } from '../shared/appearanceSettings.js';
import {
  MAX_COMPANION_WALLPAPER_ENTRIES,
  applyCompanionWallpaperPatch,
  isValidCompanionWallpaperKey,
  normalizeCompanionWallpaperEntry,
  normalizeCompanionWallpapers,
  type CompanionWallpaperMap,
  type CompanionWallpaperPatch,
} from '../shared/companionWallpapers.js';
import { createLogger } from './logger.js';
import { createOverrideSettingsFile, type OverrideSettingsFile } from './maker-host/override-settings-file.js';
import { throwIpcError } from './utils/ipcValidate.js';
import { readBoundedFileNoFollowSync } from './utils/readBoundedFile.js';

import { EMPTY_PLAYLIST, parseWallpaperPlaylist } from '../shared/wallpaperPlaylist.js';
import { parsePluginAppearanceSource, type PluginAppearanceSource } from '../shared/pluginAppearance.js';
import manifest from '../shared/wallpaper-video-manifest.json';
import type { AppearanceSettings } from '../shared/appearanceSettings.js';
import type { WallpaperAssetPorts } from './wallpaperAssetCore.js';

type Check = () => void;
type Profile = () => string;
type Lock = <T>(action: () => Promise<T>, check?: Check) => Promise<T>;
type BlobUrl = (hash: string, ext: string, scope: 'client-wallpaper') => string;

export function createCompanionWallpaperStore(profile: Profile, withClientWallpaperLock: Lock) {
  const log = createLogger('companion-wallpaper-settings');
  const MAX_COMPANION_WALLPAPERS_BYTES = 128 * 1024;

  function filePath(): string {
    return path.join(profile(), 'companion-wallpapers.json');
  }

  const companionWallpaperStore = createOverrideSettingsFile<{
    entries: CompanionWallpaperMap;
  }>({
    filePath,
    defaults: () => ({ entries: {} }),
    normalize: (raw) => ({
      entries: normalizeCompanionWallpapers((raw as { entries?: unknown } | null)?.entries),
    }),
    log,
    label: 'companion-wallpapers',
    maxBytes: MAX_COMPANION_WALLPAPERS_BYTES,
    preserveUnreadableFile: true,
    logLoadedValue: false,
    logReadErrorDetails: false,
  });

  function assertCompanionKey(key: unknown): asserts key is string {
    if (!isValidCompanionWallpaperKey(key)) {
      throwIpcError('INVALID_PARAMS', 'Invalid buddy wallpaper key');
    }
  }

  function readCompanionWallpapers(): CompanionWallpaperMap {
    companionWallpaperStore.invalidateIfChanged();
    return companionWallpaperStore.read().entries;
  }

  async function patchCompanionWallpaper(
    key: string,
    patch: CompanionWallpaperPatch,
    assertWritable?: () => void,
  ): Promise<CompanionWallpaperMap> {
    assertCompanionKey(key);
    const check = assertWritable ?? wallpaperRequests.getStore();
    const commit = async () => {
      const next = await companionWallpaperStore.updateAtomic((current) => {
        const entries: CompanionWallpaperMap = { ...current.value.entries };
        if (!Object.hasOwn(entries, key) && Object.keys(entries).length >= MAX_COMPANION_WALLPAPER_ENTRIES) {
          throwIpcError('INVALID_PARAMS', 'Too many buddy wallpaper entries');
        }
        const updated = applyCompanionWallpaperPatch(entries[key], patch);
        if (updated) entries[key] = updated;
        else delete entries[key];
        return { entries };
      }, { assertWritable: check });
      return next.entries;
    };
    return assertWritable ? commit() : withClientWallpaperLock(commit, check);
  }

  async function resetCompanionWallpaper(key: string): Promise<CompanionWallpaperMap> {
    return patchCompanionWallpaper(key, { wallpaperId: null });
  }

  async function setCompanionCustomWallpaperUrl(
    key: string,
    url: string,
  ): Promise<CompanionWallpaperMap> {
    assertCompanionKey(key);
    const normalizedUrl = normalizeCustomWallpaperUrl(url);
    if (!normalizedUrl) {
      throwIpcError('INVALID_PARAMS', 'Invalid custom wallpaper URL');
    }
    const next = await companionWallpaperStore.updateAtomic((current) => {
      const entries: CompanionWallpaperMap = { ...current.value.entries };
      if (!Object.hasOwn(entries, key) && Object.keys(entries).length >= MAX_COMPANION_WALLPAPER_ENTRIES) {
        throwIpcError('INVALID_PARAMS', 'Too many buddy wallpaper entries');
      }
      const existing = entries[key];
      const updated = normalizeCompanionWallpaperEntry({
        ...(existing ?? {}),
        wallpaperId: 'custom',
        customWallpaperUrl: normalizedUrl,
      });
      if (updated) entries[key] = updated;
      else delete entries[key];
      return { entries };
    });
    return next.entries;
  }

  async function clearCompanionCustomWallpaperUrl(key: string, assertWritable?: () => void): Promise<CompanionWallpaperMap> {
    assertCompanionKey(key);
    const next = await companionWallpaperStore.updateAtomic((current) => {
      const entries: CompanionWallpaperMap = { ...current.value.entries };
      const existing = entries[key];
      if (!existing) return { entries };
      const { customWallpaperUrl: _removed, ...rest } = existing;
      void _removed;
      const nextEntry =
        rest.wallpaperId === 'custom'
          ? null
          : normalizeCompanionWallpaperEntry(rest);
      if (nextEntry) entries[key] = nextEntry;
      else delete entries[key];
      return { entries };
    }, { assertWritable });
    return next.entries;
  }

  async function deleteCompanionWallpaperEntry(key: string, assertWritable?: () => void): Promise<CompanionWallpaperMap> {
    assertCompanionKey(key);
    const next = await companionWallpaperStore.updateAtomic((current) => {
      const entries: CompanionWallpaperMap = { ...current.value.entries };
      if (!Object.hasOwn(entries, key)) return null;
      delete entries[key];
      return { entries };
    }, { assertWritable });
    return next.entries;
  }

  function readReferencedCompanionWallpaperUrls(): string[] {
    let exists = true;
    try {
      fs.lstatSync(filePath());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      exists = false;
    }
    if (!exists) return [];
    const bytes = readBoundedFileNoFollowSync(filePath(), MAX_COMPANION_WALLPAPERS_BYTES);
    if (!bytes) throw new Error('Cannot read buddy wallpaper references');
    const raw: unknown = JSON.parse(bytes.toString('utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Invalid buddy wallpaper references');
    }
    const entries = (raw as { entries?: unknown }).entries;
    if (entries === undefined) {
      if (Object.keys(raw).length === 0) return [];
      throw new Error('Invalid buddy wallpaper entries');
    }
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
      throw new Error('Invalid buddy wallpaper entries');
    }
    const urls: string[] = [];
    for (const entryRaw of Object.values(entries as Record<string, unknown>)) {
      if (!entryRaw || typeof entryRaw !== 'object' || Array.isArray(entryRaw)) {
        throw new Error('Invalid buddy wallpaper entry');
      }
      const url = (entryRaw as { customWallpaperUrl?: unknown }).customWallpaperUrl;
      if (url === undefined || url === '') continue;
      const normalized = normalizeCustomWallpaperUrl(url);
      if (!normalized) throw new Error('Invalid buddy wallpaper media reference');
      urls.push(normalized);
    }
    return urls;
  }

  const __testing = {
    filePath,
  };
  return {
    companionWallpaperStore, readCompanionWallpapers, patchCompanionWallpaper, resetCompanionWallpaper,
    setCompanionCustomWallpaperUrl, clearCompanionCustomWallpaperUrl, deleteCompanionWallpaperEntry,
    readReferencedCompanionWallpaperUrls, __testing,
  };
}

export function createWallpaperPlaylistStore(profile: Profile) {
  const filePath = () => path.join(profile(), 'wallpaper-playlist.json');
  const MAX_BYTES = 256 * 1024;

  function referencedPlaylistMedia(): string[] {
    try {
      fs.lstatSync(filePath());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const bytes = readBoundedFileNoFollowSync(filePath(), MAX_BYTES);
    if (!bytes) throw new Error('Unreadable wallpaper playlist');
    const raw: unknown = JSON.parse(bytes.toString('utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid playlist');
    const { entries } = parseWallpaperPlaylist({ ...EMPTY_PLAYLIST, ...raw });
    return entries.map(entry => entry.key).filter(key => key.startsWith('cindy-media:'));
  }

  const wallpaperPlaylist = createOverrideSettingsFile({
    filePath,
    defaults: EMPTY_PLAYLIST,
    normalize: parseWallpaperPlaylist,
    maxBytes: MAX_BYTES,
    label: 'wallpaper-playlist',
    log: createLogger('wallpaper-playlist'),
    logLoadedValue: false,
    logReadErrorDetails: false,
    preserveUnreadableFile: true,
  });
  return {
    wallpaperPlaylist, referencedPlaylistMedia,
  };
}

export function createCustomWallpaperStore(
  profile: Profile, blobUrl: BlobUrl, referencedPlaylistMedia: () => string[],
  readReferencedCompanionWallpaperUrls: () => string[],
  readReferencedPrivacyScreenMedia: () => string[] = () => [],
) {
  const filePath = () => path.join(profile(), 'custom-wallpaper.json');
  let appearanceWallpaperReferences: () => string[] = () => [];
  function configureAppearanceWallpaperReferences(read: () => string[]): void {
    appearanceWallpaperReferences = read;
  }

  const customWallpaperStore = createOverrideSettingsFile<{ url: string; fallbackUrl?: string; pluginSource?: PluginAppearanceSource }>({
    filePath,
    defaults: { url: '' },
    normalize: (raw) => {
      const value = raw as { url?: unknown; fallbackUrl?: unknown; pluginSource?: unknown };
      const fallbackUrl = normalizeCustomWallpaperUrl(value?.fallbackUrl);
      const pluginSource = parsePluginAppearanceSource(value?.pluginSource);
      return { url: normalizeCustomWallpaperUrl(value?.url), ...(fallbackUrl ? { fallbackUrl } : {}), ...(pluginSource ? { pluginSource } : {}) };
    },
    log: createLogger('custom-wallpaper-settings'),
    label: 'custom-wallpaper',
    maxBytes: 4096,
    preserveUnreadableFile: true,
    logLoadedValue: false,
    logReadErrorDetails: false,
  });

  function readCustomWallpaperUrl(): string {
    customWallpaperStore.invalidateIfChanged();
    return customWallpaperStore.read().url;
  }

  function readReferencedClientWallpaperUrls(): string[] {
    let customUrl = '';
    let fallbackUrl = '';
    let exists = true;
    try {
      fs.lstatSync(filePath());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      exists = false;
    }
    if (exists) {
      const bytes = readBoundedFileNoFollowSync(filePath(), 4096);
      if (!bytes) throw new Error('Cannot read client wallpaper references');
      const raw: unknown = JSON.parse(bytes.toString('utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new Error('Invalid client wallpaper references');
      const url = (raw as { url?: unknown }).url;
      customUrl = normalizeCustomWallpaperUrl(url);
      if (url !== undefined && url !== '' && !customUrl)
        throw new Error('Invalid client wallpaper reference');
      const fallback = (raw as { fallbackUrl?: unknown }).fallbackUrl;
      fallbackUrl = normalizeCustomWallpaperUrl(fallback);
      if (fallback !== undefined && fallback !== '' && !fallbackUrl) throw new Error('Invalid client wallpaper fallback');
    }
    return [
      customUrl,
      fallbackUrl,
      ...referencedPlaylistMedia(),
      ...readReferencedCompanionWallpaperUrls(),
      ...readReferencedPrivacyScreenMedia(),
      ...appearanceWallpaperReferences(),
      ...Object.values(manifest)
        .filter((item) => item.delivery === 'cdn')
        .flatMap((item) => [
          ...('sha256' in item ? [blobUrl(item.sha256, '.mp4', 'client-wallpaper')] : []),
          ...(item.image ? [blobUrl(item.image.sha256, '.webp', 'client-wallpaper')] : []),
        ]),
    ].filter(Boolean);
  }
  return {
    customWallpaperStore, configureAppearanceWallpaperReferences, readCustomWallpaperUrl,
    readReferencedClientWallpaperUrls,
  };
}

type Recycle = (check?: Check) => Promise<void>;
type CustomStore = ReturnType<typeof createCustomWallpaperStore>['customWallpaperStore'];

export function removeGlobalWallpaper(
  lock: Lock, store: CustomStore, recycle: Recycle | undefined, check?: Check,
  updateSelection?: () => Promise<void>, deliver?: Check,
) {
  return lock(async () => {
    check?.();
    await store.resetAtomic({ assertWritable: check });
    await updateSelection?.();
    if (!recycle) return;
    if (check && deliver) await recycleAfterCommit(recycle, check, deliver);
    else await recycle(check);
  }, check);
}

export function createWallpaperPublisher(
  lock: Lock,
  ingest: (input: { buffer: Buffer; mimeType: 'image/webp' | 'video/mp4'; assertStillValid?: Check }) => Promise<{ url: string }>,
  recycle?: (ext: '.webp' | '.mp4', check?: Check) => Promise<unknown>,
  deliver?: Check,
): WallpaperAssetPorts['publish'] {
  return (buffer, kind, ext, check) => lock(async () => {
    check?.();
    const media = await ingest({ buffer, mimeType: kind === 'image' ? 'image/webp' : 'video/mp4',
      ...(check ? { assertStillValid: check } : {}) });
    if (check && deliver) {
      deliver();
      if (recycle) await recycleAfterCommit(async guard => { await recycle(ext, guard); }, check, deliver);
    } else {
      check?.();
      try {
        await recycle?.(ext, check);
      } catch {
        undefined;
      }
    }
    return media.url;
  }, check);
}

export interface WallpaperAppearance {
  read(): AppearanceSettings;
  referencedWallpapers(): string[];
  updateAtomic: OverrideSettingsFile<AppearanceSettings>['updateAtomic'];
}

export function createWallpaperSettingsOwner(
  profile: string, appearance: WallpaperAppearance, blobUrl: BlobUrl,
) {
  const lock: Lock = (work, check) => withProfileWallpaperLock(profile, work, check);
  const buddy = createCompanionWallpaperStore(() => profile, lock);
  const playlist = createWallpaperPlaylistStore(() => profile);
  const custom = createCustomWallpaperStore(() => profile, blobUrl,
    playlist.referencedPlaylistMedia, buddy.readReferencedCompanionWallpaperUrls);
  custom.configureAppearanceWallpaperReferences(() => appearance.referencedWallpapers());
  const playlistActive = () => {
    playlist.wallpaperPlaylist.invalidateIfChanged();
    return !!playlist.wallpaperPlaylist.readStrict().current;
  };
  const companion = bindCompanionWallpaperCommands({
    lock,
    patch: buddy.patchCompanionWallpaper,
    drop: buddy.deleteCompanionWallpaperEntry,
    clear: buddy.clearCompanionCustomWallpaperUrl,
  });
  async function remove(check: Check, deliver: Check) {
    await removeGlobalWallpaper(lock, custom.customWallpaperStore, undefined, check, async () => {
      deliver();
      if (!playlistActive() && appearance.read().wallpaperId === 'custom') {
        try { check(); } catch { deliver(); return; }
        await appearance.updateAtomic(() => {
          check();
          return playlistActive() || appearance.read().wallpaperId !== 'custom' ? null : { wallpaperId: 'none' };
        }, { assertWritable: check });
      }
    }, deliver);
    deliver();
    return appearance.read();
  }
  return { companion, remove, references: custom.readReferencedClientWallpaperUrls };
}
