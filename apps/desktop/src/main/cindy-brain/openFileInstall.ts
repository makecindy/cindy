import fs from 'node:fs';

import { BrowserWindow } from 'electron';

import { createLogger } from '../logger.js';

const log = createLogger('ghosts:open-file');

interface PendingCindyInstall {
  filePath: string;
  targetWebContentsId?: number;
  isCurrent?: () => boolean;
}

let pendingCindyInstall: PendingCindyInstall | null = null;

export function takePendingCindyInstall(senderWebContentsId?: number): string | null {
  const pending = pendingCindyInstall;
  if (!pending) return null;
  if (pending.isCurrent && !pending.isCurrent()) {
    pendingCindyInstall = null;
    return null;
  }
  if (
    pending.targetWebContentsId !== undefined &&
    senderWebContentsId !== undefined &&
    pending.targetWebContentsId !== senderWebContentsId
  ) {
    return null;
  }
  pendingCindyInstall = null;
  return pending.filePath;
}

export async function handleIncomingCindyFile(
  filePath: string,
  source: string,
  options?: {
    targetWindow?: BrowserWindow | null;
    isCurrent?: () => boolean;
    requireTargetWindow?: boolean;
  },
): Promise<boolean> {
  log.info('incoming .cindy file', { filePath, source });
  try {
    if (!(await fs.promises.stat(filePath)).isFile()) return false;
  } catch {
    return false;
  }
  if (options?.isCurrent && !options.isCurrent()) return false;
  const targetWindow = options?.targetWindow;
  const hasLiveTargetWindow = Boolean(targetWindow && !targetWindow.isDestroyed());
  if (options?.requireTargetWindow && !hasLiveTargetWindow) return false;
  pendingCindyInstall = {
    filePath,
    ...(hasLiveTargetWindow && targetWindow ? { targetWebContentsId: targetWindow.webContents.id } : {}),
    ...(options?.isCurrent ? { isCurrent: options.isCurrent } : {}),
  };
  if (hasLiveTargetWindow && targetWindow) {
    targetWindow.webContents.send('ghosts:install-requested');
    return true;
  }
  BrowserWindow.getAllWindows().forEach((window) => {
    if (window.isDestroyed()) return;
    window.webContents.send('ghosts:install-requested');
  });
  return true;
}
