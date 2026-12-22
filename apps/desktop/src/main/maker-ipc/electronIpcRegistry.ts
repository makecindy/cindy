import { ipcMain } from 'electron';

import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';

export function createElectronIpcHandlerRegistry(): IpcHandlerRegistry {
  return {
    handle(channel, handler) {
      ipcMain.handle(channel, (event, ...args) => handler(event, ...args));
    },
  };
}
