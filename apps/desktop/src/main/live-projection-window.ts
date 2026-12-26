import { screen, type BrowserWindow, type HandlerDetails, type WindowOpenHandlerResponse } from 'electron';

import { createSecureWebPreferences } from './security/secureWebPreferences.js';

const FRAME_NAME = 'CindyLiveProjection';
const TITLE = 'Cindy Live';

export function restoreHiddenWindowVisibility(owner: BrowserWindow): void {
  if (owner.isVisible() && !owner.isMinimized()) return;
  const contents = owner.webContents;
  if (!contents.getBackgroundThrottling() || contents.mainFrame.visibilityState !== 'visible') return;
  void contents.capturePage({ x: 0, y: 0, width: 1, height: 1 }).catch(() => undefined);
}

function projectionBounds(win: BrowserWindow) {
  const { scaleFactor } = screen.getDisplayMatching(win.getBounds());
  return { width: Math.round(1920 / scaleFactor), height: Math.round(1080 / scaleFactor) };
}

function prepareProjection(win: BrowserWindow, owner: BrowserWindow): void {
  const contents = win.webContents;
  contents.setBackgroundThrottling(false);
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  contents.on('will-frame-navigate', event => event.preventDefault());
  contents.on('will-redirect', event => event.preventDefault());
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.on('content-bounds-updated', event => event.preventDefault());
  contents.once('render-process-gone', () => {
    if (!win.isDestroyed()) win.destroy();
  });

  if (process.platform === 'win32') {
    win.on('minimize', () => {
      setImmediate(() => {
        if (win.isDestroyed() || owner.isDestroyed() || !win.isMinimized()) return;
        win.restore();
        win.blur();
        if (owner.isVisible() && !owner.isMinimized()) owner.moveTop();
      });
    });
  }

  win.setMenu(null);
  const fit = () => {
    if (win.isDestroyed()) return;
    const { width, height } = projectionBounds(win);
    const [currentWidth, currentHeight] = win.getContentSize();
    if (width !== currentWidth || height !== currentHeight) win.setContentSize(width, height);
  };
  fit();
  win.on('moved', fit);
  screen.on('display-metrics-changed', fit);

  let painted = false;
  let populated = false;
  let shown = false;
  const deadline = setTimeout(() => {
    if (!win.isDestroyed()) win.destroy();
  }, 15_000);
  const reveal = () => {
    if (shown || !painted || !populated || win.isDestroyed()) return;
    shown = true;
    clearTimeout(deadline);
    win.showInactive();
  };
  win.once('ready-to-show', () => {
    painted = true;
    reveal();
  });
  win.on('page-title-updated', (event, title) => {
    event.preventDefault();
    if (title === TITLE) populated = true;
    reveal();
  });
  win.once('closed', () => {
    clearTimeout(deadline);
    screen.off('display-metrics-changed', fit);
  });
}

export function registerLiveProjection(
  owner: BrowserWindow,
  isTrustedOwner: () => boolean,
  onActiveChange?: (active: boolean) => void,
): (details: HandlerDetails) => WindowOpenHandlerResponse | undefined {
  const projections = new Set<BrowserWindow>();
  owner.webContents.on('did-create-window', (child, details) => {
    if (details.frameName !== FRAME_NAME || details.url !== 'about:blank') return;
    prepareProjection(child, owner);
    projections.add(child);
    if (projections.size === 1) onActiveChange?.(true);
    child.once('closed', () => {
      projections.delete(child);
      if (!projections.size) onActiveChange?.(false);
    });
  });
  return details => {
    if (details.frameName !== FRAME_NAME) return undefined;
    if (details.url !== 'about:blank' || details.postBody || !isTrustedOwner()) return { action: 'deny' };
    return {
      action: 'allow',
      outlivesOpener: false,
      overrideBrowserWindowOptions: {
        ...projectionBounds(owner),
        title: TITLE,
        frame: true,
        show: false,
        useContentSize: true,
        autoHideMenuBar: true,
        resizable: false,
        maximizable: false,
        fullscreenable: false,
        webPreferences: createSecureWebPreferences({
          preload: undefined,
          webviewTag: false,
          zoomFactor: 1,
          backgroundThrottling: false,
          devTools: false,
        }),
      },
    };
  };
}
