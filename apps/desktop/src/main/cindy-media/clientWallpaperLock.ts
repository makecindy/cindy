import { app } from 'electron';
import { createProfileWallpaperLock } from '../companionWallpaperCommandsCore.js';

export const withClientWallpaperLock = createProfileWallpaperLock(() => app.getPath('userData'));
