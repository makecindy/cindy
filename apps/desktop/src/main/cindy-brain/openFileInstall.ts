import fs from 'node:fs';

import { BrowserWindow } from 'electron';

import { createLogger } from '../logger.js';

const log = createLogger('ghosts:open-file');

let pendingCindyInstall: string | null = null;

export function takePendingCindyInstall(): string | null {
  const path = pendingCindyInstall;
  pendingCindyInstall = null;
  return path;
}

export async function handleIncomingCindyFile(filePath: string, source: string): Promise<void> {
  log.info('incoming .cindy file', { filePath, source });
  try {
    if (!(await fs.promises.stat(filePath)).isFile()) return;
  } catch {
    return;
  }
  pendingCindyInstall = filePath;
  BrowserWindow.getAllWindows().forEach((window) => {
    if (window.isDestroyed()) return;
    window.webContents.send('ghosts:install-requested');
  });
}
