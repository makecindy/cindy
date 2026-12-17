import type { BrowserWindow } from 'electron';
import { isAwayCoverActive, onAwayCoverChange } from './remote-desktop/privacyScreenPresence';

export const WINDOW_HIDDEN_CHANGE_CHANNEL = 'window-hidden-change';

export function broadcastWindowHiddenState(win: BrowserWindow): void {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return;
  const hidden = !win.isVisible() || win.isMinimized();
  if (!hidden && isAwayCoverActive()) win.webContents.send(WINDOW_HIDDEN_CHANGE_CHANNEL, true, false);
  else win.webContents.send(WINDOW_HIDDEN_CHANGE_CHANNEL, hidden);
}

export function installWindowHiddenBroadcast(win: BrowserWindow): void {
  const emit = (): void => broadcastWindowHiddenState(win);

  win.on('closed', onAwayCoverChange(emit));
  win.on('hide', emit);
  win.on('show', emit);
  win.on('minimize', emit);
  win.on('restore', emit);

  win.webContents.on('did-finish-load', emit);
}
