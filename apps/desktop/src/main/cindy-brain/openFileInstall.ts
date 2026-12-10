import { randomUUID } from 'node:crypto';

import type { BrowserWindow } from 'electron';

import type { PendingCindyFileInstall } from '../../shared/cindyFile';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';
import { createLogger } from '../logger.js';
import type { CindyPackageOpenResolution } from '../shellOpenPath.js';

const log = createLogger('ghosts:open-file');

interface PendingCindyInstall {
  id: string;
  filePath: string | null;
  window: BrowserWindow | null;
  owner: DataOwnerPushStamp | null;
  readOwner: () => DataOwnerPushStamp | null;
}

let pendingCindyInstall: PendingCindyInstall | null = null;

function readyPendingCindyInstall(senderWebContentsId?: number) {
  const pending = pendingCindyInstall;
  if (!pending) return null;
  const target = pending.window;
  if (target && (target.isDestroyed() || target.webContents.isDestroyed())) {
    pendingCindyInstall = null;
    return null;
  }
  if (senderWebContentsId !== undefined && target?.webContents.id !== senderWebContentsId) return null;
  const owner = pending.readOwner();
  if (!owner) return null;
  if (pending.owner && (pending.owner.dataOwnerId !== owner.dataOwnerId
    || pending.owner.ownerGeneration !== owner.ownerGeneration)) {
    pendingCindyInstall = null;
    return null;
  }
  if (!owner.dataOwnerId) return null;
  pending.owner ??= owner;
  if (!target || !pending.filePath) return null;
  return { id: pending.id, filePath: pending.filePath, window: target, owner };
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

export function attachStartupCindyInstallWindow(window: BrowserWindow): void {
  if (!pendingCindyInstall || pendingCindyInstall.window) return;
  pendingCindyInstall.window = window;
  notifyPendingCindyInstall();
}

export async function queueOsCindyInstall(
  targetWindow: BrowserWindow | null,
  owner: DataOwnerPushStamp | null,
  readOwner: () => DataOwnerPushStamp | null,
  resolvePackage: () => Promise<CindyPackageOpenResolution>,
): Promise<boolean> {
  const pending: PendingCindyInstall = { id: randomUUID(), filePath: null, window: targetWindow, owner, readOwner };
  pendingCindyInstall = pending;
  notifyPendingCindyInstall();
  try {
    const resolved = await resolvePackage();
    if (pendingCindyInstall !== pending || resolved.kind !== 'package') return false;
    pending.filePath = resolved.targetPath;
    notifyPendingCindyInstall();
    return pendingCindyInstall === pending;
  } finally {
    if (pendingCindyInstall === pending && pending.filePath === null) pendingCindyInstall = null;
  }
}
