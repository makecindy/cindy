/**
 * Desktop Electron wiring for cross-device bidirectional resumable file transfer.
 * Shares core protocol, staging, SHA-256 verification and symlink/path checks with Node Host.
 */

import { app, BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron';
import path from 'node:path';
import {
  RESUMABLE_FILE_TRANSFER_CHANNEL,
  extractFileTransferErrorCode,
  type FileConflictPolicy,
  type RemoteClipboardFileEntry,
  type ResumableFileTransferRequest,
  type ResumableTransferTarget,
} from '@cindy/device-link';
import {
  RESUMABLE_FILE_TRANSFER_IPC,
  type DesktopFileTransferPickAndSendRequest,
  type DesktopFileTransferRecord,
} from '../../shared/resumableFileTransfer.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { isTrustedTopLevelCindyRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
} from './broadcast-tap.js';
import { remoteInvoke } from './index.js';
import { mimeOf } from './mediaMime.js';
import { checkRemoteWorkingDir } from './remote-workdir-guard.js';
import {
  createResumableFileTransferHost,
  createResumableFileTransferManager,
  type ResumableTransferOwnerScope,
} from './resumableFileTransferCore.js';

const log = createLogger('device-link:resumableFileTransfer');

const SWEEP_INTERVAL_MS = 30 * 60_000;
const PROGRESS_BROADCAST_INTERVAL_MS = 150;

function captureDesktopTransferOwner(): ResumableTransferOwnerScope {
  const owner = captureDataOwnerBroadcastScope();
  const ownerKey = activeOwnerScopeKey();
  const downloadsDir = (() => {
    try {
      return app.getPath('downloads');
    } catch {
      return app.getPath('temp');
    }
  })();
  return {
    ownerKey,
    stagingRoot: ownerScopedUserDataPath('resumable-transfers'),
    receiveRoot: path.join(downloadsDir, 'Cindy'),
    current: () => isDataOwnerBroadcastScopeCurrent(owner),
  };
}

const manager = createResumableFileTransferManager({
  captureOwner: captureDesktopTransferOwner,
  invokePeer: async (peerDeviceId, request: ResumableFileTransferRequest) => {
    const res = await remoteInvoke(peerDeviceId, RESUMABLE_FILE_TRANSFER_CHANNEL, [request]);
    if (!res.ok) {
      const msg = res.error?.message || res.error?.code || 'FILE_TRANSFER_UNAVAILABLE';
      throw new Error(msg);
    }
    return res.result;
  },
  mimeOf,
});

const host = createResumableFileTransferHost({
  captureOwner: captureDesktopTransferOwner,
  validateWorkdir: async (workdir) => {
    const check = await checkRemoteWorkingDir(workdir);
    if (!check.allowed) return { ok: false, message: check.reason };
    return { ok: true, canonicalDir: workdir };
  },
  mimeOf,
  isPartPathInUse: (partPath) => manager.hasActivePartPath(partPath),
});

export function getResumableFileTransferRemoteHandler() {
  return {
    handle: (raw: unknown, controllerDeviceId: string, assertAccessCurrent: () => void) =>
      host.handle(controllerDeviceId, raw, assertAccessCurrent),
    revokePeer: (controllerDeviceId: string) => host.revokePeer(controllerDeviceId),
  };
}

export function registerClipboardTransferFiles(
  controllerDeviceId: string,
  lease: string,
  filePaths: readonly string[],
): Promise<RemoteClipboardFileEntry[]> {
  return host.registerClipboardFiles(controllerDeviceId, lease, filePaths);
}

export function revokeClipboardTransferLease(lease: string): void {
  host.revokeClipboardLease(lease);
}

export async function resetResumableFileTransferForAccountChange(): Promise<void> {
  await Promise.all([
    manager.resetForAccountChange().catch(() => {}),
    host.dispose().catch(() => {}),
  ]);
}

export const desktopResumableFileTransferManager = manager;

let ipcRegistered = false;
let sweepTimer: ReturnType<typeof setInterval> | undefined;

function recordsStructuralKey(records: readonly DesktopFileTransferRecord[]): string {
  return records
    .map((r) => `${r.id}:${r.state}:${r.errorCode ?? ''}:${r.savedPath ?? ''}`)
    .join('|');
}

function assertTrustedTransferSender(event: IpcMainInvokeEvent): void {
  if (!isTrustedTopLevelCindyRendererEvent(event)) {
    throwIpcError('PERMISSION_DENIED', 'Untrusted renderer sender');
  }
}

export function registerResumableFileTransferIpc(): () => void {
  if (ipcRegistered) return () => {};
  ipcRegistered = true;

  const subscribedContents = new Set<WebContents>();
  let pendingRecords: DesktopFileTransferRecord[] | null = null;
  let broadcastTimer: ReturnType<typeof setTimeout> | undefined;
  let lastBroadcastAt = 0;
  let lastStructuralKey = '';

  const subscribeSender = (wc: WebContents): void => {
    if (wc.isDestroyed() || subscribedContents.has(wc)) return;
    subscribedContents.add(wc);
    wc.once('destroyed', () => {
      subscribedContents.delete(wc);
    });
  };

  const flushBroadcast = (records: DesktopFileTransferRecord[]): void => {
    if (broadcastTimer) {
      clearTimeout(broadcastTimer);
      broadcastTimer = undefined;
    }
    pendingRecords = null;
    lastBroadcastAt = Date.now();
    lastStructuralKey = recordsStructuralKey(records);
    for (const wc of [...subscribedContents]) {
      if (wc.isDestroyed()) {
        subscribedContents.delete(wc);
        continue;
      }
      try {
        wc.send(RESUMABLE_FILE_TRANSFER_IPC.CHANGED, records);
      } catch {
        subscribedContents.delete(wc);
      }
    }
  };

  const scheduleBroadcast = (records: DesktopFileTransferRecord[]): void => {
    if (subscribedContents.size === 0) return;
    const structuralKey = recordsStructuralKey(records);
    const elapsed = Date.now() - lastBroadcastAt;
    if (structuralKey !== lastStructuralKey || elapsed >= PROGRESS_BROADCAST_INTERVAL_MS) {
      flushBroadcast(records);
      return;
    }
    pendingRecords = records;
    if (!broadcastTimer) {
      broadcastTimer = setTimeout(() => {
        broadcastTimer = undefined;
        if (pendingRecords) flushBroadcast(pendingRecords);
      }, PROGRESS_BROADCAST_INTERVAL_MS - elapsed);
      broadcastTimer.unref();
    }
  };

  const unsubscribe = manager.subscribe(scheduleBroadcast);

  void host.sweepExpired().catch((err) => {
    log.debug('initial resumable transfer sweep skipped', err);
  });
  sweepTimer = setInterval(() => {
    void host.sweepExpired().catch(() => {});
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref();

  const validatePeerId = (value: unknown): string => {
    if (typeof value !== 'string' || !value.trim() || value.length > 256) {
      throwIpcError('INVALID_PARAMS', 'Invalid peerDeviceId');
    }
    return value.trim();
  };

  ipcMain.handle(RESUMABLE_FILE_TRANSFER_IPC.LIST, (event, peerDeviceId?: unknown) => {
    assertTrustedTransferSender(event);
    subscribeSender(event.sender);
    const all = manager.list();
    if (typeof peerDeviceId === 'string' && peerDeviceId.trim()) {
      return all.filter((item) => item.peerDeviceId === peerDeviceId.trim());
    }
    return all;
  });

  ipcMain.handle(
    RESUMABLE_FILE_TRANSFER_IPC.PICK_AND_SEND,
    async (event, req: DesktopFileTransferPickAndSendRequest) => {
      assertTrustedTransferSender(event);
      subscribeSender(event.sender);
      if (!req || typeof req !== 'object') {
        throwIpcError('INVALID_PARAMS', 'Invalid transfer request');
      }
      const peerDeviceId = validatePeerId(req.peerDeviceId);
      // Renderer picker may only send into the peer's managed receive/clipboard directories;
      // arbitrary local paths or remote workdir targets are never accepted from renderer IPC.
      const target: ResumableTransferTarget =
        req.target?.kind === 'clipboard' ? { kind: 'clipboard' } : { kind: 'inbox' };
      const conflictPolicy: FileConflictPolicy | undefined =
        req.conflictPolicy === 'rename' ||
        req.conflictPolicy === 'overwrite' ||
        req.conflictPolicy === 'reject'
          ? req.conflictPolicy
          : undefined;
      const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
      const picked = await dialog.showOpenDialog(win ?? (undefined as never), {
        properties: ['openFile', 'multiSelections'],
      });
      if (picked.canceled || !picked.filePaths.length) return [];
      const started: DesktopFileTransferRecord[] = [];
      for (const localFilePath of picked.filePaths) {
        const promise = manager.sendFile({
          peerDeviceId,
          localFilePath,
          target,
          conflictPolicy,
        });
        promise.catch((err) => {
          log.warn('resumable file upload failed', {
            code: extractFileTransferErrorCode(err) ?? 'FILE_TRANSFER_UNAVAILABLE',
          });
        });
      }
      for (const item of manager.list()) {
        if (item.peerDeviceId === peerDeviceId) started.push(item);
      }
      return started;
    },
  );

  ipcMain.handle(RESUMABLE_FILE_TRANSFER_IPC.PAUSE, (event, id: unknown) => {
    assertTrustedTransferSender(event);
    if (typeof id !== 'string' || !id) throwIpcError('INVALID_PARAMS', 'Invalid transfer id');
    return manager.pause(id);
  });

  ipcMain.handle(RESUMABLE_FILE_TRANSFER_IPC.RESUME, (event, id: unknown) => {
    assertTrustedTransferSender(event);
    if (typeof id !== 'string' || !id) throwIpcError('INVALID_PARAMS', 'Invalid transfer id');
    return manager.resume(id);
  });

  ipcMain.handle(RESUMABLE_FILE_TRANSFER_IPC.CANCEL, (event, id: unknown) => {
    assertTrustedTransferSender(event);
    if (typeof id !== 'string' || !id) throwIpcError('INVALID_PARAMS', 'Invalid transfer id');
    return manager.cancel(id);
  });

  ipcMain.handle(RESUMABLE_FILE_TRANSFER_IPC.CLEAR_FINISHED, (event) => {
    assertTrustedTransferSender(event);
    manager.clearFinished();
  });

  return () => {
    unsubscribe();
    if (broadcastTimer) {
      clearTimeout(broadcastTimer);
      broadcastTimer = undefined;
    }
    pendingRecords = null;
    subscribedContents.clear();
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = undefined;
    }
    void host.dispose().catch(() => {});
  };
}
