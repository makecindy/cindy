import { BrowserWindow, ipcMain, type WebContents } from 'electron';
import {
  UNSENT_WORK_ANSWER_CHANNEL, UNSENT_WORK_READY_CHANNEL, UNSENT_WORK_REQUEST_CHANNEL,
  UNSENT_WORK_WINDOW_TIMEOUT_MS, WINDOW_NOT_RESPONDING, parseUnsentWorkKinds, type UnsentWork,
} from '../shared/unsentWork.js';
import { isMainConfirmationHostWindowUrl } from './mainConfirmation.js';
import { isResourceUsageWebContentsId } from './resource-usage-window/registry.js';
import { assertTrustedAppRendererEvent, guardTrustedAppRendererIpcOnEvent, isTrustedAppRendererWindow } from './security/trustedAppRenderer.js';
import { onWebContentsEvent, onceWebContentsEvent } from './webContentsEventHubCore.js';
import { WindowDecisionBridge } from './windowConfirmationBridge.js';
import { isAppContentWindow } from './windowFocusClassifier.js';

export type { UnsentWork };

const NOT_RESPONDING: readonly UnsentWork[] = [WINDOW_NOT_RESPONDING];
const UNSENT_WORK_RECHECK_THRESHOLD_MS = 50;
const bridge = new WindowDecisionBridge<object, readonly UnsentWork[]>(NOT_RESPONDING, { timeoutMs: UNSENT_WORK_WINDOW_TIMEOUT_MS });
const ready = new Set<number>();
const everReady = new Set<number>();
const readyWaiters = new Map<number, Set<(ok: boolean) => void>>();
const tracked = new WeakSet<WebContents>();

const settleWaiters = (id: number, ok: boolean) => {
  const waiters = readyWaiters.get(id);
  if (!waiters) return;
  readyWaiters.delete(id);
  for (const done of waiters) done(ok);
};

function track(contents: WebContents): void {
  if (tracked.has(contents)) return;
  tracked.add(contents);
  const gone = () => { ready.delete(contents.id); settleWaiters(contents.id, false); bridge.cancelRequester(contents.id); };
  onceWebContentsEvent(contents, 'destroyed', () => { everReady.delete(contents.id); gone(); });
  onWebContentsEvent(contents, 'render-process-gone', gone);
}

function isUnsentWorkWindow(win: BrowserWindow): boolean {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return false;
  const contents = win.webContents;
  if (everReady.has(contents.id)) return true;
  if (isAppContentWindow(win) && typeof contents.isCrashed === 'function' && contents.isCrashed()) {
    return !isResourceUsageWebContentsId(contents.id);
  }
  if (!isTrustedAppRendererWindow(win)) return false;
  try {
    const url = contents.mainFrame?.url ?? (typeof contents.getURL === 'function' ? contents.getURL() : '');
    if (!url) return !isResourceUsageWebContentsId(contents.id);
    return isMainConfirmationHostWindowUrl(url) || new URL(url).searchParams.get('sidebarWindow') === '1';
  } catch { return !isResourceUsageWebContentsId(contents.id); }
}

async function queryWindow(contents: WebContents, deadline: number): Promise<readonly UnsentWork[]> {
  if (contents.isDestroyed() || (typeof contents.isCrashed === 'function' && contents.isCrashed())) return NOT_RESPONDING;
  if (!ready.has(contents.id)) {
    const waitMs = deadline - Date.now();
    if (waitMs <= 0) return NOT_RESPONDING;
    track(contents);
    const becameReady = await new Promise<boolean>((resolve) => {
      const done = (ok: boolean) => { clearTimeout(timer); readyWaiters.get(contents.id)?.delete(done); resolve(ok); };
      const timer = setTimeout(() => done(false), waitMs);
      const waiters = readyWaiters.get(contents.id) ?? new Set();
      waiters.add(done);
      readyWaiters.set(contents.id, waiters);
    });
    if (!becameReady) return NOT_RESPONDING;
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0 || contents.isDestroyed()) return NOT_RESPONDING;
  return bridge.request({
    id: contents.id,
    send(request) { contents.send(UNSENT_WORK_REQUEST_CHANNEL, request); return true; },
    dismiss() {},
  }, {}, { timeoutMs: remaining }).catch(() => NOT_RESPONDING);
}

export function registerUnsentWorkIpc(): void {
  ipcMain.on(UNSENT_WORK_READY_CHANNEL, (event, value: unknown) => {
    if (!guardTrustedAppRendererIpcOnEvent(event, UNSENT_WORK_READY_CHANNEL)) return;
    if (value !== true) {
      ready.delete(event.sender.id);
      settleWaiters(event.sender.id, false);
      bridge.cancelRequester(event.sender.id);
      return;
    }
    track(event.sender);
    everReady.add(event.sender.id);
    ready.add(event.sender.id);
    settleWaiters(event.sender.id, true);
  });
  ipcMain.handle(UNSENT_WORK_ANSWER_CHANNEL, (event, requestId: unknown, value: unknown) => {
    assertTrustedAppRendererEvent(event);
    const kinds = parseUnsentWorkKinds(value);
    return typeof requestId === 'string' && kinds !== null && bridge.resolveDecision(event.sender.id, requestId, kinds);
  });
}

export async function readUnsentWork(): Promise<UnsentWork[]> {
  try {
    const deadline = Date.now() + UNSENT_WORK_WINDOW_TIMEOUT_MS;
    let recheckedForWait = false;
    for (;;) {
      const windows = BrowserWindow.getAllWindows().filter(isUnsentWorkWindow);
      if (windows.length === 0) return [];
      const passStart = Date.now();
      const found = [...new Set((await Promise.all(windows.map(({ webContents }) => queryWindow(webContents, deadline)))).flat())];
      if (found.length > 0) return found;
      const current = BrowserWindow.getAllWindows().filter(isUnsentWorkWindow);
      const queried = new Set(windows.map(({ webContents }) => webContents));
      const hasNewWindow = current.some(({ webContents }) => !queried.has(webContents));
      const shouldRecheckForWait = !recheckedForWait && windows.length > 1
        && Date.now() - passStart >= UNSENT_WORK_RECHECK_THRESHOLD_MS;
      if (!hasNewWindow && !shouldRecheckForWait) return [];
      if (shouldRecheckForWait) recheckedForWait = true;
      if (Date.now() >= deadline) return [...NOT_RESPONDING];
    }
  } catch { return [...NOT_RESPONDING]; }
}
