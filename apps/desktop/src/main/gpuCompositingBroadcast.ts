import { app, BrowserWindow } from 'electron';
import { SOFTWARE_COMPOSITING_CHANGED } from '../shared/windowBackdrop.js';
import { createLogger } from './logger.js';
import { isTrustedAppRendererWindow } from './security/trustedAppRenderer.js';

const log = createLogger('gpuCompositingBroadcast');
const rendererQuery = `(() => {
  const canvas = document.createElement('canvas');
  const gl = canvas.getContext('webgl');
  if (!gl) return null;
  try {
    const extension = gl.getExtension('WEBGL_debug_renderer_info');
    return extension ? gl.getParameter(extension.UNMASKED_RENDERER_WEBGL) : null;
  } finally {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
})()`;

export function registerGpuCompositingBroadcast(): void {
  let software: boolean | undefined;
  let status: string | undefined;
  let revision = 0;
  let probeFailed = false;
  const send = (win: BrowserWindow) => {
    if (software !== undefined && isTrustedAppRendererWindow(win)) {
      win.webContents.send(SOFTWARE_COMPOSITING_CHANGED, software);
    }
  };
  const publish = (next: boolean) => {
    if (next === software) return;
    software = next;
    BrowserWindow.getAllWindows().forEach(send);
  };
  const probe = async (win: BrowserWindow) => {
    if (status !== 'enabled' || !isTrustedAppRendererWindow(win)) return;
    const queryRevision = ++revision;
    try {
      const renderer: unknown = await win.webContents.executeJavaScriptInIsolatedWorld(998, [{ code: rendererQuery }]);
      if (queryRevision !== revision || !isTrustedAppRendererWindow(win)) return;
      probeFailed = false;
      if (typeof renderer !== 'string' || !renderer.trim()) return;
      publish(/swiftshader|llvmpipe|softpipe|software rasterizer|microsoft basic render driver/i.test(renderer));
    } catch {
      if (queryRevision !== revision || !isTrustedAppRendererWindow(win) || probeFailed) return;
      probeFailed = true;
      log.warn('GPU renderer probe failed', { stage: 'renderer-query', diagnosticCode: 'GPU_RENDERER_QUERY_FAILED' });
    }
  };
  app.on('browser-window-created', (_event, win) => {
    win.webContents.on('did-finish-load', () => {
      send(win);
      void probe(win);
    });
  });
  app.on('gpu-info-update', () => {
    revision++;
    status = app.getGPUFeatureStatus().gpu_compositing;
    if (status === 'disabled_software' || status === 'unavailable_software') {
      publish(true);
    } else if (status === 'enabled') {
      const win = BrowserWindow.getAllWindows().find(isTrustedAppRendererWindow);
      if (win) void probe(win);
    }
  });
}
