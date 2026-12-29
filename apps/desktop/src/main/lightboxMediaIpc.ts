import { ipcMain } from 'electron';
import { ingestChatImageBuffer, ingestChatImageFromPath } from './cindy-media/chatAttachments';
import { createLightboxMediaHandlers, type LightboxMediaDeps } from './lightboxMediaActions';
import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer';

export function registerLightboxMediaIpc(deps: Omit<LightboxMediaDeps, 'cacheImageFromPath' | 'cacheImageFromBuffer'>): void {
  const lightboxMedia = createLightboxMediaHandlers({
    ...deps,
    cacheImageFromPath: ingestChatImageFromPath,
    cacheImageFromBuffer: ingestChatImageBuffer,
  });
  ipcMain.handle('media:open-with-default-app', (_event, params: { url: string }) =>
    lightboxMedia.openWithDefaultApp(params),
  );
  ipcMain.handle('media:save-as', (_event, params: { url: string; exactPath?: boolean }) =>
    lightboxMedia.saveAs(params),
  );
  ipcMain.handle('media:cache-for-session', (event, params: { url: string; sessionId: string }) => {
    assertTrustedAppRendererEvent(event);
    return lightboxMedia.cacheForSession(params);
  });
  ipcMain.handle('media:read-image-bytes', (event, params: { url: string }) => {
    assertTrustedAppRendererEvent(event);
    return lightboxMedia.readImageBytes(params);
  });
}
