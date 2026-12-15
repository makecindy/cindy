import { app, BrowserWindow, ipcMain } from 'electron';
import { assertTrustedAppRendererEvent, isTrustedAppRendererWindow } from './security/trustedAppRenderer.js';

let softwareCompositing = false;

export function watchWinterSnowCompositing(): void {
  app.on('gpu-info-update', () => {
    const status = app.getGPUFeatureStatus().gpu_compositing;
    const active = status === 'disabled_software' || status === 'unavailable_software';
    if (active === softwareCompositing) return;
    softwareCompositing = active;
    if (!app.isReady()) return;
    for (const window of BrowserWindow.getAllWindows()) {
      if (isTrustedAppRendererWindow(window)) {
        window.webContents.send('window:winter-snow-software-compositing-changed', active);
      }
    }
  });
}

export function registerWinterSnowCompositingIpc(): void {
  ipcMain.handle('window:get-winter-snow-software-compositing', (event) => {
    assertTrustedAppRendererEvent(event);
    return softwareCompositing;
  });
}
