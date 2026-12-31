import { BrowserWindow, dialog, type IpcMainInvokeEvent } from 'electron';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { createProviderShareHostProxy } from './providerShareHostProxyCore.js';

export interface ProviderShareHostProxyDesktopPorts {
  currentOwner(): HostIpcOwnerStamp | null;
  issuedLink(command: unknown, result: unknown, owner: HostIpcOwnerStamp): boolean;
}

export function createProviderShareHostProxyDesktop(ports: ProviderShareHostProxyDesktopPorts) {
  return createProviderShareHostProxy<IpcMainInvokeEvent, BrowserWindow>({
    assertTrusted(event) {
      if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Provider sharing is local only');
      assertTrustedAppRendererEvent(event);
    },
    currentOwner: () => ports.currentOwner(),
    issuedLink: (command, result, owner) => ports.issuedLink(command, result, owner),
    window: event => BrowserWindow.fromWebContents(event.sender),
    async pickFile(win, defaultPath) {
      const picked = await dialog.showSaveDialog(win, { defaultPath, filters: [{ name: 'CSV', extensions: ['csv'] }] });
      return picked.canceled || !picked.filePath ? null : picked.filePath;
    },
    now: () => Date.now(),
  });
}
