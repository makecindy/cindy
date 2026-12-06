import { randomUUID } from 'node:crypto';
import { ipcMain } from 'electron';
import { ORCA_WORKER_PERMISSION_PREFERENCE, ORCA_WORKER_PREFS_WINDOW_UNAVAILABLE } from '@cindy/device-link';

import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getDeepLinkMainWindow } from '../deepLink.js';
import { getDeviceLinkInvokeContext, isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { getWorkerPermissionOverrideMirror, getWorkerRolesMirror, setWorkerCreationPrefsCache } from '../maker-host/newMakerDefaultsCache.js';
import {
  assertTrustedAppRendererEvent,
  guardTrustedAppRendererIpcOnEvent,
  isTrustedAppRendererWindow,
} from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { MAKER_PUSH, MAKER_SEND } from './channels.js';
import { createWorkerCreationPrefsSyncHandler } from './workerCreationPrefsSyncHandler.js';
import {
  createDesktopWorkerPermissionPreferenceHandler,
  WORKER_PREFS_RENDERER_TIMEOUT_MS,
  type WorkerPermissionResetResult,
} from './workerPermissionPreference.js';
import { createWorkerRolesHandlers, ORCA_WORKER_ROLES_APPLY, ORCA_WORKER_ROLES_GET } from './workerRolesSync.js';

export function registerWorkerCreationPrefsIpc(): void {
  // The main window's App subscribes to preference writes before it sends its mirror.
  let workerPrefsFrame: Electron.WebFrameMain | null = null;
  const sendWorkerPrefsMutation = (channel: string, payload: unknown): boolean => {
    const primary = getDeepLinkMainWindow();
    if (!workerPrefsFrame || !primary || !isTrustedAppRendererWindow(primary) || primary.webContents.isCrashed() ||
      primary.webContents.isLoadingMainFrame() || primary.webContents.mainFrame !== workerPrefsFrame) return false;
    try {
      workerPrefsFrame.send(channel, payload);
      return true;
    } catch {
      return false;
    }
  };

  let pendingWorkerPermissionReset: { id: string; finish: (result: WorkerPermissionResetResult) => void } | undefined;
  const workerPermissionPreference = createDesktopWorkerPermissionPreferenceHandler<Electron.IpcMainInvokeEvent>({
    assertCaller: event => {
      const caller = getDeviceLinkInvokeContext();
      if (caller) {
        if (!caller.assertWorkerPreferenceAccess)
          throwIpcError('PERMISSION_DENIED', 'Same-account controller required');
        caller.assertWorkerPreferenceAccess();
      } else assertTrustedAppRendererEvent(event);
    },
    getActiveOwner: getActiveDataOwnerPushStamp,
    isBoundaryPending: isAppSessionBoundaryPending,
    readOverride: getWorkerPermissionOverrideMirror,
    resetOverride: (ownerStamp, confirmedFullAccess) => {
      if (pendingWorkerPermissionReset) return Promise.resolve('unconfirmed');
      return new Promise(resolve => {
        const id = randomUUID();
        const clearPending = () => {
          clearTimeout(timeout);
          pendingWorkerPermissionReset = undefined;
        };
        const finish = (result: WorkerPermissionResetResult) => {
          clearPending();
          resolve(result);
        };
        const expiresAt = Date.now() + WORKER_PREFS_RENDERER_TIMEOUT_MS;
        const timeout = setTimeout(() => finish('timed-out'), WORKER_PREFS_RENDERER_TIMEOUT_MS);
        pendingWorkerPermissionReset = { id, finish };
        if (!sendWorkerPrefsMutation(MAKER_PUSH.WORKER_CREATION_PREFS_APPLY, {
          workerPermissionMode: null, ownerStamp, resetRequest: { id, confirmedFullAccess, expiresAt },
        })) {
          clearPending();
          throwIpcError('PRECONDITION_FAILED', ORCA_WORKER_PREFS_WINDOW_UNAVAILABLE);
        }
      });
    },
  });

  // Worker 创建偏好的真源是 renderer localStorage。main 缓存供本机和远端读取。
  ipcMain.on(
    MAKER_SEND.SYNC_WORKER_CREATION_PREFS,
    createWorkerCreationPrefsSyncHandler<Electron.IpcMainEvent>({
      isTrustedSender: (event) =>
        guardTrustedAppRendererIpcOnEvent(event, MAKER_SEND.SYNC_WORKER_CREATION_PREFS),
      setWorkerPermissionMode: workerPermissionMode => setWorkerCreationPrefsCache({ workerPermissionMode }),
      getActiveOwner: getActiveDataOwnerPushStamp,
      isBoundaryPending: isAppSessionBoundaryPending,
      setSelection: (selection, ownerStamp, roles) => setWorkerCreationPrefsCache({ selection, roles, ownerStamp }),
      onMirrored: (event, mode, resetRequestId) => {
        if (event.sender === getDeepLinkMainWindow()?.webContents) {
          workerPrefsFrame = event.senderFrame;
          const pending = pendingWorkerPermissionReset;
          if (pending && pending.id === resetRequestId) pending.finish(mode === null ? 'applied' : 'unconfirmed');
        }
        workerPermissionPreference.mirrorUpdated();
      },
    }),
  );
  ipcMain.handle(ORCA_WORKER_PERMISSION_PREFERENCE, workerPermissionPreference.handle);

  const workerRoles = createWorkerRolesHandlers<Electron.IpcMainInvokeEvent>({
    isDeviceLinkInvoke,
    assertTrustedSender: assertTrustedAppRendererEvent,
    getActiveOwner: getActiveDataOwnerPushStamp,
    isBoundaryPending: isAppSessionBoundaryPending,
    getRoles: getWorkerRolesMirror,
    forwardMutation: (mutation, ownerStamp) =>
      sendWorkerPrefsMutation(MAKER_PUSH.WORKER_ROLES_APPLY_REQUEST, { mutation, ownerStamp }),
  });
  ipcMain.handle(ORCA_WORKER_ROLES_GET, (event) => workerRoles.get(event));
  ipcMain.handle(ORCA_WORKER_ROLES_APPLY, (event, mutation: unknown) => workerRoles.apply(event, mutation));
}
