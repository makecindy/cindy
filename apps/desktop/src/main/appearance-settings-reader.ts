import { BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';

import {
  isTrustedCindyRendererWindow,
  isTrustedTopLevelCindyRendererEvent,
} from './security/trustedAppRenderer.js';
import { isAppContentWindow } from './windowFocusClassifier.js';

type AppearanceSettingsReadEvent = IpcMainEvent | IpcMainInvokeEvent;

const appearanceSettingsReaderWindows = new WeakSet<BrowserWindow>();

export function markAppearanceSettingsReaderWindow(win: BrowserWindow): void {
  appearanceSettingsReaderWindows.add(win);
}

export function isTrustedAppearanceSettingsReadEvent(event: AppearanceSettingsReadEvent): boolean {
  if (!isTrustedTopLevelCindyRendererEvent(event)) return false;
  const win = BrowserWindow.fromWebContents(event.sender);
  return isAppearanceSettingsReaderWindow(win);
}

export function isTrustedAppearanceSettingsReadWindow(
  win: BrowserWindow | null | undefined,
): win is BrowserWindow {
  return isAppearanceSettingsReaderWindow(win) && isTrustedCindyRendererWindow(win);
}

function isAppearanceSettingsReaderWindow(
  win: BrowserWindow | null | undefined,
): win is BrowserWindow {
  return Boolean(
    win &&
    !win.isDestroyed() &&
    (isAppContentWindow(win) || appearanceSettingsReaderWindows.has(win)),
  );
}
