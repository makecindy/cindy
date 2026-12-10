import { BrowserWindow, ipcMain } from 'electron';

import { isTrustedAppRendererEvent } from './security/trustedAppRenderer';
import type { WindowManualDragController } from './windowManualDrag';

export function registerWindowManualDragIpc(controller: WindowManualDragController): void {
  ipcMain.on('window-drag-move-start', (event) => {
    if (!isTrustedAppRendererEvent(event)) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    controller.start(win);
  });
  ipcMain.on('window-drag-move-stop', (event) => {
    if (!isTrustedAppRendererEvent(event)) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    controller.stop(win);
  });
}
