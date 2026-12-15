import { withClientWallpaperLock } from './cindy-media/clientWallpaperLock.js';
import { app } from 'electron';
import { createCompanionWallpaperStore } from './wallpaperSettingsOwnerCore.js';

export const {
  companionWallpaperStore, readCompanionWallpapers, patchCompanionWallpaper, resetCompanionWallpaper,
  setCompanionCustomWallpaperUrl, clearCompanionCustomWallpaperUrl, deleteCompanionWallpaperEntry,
  readReferencedCompanionWallpaperUrls, __testing,
} = createCompanionWallpaperStore(() => app.getPath('userData'), (action, check) => withClientWallpaperLock(action, check));
