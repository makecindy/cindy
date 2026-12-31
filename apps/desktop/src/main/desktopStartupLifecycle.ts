import type { App, Dialog, Protocol } from 'electron';
import { GHOST_SCHEME } from '../shared/ghost.js';
import { REMOTE_MEDIA_SCHEME } from '../shared/remoteMediaUrl.js';
import { holdsStalledProjectionLock } from './authBoundaryQuarantine.js';
import { startupNoticeDone } from './startupNoticeChain.js';
import type { PreviousRunReport } from './startup-diagnostics.js';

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
  startupNoticeDone();
  if (platform === 'linux') await app.whenReady();
  dialog.showErrorBox('Cindy', message);
}

export function createDesktopReadyInitializer(
  app: Pick<App, 'whenReady'>,
  admitted: () => boolean,
  initialize: () => Promise<void>,
  previous?: { reports: readonly PreviousRunReport[]; warn: () => Promise<void> },
) {
  let startup: Promise<void> | undefined;
  return () => startup ??= app.whenReady().then(async () => {
    if (!admitted()) return;
    if (previous) {
      const now = Date.now();
      const stalled = previous.reports.flatMap(({ kind, marker }) => {
        if (kind !== 'still-running' || marker?.state !== 'running' || marker.suspendedAt ||
            typeof marker.startedAt !== 'string' || typeof marker.heartbeatAt !== 'string' ||
            !Number.isFinite(marker.heartbeatIntervalMs) || marker.heartbeatIntervalMs <= 0) return [];
        const beat = Date.parse(marker.heartbeatAt);
        return beat >= Date.parse(marker.startedAt) && now - beat > marker.heartbeatIntervalMs ? [marker] : [];
      });
      if (stalled.length && await holdsStalledProjectionLock(stalled)) await previous.warn();
    }
    return initialize();
  });
}
