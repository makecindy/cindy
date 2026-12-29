import { app } from 'electron';
import { resolveBusinessUserDataDir } from './attachedClientDataCore.js';
import { isHostClientMode } from './host-client-mode.js';
import { throwIpcError } from './utils/ipcValidate.js';
import { createWallpaperPlaylistStore } from './wallpaperSettingsOwnerCore.js';

export const {
  wallpaperPlaylist, referencedPlaylistMedia,
} = createWallpaperPlaylistStore(() => resolveBusinessUserDataDir(app.getPath('userData')), {
  assertWritable: () => { if (isHostClientMode()) throwIpcError('PRECONDITION_FAILED', 'Host owns wallpaper playlist settings'); },
});
