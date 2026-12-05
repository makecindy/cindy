import { app } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { readBoundedFileNoFollowSync } from './utils/readBoundedFile.js';
import { EMPTY_PLAYLIST, parseWallpaperPlaylist } from '../shared/wallpaperPlaylist.js';
import { createOverrideSettingsFile } from './maker-host/override-settings-file.js';
import { createLogger } from './logger.js';

const filePath = () => path.join(app.getPath('userData'), 'wallpaper-playlist.json');
const MAX_BYTES = 256 * 1024;

export function referencedPlaylistMedia(): string[] {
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

export const wallpaperPlaylist = createOverrideSettingsFile({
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
