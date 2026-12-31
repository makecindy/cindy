import { app, BrowserWindow } from 'electron';

import { observeExplicitWindowVisibility } from './windowHiddenBroadcast.js';
import { restoreDockIconAfterShow } from './app-icon.js';
import { createLogger } from './logger.js';

const log = createLogger('app-presence');

let hiddenOnClose = false;

function hideDock(): void {
  app.dock?.hide();
  if (app.dock?.isVisible()) app.setActivationPolicy('accessory');
}

export function restoreDockAfterClose(): void {
  if (!hiddenOnClose) return;
  hiddenOnClose = false;
  void ensureMainAppPresence('window-or-menubar-changed');
}

export function installDockCloseBehavior(options: {
  enabled(): boolean;
  reachable(): boolean;
  transient(window: BrowserWindow): boolean;
  quitting(): boolean;
  main(): BrowserWindow | null | undefined;
}): () => void {
  if (process.platform !== 'darwin') return () => {};
  let closedMain: BrowserWindow | null = null;
  const reconcile = () => {
    if (!closedMain || options.quitting()) return;
    if (closedMain.isDestroyed() || closedMain !== options.main() || closedMain.isVisible()
      || !options.reachable() || !options.enabled()) {
      closedMain = null;
      restoreDockAfterClose();
      return;
    }
    const visible = BrowserWindow.getAllWindows().some(win =>
      !win.isDestroyed() && !options.transient(win) && (win.isVisible() || win.isMinimized()));
    if (visible) {
      restoreDockAfterClose();
    } else if (!hiddenOnClose && app.dock) {
      hideDock();
      hiddenOnClose = true;
    }
  };
  const observe = (win: BrowserWindow) => {
    observeExplicitWindowVisibility(win, reconcile);
    win.on('show', () => {
      if (!closedMain || options.transient(win) || options.quitting()) return;
      if (win === closedMain) closedMain = null;
      restoreDockAfterClose();
    });
    win.on('hide', reconcile);
    win.on('closed', reconcile);
  };
  BrowserWindow.getAllWindows().forEach(observe);
  app.on('browser-window-created', (_event, win) => observe(win));
  return () => {
    closedMain = options.main() ?? null;
    reconcile();
  };
}

export async function ensureMainAppPresence(
  reason: string,
  mainWindow?: BrowserWindow | null,
): Promise<void> {
  try {
    if (process.platform === 'darwin') {
      if (hiddenOnClose || app.dock?.isVisible()) return;
      app.setActivationPolicy('regular');
      await app.dock?.show();
      if (hiddenOnClose) hideDock();
      else restoreDockIconAfterShow();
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
