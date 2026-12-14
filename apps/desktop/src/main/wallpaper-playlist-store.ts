import { app } from 'electron';
import { createWallpaperPlaylistStore } from './wallpaperSettingsOwnerCore.js';

export const {
  wallpaperPlaylist, referencedPlaylistMedia,
} = createWallpaperPlaylistStore(() => app.getPath('userData'));
