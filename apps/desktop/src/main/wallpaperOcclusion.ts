import type { BrowserWindow } from 'electron';
import { WALLPAPER_OCCLUSION_CHANNEL } from '../shared/wallpaperOcclusion';
import { watchMacWindowOcclusion } from './macosDesktopBlur';

export function installWallpaperOcclusion(
  win: BrowserWindow,
  watch = watchMacWindowOcclusion,
): (projecting: boolean) => void {
  const contents = win.webContents;
  let disposed = false;
  let occluded = false;
  let projecting = false;
  let lastSent: boolean | undefined;
  const publish = () => {
    if (disposed || win.isDestroyed() || contents.isDestroyed()) return;
    const next = occluded && !projecting;
    if (next === lastSent) return;
    contents.send(WALLPAPER_OCCLUSION_CHANNEL, next);
    lastSent = next;
  };
  const stop = watch(win, (value) => {
    occluded = value;
    publish();
  });
  if (!stop) return () => {};
  const replay = () => {
    lastSent = undefined;
    publish();
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    contents.off('did-finish-load', replay);
    contents.off('destroyed', dispose);
    win.off('closed', dispose);
    stop();
  };
  contents.on('did-finish-load', replay);
  contents.once('destroyed', dispose);
  win.once('closed', dispose);
  return (active) => {
    projecting = active;
    publish();
  };
}
