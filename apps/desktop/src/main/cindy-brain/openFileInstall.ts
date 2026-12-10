import { randomUUID } from 'node:crypto';

import type { BrowserWindow } from 'electron';

import type { PendingCindyFileInstall } from '../../shared/cindyFile';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';
import { createLogger } from '../logger.js';
import type { CindyPackageOpenResolution } from '../shellOpenPath.js';

const log = createLogger('ghosts:open-file');

interface CindyInstallRequest {
  id: string;
  window: BrowserWindow | null;
  owner: DataOwnerPushStamp | null;
  readOwner: () => DataOwnerPushStamp | null;
}

type PendingCindyInstall = CindyInstallRequest & { filePath: string };
const validatingCindyInstalls = new Set<CindyInstallRequest>();
let pendingCindyInstall: PendingCindyInstall | null = null;

function refreshInstallContext(request: CindyInstallRequest): DataOwnerPushStamp | null | 'stale' {
  const target = request.window;
  if (target && (target.isDestroyed() || target.webContents.isDestroyed())) return 'stale';
  const owner = request.readOwner();
  if (!owner) return null;
  if (request.owner && (request.owner.dataOwnerId !== owner.dataOwnerId
    || request.owner.ownerGeneration !== owner.ownerGeneration)) return 'stale';
  if (!owner.dataOwnerId) return null;
  request.owner ??= owner;
  return owner;
}

function readyPendingCindyInstall(senderWebContentsId?: number) {
  const pending = pendingCindyInstall;
  if (!pending) return null;
  const owner = refreshInstallContext(pending);
  if (owner === 'stale') {
    pendingCindyInstall = null;
    return null;
  }
  const target = pending.window;
  if (!owner || !target) return null;
  if (senderWebContentsId !== undefined && target.webContents.id !== senderWebContentsId) return null;
  return { id: pending.id, filePath: pending.filePath, window: target, owner };
}

export function notifyPendingCindyInstall(): void {
  try {
    for (const request of validatingCindyInstalls) {
      if (refreshInstallContext(request) === 'stale') validatingCindyInstalls.delete(request);
    }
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
  return publishPendingCindyInstall({ id: randomUUID(), window: targetWindow, owner, readOwner }, filePath);
}

function publishPendingCindyInstall(request: CindyInstallRequest, filePath: string): boolean {
  if (refreshInstallContext(request) === 'stale') return false;
  for (const validating of validatingCindyInstalls) {
    validatingCindyInstalls.delete(validating);
    if (validating === request) break;
  }
  pendingCindyInstall = { ...request, filePath };
  notifyPendingCindyInstall();
  return true;
}

export function attachStartupCindyInstallWindow(window: BrowserWindow): void {
  if (pendingCindyInstall) pendingCindyInstall.window ??= window;
  for (const request of validatingCindyInstalls) request.window ??= window;
  notifyPendingCindyInstall();
}

export async function queueOsCindyInstall(
  targetWindow: BrowserWindow | null,
  owner: DataOwnerPushStamp | null,
  readOwner: () => DataOwnerPushStamp | null,
  resolvePackage: () => Promise<CindyPackageOpenResolution>,
): Promise<boolean> {
  const request: CindyInstallRequest = { id: randomUUID(), window: targetWindow, owner, readOwner };
  if (refreshInstallContext(request) === 'stale') return false;
  validatingCindyInstalls.add(request);
  try {
    const resolved = await resolvePackage();
    return resolved.kind === 'package' && validatingCindyInstalls.has(request)
      && publishPendingCindyInstall(request, resolved.targetPath);
  } finally {
    validatingCindyInstalls.delete(request);
  }
}
