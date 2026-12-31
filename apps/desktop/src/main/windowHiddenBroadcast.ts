import type { BrowserWindow } from 'electron';
import { onPowerMonitorEvent, type PowerMonitorEventSource } from './powerMonitorHub.js';
import { isAwayCoverActive, onAwayCoverChange } from './remote-desktop/privacyScreenPresence';

export const WINDOW_HIDDEN_CHANGE_CHANNEL = 'window-hidden-change';

let systemScreenLocked = false;
let systemSuspended = false;
let installedWindowCount = 0;

export function isSystemDisplayInactive(): boolean {
  return systemScreenLocked || systemSuspended;
}

export function resetSystemDisplayInactiveForTests(): void {
  systemScreenLocked = false;
  systemSuspended = false;
  installedWindowCount = 0;
}

const visibilityObservers = new WeakMap<BrowserWindow, () => void>();

export function observeExplicitWindowVisibility(win: BrowserWindow, listener: () => void): void {
  visibilityObservers.set(win, listener);
}

export function broadcastWindowHiddenState(win: BrowserWindow): void {
  visibilityObservers.get(win)?.();
  sendWindowHiddenState(win);
}

function sendWindowHiddenState(win: BrowserWindow): void {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return;
  const hidden = !win.isVisible() || win.isMinimized();
  if (!hidden && (isAwayCoverActive() || isSystemDisplayInactive())) {
    win.webContents.send(WINDOW_HIDDEN_CHANGE_CHANNEL, true, false);
  } else {
    win.webContents.send(WINDOW_HIDDEN_CHANGE_CHANNEL, hidden);
  }
}

export interface InstallWindowHiddenBroadcastOptions {
  powerMonitorSource?: PowerMonitorEventSource | null;
}

export function installWindowHiddenBroadcast(
  win: BrowserWindow,
  options?: InstallWindowHiddenBroadcastOptions,
): void {
  const emit = (): void => sendWindowHiddenState(win);
  const powerOpts = options && 'powerMonitorSource' in options
    ? { source: options.powerMonitorSource }
    : undefined;

  const disposers = [
    onAwayCoverChange(emit),
    onPowerMonitorEvent('lock-screen', () => {
      systemScreenLocked = true;
      emit();
    }, powerOpts),
    onPowerMonitorEvent('unlock-screen', () => {
      systemScreenLocked = false;
      emit();
    }, powerOpts),
    onPowerMonitorEvent('suspend', () => {
      systemSuspended = true;
      emit();
    }, powerOpts),
    onPowerMonitorEvent('resume', () => {
      systemSuspended = false;
      emit();
    }, powerOpts),
  ];

  installedWindowCount += 1;
  let disposed = false;
  win.on('closed', () => {
    if (disposed) return;
    disposed = true;
    for (const dispose of disposers.splice(0)) dispose();
    installedWindowCount = Math.max(0, installedWindowCount - 1);
    if (installedWindowCount === 0) {
      systemScreenLocked = false;
      systemSuspended = false;
    }
  });
  win.on('hide', emit);
  win.on('show', emit);
  win.on('minimize', emit);
  win.on('restore', emit);

  win.webContents.on('did-finish-load', emit);
}
