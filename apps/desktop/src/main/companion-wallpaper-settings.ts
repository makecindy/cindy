import { withClientWallpaperLock } from './cindy-media/clientWallpaperLock.js';
import { app } from 'electron';
import { resolveBusinessUserDataDir } from './attachedClientDataCore.js';
import { isHostClientMode } from './host-client-mode.js';
import { throwIpcError } from './utils/ipcValidate.js';
import { createCompanionWallpaperStore } from './wallpaperSettingsOwnerCore.js';

export const {
  companionWallpaperStore, readCompanionWallpapers, patchCompanionWallpaper, resetCompanionWallpaper,
  setCompanionCustomWallpaperUrl, clearCompanionCustomWallpaperUrl, deleteCompanionWallpaperEntry,
  readReferencedCompanionWallpaperUrls, __testing,
} = createCompanionWallpaperStore(() => resolveBusinessUserDataDir(app.getPath('userData')), (action, check) => withClientWallpaperLock(action, check), {
  assertWritable: () => { if (isHostClientMode()) throwIpcError('PRECONDITION_FAILED', 'Host owns companion wallpaper settings'); },
});
