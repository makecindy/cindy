const { contextBridge } = require('electron');
const { createWallpaperOcclusionBridge } = require('../../../src/preload/wallpaperOcclusion');
const { createIpcFanOut } = require('../../../src/preload/ipcFanOut');
const { WINDOW_HIDDEN_CHANGE_CHANNEL } = require('../../../src/main/windowHiddenBroadcast');

contextBridge.exposeInMainWorld('electronAPI', {
  platform: process.platform,
  onWallpaperOcclusionChange: createWallpaperOcclusionBridge(),
  onWindowHiddenChange: createIpcFanOut(WINDOW_HIDDEN_CHANGE_CHANNEL),
});
