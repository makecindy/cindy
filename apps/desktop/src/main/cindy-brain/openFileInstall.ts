import fs from 'node:fs';

import type { BrowserWindow } from 'electron';

import { createLogger } from '../logger.js';

const log = createLogger('ghosts:open-file');

interface PendingCindyInstall {
  filePath: string;
  targetWebContentsId: number;
  isCurrent: () => boolean;
}

let pendingCindyInstall: PendingCindyInstall | null = null;

export function takePendingCindyInstall(senderWebContentsId: number): string | null {
  const pending = pendingCindyInstall;
  if (!pending) return null;
  if (!pending.isCurrent()) {
    pendingCindyInstall = null;
    return null;
  }
  if (pending.targetWebContentsId !== senderWebContentsId) return null;
  pendingCindyInstall = null;
  return pending.filePath;
}

export async function handleIncomingCindyFile(
  filePath: string,
  source: string,
  options: {
    targetWindow: BrowserWindow;
    isCurrent: () => boolean;
  },
): Promise<boolean> {
  log.info('incoming .cindy file', { filePath, source });
  try {
    if (!(await fs.promises.stat(filePath)).isFile()) return false;
  } catch {
    return false;
  }
  const { targetWindow, isCurrent } = options;
  if (!isCurrent() || targetWindow.isDestroyed() || targetWindow.webContents.isDestroyed()) return false;
  pendingCindyInstall = {
    filePath,
    targetWebContentsId: targetWindow.webContents.id,
    isCurrent,
  };
  targetWindow.webContents.send('ghosts:install-requested');
  return true;
}
