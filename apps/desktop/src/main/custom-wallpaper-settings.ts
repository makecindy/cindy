import { blobUrl } from './cindy-media/blobStore.desktop.js';
import { referencedPlaylistMedia } from './wallpaper-playlist-store.js';
import { readReferencedCompanionWallpaperUrls } from './companion-wallpaper-settings.js';
import { readPrivacyScreenImageReferences } from './window-behavior-settings-store.js';
import { app } from 'electron';
import { createCustomWallpaperStore } from './wallpaperSettingsOwnerCore.js';

export const {
  customWallpaperStore, configureAppearanceWallpaperReferences, readCustomWallpaperUrl,
  readReferencedClientWallpaperUrls,
} = createCustomWallpaperStore(
  () => app.getPath('userData'),
  (hash, ext, scope) => blobUrl(hash, ext, scope),
  () => referencedPlaylistMedia(),
  () => readReferencedCompanionWallpaperUrls(),
  () => readPrivacyScreenImageReferences(),
);
