import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from 'electron';

import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';

type BillingSenderEvent = Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>;

export function assertBillingMainWindowSender(
  event: BillingSenderEvent,
  getMainWindow: () => BrowserWindow | null,
): void {
  const mainWindow = getMainWindow();
  if (
    !mainWindow ||
    mainWindow.isDestroyed() ||
    event.sender !== mainWindow.webContents ||
    event.senderFrame !== mainWindow.webContents.mainFrame
  ) {
    throwIpcError('PERMISSION_DENIED', 'billing IPC is only available to the main window');
  }
}

export function admitBillingMainWindowFrame(
  getMainWindow: () => BrowserWindow | null,
): (event: IpcMainInvokeEvent | IpcMainEvent) => void {
  return (event) => {
    assertTrustedAppRendererEvent(event);
    assertBillingMainWindowSender(event, getMainWindow);
  };
}
