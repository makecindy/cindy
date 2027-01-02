import { app, BrowserWindow, ipcMain } from 'electron';
import { RECENT_WORKDIRS_CHANGED_CHANNEL } from '@cindy/device-link';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../shared/dataOwnerPush.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from './appSessionState.js';
import { tapWindowBroadcast } from './device-link/broadcast-tap.js';
import {
  configureSidebarSettingsPlatform,
  claimLegacyRendererSidebarOwner,
  loadSidebarSettingsSnapshot,
  savePinnedOrder,
  setProjectHidden,
  setMainViewHidden,
} from './sidebarSettingsStoreCore.js';
import {
  hasExclusiveSharedLegacyUserDataAccess,
  isLegacyOwnerNamespaceClaimOwnedBy,
  isLegacyOwnerNamespaceClaimedByOtherOwner,
} from './ownerNamespaceMigration.js';
import { isHostClientMode } from './host-client-mode.js';
import { resumeInputDeviceTaskSlots } from './input-devices/registry.js';
import {
  assertTrustedAppRendererEvent,
  guardTrustedAppRendererIpcOnEvent,
  isTrustedAppRendererWindow,
} from './security/trustedAppRenderer.js';
import { isAppContentWindow } from './windowFocusClassifier.js';
import { throwIpcError } from './utils/ipcValidate.js';
import type {
  SidebarPinnedOrderWriteRequest,
  SidebarProjectHiddenWriteRequest,
  SidebarMainViewHiddenWriteRequest,
} from '../shared/sidebarSettings.js';
export {
  broadcastSidebarSettingsFromFile,
  commitHostSidebarHidden,
  inspectHostSidebarSettings,
  inspectSidebarSettings,
  loadSidebarSettingsSnapshot,
  restoreLocalProjectVisibility,
  setLocalProjectHidden,
  setLocalMainViewHidden,
  __testing,
} from './sidebarSettingsStoreCore.js';

type AttachedWindowOwner = DataOwnerPushStamp & { attachment: AbortSignal };
let readWindowOwner: (() => AttachedWindowOwner | null) | undefined;

function matchesOwner(left: DataOwnerPushStamp, right: DataOwnerPushStamp): boolean {
  return left.dataOwnerId === right.dataOwnerId && left.ownerGeneration === right.ownerGeneration;
}

function projectWindowOwner(local: DataOwnerPushStamp): AttachedWindowOwner | null {
  const window = readWindowOwner?.();
  return window?.dataOwnerId && !window.attachment.aborted && window.dataOwnerId === local.dataOwnerId &&
    !isAppSessionBoundaryPending() && matchesOwner(local, getActiveDataOwnerPushStamp()) ? window : null;
}

async function writeFromWindow<T>(request: DataOwnerPushStamp, write: (request: DataOwnerPushStamp, assertWritable?: () => void) => Promise<T>): Promise<T> {
  if (!readWindowOwner || !isDataOwnerPushStamp(request)) return write(request);
  const local = getActiveDataOwnerPushStamp();
  const initial = projectWindowOwner(local);
  const assertWritable = () => {
    const window = projectWindowOwner(local);
    if (!window || window.attachment !== initial?.attachment || !matchesOwner(request, window)) {
      throwIpcError('PRECONDITION_FAILED', 'active account changed during sidebar mutation');
    }
  };
  assertWritable();
  return write({ ...request, ...local }, assertWritable);
}

configureSidebarSettingsPlatform({
  legacyRoot: () => isHostClientMode() ? null : app.getPath('userData'),
  hasExclusiveSharedLegacyUserDataAccess: () => hasExclusiveSharedLegacyUserDataAccess(),
  isLegacyOwnerNamespaceClaimOwnedBy: (owner) => isLegacyOwnerNamespaceClaimOwnedBy(owner),
  isLegacyOwnerNamespaceClaimedByOtherOwner: (owner) =>
    isLegacyOwnerNamespaceClaimedByOtherOwner(owner),
  refreshInputDeviceTaskSlots: () => resumeInputDeviceTaskSlots(),
  projectVisibilityChanged: (owner) => tapWindowBroadcast(RECENT_WORKDIRS_CHANGED_CHANNEL, {}, owner),
  broadcast: (channel, value, owner, target) => {
    const windowOwner = readWindowOwner ? projectWindowOwner(owner) : owner;
    if (!windowOwner) return;
    const { dataOwnerId, ownerGeneration } = windowOwner;
    for (const window of BrowserWindow.getAllWindows()) {
      if (!(target === 'trusted' ? isTrustedAppRendererWindow(window) : isAppContentWindow(window)))
        continue;
      window.webContents.send(channel, Array.from(value), { dataOwnerId, ownerGeneration });
    }
  },
});

function hasExclusiveRendererStorageAccess(): boolean {
  return isHostClientMode()
    ? process.env.XDT_PASSIVE_SHARED_USER_DATA !== '1'
    : hasExclusiveSharedLegacyUserDataAccess();
}

export function registerSidebarSettingsIpc(windowOwner?: () => AttachedWindowOwner | null): void {
  readWindowOwner = windowOwner;
  ipcMain.on('sidebar-settings:claim-renderer-legacy-owner-sync', (event) => {
    if (
      !guardTrustedAppRendererIpcOnEvent(
        event,
        'sidebar-settings:claim-renderer-legacy-owner-sync',
      )
    ) {
      event.returnValue = null;
      return;
    }
    event.returnValue = claimLegacyRendererSidebarOwner(
      app.getPath('userData'),
      hasExclusiveRendererStorageAccess,
    );
  });
  ipcMain.on('sidebar-settings:load-snapshot-sync', (event) => {
    if (!guardTrustedAppRendererIpcOnEvent(event, 'sidebar-settings:load-snapshot-sync')) {
      event.returnValue = null;
      return;
    }
    if (!readWindowOwner) {
      event.returnValue = loadSidebarSettingsSnapshot();
      return;
    }
    const owner = projectWindowOwner(getActiveDataOwnerPushStamp());
    event.returnValue = owner ? { ...loadSidebarSettingsSnapshot(), ownerGeneration: owner.ownerGeneration } : null;
  });
  ipcMain.handle('sidebar-settings:save-pinned-order', (event, request) => {
    assertTrustedAppRendererEvent(event);
    return writeFromWindow(request as SidebarPinnedOrderWriteRequest, savePinnedOrder);
  });
  ipcMain.handle('sidebar-settings:set-project-hidden', (event, request) => {
    assertTrustedAppRendererEvent(event);
    return writeFromWindow(request as SidebarProjectHiddenWriteRequest, (input, assertWritable) =>
      setProjectHidden(input, assertWritable && { assertWritable }));
  });
  ipcMain.handle('sidebar-settings:set-main-view-hidden', (event, request) => {
    assertTrustedAppRendererEvent(event);
    return writeFromWindow(request as SidebarMainViewHiddenWriteRequest, setMainViewHidden);
  });
}
