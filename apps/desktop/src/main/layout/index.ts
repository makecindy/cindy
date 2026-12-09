import { app, BrowserWindow, ipcMain } from 'electron';
import path from 'node:path';

import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { Layout } from '../../shared/layoutTree.js';
import { LAYOUT_FILE_NAME, LayoutStore } from './LayoutStore.js';

const log = createLogger('layout');

let storeSingleton: LayoutStore | null = null;
let ipcRegistered = false;

export function getLayoutStore(): LayoutStore {
  if (!storeSingleton) {
    storeSingleton = new LayoutStore({
      getFilePath: () => path.join(app.getPath('userData'), LAYOUT_FILE_NAME),
      onChanged: broadcastLayoutChanged,
      log,
    });
  }
  return storeSingleton;
}

export function registerLayoutIpc(): void {
  if (ipcRegistered) return;
  ipcRegistered = true;
  const store = getLayoutStore();
  store.ensurePersisted();

  ipcMain.on('layout:get', (event) => {
    event.returnValue = { layout: store.getLayout() };
  });

  ipcMain.handle('layout:set', (_event, layout: unknown) => {
    const result = store.setLayout(layout);
    if ('rejection' in result) {
      throwIpcError('INVALID_PARAMS', `invalid layout: ${result.rejection}`);
    }
    return result;
  });

  ipcMain.handle('layout:reset', (_event, token: unknown) => {
    if (token !== undefined && (typeof token !== 'string' || !/^[a-f0-9-]{36}$/i.test(token))) {
      throwIpcError('INVALID_PARAMS', 'invalid tab group reset token');
    }
    return store.reset(token as string | undefined);
  });
}

function broadcastLayoutChanged(layout: Layout, tabGroupResetToken?: string): void {
  BrowserWindow.getAllWindows().forEach((window) => {
    if (window.isDestroyed()) return;
    window.webContents.send('layout:changed', { layout, ...(tabGroupResetToken && { tabGroupResetToken }) });
  });
}
