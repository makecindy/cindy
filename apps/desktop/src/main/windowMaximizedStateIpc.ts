import {
  app,
  BrowserWindow,
  ipcMain,
  type IpcMainInvokeEvent,
} from 'electron';

import {
  assertTrustedAppRendererEvent,
  isTrustedAppRendererWindow,
} from './security/trustedAppRenderer';

export const WINDOW_MAXIMIZED_CHANGE_CHANNEL = 'window-maximized-change';
export const GET_WINDOW_MAXIMIZED_STATE_CHANNEL = 'get-window-maximized-state';

export type MaximizedStateWindow = {
  isDestroyed: () => boolean;
  isMaximized: () => boolean;
  on: (
    event:
      | 'maximize'
      | 'unmaximize'
      | 'restore'
      | 'resized'
      | 'enter-full-screen'
      | 'leave-full-screen',
    listener: () => void,
  ) => unknown;
  webContents: {
    isDestroyed: () => boolean;
    on: (event: 'did-finish-load', listener: () => void) => unknown;
    send: (channel: string, ...args: unknown[]) => void;
  };
};

export function readWindowMaximizedState(
  win: Pick<MaximizedStateWindow, 'isDestroyed' | 'isMaximized'> | null | undefined,
): boolean {
  return Boolean(win && !win.isDestroyed() && win.isMaximized());
}

/**
 * Watches a single BrowserWindow and pushes deduplicated maximized-state
 * transitions to its renderer when it is a trusted Cindy app window.
 */
export function watchWindowMaximizedState(
  win: MaximizedStateWindow,
  isTrustedWindow: (window: MaximizedStateWindow) => boolean = (window) =>
    isTrustedAppRendererWindow(window as unknown as BrowserWindow),
): void {
  let lastSent: boolean | null = null;

  const emit = (): void => {
    if (win.isDestroyed() || win.webContents.isDestroyed()) return;
    if (!isTrustedWindow(win)) return;
    const maximized = win.isMaximized();
    if (lastSent === maximized) return;
    lastSent = maximized;
    win.webContents.send(WINDOW_MAXIMIZED_CHANGE_CHANNEL, maximized);
  };

  win.on('maximize', emit);
  win.on('unmaximize', emit);
  win.on('restore', emit);
  win.on('resized', emit);
  win.on('enter-full-screen', emit);
  win.on('leave-full-screen', emit);
  win.webContents.on('did-finish-load', () => {
    lastSent = null;
    emit();
  });
}

export interface RegisterWindowMaximizedStateIpcDeps {
  getAllWindows?: () => MaximizedStateWindow[];
  onBrowserWindowCreated?: (listener: (win: MaximizedStateWindow) => void) => void;
  fromWebContents?: (sender: IpcMainInvokeEvent['sender']) => MaximizedStateWindow | null;
  handleIpc?: (
    channel: string,
    handler: (event: IpcMainInvokeEvent) => boolean,
  ) => void;
  assertTrustedEvent?: (event: IpcMainInvokeEvent) => void;
  isTrustedWindow?: (window: MaximizedStateWindow) => boolean;
}

/**
 * Registers the per-window maximized state query and push channel for all
 * existing and future BrowserWindows. Local window chrome only; never expose
 * through device-link.
 */
export function registerWindowMaximizedStateIpc(
  deps: RegisterWindowMaximizedStateIpcDeps = {},
): void {
  const getAllWindows =
    deps.getAllWindows ??
    (() => BrowserWindow.getAllWindows() as unknown as MaximizedStateWindow[]);
  const onBrowserWindowCreated =
    deps.onBrowserWindowCreated ??
    ((listener) => {
      app.on('browser-window-created', (_event, win) =>
        listener(win as unknown as MaximizedStateWindow),
      );
    });
  const fromWebContents =
    deps.fromWebContents ??
    ((sender) => BrowserWindow.fromWebContents(sender) as unknown as MaximizedStateWindow | null);
  const handleIpc =
    deps.handleIpc ??
    ((channel, handler) => {
      ipcMain.handle(channel, handler);
    });
  const assertTrustedEvent = deps.assertTrustedEvent ?? assertTrustedAppRendererEvent;
  const isTrustedWindow =
    deps.isTrustedWindow ??
    ((window: MaximizedStateWindow) =>
      isTrustedAppRendererWindow(window as unknown as BrowserWindow));

  const watch = (win: MaximizedStateWindow): void => {
    watchWindowMaximizedState(win, isTrustedWindow);
  };

  getAllWindows().forEach(watch);
  onBrowserWindowCreated(watch);

  handleIpc(GET_WINDOW_MAXIMIZED_STATE_CHANNEL, (event): boolean => {
    assertTrustedEvent(event);
    return readWindowMaximizedState(fromWebContents(event.sender));
  });
}
