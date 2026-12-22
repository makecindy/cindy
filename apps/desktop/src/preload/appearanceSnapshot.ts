import { ipcRenderer } from 'electron';
import type { AppearanceSettings } from '../shared/appearanceSettings';
import { createWallpaperAssetsBridge } from './wallpaperAssets';

export function createPluginFontReader() {
  return { loadPluginFont: (role: string): Promise<{ family: string; bytes: ArrayBuffer }> => ipcRenderer.invoke('appearance-settings:plugin-font', role) };
}

export function createAppearanceSnapshotBridge(options: { wallpaperAssets?: boolean } = {}) {
  let current = ipcRenderer.sendSync('appearance-settings:get-sync') as AppearanceSettings | null;
  ipcRenderer.on('appearance-settings:changed', (_event, next: AppearanceSettings) => {
    current = next;
  });
  return {
    ...createPluginFontReader(),
    ...(options.wallpaperAssets ? createWallpaperAssetsBridge() : {}),
    getSync: (): AppearanceSettings | null => current,
    onChanged: (callback: (settings: AppearanceSettings) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, next: AppearanceSettings) =>
        callback(next);
      ipcRenderer.on('appearance-settings:changed', listener);
      if (current) callback(current);
      return () => ipcRenderer.removeListener('appearance-settings:changed', listener);
    },
  };
}
