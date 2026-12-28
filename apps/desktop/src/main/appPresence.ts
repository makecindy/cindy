import { app, BrowserWindow } from 'electron';

import { restoreDockIconAfterShow } from './app-icon.js';
import { createLogger } from './logger.js';

const log = createLogger('app-presence');

export async function ensureMainAppPresence(
  reason: string,
  mainWindow?: BrowserWindow | null,
): Promise<void> {
  try {
    if (process.platform === 'darwin') {
      if (app.dock?.isVisible()) return;
      app.setActivationPolicy('regular');
      await app.dock?.show();
      restoreDockIconAfterShow();
      return;
    }

    if (process.platform === 'win32' && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setSkipTaskbar(false);
    }
  } catch (error) {
    log.warn('failed to restore app presence', {
      reason,
      platform: process.platform,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export function scheduleMainAppPresenceRestore(
  reason: string,
  mainWindow?: BrowserWindow | null,
): void {
  void ensureMainAppPresence(reason, mainWindow);
  setTimeout(() => {
    void ensureMainAppPresence(`${reason}:delayed`, mainWindow);
  }, 250);
}
