import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';

import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isAppContentWindow } from '../windowFocusClassifier.js';

const log = createLogger('trustedAppRenderer');
const IPC_ON_REJECT_LOG_INTERVAL_MS = 30_000;
const IPC_ON_REJECT_LOG_MAX_KEYS = 64;
const ipcOnRejectLastLogAt = new Map<string, number>();

interface TrustedRendererUrlOptions {
  devServerUrl: string | null;
  packagedRendererFile: string;
}

type MainIpcEvent = IpcMainEvent | IpcMainInvokeEvent;

export function isTrustedAppRendererUrl(
  rawUrl: string,
  options: TrustedRendererUrlOptions,
): boolean {
  try {
    const actual = new URL(rawUrl);
    if (options.devServerUrl) {
      const expected = new URL(options.devServerUrl);
      if (!['http:', 'https:'].includes(expected.protocol)) return false;
      return actual.origin === expected.origin;
    }
    if (actual.protocol !== 'file:') return false;
    return path.resolve(fileURLToPath(actual)) === path.resolve(options.packagedRendererFile);
  } catch {
    return false;
  }
}

function currentRendererUrlOptions(): TrustedRendererUrlOptions {
  return {
    devServerUrl: MAIN_WINDOW_VITE_DEV_SERVER_URL || null,
    packagedRendererFile: path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`),
  };
}

export function isTrustedAppRendererEvent(event: MainIpcEvent): boolean {
  return isTrustedAppRendererEventForLocation(event, currentRendererUrlOptions());
}

export function isTrustedTopLevelCindyRendererEvent(event: MainIpcEvent): boolean {
  return isTrustedTopLevelCindyRendererEventForLocation(event, currentRendererUrlOptions());
}

export function isTrustedTopLevelCindyRendererEventForLocation(
  event: MainIpcEvent,
  options: TrustedRendererUrlOptions,
): boolean {
  try {
    const sender = event.sender;
    if (!sender || (typeof sender.isDestroyed === 'function' && sender.isDestroyed())) return false;
    const frame = event.senderFrame;
    if (!frame || frame !== sender.mainFrame || frame.parent !== null) return false;
    return isTrustedAppRendererUrl(frame.url, options);
  } catch {
    return false;
  }
}

export function isTrustedAppRendererEventForLocation(
  event: MainIpcEvent,
  options: TrustedRendererUrlOptions,
): boolean {
  if (!isTrustedTopLevelCindyRendererEventForLocation(event, options)) return false;
  try {
    const sender = event.sender;
    if (!sender || (typeof sender.isDestroyed === 'function' && sender.isDestroyed())) return false;
    const win = BrowserWindow.fromWebContents(sender);
    if (!isAppContentWindow(win)) return false;
    return true;
  } catch {
    return false;
  }
}

export function isTrustedAppRendererWindow(win: BrowserWindow | null | undefined): boolean {
  return isTrustedAppRendererWindowForLocation(win, currentRendererUrlOptions());
}

export function isTrustedCindyRendererWindow(win: BrowserWindow | null | undefined): boolean {
  return isTrustedCindyRendererWindowForLocation(win, currentRendererUrlOptions());
}

export function isTrustedCindyRendererWindowForLocation(
  win: BrowserWindow | null | undefined,
  options: TrustedRendererUrlOptions,
): boolean {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false;
  try {
    const frame = win.webContents.mainFrame;
    if (!frame) return false;
    return isTrustedAppRendererUrl(frame.url, options);
  } catch {
    return false;
  }
}

export function isTrustedAppRendererWindowForLocation(
  win: BrowserWindow | null | undefined,
  options: TrustedRendererUrlOptions,
): boolean {
  if (!isAppContentWindow(win)) return false;
  return isTrustedCindyRendererWindowForLocation(win, options);
}

function isDisposedOrDestroyedIpcOnEvent(event: IpcMainEvent): boolean {
  try {
    const sender = event.sender;
    if (!sender) return true;
    if (typeof sender.isDestroyed === 'function' && sender.isDestroyed()) return true;
    const frame = event.senderFrame;
    if (!frame) return true;
    void sender.mainFrame;
    void frame.url;
    const win = BrowserWindow.fromWebContents(sender);
    if (win && win.isDestroyed()) return true;
    return false;
  } catch {
    return true;
  }
}

function logRejectedIpcOnEvent(channel: string, disposed: boolean): void {
  const now = Date.now();
  const key = `${disposed ? 'disposed' : 'untrusted'}:${channel}`;
  const lastAt = ipcOnRejectLastLogAt.get(key);
  if (lastAt !== undefined && now - lastAt < IPC_ON_REJECT_LOG_INTERVAL_MS) return;
  if (ipcOnRejectLastLogAt.size >= IPC_ON_REJECT_LOG_MAX_KEYS && !ipcOnRejectLastLogAt.has(key)) {
    const oldestKey = ipcOnRejectLastLogAt.keys().next().value;
    if (oldestKey !== undefined) ipcOnRejectLastLogAt.delete(oldestKey);
  }
  ipcOnRejectLastLogAt.set(key, now);
  if (disposed) {
    log.debug('Dropped ipcMain.on event from destroyed/disposed renderer', { channel });
  } else {
    log.warn('Blocked ipcMain.on event from untrusted renderer', { channel });
  }
}

export function guardTrustedAppRendererIpcOnEventForLocation(
  event: IpcMainEvent,
  channel: string,
  options: TrustedRendererUrlOptions,
): boolean {
  if (isTrustedAppRendererEventForLocation(event, options)) return true;
  logRejectedIpcOnEvent(channel, isDisposedOrDestroyedIpcOnEvent(event));
  return false;
}

export function guardTrustedAppRendererIpcOnEvent(
  event: IpcMainEvent,
  channel: string,
): boolean {
  return guardTrustedAppRendererIpcOnEventForLocation(event, channel, currentRendererUrlOptions());
}

export function guardTrustedTopLevelCindyRendererIpcOnEvent(
  event: IpcMainEvent,
  channel: string,
): boolean {
  if (isTrustedTopLevelCindyRendererEventForLocation(event, currentRendererUrlOptions())) return true;
  logRejectedIpcOnEvent(channel, isDisposedOrDestroyedIpcOnEvent(event));
  return false;
}

export function resetTrustedAppRendererIpcOnLogThrottleForTest(): void {
  ipcOnRejectLastLogAt.clear();
}

export function assertTrustedAppRendererEvent(event: MainIpcEvent): void {
  if (!isTrustedAppRendererEvent(event)) {
    throwIpcError('PERMISSION_DENIED', '此操作只能从 Cindy 主页面发起');
  }
}
