import { currentFileDocument } from '../cindy-files/localFileActionsCore.js';
import type { BrowserWindow } from 'electron';

import { createLogger } from '../logger.js';
import { createPendingCindyInstallQueue } from './openFileInstallCore.js';

const log = createLogger('ghosts:open-file');
const queue = createPendingCindyInstallQueue<BrowserWindow>({
  document: win => currentFileDocument(win.webContents),
  readTargetId: (window) => window.isDestroyed() || window.webContents.isDestroyed() ? null : window.webContents.id,
  notifyTarget: (window) => window.webContents.send('ghosts:install-requested'),
  reportNotificationFailure: () => log.warn('Pending Cindy install notification unavailable'),
});

export const {
  claimSelection, attachStartupCindyInstallWindow, claimPendingCindyInstall, notifyPendingCindyInstall,
  peekPendingCindyInstall, queueOsCindyInstall, queuePendingCindyInstall,
} = queue;
