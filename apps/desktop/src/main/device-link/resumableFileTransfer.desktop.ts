/**
 * Desktop Electron wiring for cross-device bidirectional resumable file transfer.
 * Shares core protocol, staging, SHA-256 verification and symlink/path checks with Node Host.
 */

import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import path from 'node:path';
import {
  RESUMABLE_FILE_TRANSFER_CHANNEL,
  extractFileTransferErrorCode,
  type FileConflictPolicy,
  type RemoteClipboardFileEntry,
  type ResumableFileTransferRequest,
  type ResumableTransferSource,
  type ResumableTransferTarget,
} from '@cindy/device-link';
import {
  RESUMABLE_FILE_TRANSFER_IPC,
  type DesktopFileTransferPickAndSendRequest,
  type DesktopFileTransferReceiveRequest,
  type DesktopFileTransferRecord,
  type DesktopFileTransferSendRequest,
} from '../../shared/resumableFileTransfer.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { createLogger } from '../logger.js';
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

function captureDesktopTransferOwner(): ResumableTransferOwnerScope {
  const owner = captureDataOwnerBroadcastScope();
  const downloadsDir = (() => {
    try {
      return app.getPath('downloads');
    } catch {
      return app.getPath('temp');
    }
  })();
  return {
    stagingRoot: ownerScopedUserDataPath('resumable-transfers'),
    receiveRoot: path.join(downloadsDir, 'Cindy'),
    current: () => isDataOwnerBroadcastScopeCurrent(owner),
  };
}

const host = createResumableFileTransferHost({
  captureOwner: captureDesktopTransferOwner,
  validateWorkdir: async (workdir) => {
    const check = await checkRemoteWorkingDir(workdir);
    if (!check.allowed) return { ok: false, message: check.reason };
    return { ok: true, canonicalDir: workdir };
  },
  mimeOf,
});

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

export const desktopResumableFileTransferManager = manager;

let ipcRegistered = false;
let sweepTimer: ReturnType<typeof setInterval> | undefined;

function broadcastRecords(records: DesktopFileTransferRecord[]): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(RESUMABLE_FILE_TRANSFER_IPC.CHANGED, records);
    } catch {
      /* window closing */
    }
  }
}

export function registerResumableFileTransferIpc(): () => void {
  if (ipcRegistered) return () => {};
  ipcRegistered = true;

  const unsubscribe = manager.subscribe(broadcastRecords);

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

  ipcMain.handle(RESUMABLE_FILE_TRANSFER_IPC.LIST, (_event, peerDeviceId?: unknown) => {
    const all = manager.list();
    if (typeof peerDeviceId === 'string' && peerDeviceId.trim()) {
      return all.filter((item) => item.peerDeviceId === peerDeviceId.trim());
    }
    return all;
  });

  ipcMain.handle(
    RESUMABLE_FILE_TRANSFER_IPC.PICK_AND_SEND,
    async (event, req: DesktopFileTransferPickAndSendRequest) => {
      if (!req || typeof req !== 'object') {
        throwIpcError('INVALID_PARAMS', 'Invalid transfer request');
      }
      const peerDeviceId = validatePeerId(req.peerDeviceId);
      const target: ResumableTransferTarget = req.target ?? { kind: 'inbox' };
      const conflictPolicy: FileConflictPolicy | undefined = req.conflictPolicy;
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

  ipcMain.handle(
    RESUMABLE_FILE_TRANSFER_IPC.SEND,
    async (_event, req: DesktopFileTransferSendRequest) => {
      if (!req || typeof req !== 'object' || typeof req.localFilePath !== 'string') {
        throwIpcError('INVALID_PARAMS', 'Invalid transfer send request');
      }
      const peerDeviceId = validatePeerId(req.peerDeviceId);
      try {
        return await manager.sendFile({
          peerDeviceId,
          localFilePath: req.localFilePath,
          target: req.target ?? { kind: 'inbox' },
          conflictPolicy: req.conflictPolicy,
        });
      } catch (err) {
        const code = extractFileTransferErrorCode(err) ?? 'FILE_TRANSFER_UNAVAILABLE';
        throwIpcError('PRECONDITION_FAILED', code);
      }
    },
  );

  ipcMain.handle(
    RESUMABLE_FILE_TRANSFER_IPC.RECEIVE,
    async (_event, req: DesktopFileTransferReceiveRequest) => {
      if (!req || typeof req !== 'object' || !req.source) {
        throwIpcError('INVALID_PARAMS', 'Invalid transfer receive request');
      }
      const peerDeviceId = validatePeerId(req.peerDeviceId);
      try {
        return await manager.receiveFile({
          peerDeviceId,
          source: req.source as ResumableTransferSource,
          localDestDir: req.localDestDir,
          conflictPolicy: req.conflictPolicy,
        });
      } catch (err) {
        const code = extractFileTransferErrorCode(err) ?? 'FILE_TRANSFER_UNAVAILABLE';
        throwIpcError('PRECONDITION_FAILED', code);
      }
    },
  );

  ipcMain.handle(RESUMABLE_FILE_TRANSFER_IPC.PAUSE, (_event, id: unknown) => {
    if (typeof id !== 'string' || !id) throwIpcError('INVALID_PARAMS', 'Invalid transfer id');
    return manager.pause(id);
  });

  ipcMain.handle(RESUMABLE_FILE_TRANSFER_IPC.RESUME, (_event, id: unknown) => {
    if (typeof id !== 'string' || !id) throwIpcError('INVALID_PARAMS', 'Invalid transfer id');
    return manager.resume(id);
  });

  ipcMain.handle(RESUMABLE_FILE_TRANSFER_IPC.CANCEL, (_event, id: unknown) => {
    if (typeof id !== 'string' || !id) throwIpcError('INVALID_PARAMS', 'Invalid transfer id');
    return manager.cancel(id);
  });

  ipcMain.handle(RESUMABLE_FILE_TRANSFER_IPC.CLEAR_FINISHED, () => {
    manager.clearFinished();
  });

  return () => {
    unsubscribe();
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = undefined;
    }
    void host.dispose().catch(() => {});
  };
}
