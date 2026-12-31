import { randomUUID } from 'node:crypto';
import { onceWebContentsEvent, onWebContentsEvent } from './webContentsEventHubCore.js';
import { BrowserWindow, ipcMain, type IpcMainEvent, type WebContents } from 'electron';
import {
  MAIN_CONFIRMATION_ANSWER_CHANNEL,
  MAIN_CONFIRMATION_DISMISSED_CHANNEL,
  MAIN_CONFIRMATION_READY_CHANNEL,
  MAIN_CONFIRMATION_REQUEST_CHANNEL,
  isMainConfirmationChoice,
  type MainConfirmationChoice,
  type MainConfirmationRequest,
  type MainConfirmationVariant,
} from '../shared/mainConfirmation.js';
import {
  activeOwnerScopeKey,
  isAppSessionBoundaryPending,
  onAppSessionInvalidated,
} from './appSessionState.js';
import {
  assertTrustedAppRendererEvent,
  guardTrustedAppRendererIpcOnEvent,
  isTrustedAppRendererWindow,
} from './security/trustedAppRenderer.js';
import { installProviderImportDialog } from './host-window-adapters/providerImport.desktop.js';
import { installCardMailAttachmentPickerDialog } from './host-window-adapters/cardMailAttachmentPicker.desktop.js';
import { installMarketSourcePickDialog } from './host-window-adapters/marketSourcePickWindow.desktop.js';
import { WindowDecisionBridge } from './windowConfirmationBridge.js';

type MainConfirmationPayload = Omit<MainConfirmationRequest, 'requestId'>;

export interface WindowConfirmOptions {
  title?: string;
  message: string;
  detail?: string;
  confirmText?: string;
  cancelText?: string;
  confirmVariant?: MainConfirmationVariant;
  showCancel?: boolean;
  bringToFront?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface WindowConfirmThreeOptions extends WindowConfirmOptions {
  tertiaryText: string;
}

const AUXILIARY_WINDOW_QUERY_KEYS = [
  'cloudLoginWindow',
  'recordingPreview',
  'remoteDesktopViewer',
  'deviceTerminal',
  'resourceUsageWindow',
  'regionScreenshot',
  'regionScreenshotEditor',
  'regionScreenshotPin',
  'quotaTray',
] as const;

const AUXILIARY_WINDOW_MODES = new Set(['direct', 'files', 'recording']);

const bridge = new WindowDecisionBridge<MainConfirmationPayload, MainConfirmationChoice>('cancel');
const tracked = new WeakSet<WebContents>();
const tertiaryRequestIds = new Set<string>();
const readyHostContents = new Set<number>();
const readyWatchers = new Set<() => void>();
let unsubscribeSessionInvalidated: (() => void) | null = null;
let readyListener: ((event: IpcMainEvent, ready: unknown) => void) | null = null;

export function isMainConfirmationHostWindowUrl(rawUrl: string): boolean {
  if (!rawUrl.trim()) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'file:' && parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  if (parsed.searchParams.has('view')) return false;
  if (AUXILIARY_WINDOW_MODES.has(parsed.searchParams.get('mode') ?? '')) return false;
  if (AUXILIARY_WINDOW_QUERY_KEYS.some((key) => parsed.searchParams.get(key) === '1')) {
    return false;
  }
  return true;
}

export function isMainConfirmationHostWindow(
  win: BrowserWindow | null | undefined,
): win is BrowserWindow {
  if (!win || !isTrustedAppRendererWindow(win)) return false;
  const contents = win.webContents;
  if (typeof contents.isLoadingMainFrame === 'function' && contents.isLoadingMainFrame()) {
    return false;
  }
  try {
    const url =
      contents.mainFrame?.url ??
      (typeof contents.getURL === 'function' ? contents.getURL() : '');
    return isMainConfirmationHostWindowUrl(url);
  } catch {
    return false;
  }
}

export function isMainConfirmationHostReady(
  win: BrowserWindow | null | undefined,
): win is BrowserWindow {
  return isMainConfirmationHostWindow(win) && readyHostContents.has(win.webContents.id);
}

export function showNoticeInWindow(win: BrowserWindow | null | undefined, message: string): boolean {
  if (!isMainConfirmationHostReady(win) || isAppSessionBoundaryPending()) return false;
  const request: MainConfirmationRequest = { requestId: randomUUID(), title: message, notice: true };
  win.webContents.send(MAIN_CONFIRMATION_REQUEST_CHANNEL, request);
  return true;
}

export function onMainConfirmationHostReady(watcher: () => void): () => void {
  readyWatchers.add(watcher);
  return () => { readyWatchers.delete(watcher); };
}

export function cancelAllMainConfirmations(): void {
  bridge.cancelAll();
  tertiaryRequestIds.clear();
}

export function registerMainConfirmationIpc(): void {
  installProviderImportDialog(confirmInWindow);
  installCardMailAttachmentPickerDialog();
  installMarketSourcePickDialog();
  unsubscribeSessionInvalidated?.();
  unsubscribeSessionInvalidated = onAppSessionInvalidated(() => {
    cancelAllMainConfirmations();
  });
  readyHostContents.clear();
  if (readyListener && typeof ipcMain.removeListener === 'function') {
    ipcMain.removeListener(MAIN_CONFIRMATION_READY_CHANNEL, readyListener);
  }
  readyListener = (event, ready: unknown) => {
    if (!guardTrustedAppRendererIpcOnEvent(event, MAIN_CONFIRMATION_READY_CHANNEL)) return;
    if (ready === true) {
      readyHostContents.add(event.sender.id);
      const ownerWindow =
        typeof BrowserWindow?.fromWebContents === 'function'
          ? BrowserWindow.fromWebContents(event.sender)
          : null;
      if (ownerWindow && !ownerWindow.isDestroyed()) {
        attachWindowLifecycle(ownerWindow, event.sender);
      }
      for (const watcher of [...readyWatchers]) watcher();
    } else {
      readyHostContents.delete(event.sender.id);
    }
  };
  if (typeof ipcMain.on === 'function') {
    ipcMain.on(MAIN_CONFIRMATION_READY_CHANNEL, readyListener);
  }
  if (typeof ipcMain.removeHandler === 'function') {
    ipcMain.removeHandler(MAIN_CONFIRMATION_ANSWER_CHANNEL);
  }
  ipcMain.handle(
    MAIN_CONFIRMATION_ANSWER_CHANNEL,
    (event, requestId: unknown, choice: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (
        typeof requestId !== 'string' ||
        requestId.length === 0 ||
        requestId.length > 128 ||
        !isMainConfirmationChoice(choice)
      ) {
        return false;
      }
      if (isAppSessionBoundaryPending()) return false;
      if (choice === 'tertiary' && !tertiaryRequestIds.has(requestId)) return false;
      return bridge.resolveDecision(event.sender.id, requestId, choice);
    },
  );
}

function attachWindowLifecycle(parent: BrowserWindow, contents: WebContents): void {
  if (tracked.has(contents)) return;
  tracked.add(contents);
  const cancel = () => {
    readyHostContents.delete(contents.id);
    bridge.cancelRequester(contents.id);
  };
  parent.on('close', cancel);
  onceWebContentsEvent(contents, 'destroyed', cancel);
  onWebContentsEvent(contents, 'render-process-gone', cancel);
  onWebContentsEvent(contents, 'did-start-navigation', (detailsOrEvent, _url, isInPlace, isMainFrame) => {
    const details = detailsOrEvent as unknown as {
      isMainFrame?: boolean;
      isSameDocument?: boolean;
    };
    const mainFrame =
      typeof details?.isMainFrame === 'boolean' ? details.isMainFrame : isMainFrame;
    const sameDocument =
      typeof details?.isSameDocument === 'boolean' ? details.isSameDocument : isInPlace;
    if (mainFrame && !sameDocument) cancel();
  });
}

async function requestChoiceInWindow(
  parent: BrowserWindow | null | undefined,
  options: WindowConfirmOptions & { tertiaryText?: string },
  signal?: AbortSignal,
): Promise<MainConfirmationChoice> {
  const effectiveSignal = signal ?? options.signal;
  if (
    !isMainConfirmationHostWindow(parent) ||
    effectiveSignal?.aborted ||
    isAppSessionBoundaryPending()
  ) {
    return 'cancel';
  }
  if (options.bringToFront) {
    if (typeof parent.isMinimized === 'function' && parent.isMinimized()) parent.restore();
    if (typeof parent.show === 'function') parent.show();
    if (typeof parent.focus === 'function') parent.focus();
  }
  const contents = parent.webContents;
  const owner = activeOwnerScopeKey();
  attachWindowLifecycle(parent, contents);
  const current = () =>
    !effectiveSignal?.aborted &&
    !isAppSessionBoundaryPending() &&
    activeOwnerScopeKey() === owner &&
    isMainConfirmationHostWindow(parent);

  const payload: MainConfirmationPayload = {
    title: options.title ?? options.message,
    message: options.message,
    ...(options.detail !== undefined ? { detail: options.detail } : {}),
    ...(options.confirmText !== undefined ? { confirmText: options.confirmText } : {}),
    ...(options.cancelText !== undefined ? { cancelText: options.cancelText } : {}),
    ...(options.tertiaryText !== undefined ? { tertiaryText: options.tertiaryText } : {}),
    ...(options.confirmVariant !== undefined ? { confirmVariant: options.confirmVariant } : {}),
    ...(options.showCancel !== undefined ? { showCancel: options.showCancel } : {}),
  };

  let sentRequestId: string | null = null;
  try {
    const choice = await bridge.request(
      {
        id: contents.id,
        send: (request) => {
          if (!current()) return false;
          sentRequestId = request.requestId;
          if (payload.tertiaryText !== undefined) {
            tertiaryRequestIds.add(request.requestId);
          }
          contents.send(MAIN_CONFIRMATION_REQUEST_CHANNEL, request);
          return true;
        },
        dismiss: (requestId) => {
          tertiaryRequestIds.delete(requestId);
          if (isTrustedAppRendererWindow(parent)) {
            contents.send(MAIN_CONFIRMATION_DISMISSED_CHANNEL, requestId);
          }
        },
      },
      payload,
      { signal: effectiveSignal, timeoutMs: options.timeoutMs },
    );
    return choice !== 'cancel' && current() ? choice : 'cancel';
  } catch {
    return 'cancel';
  } finally {
    if (sentRequestId) tertiaryRequestIds.delete(sentRequestId);
  }
}

export async function confirmInWindow(
  parent: BrowserWindow | null | undefined,
  options: WindowConfirmOptions,
  signal?: AbortSignal,
): Promise<boolean> {
  return (await requestChoiceInWindow(parent, options, signal)) === 'confirm';
}

export async function confirmThreeInWindow(
  parent: BrowserWindow | null | undefined,
  options: WindowConfirmThreeOptions,
  signal?: AbortSignal,
): Promise<MainConfirmationChoice> {
  return requestChoiceInWindow(parent, options, signal);
}
