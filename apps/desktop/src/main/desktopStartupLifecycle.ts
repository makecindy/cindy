import type { App, Dialog, Protocol } from 'electron';
import { GHOST_SCHEME } from '../shared/ghost.js';
import { REMOTE_MEDIA_SCHEME } from '../shared/remoteMediaUrl.js';

export async function launchDesktop(protocol: Pick<Protocol, 'registerSchemesAsPrivileged'>, start: () => Promise<void>): Promise<void> {
  const secure = { standard: true, secure: true, supportFetchAPI: true };
  const media = { ...secure, bypassCSP: false, stream: false, corsEnabled: false };
  protocol.registerSchemesAsPrivileged([
    { scheme: 'cindy-desktop-capture', privileges: secure },
    ...['xdt-image', 'xdt-video', 'xdt-file', 'xdt-audio', 'xdt-model', REMOTE_MEDIA_SCHEME, GHOST_SCHEME, 'cindy-media']
      .map(scheme => ({ scheme, privileges: media })),
    { scheme: 'cindy-mcp-app', privileges: { ...secure, corsEnabled: true } },
  ]);
  await start();
}

export async function showStartupErrorBox(
  app: Pick<App, 'whenReady'>,
  dialog: Pick<Dialog, 'showErrorBox'>,
  message: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (platform === 'linux') await app.whenReady();
  dialog.showErrorBox('Cindy', message);
}

export function createDesktopReadyInitializer(app: Pick<App, 'whenReady'>, admitted: () => boolean, initialize: () => Promise<void>) {
  let startup: Promise<void> | undefined;
  return () => startup ??= app.whenReady().then(() => {
    if (admitted()) return initialize();
  });
}
