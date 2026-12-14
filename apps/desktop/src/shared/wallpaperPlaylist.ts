import { WALLPAPER_IDS, normalizeCustomWallpaperUrl, type WallpaperId } from './appearanceSettings.js';

export interface WallpaperPlaylist {
  entries: { key: string; name: string }[];
  current: string | null;
  trigger: 'manual' | 'interval' | 'startup';
  order: 'sequence' | 'random';
  minutes: number;
}
export type PlaylistAction =
  | { type: 'get' | 'import' | 'next' | 'stop' }
  | { type: 'add'; id: WallpaperId }
  | { type: 'remove'; key: string }
  | { type: 'trigger'; value: WallpaperPlaylist['trigger'] }
  | { type: 'order'; value: WallpaperPlaylist['order'] }
  | { type: 'minutes'; value: number };

export const EMPTY_PLAYLIST: WallpaperPlaylist = {
  entries: [], current: null, trigger: 'manual', order: 'random', minutes: 10,
};
export function isPlaylistBuiltin(key: unknown): key is Exclude<WallpaperId, 'custom' | 'none'> {
  return key !== 'custom' && key !== 'none' && WALLPAPER_IDS.some(id => id === key);
}
export function parseWallpaperPlaylist(raw: unknown): WallpaperPlaylist {
  const state = raw as WallpaperPlaylist;
  if (!state || !Array.isArray(state.entries) || state.entries.some(entry => !entry ||
      (!normalizeCustomWallpaperUrl(entry.key) && !isPlaylistBuiltin(entry.key)) ||
      typeof entry.name !== 'string') ||
      (state.current !== null && !state.entries.some(entry => entry.key === state.current)) ||
      !['sequence', 'random'].includes(state.order) ||
      !['manual', 'interval', 'startup'].includes(state.trigger) ||
      !Number.isInteger(state.minutes) || state.minutes < 1 || state.minutes > 10080) {
    throw new Error('Invalid wallpaper playlist');
  }
  return state;
}
export function nextPlaylistKey(state: WallpaperPlaylist): string | null {
  const { entries, current } = state;
  if (entries.length < 2) return entries[0]?.key ?? null;
  const index = entries.findIndex(entry => entry.key === current);
  if (state.order === 'sequence') return entries[(index + 1) % entries.length].key;
  const candidates = entries.filter(entry => entry.key !== current);
  return candidates[Math.floor(Math.random() * candidates.length)].key;
}
