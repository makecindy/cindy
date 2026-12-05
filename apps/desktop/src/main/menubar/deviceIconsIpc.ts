/**
 * The main window's push of the user's device icon choices (`MenubarDeviceIconSync`) into the
 * quota panel's devices page; see `deviceIcons.ts`.
 */

import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';

import { MENUBAR_DEVICE_ICON_PREFS_CHANNEL } from '../../shared/menubarDeviceIcons.js';
import { getActiveAppSession } from '../appSessionState.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { acceptMenubarDeviceIconPrefs } from './deviceIcons.js';

/** Only the main window's top-level page pushes; it is the one that mounts the sync. */
export function initMenubarDeviceIconPrefs(deps: {
  getWindow: () => BrowserWindow | null;
  onChange: () => void;
}): void {
  ipcMain.handle(MENUBAR_DEVICE_ICON_PREFS_CHANNEL, (event: IpcMainInvokeEvent, payload: unknown): void => {
    assertTrustedAppRendererEvent(event);
    if (event.sender !== deps.getWindow()?.webContents) {
      throwIpcError('PERMISSION_DENIED', 'Device icon preferences must come from the main window');
    }
    if (acceptMenubarDeviceIconPrefs(payload, getActiveAppSession())) deps.onChange();
  });
}
