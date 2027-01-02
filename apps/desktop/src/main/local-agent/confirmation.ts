import { onceWebContentsEvent, onWebContentsEvent } from '../webContentsEventHubCore.js';
import { answerLocalAgentConfirmation } from './settingsCore.js';
import {
  BrowserWindow,
  ipcMain,
  type IpcMainEvent,
  type WebContents,
} from 'electron';
import {
  isLocalAgentConfirmationApproved,
  type LocalAgentConfirmation,
  type LocalAgentConfirmationAnswer,
} from '../../shared/localAgent.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import {
  assertTrustedAppRendererEvent,
  guardTrustedAppRendererIpcOnEvent,
  isTrustedAppRendererWindow,
} from '../security/trustedAppRenderer.js';
import { createLocalAgentDecisions } from './decisionCore.js';

type Copy = Omit<LocalAgentConfirmation, 'requestId'>;
export interface LocalAgentConfirmationOptions {
  focusWindow?: boolean;
}
export interface LocalAgentConfirmationHostOptions {
  focusWindow?: (win: BrowserWindow) => boolean;
  ensureWindow?: () => BrowserWindow | null;
}

const LOCAL_AGENT_CONFIRMATION_READY_CHANNEL = 'local-agent:confirmation:ready';
const WINDOW_READY_TIMEOUT_MS = 15_000;
const defaultFocusWindow = (win: BrowserWindow): boolean => {
  if (win.isDestroyed()) return false;
  if (!win.isVisible() && typeof win.show === 'function') win.show();
  if (typeof win.isMinimized === 'function' && win.isMinimized() && typeof win.restore === 'function') win.restore();
  if (typeof win.focus === 'function') win.focus();
  return !win.isDestroyed();
};

const decisions = createLocalAgentDecisions<WebContents, Copy, LocalAgentConfirmationAnswer>(
  false,
  isLocalAgentConfirmationApproved,
);
let getWindow: () => BrowserWindow | null = () => null;
let focusWindow: (win: BrowserWindow) => boolean = defaultFocusWindow;
let ensureWindow: (() => BrowserWindow | null) | undefined;
const tracked = new WeakSet<WebContents>();
const readyContents = new Set<number>();
const awaitingInitialReady = new Set<number>();
const readyWaiters = new Map<number, Set<(ready: boolean) => void>>();
let readyListener: ((event: IpcMainEvent, ready: unknown) => void) | null = null;

function settleReadyWaiters(contentsId: number, ready: boolean): void {
  const waiters = readyWaiters.get(contentsId);
  if (!waiters) return;
  readyWaiters.delete(contentsId);
  for (const resolve of waiters) resolve(ready);
}

function clearAllReadyWaiters(): void {
  for (const contentsId of [...readyWaiters.keys()]) settleReadyWaiters(contentsId, false);
}

function trackWindow(parent: BrowserWindow, contents: WebContents): void {
  if (tracked.has(contents)) return;
  tracked.add(contents);
  const contentsId = contents.id;
  const retireOnly = () => {
    settleReadyWaiters(contentsId, false);
    decisions.retire(contents);
  };
  const resetAndRetire = () => {
    readyContents.delete(contentsId);
    awaitingInitialReady.delete(contentsId);
    settleReadyWaiters(contentsId, false);
    decisions.retire(contents);
  };
  parent.on('close', retireOnly);
  onceWebContentsEvent(contents, 'destroyed', resetAndRetire);
  onWebContentsEvent(contents, 'render-process-gone', resetAndRetire);
  onWebContentsEvent(contents, 'did-start-navigation', (detailsOrEvent, _url, isInPlace, isMainFrame) => {
    const details = detailsOrEvent as unknown as {
      isMainFrame?: boolean;
      isSameDocument?: boolean;
    };
    const mainFrame =
      typeof details?.isMainFrame === 'boolean' ? details.isMainFrame : isMainFrame;
    const sameDocument =
      typeof details?.isSameDocument === 'boolean' ? details.isSameDocument : isInPlace;
    if (mainFrame && !sameDocument) {
      resetAndRetire();
      awaitingInitialReady.add(contentsId);
    } else if (mainFrame) {
      retireOnly();
    }
  });
}

function waitForHostReady(contents: WebContents, signal: AbortSignal): Promise<boolean> {
  if (readyContents.has(contents.id)) return Promise.resolve(true);
  if (signal.aborted || contents.isDestroyed()) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const contentsId = contents.id;
    const finish = (ready: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      const waiters = readyWaiters.get(contentsId);
      if (waiters) {
        waiters.delete(finish);
        if (waiters.size === 0) readyWaiters.delete(contentsId);
      }
      resolve(ready);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(false), WINDOW_READY_TIMEOUT_MS);
    timer.unref?.();
    let waiters = readyWaiters.get(contentsId);
    if (!waiters) {
      waiters = new Set();
      readyWaiters.set(contentsId, waiters);
    }
    waiters.add(finish);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted || contents.isDestroyed()) finish(false);
  });
}

export function registerLocalAgentConfirmationIpc(
  window: () => BrowserWindow | null,
  options?: LocalAgentConfirmationHostOptions,
): void {
  getWindow = window;
  focusWindow = options?.focusWindow ?? defaultFocusWindow;
  ensureWindow = options?.ensureWindow;
  readyContents.clear();
  awaitingInitialReady.clear();
  clearAllReadyWaiters();
  if (readyListener && typeof ipcMain.removeListener === 'function') {
    ipcMain.removeListener(LOCAL_AGENT_CONFIRMATION_READY_CHANNEL, readyListener);
  }
  readyListener = (event, ready: unknown) => {
    if (!guardTrustedAppRendererIpcOnEvent(event, LOCAL_AGENT_CONFIRMATION_READY_CHANNEL)) return;
    const contentsId = event.sender.id;
    if (ready === true) {
      awaitingInitialReady.delete(contentsId);
      readyContents.add(contentsId);
      const ownerWindow =
        typeof BrowserWindow?.fromWebContents === 'function'
          ? BrowserWindow.fromWebContents(event.sender)
          : null;
      if (ownerWindow && !ownerWindow.isDestroyed()) trackWindow(ownerWindow, event.sender);
      settleReadyWaiters(contentsId, true);
    } else {
      readyContents.delete(contentsId);
      settleReadyWaiters(contentsId, false);
    }
  };
  if (typeof ipcMain.on === 'function') {
    ipcMain.on(LOCAL_AGENT_CONFIRMATION_READY_CHANNEL, readyListener);
  }
  if (typeof ipcMain.removeHandler === 'function') {
    ipcMain.removeHandler('local-agent:confirmation:answer');
  }
  ipcMain.handle('local-agent:confirmation:answer', (event, requestId: unknown, answer: unknown) => {
    assertTrustedAppRendererEvent(event);
    return answerLocalAgentConfirmation(requestId, answer, isAppSessionBoundaryPending,
      (id, decision) => decisions.answer(event.sender, event.senderFrame, id, decision));
  });
}

export function cancelLocalAgentConfirmations(): void {
  clearAllReadyWaiters();
  decisions.cancelAll();
}

export async function confirmLocalAgent(
  copy: Copy,
  signal?: AbortSignal,
  register?: (current: () => boolean) => void,
  options?: LocalAgentConfirmationOptions,
): Promise<LocalAgentConfirmationAnswer> {
  if (signal?.aborted || isAppSessionBoundaryPending()) return false;
  const boundary = new AbortController();
  const unsubscribe = onAppSessionInvalidated(() => boundary.abort());
  const combined = signal ? AbortSignal.any([boundary.signal, signal]) : boundary.signal;
  try {
    let parent = getWindow();
    let created = false;
    if ((!parent || parent.isDestroyed()) && options?.focusWindow && ensureWindow) {
      parent = ensureWindow();
      created = Boolean(parent && !parent.isDestroyed());
    }
    if (!parent || parent.isDestroyed()) return false;
    const contents = parent.webContents;
    trackWindow(parent, contents);
    if (created) awaitingInitialReady.add(contents.id);
    const needsReady =
      created ||
      awaitingInitialReady.has(contents.id) ||
      readyWaiters.has(contents.id) ||
      (typeof contents.isLoadingMainFrame === 'function' && contents.isLoadingMainFrame());
    if (needsReady) {
      const ready = await waitForHostReady(contents, combined);
      if (
        !ready ||
        combined.aborted ||
        isAppSessionBoundaryPending() ||
        parent.isDestroyed() ||
        getWindow() !== parent
      )
        return false;
    }
    if (!isTrustedAppRendererWindow(parent)) return false;
    if (options?.focusWindow === true) focusWindow(parent);
    if (
      parent.isDestroyed() ||
      !isTrustedAppRendererWindow(parent) ||
      !parent.isVisible() ||
      combined.aborted ||
      isAppSessionBoundaryPending()
    )
      return false;
    const frame = contents.mainFrame;
    const owner = activeOwnerScopeKey();
    const original = () => isTrustedAppRendererWindow(parent) && parent.webContents === contents &&
      contents.mainFrame === frame;
    const current = () => getWindow() === parent && original() && !isAppSessionBoundaryPending() &&
      activeOwnerScopeKey() === owner;
    return await decisions.request({
      contents, frame, current,
      send: request => contents.send('local-agent:confirmation', request),
      dismiss: requestId => {
        if (original())
          contents.send('local-agent:confirmation:dismissed', requestId);
      },
    }, copy, combined, register);
  } finally {
    unsubscribe();
  }
}
