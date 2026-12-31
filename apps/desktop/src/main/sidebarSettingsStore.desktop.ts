import { app, BrowserWindow, ipcMain } from 'electron';
import { notifyProjectPinsChanged } from './projectOrderStore.js';
import { RECENT_WORKDIRS_CHANGED_CHANNEL } from '@cindy/device-link';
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
import { resumeInputDeviceTaskSlots } from './input-devices/registry.js';
import {
  assertTrustedAppRendererEvent,
  guardTrustedAppRendererIpcOnEvent,
  isTrustedAppRendererWindow,
} from './security/trustedAppRenderer.js';
import { isAppContentWindow } from './windowFocusClassifier.js';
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

configureSidebarSettingsPlatform({
  legacyRoot: () => app.getPath('userData'),
  hasExclusiveSharedLegacyUserDataAccess: () => hasExclusiveSharedLegacyUserDataAccess(),
  isLegacyOwnerNamespaceClaimOwnedBy: (owner) => isLegacyOwnerNamespaceClaimOwnedBy(owner),
  isLegacyOwnerNamespaceClaimedByOtherOwner: (owner) =>
    isLegacyOwnerNamespaceClaimedByOtherOwner(owner),
  refreshInputDeviceTaskSlots: () => resumeInputDeviceTaskSlots(),
  projectVisibilityChanged: (owner) => tapWindowBroadcast(RECENT_WORKDIRS_CHANGED_CHANNEL, {}, owner),
  broadcast: (channel, value, owner, target) => {
    if (channel === 'sidebar-settings:pinned-order-changed') notifyProjectPinsChanged(owner);
    for (const window of BrowserWindow.getAllWindows()) {
      if (!(target === 'trusted' ? isTrustedAppRendererWindow(window) : isAppContentWindow(window)))
        continue;
      window.webContents.send(channel, Array.from(value), owner);
    }
  },
});

export function registerSidebarSettingsIpc(): void {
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
    event.returnValue = claimLegacyRendererSidebarOwner();
  });
  ipcMain.on('sidebar-settings:load-snapshot-sync', (event) => {
    if (!guardTrustedAppRendererIpcOnEvent(event, 'sidebar-settings:load-snapshot-sync')) {
      event.returnValue = null;
      return;
    }
    event.returnValue = loadSidebarSettingsSnapshot();
  });
  ipcMain.handle('sidebar-settings:save-pinned-order', (event, request) => {
    assertTrustedAppRendererEvent(event);
    return savePinnedOrder(request as SidebarPinnedOrderWriteRequest);
  });
  ipcMain.handle('sidebar-settings:set-project-hidden', (event, request) => {
    assertTrustedAppRendererEvent(event);
    return setProjectHidden(request as SidebarProjectHiddenWriteRequest);
  });
  ipcMain.handle('sidebar-settings:set-main-view-hidden', (event, request) => {
    assertTrustedAppRendererEvent(event);
    return setMainViewHidden(request as SidebarMainViewHiddenWriteRequest);
  });
}
