import { app } from 'electron';
import { resolveBusinessUserDataDir } from '../attachedClientDataCore.js';
import { createProfileWallpaperLock } from '../companionWallpaperCommandsCore.js';

export const withClientWallpaperLock = createProfileWallpaperLock(() => resolveBusinessUserDataDir(app.getPath('userData')));
