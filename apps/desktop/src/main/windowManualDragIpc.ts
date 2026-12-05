import { BrowserWindow, ipcMain } from 'electron';

import { isTrustedAppRendererEvent } from './security/trustedAppRenderer';
import type { WindowManualDragController } from './windowManualDrag';

export function registerWindowManualDragIpc(controller: WindowManualDragController): void {
  // Resolve only the sender's window; a late secondary-window message must
  // never fall back to the main window or stop another window's drag.
  ipcMain.on('window-drag-move-start', (event) => {
    // ipcMain.on has no rejected invoke promise to contain an assertion.
    // A late message from a disposed frame must be ignored, not escape Main.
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
