import { blobUrl } from './cindy-media/blobStore.desktop.js';
import { referencedPlaylistMedia } from './wallpaper-playlist-store.js';
import { readReferencedCompanionWallpaperUrls } from './companion-wallpaper-settings.js';
import { readPrivacyScreenImageReferences } from './window-behavior-settings-store.js';
import { app } from 'electron';
import { resolveBusinessUserDataDir } from './attachedClientDataCore.js';
import { isHostClientMode } from './host-client-mode.js';
import { throwIpcError } from './utils/ipcValidate.js';
import { createCustomWallpaperStore } from './wallpaperSettingsOwnerCore.js';

export const {
  customWallpaperStore, configureAppearanceWallpaperReferences, readCustomWallpaperUrl,
  readReferencedClientWallpaperUrls,
} = createCustomWallpaperStore(
  () => resolveBusinessUserDataDir(app.getPath('userData')),
  (hash, ext, scope) => blobUrl(hash, ext, scope),
  () => referencedPlaylistMedia(),
  () => readReferencedCompanionWallpaperUrls(),
  () => readPrivacyScreenImageReferences(),
  { assertWritable: () => { if (isHostClientMode()) throwIpcError('PRECONDITION_FAILED', 'Host owns custom wallpaper settings'); } },
);
