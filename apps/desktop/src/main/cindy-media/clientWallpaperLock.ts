import { app } from 'electron';
import { withProfileWallpaperLock } from '../companionWallpaperCommandsCore.js';

export function withClientWallpaperLock<T>(action: () => Promise<T>, assertWritable?: () => void): Promise<T> {
  return withProfileWallpaperLock(app.getPath('userData'), action, assertWritable);
}
