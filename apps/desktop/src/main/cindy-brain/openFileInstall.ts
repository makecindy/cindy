import { awaitFirstFileDocument, committedFileDocument } from '../cindy-files/localFileActionsCore.js';
import type { BrowserWindow } from 'electron';

import { createLogger } from '../logger.js';
import { createPendingCindyInstallQueue } from './openFileInstallCore.js';

const log = createLogger('ghosts:open-file');
const queue = createPendingCindyInstallQueue<BrowserWindow>({
  document: win => committedFileDocument(win.webContents),
  readTargetId: (window) => window.isDestroyed() || window.webContents.isDestroyed() ? null : window.webContents.id,
  notifyTarget: (window) => window.webContents.send('ghosts:install-requested'),
  reportNotificationFailure: () => log.warn('Pending Cindy install notification unavailable'),
});

export const {
  claimSelection, claimPendingCindyInstall, notifyPendingCindyInstall,
  peekPendingCindyInstall, queueOsCindyInstall, queuePendingCindyInstall,
} = queue;

export function attachStartupCindyInstallWindow(window: BrowserWindow): void {
  awaitFirstFileDocument(window.webContents, queue.notifyPendingCindyInstall);
  queue.attachStartupCindyInstallWindow(window);
}
