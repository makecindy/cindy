import { BrowserWindow, app, nativeTheme, screen } from 'electron';
import path from 'node:path';

import { createLogger } from '../logger.js';
import { installWindowFullscreenStateBroadcast } from '../mainWindowFullscreenStartup.js';
import { installMacFullscreenDesyncRecovery } from '../macFullscreenRecovery.js';
import { installWindowHiddenBroadcast } from '../windowHiddenBroadcast.js';
import { markAppContentWindow } from '../windowFocusClassifier.js';
import { installExternalLinkGuards } from '../secondary-windows.js';
import { installSelectionContextMenu } from '../selection-context-menu.js';
import { applyAppearanceToWindow, keepNativeWindowScale } from '../appearance-settings-ipc.js';
import { t } from '../i18n.desktop.js';
import { markResourceUsageWebContentsId } from './registry.js';
import { LOGIN_CAPTCHA_PARTITION } from '../../shared/webviewPartition';

const log = createLogger('resource-usage-window');

export function createResourceUsageWindow(parent?: BrowserWindow, surface?: {
  title: string; preload: string; query: string; hash: string;
  width: number; height: number; register(id: number): void;
  minWidth?: number; minHeight?: number;
  transparent?: boolean;
  frameless?: boolean;
  fixedZoom?: boolean;
  loginCaptcha?: boolean;
}): BrowserWindow {
  const platformOptions =
    process.platform === 'darwin'
      ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 12, y: 16 } }
      : { frame: false };
  const bgColor = nativeTheme.shouldUseDarkColors ? '#1f1f1e' : '#f8f8f6';
  const parentOption =
    process.platform === 'darwin' || !parent || parent.isDestroyed() ? {} : { parent };

  const win = new BrowserWindow({
    width: surface?.width ?? 580,
    height: surface?.height ?? 520,
    minWidth: surface?.minWidth ?? 380,
    minHeight: surface?.minHeight ?? 320,
    title: surface?.title ?? t('titleBar.menuItems.resourceUsage'),
    icon: app.isPackaged
      ? path.join(process.resourcesPath, 'icon.png')
      : path.join(__dirname, '../../resources/icon.png'),
    autoHideMenuBar: true,
    show: false,
    backgroundColor: surface?.transparent ? '#00000000' : bgColor,
    transparent: surface?.transparent ?? false,
    ...(surface?.frameless ? { frame: false } : platformOptions),
    ...parentOption,
    webPreferences: {
      preload: surface ? path.join(__dirname, surface.preload) : path.join(__dirname, 'resourceUsagePreload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      plugins: false,
      navigateOnDragDrop: false,
      spellcheck: false,
      webviewTag: surface?.loginCaptcha === true,
    },
  });
  if (surface?.loginCaptcha) {
    win.webContents.on('will-attach-webview', (event, _preferences, params) => {
      if (params.partition !== LOGIN_CAPTCHA_PARTITION) event.preventDefault();
    });
  }
  installWindowFullscreenStateBroadcast(win, {
    getDisplayBounds: (bounds) => screen.getDisplayMatching(bounds).bounds,
  });
  installMacFullscreenDesyncRecovery(win, {
    windowLabel: 'resource-usage',
    trafficLightPosition: { x: 12, y: 16 },
    minSize: {
      width: surface?.minWidth ?? 380,
      height: surface?.minHeight ?? 320,
    },
  });
  installWindowHiddenBroadcast(win);
  (surface?.register ?? markResourceUsageWebContentsId)(win.webContents.id);
  markAppContentWindow(win);
  if (surface?.fixedZoom) keepNativeWindowScale(win);
  applyAppearanceToWindow(win);
  win.webContents.on('did-finish-load', () => {
    if (win.isDestroyed()) return;
    applyAppearanceToWindow(win);
  });
  installSelectionContextMenu(win);
  installExternalLinkGuards(win);

  const hash = surface?.hash ?? '/resource-usage-window';
  let loadPromise: Promise<void>;
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    const url = new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
    url.searchParams.set(surface?.query ?? 'resourceUsageWindow', '1');
    url.hash = hash;
    loadPromise = win.loadURL(url.toString());
  } else {
    loadPromise = win.loadFile(
      path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`),
      {
        query: { [surface?.query ?? 'resourceUsageWindow']: '1' },
        hash,
      },
    );
  }
  void loadPromise.catch((error: unknown) => {
    log.warn('resource-usage window load rejected', {
      error: error instanceof Error ? error.message : String(error),
    });
  });

  log.info('resource-usage window created');
  return win;
}
