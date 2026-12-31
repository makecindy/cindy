import { ipcRenderer } from 'electron';
import { WALLPAPER_OCCLUSION_CHANNEL } from '../shared/wallpaperOcclusion';

export function createWallpaperOcclusionBridge() {
  let occluded = false;
  const listeners = new Set<(value: boolean) => void>();
  ipcRenderer.on(WALLPAPER_OCCLUSION_CHANNEL, (_event, value: unknown) => {
    if (typeof value !== 'boolean' || value === occluded) return;
    occluded = value;
    for (const listener of listeners) listener(value);
  });
  return (listener: (value: boolean) => void) => {
    listeners.add(listener);
    listener(occluded);
    return () => {
      listeners.delete(listener);
    };
  };
}
