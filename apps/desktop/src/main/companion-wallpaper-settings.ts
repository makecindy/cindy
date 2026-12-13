import { wallpaperRequests } from './companionWallpaperCommandsCore.js';
import { withClientWallpaperLock } from './cindy-media/clientWallpaperLock.js';
import { app } from 'electron';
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
import { createOverrideSettingsFile } from './maker-host/override-settings-file.js';
import { throwIpcError } from './utils/ipcValidate.js';
import { readBoundedFileNoFollowSync } from './utils/readBoundedFile.js';

const log = createLogger('companion-wallpaper-settings');
const MAX_COMPANION_WALLPAPERS_BYTES = 128 * 1024;

function filePath(): string {
  return path.join(app.getPath('userData'), 'companion-wallpapers.json');
}

export const companionWallpaperStore = createOverrideSettingsFile<{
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

export function readCompanionWallpapers(): CompanionWallpaperMap {
  companionWallpaperStore.invalidateIfChanged();
  return companionWallpaperStore.read().entries;
}

export async function patchCompanionWallpaper(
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

export async function resetCompanionWallpaper(key: string): Promise<CompanionWallpaperMap> {
  return patchCompanionWallpaper(key, { wallpaperId: null });
}

export async function setCompanionCustomWallpaperUrl(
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

export async function clearCompanionCustomWallpaperUrl(key: string, assertWritable?: () => void): Promise<CompanionWallpaperMap> {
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

export async function deleteCompanionWallpaperEntry(key: string, assertWritable?: () => void): Promise<CompanionWallpaperMap> {
  assertCompanionKey(key);
  const next = await companionWallpaperStore.updateAtomic((current) => {
    const entries: CompanionWallpaperMap = { ...current.value.entries };
    if (!Object.hasOwn(entries, key)) return null;
    delete entries[key];
    return { entries };
  }, { assertWritable });
  return next.entries;
}

export function readReferencedCompanionWallpaperUrls(): string[] {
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

export const __testing = {
  filePath,
};
