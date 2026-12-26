import { BrowserWindow } from 'electron';
import { HOST_IPC_ENTRIES, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { invalidateSharedProviderCatalogCache } from '../device-link/dispatch.desktop.js';
import { providerShareWindowRole } from '../host-window-adapters/providerShareWindowDispatchCore.js';
import { isRsbWindowWebContentsId } from '../right-sidebar-window/registry.js';
import { isPrewarmedSecondaryWindow } from '../secondaryWindowRegistry.js';
import { isTrustedAppRendererWindow, isTrustedCindyRendererWindow } from '../security/trustedAppRenderer.js';
import { deliverHostGroupChangedToWindows } from './hostOwnedGroupCore.js';
import { createProviderGroupCutover } from './providerGroupCutoverCore.js';
import { notifyProviderGroupChanged } from './store.js';

export function createProviderGroupDesktopCutover(input: {
  hostClientMode: boolean;
  currentOwner(): HostIpcOwnerStamp | null;
}) {
  const currentOwner = () => input.currentOwner();
  return createProviderGroupCutover({
    hostClientMode: input.hostClientMode,
    entries: HOST_IPC_ENTRIES,
    push: {
      currentOwner,
      deliver: (channel, payload, ownerStamp) => {
        deliverHostGroupChangedToWindows({
          channel,
          payload,
          ownerStamp,
          windows: BrowserWindow.getAllWindows(),
          acceptsWindow: win => {
            if (win.isDestroyed() || win.webContents.isDestroyed()) return false;
            return providerShareWindowRole({
              sidebar: isRsbWindowWebContentsId(win.webContents.id),
              trustedApp: isTrustedAppRendererWindow(win),
              trustedRenderer: isTrustedCindyRendererWindow(win),
              prewarmed: isPrewarmedSecondaryWindow(win),
            }) !== null;
          },
          currentOwner,
        });
      },
      groupChanged: notifyProviderGroupChanged,
      catalogChanged: invalidateSharedProviderCatalogCache,
    },
  });
}
