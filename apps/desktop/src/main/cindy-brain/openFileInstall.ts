import { randomUUID } from 'node:crypto';

import type { BrowserWindow } from 'electron';

import type { PendingCindyFileInstall } from '../../shared/cindyFile';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';
import { createLogger } from '../logger.js';

const log = createLogger('ghosts:open-file');

interface PendingCindyInstall {
  id: string;
  filePath: string;
  window: BrowserWindow;
  owner: DataOwnerPushStamp | null;
  readOwner: () => DataOwnerPushStamp | null;
}

let pendingCindyInstall: PendingCindyInstall | null = null;

function readyPendingCindyInstall(senderWebContentsId?: number): (PendingCindyInstall & { owner: DataOwnerPushStamp }) | null {
  const pending = pendingCindyInstall;
  if (!pending) return null;
  if (pending.window.isDestroyed() || pending.window.webContents.isDestroyed()) {
    pendingCindyInstall = null;
    return null;
  }
  if (senderWebContentsId !== undefined && pending.window.webContents.id !== senderWebContentsId) return null;
  const owner = pending.readOwner();
  if (!owner) return null;
  if (pending.owner && (pending.owner.dataOwnerId !== owner.dataOwnerId
    || pending.owner.ownerGeneration !== owner.ownerGeneration)) {
    pendingCindyInstall = null;
    return null;
  }
  if (!owner.dataOwnerId) return null;
  pending.owner ??= owner;
  return { ...pending, owner };
}

export function notifyPendingCindyInstall(): void {
  try {
    readyPendingCindyInstall()?.window.webContents.send('ghosts:install-requested');
  } catch {
    log.warn('Pending Cindy install notification unavailable');
  }
}

export function peekPendingCindyInstall(senderWebContentsId: number): PendingCindyFileInstall | null {
  const pending = readyPendingCindyInstall(senderWebContentsId);
  if (!pending) return null;
  return { id: pending.id, filePath: pending.filePath, owner: pending.owner };
}

export function claimPendingCindyInstall(senderWebContentsId: number, id: string): string | null {
  const pending = peekPendingCindyInstall(senderWebContentsId);
  if (pending?.id !== id) return null;
  pendingCindyInstall = null;
  return pending.filePath;
}

export function queuePendingCindyInstall(
  filePath: string,
  targetWindow: BrowserWindow,
  owner: DataOwnerPushStamp | null,
  readOwner: () => DataOwnerPushStamp | null,
): boolean {
  if (targetWindow.isDestroyed() || targetWindow.webContents.isDestroyed()) return false;
  pendingCindyInstall = { id: randomUUID(), filePath, window: targetWindow, owner, readOwner };
  notifyPendingCindyInstall();
  return true;
}
