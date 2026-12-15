import { ipcMain, nativeImage, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';

import { isDeviceCustomImage, type DeviceCustomImage } from '../../shared/deviceIconPresets.js';
import { MENUBAR_DEVICE_ICON_PREFS_CHANNEL } from '../../shared/menubarDeviceIcons.js';
import { getActiveAppSession } from '../appSessionState.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { acceptMenubarDeviceIconPrefs } from './deviceIcons.js';

export function initMenubarDeviceIconPrefs(deps: {
  getWindow: () => BrowserWindow | null;
  onChange: () => void;
}): void {
  ipcMain.handle(MENUBAR_DEVICE_ICON_PREFS_CHANNEL, (event: IpcMainInvokeEvent, payload: unknown): void => {
    assertTrustedAppRendererEvent(event);
    if (event.sender !== deps.getWindow()?.webContents) {
      throwIpcError('PERMISSION_DENIED', 'Device icon preferences must come from the main window');
    }
    if (acceptMenubarDeviceIconPrefs(payload, getActiveAppSession(), reencodeDeviceImage)) deps.onChange();
  });
}

const DEVICE_IMAGE_SIZE = 48;

export function reencodeDeviceImage(image: DeviceCustomImage): DeviceCustomImage | null {
  const decoded = nativeImage.createFromDataURL(image);
  if (decoded.isEmpty()) return null;
  const { width, height } = decoded.getSize();
  if (width !== DEVICE_IMAGE_SIZE || height !== DEVICE_IMAGE_SIZE) return null;
  const encoded = `data:image/png;base64,${decoded.toPNG().toString('base64')}`;
  return isDeviceCustomImage(encoded) ? encoded : null;
}
