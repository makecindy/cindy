import { app, type BrowserWindow } from 'electron';
import { SCREEN_LOCKED_CHANGE_CHANNEL } from '../shared/screenLock';
import { onPowerMonitorEvent, type PowerMonitorEventSource } from './powerMonitorHub.js';

export const SCREEN_LOCK_RECHECK_MS = 5 * 60_000;

export interface InstallScreenLockedBroadcastOptions {
  powerMonitorSource?: PowerMonitorEventSource | null;
  readStillLocked?: () => Promise<boolean>;
}

const windows = new Set<BrowserWindow>();
let locked = false;
let epoch = 0;
let checkingEpoch: number | null = null;
let recheck: ReturnType<typeof setInterval> | undefined;
let stopEvents: (() => void) | null = null;
let readStillLocked = readSystemStillLocked;

async function readSystemStillLocked(): Promise<boolean> {
  if (!app.isPackaged || (process.platform !== 'darwin' && process.platform !== 'win32')) return false;
  const { probeDesktopLockState } = await import('./remote-desktop/inputHost.js');
  return (await probeDesktopLockState()) === 'locked';
}

function send(win: BrowserWindow): void {
  try {
    if (win.isDestroyed() || win.webContents.isDestroyed()) return;
    win.webContents.send(SCREEN_LOCKED_CHANGE_CHANNEL, locked);
  } catch {
  }
}

function setLocked(next: boolean): void {
  epoch += 1;
  clearInterval(recheck);
  recheck = undefined;
  if (next) {
    recheck = setInterval(verify, SCREEN_LOCK_RECHECK_MS);
    recheck.unref?.();
  }
  if (next === locked) return;
  locked = next;
  for (const win of windows) send(win);
}

function verify(): void {
  if (!locked || checkingEpoch === epoch) return;
  const started = epoch;
  checkingEpoch = started;
  void readStillLocked().catch(() => false).then((stillLocked) => {
    if (started !== epoch) return;
    checkingEpoch = null;
    if (!stillLocked) setLocked(false);
  });
}

export function installScreenLockedBroadcast(
  win: BrowserWindow,
  options: InstallScreenLockedBroadcastOptions = {},
): void {
  windows.add(win);
  if (!stopEvents) {
    readStillLocked = options.readStillLocked ?? readSystemStillLocked;
    const source = 'powerMonitorSource' in options ? { source: options.powerMonitorSource } : undefined;
    const stops = [
      onPowerMonitorEvent('lock-screen', () => setLocked(true), source),
      onPowerMonitorEvent('unlock-screen', () => setLocked(false), source),
    ];
    stopEvents = () => { for (const stop of stops) stop(); };
  }
  win.on('focus', verify);
  win.webContents.on('did-finish-load', () => send(win));
  win.on('closed', () => {
    if (!windows.delete(win) || windows.size > 0) return;
    stopEvents?.();
    stopEvents = null;
    setLocked(false);
  });
}
