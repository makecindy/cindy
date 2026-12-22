import { app, BrowserWindow } from 'electron';
import { SOFTWARE_COMPOSITING_CHANGED } from '../shared/windowBackdrop.js';
import { isTrustedAppRendererWindow } from './security/trustedAppRenderer.js';

export function registerGpuCompositingBroadcast(): void {
  let software: boolean | undefined;
  const send = (win: BrowserWindow) => {
    if (software !== undefined && isTrustedAppRendererWindow(win)) {
      win.webContents.send(SOFTWARE_COMPOSITING_CHANGED, software);
    }
  };
  app.on('browser-window-created', (_event, win) => {
    win.webContents.on('did-finish-load', () => send(win));
  });
  app.on('gpu-info-update', () => {
    const status = app.getGPUFeatureStatus().gpu_compositing;
    const next = status === 'disabled_software' || status === 'unavailable_software';
    if (!next && status !== 'enabled') return;
    if (next === software) return;
    software = next;
    BrowserWindow.getAllWindows().forEach(send);
  });
}
