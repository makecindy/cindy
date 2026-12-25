import type { BrowserWindow } from 'electron';

import type { ApplicationMenuCommand } from '../shared/applicationMenuCommands.js';
import { cancelPendingWindowHide } from './mainWindowCloseBehavior.js';

export function sendApplicationMenuCommand(
  window: BrowserWindow,
  command: ApplicationMenuCommand,
): void {
  if (window.isDestroyed()) return;
  const alreadyOnScreen = window.isVisible() && !window.isMinimized();
  if (command !== 'check-for-updates' || !alreadyOnScreen) {
    cancelPendingWindowHide(window);
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }

  const send = () => {
    if (!window.isDestroyed()) window.webContents.send('app-menu:command', command);
  };
  if (window.webContents.isLoading()) window.webContents.once('did-finish-load', send);
  else send();
}
