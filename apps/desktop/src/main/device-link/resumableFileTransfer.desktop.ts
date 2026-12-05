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
import {
  activeOwnerScopeKey,
  onAppSessionInvalidated,
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { isTrustedTopLevelCindyRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
} from './broadcast-tap.js';
import { getRemoteLinkCloseEpoch, getSelfDeviceId, remoteInvoke } from './index.js';
import { mimeOf } from './mediaMime.js';
import {
  createResumableFileTransferHost,
  createResumableFileTransferManager,
  type ResumableTransferOwnerScope,
} from './resumableFileTransferCore.js';
import { createLocalAuthorizedTransferWorkdirValidator } from './resumableFileTransferRoots.js';

const log = createLogger('device-link:resumableFileTransfer');

const SWEEP_INTERVAL_MS = 30 * 60_000;
const PROGRESS_BROADCAST_INTERVAL_MS = 150;

export type FileTransferIpcSenderScope =
  | { kind: 'main' }
  | { kind: 'viewer'; deviceId: string }
  | { kind: 'denied' };

export interface RegisterResumableFileTransferIpcOptions {
  /** Authorizes calling WebContents and binds remote viewer windows to their single target deviceId. */
  resolveSenderScope: (sender: WebContents) => FileTransferIpcSenderScope;
  /** Test seam overrides (production always uses Electron's ipcMain/dialog and module singletons). */
  isTrustedEvent?: (event: IpcMainInvokeEvent) => boolean;
  showOpenDialog?: (
    sender: WebContents,
  ) => Promise<{ canceled: boolean; filePaths: string[] }>;
  ipc?: Pick<typeof ipcMain, 'handle' | 'removeHandler'>;
  transferManager?: typeof manager;
  transferHost?: typeof host;
  progressThrottleMs?: number;
}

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
  getCloseEpoch: (peerDeviceId) => getRemoteLinkCloseEpoch(peerDeviceId),
  invokePeer: async (
    peerDeviceId,
    request: ResumableFileTransferRequest,
    options?: { preSend?: () => void },
  ) => {
    const res = await remoteInvoke(peerDeviceId, RESUMABLE_FILE_TRANSFER_CHANNEL, [request], {
      preSend: options?.preSend,
    });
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
  validateWorkdir: createLocalAuthorizedTransferWorkdirValidator({
    getSelfDeviceId: () => getSelfDeviceId(),
  }),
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

export function registerResumableFileTransferIpc(
  options: RegisterResumableFileTransferIpcOptions,
): () => void {
  const isDefaultWiring = !options.ipc;
  if (isDefaultWiring) {
    if (ipcRegistered) return () => {};
    ipcRegistered = true;
  }

  const ipc = options.ipc ?? ipcMain;
  const activeManager = options.transferManager ?? manager;
  const activeHost = options.transferHost ?? host;
  const isTrustedEvent = options.isTrustedEvent ?? isTrustedTopLevelCindyRendererEvent;
  const throttleMs = options.progressThrottleMs ?? PROGRESS_BROADCAST_INTERVAL_MS;
  const pickFiles =
    options.showOpenDialog ??
    (async (sender: WebContents) => {
      const win = BrowserWindow.fromWebContents(sender) ?? undefined;
      return dialog.showOpenDialog(win ?? (undefined as never), {
        properties: ['openFile', 'multiSelections'],
      });
    });

  // Track subscribed live WebContents alongside their device scope (`null` = main window).
  const subscribedContents = new Map<WebContents, string | null>();
  let pendingRecords: DesktopFileTransferRecord[] | null = null;
  let broadcastTimer: ReturnType<typeof setTimeout> | undefined;
  let lastBroadcastAt = 0;
  let lastStructuralKey = '';

  const subscribeSender = (wc: WebContents, deviceScope: string | null): void => {
    if (wc.isDestroyed()) return;
    const existed = subscribedContents.has(wc);
    subscribedContents.set(wc, deviceScope);
    if (!existed) {
      wc.once('destroyed', () => {
        subscribedContents.delete(wc);
      });
    }
  };

  const flushBroadcast = (records: DesktopFileTransferRecord[]): void => {
    if (broadcastTimer) {
      clearTimeout(broadcastTimer);
      broadcastTimer = undefined;
    }
    pendingRecords = null;
    lastBroadcastAt = Date.now();
    lastStructuralKey = recordsStructuralKey(records);
    for (const [wc, deviceScope] of [...subscribedContents]) {
      if (wc.isDestroyed()) {
        subscribedContents.delete(wc);
        continue;
      }
      const currentScope = options.resolveSenderScope(wc);
      if (currentScope.kind === 'denied') {
        subscribedContents.delete(wc);
        continue;
      }
      const effectiveDevice =
        currentScope.kind === 'viewer' ? currentScope.deviceId : deviceScope;
      const scopedRecords = effectiveDevice
        ? records.filter((item) => item.peerDeviceId === effectiveDevice)
        : records;
      try {
        wc.send(RESUMABLE_FILE_TRANSFER_IPC.CHANGED, scopedRecords);
      } catch {
        subscribedContents.delete(wc);
      }
    }
  };

  const scheduleBroadcast = (records: DesktopFileTransferRecord[]): void => {
    if (subscribedContents.size === 0) return;
    const structuralKey = recordsStructuralKey(records);
    const elapsed = Date.now() - lastBroadcastAt;
    if (structuralKey !== lastStructuralKey || elapsed >= throttleMs) {
      flushBroadcast(records);
      return;
    }
    pendingRecords = records;
    if (!broadcastTimer) {
      broadcastTimer = setTimeout(() => {
        broadcastTimer = undefined;
        if (pendingRecords) flushBroadcast(pendingRecords);
      }, throttleMs - elapsed);
      broadcastTimer.unref?.();
    }
  };

  const unsubscribe = activeManager.subscribe(scheduleBroadcast);

  let localSweepTimer: ReturnType<typeof setInterval> | undefined;
  let unsubscribeSessionInvalidated: (() => void) | undefined;
  if (isDefaultWiring) {
    unsubscribeSessionInvalidated = onAppSessionInvalidated(() => {
      void resetResumableFileTransferForAccountChange();
    });
    void activeHost.sweepExpired().catch((err) => {
      log.debug('initial resumable transfer sweep skipped', err);
    });
    sweepTimer = setInterval(() => {
      void activeHost.sweepExpired().catch(() => {});
    }, SWEEP_INTERVAL_MS);
    sweepTimer.unref();
    localSweepTimer = sweepTimer;
  }

  const validatePeerId = (value: unknown): string => {
    if (typeof value !== 'string' || !value.trim() || value.length > 256) {
      throwIpcError('INVALID_PARAMS', 'Invalid peerDeviceId');
    }
    return value.trim();
  };

  const authorizeEvent = (event: IpcMainInvokeEvent): Exclude<FileTransferIpcSenderScope, { kind: 'denied' }> => {
    if (!isTrustedEvent(event)) {
      throwIpcError('PERMISSION_DENIED', 'Untrusted renderer sender');
    }
    const scope = options.resolveSenderScope(event.sender);
    if (scope.kind === 'denied') {
      throwIpcError('PERMISSION_DENIED', 'Unauthorized file transfer window');
    }
    return scope;
  };

  const assertTransferOwnership = (
    scope: Exclude<FileTransferIpcSenderScope, { kind: 'denied' }>,
    id: string,
  ): void => {
    if (scope.kind !== 'viewer') return;
    const rec = activeManager.get(id);
    if (!rec || rec.peerDeviceId !== scope.deviceId) {
      throwIpcError('PERMISSION_DENIED', 'Transfer does not belong to this viewer device');
    }
  };

  ipc.handle(RESUMABLE_FILE_TRANSFER_IPC.LIST, (event, peerDeviceId?: unknown) => {
    const scope = authorizeEvent(event);
    const requestedPeer =
      typeof peerDeviceId === 'string' && peerDeviceId.trim() ? peerDeviceId.trim() : null;
    if (scope.kind === 'viewer') {
      if (requestedPeer && requestedPeer !== scope.deviceId) {
        throwIpcError('PERMISSION_DENIED', 'Viewer window cannot inspect another device');
      }
      subscribeSender(event.sender, scope.deviceId);
      return activeManager.list().filter((item) => item.peerDeviceId === scope.deviceId);
    }
    subscribeSender(event.sender, null);
    const all = activeManager.list();
    return requestedPeer ? all.filter((item) => item.peerDeviceId === requestedPeer) : all;
  });

  ipc.handle(
    RESUMABLE_FILE_TRANSFER_IPC.PICK_AND_SEND,
    async (event, req: DesktopFileTransferPickAndSendRequest) => {
      const scope = authorizeEvent(event);
      if (!req || typeof req !== 'object') {
        throwIpcError('INVALID_PARAMS', 'Invalid transfer request');
      }
      const peerDeviceId = validatePeerId(req.peerDeviceId);
      if (scope.kind === 'viewer' && peerDeviceId !== scope.deviceId) {
        throwIpcError('PERMISSION_DENIED', 'Viewer window cannot send to another device');
      }
      subscribeSender(event.sender, scope.kind === 'viewer' ? scope.deviceId : null);
      // Renderer picker may only send into the peer's managed receive/clipboard directories;
      // source files come strictly from Main's native OS open-file dialog.
      const target: ResumableTransferTarget =
        req.target?.kind === 'clipboard' ? { kind: 'clipboard' } : { kind: 'inbox' };
      const conflictPolicy: FileConflictPolicy | undefined =
        req.conflictPolicy === 'rename' ||
        req.conflictPolicy === 'overwrite' ||
        req.conflictPolicy === 'reject'
          ? req.conflictPolicy
          : undefined;
      const picked = await pickFiles(event.sender);
      if (picked.canceled || !picked.filePaths.length) return [];

      // Re-verify sender authorization after async native dialog returns.
      const postPickScope = authorizeEvent(event);
      if (postPickScope.kind === 'viewer' && peerDeviceId !== postPickScope.deviceId) {
        throwIpcError('PERMISSION_DENIED', 'Viewer target changed during file picker');
      }

      const started: DesktopFileTransferRecord[] = [];
      for (const localFilePath of picked.filePaths) {
        const promise = activeManager.sendFile({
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
      for (const item of activeManager.list()) {
        if (item.peerDeviceId === peerDeviceId) started.push(item);
      }
      return started;
    },
  );

  ipc.handle(RESUMABLE_FILE_TRANSFER_IPC.PAUSE, (event, id: unknown) => {
    const scope = authorizeEvent(event);
    if (typeof id !== 'string' || !id) throwIpcError('INVALID_PARAMS', 'Invalid transfer id');
    assertTransferOwnership(scope, id);
    return activeManager.pause(id);
  });

  ipc.handle(RESUMABLE_FILE_TRANSFER_IPC.RESUME, (event, id: unknown) => {
    const scope = authorizeEvent(event);
    if (typeof id !== 'string' || !id) throwIpcError('INVALID_PARAMS', 'Invalid transfer id');
    assertTransferOwnership(scope, id);
    return activeManager.resume(id);
  });

  ipc.handle(RESUMABLE_FILE_TRANSFER_IPC.CANCEL, (event, id: unknown) => {
    const scope = authorizeEvent(event);
    if (typeof id !== 'string' || !id) throwIpcError('INVALID_PARAMS', 'Invalid transfer id');
    assertTransferOwnership(scope, id);
    return activeManager.cancel(id);
  });

  ipc.handle(RESUMABLE_FILE_TRANSFER_IPC.CLEAR_FINISHED, (event) => {
    const scope = authorizeEvent(event);
    activeManager.clearFinished(scope.kind === 'viewer' ? scope.deviceId : undefined);
  });

  return () => {
    unsubscribe();
    unsubscribeSessionInvalidated?.();
    unsubscribeSessionInvalidated = undefined;
    if (broadcastTimer) {
      clearTimeout(broadcastTimer);
      broadcastTimer = undefined;
    }
    pendingRecords = null;
    subscribedContents.clear();
    if (localSweepTimer) {
      clearInterval(localSweepTimer);
      if (sweepTimer === localSweepTimer) sweepTimer = undefined;
    }
    if (isDefaultWiring) {
      ipcRegistered = false;
      void activeHost.dispose().catch(() => {});
    }
    for (const ch of [
      RESUMABLE_FILE_TRANSFER_IPC.LIST,
      RESUMABLE_FILE_TRANSFER_IPC.PICK_AND_SEND,
      RESUMABLE_FILE_TRANSFER_IPC.PAUSE,
      RESUMABLE_FILE_TRANSFER_IPC.RESUME,
      RESUMABLE_FILE_TRANSFER_IPC.CANCEL,
      RESUMABLE_FILE_TRANSFER_IPC.CLEAR_FINISHED,
    ]) {
      try {
        ipc.removeHandler(ch);
      } catch {
        /* already removed */
      }
    }
  };
}
