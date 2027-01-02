import { BrowserWindow, app, nativeTheme } from 'electron';
import path from 'node:path';
import windowStateKeeper from 'electron-window-state';
import { BRAND_NAME } from '@cindy/maker-shared/branding';

import { createLogger } from '../logger.js';
import { getBuildClientEndpoint } from '../clientEndpointsService.js';
import { RSB_SHARE_BASE_URL_ARGUMENT } from '../../shared/rightSidebarWindow.js';
import { markAppContentWindow } from '../windowFocusClassifier.js';
import { readWindowBehaviorSettings } from '../window-behavior-settings-store.js';
import { HOST_CLIENT_MODE_ARGUMENT } from '../../shared/windowSlashCommands.js';
import { MCP_APP_RETENTION_V2_ARGUMENT } from '../../shared/mcpAppRetentionFlag.js';
import { networkFileKeyArguments } from '../networkFileKey.js';
import { mcpAppRetentionV2Enabled } from '../mcp-apps/retentionV2Flag.js';
import {
  createVoiceGlobalShortcutSupportedArgument,
  supportsGlobalVoiceShortcut,
} from '../../shared/voiceInputData.js';
import { isHostClientMode } from '../host-client-mode.js';
import { installExternalLinkGuards } from '../secondary-windows.js';
import { installSelectionContextMenu } from '../selection-context-menu.js';
import { applyAppearanceToWindow } from '../appearance-settings-ipc.js';
import { markRsbWindowWebContentsId } from './registry.js';
import { installWindowHiddenBroadcast } from '../windowHiddenBroadcast.js';
import { installWindowNavigationGestures } from '../windowNavigationGestures.js';
import { installMacFullscreenDesyncRecovery } from '../macFullscreenRecovery.js';

const log = createLogger('right-sidebar-window');

export interface SidebarHostWindowOptions {
  query: Record<string, string>;
  stateFile: string;
  defaultWidth: number;
  defaultHeight: number;
  minWidth: number;
  minHeight: number;
  cascadeIndex?: number;
  logLabel: string;
}

const CASCADE_STEP_PX = 28;

export function createSidebarHostWindow(options: SidebarHostWindowOptions): BrowserWindow {
  const platformOptions =
    process.platform === 'darwin'
      ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 12, y: 16 } }
      : { frame: false };
  const bgColor = nativeTheme.shouldUseDarkColors ? '#1f1f1e' : '#f8f8f6';

  const swallowActivationClick = readWindowBehaviorSettings().swallowActivationClick;

  const windowState = windowStateKeeper({
    defaultWidth: options.defaultWidth,
    defaultHeight: options.defaultHeight,
    file: options.stateFile,
    maximize: false,
    fullScreen: false,
  });
  const cascade = (options.cascadeIndex ?? 0) * CASCADE_STEP_PX;

  const win = new BrowserWindow({
    x: windowState.x === undefined ? undefined : windowState.x + cascade,
    y: windowState.y === undefined ? undefined : windowState.y + cascade,
    width: windowState.width,
    height: windowState.height,
    minWidth: options.minWidth,
    minHeight: options.minHeight,
    title: BRAND_NAME,
    icon: app.isPackaged
      ? path.join(process.resourcesPath, 'icon.png')
      : path.join(__dirname, '../../resources/icon.png'),
    autoHideMenuBar: true,
    show: false,
    backgroundColor: bgColor,
    acceptFirstMouse: !swallowActivationClick,
    ...platformOptions,
    webPreferences: {
      preload: path.join(__dirname, 'sidebarWindowPreload.js'),
      additionalArguments: [
        createVoiceGlobalShortcutSupportedArgument(
          supportsGlobalVoiceShortcut(process.platform, process.env),
        ),
        RSB_SHARE_BASE_URL_ARGUMENT + getBuildClientEndpoint('shareBaseUrl'),
        ...(isHostClientMode() ? [HOST_CLIENT_MODE_ARGUMENT] : []),
        ...(mcpAppRetentionV2Enabled ? [MCP_APP_RETENTION_V2_ARGUMENT] : []),
        ...networkFileKeyArguments(),
      ],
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
      webviewTag: true,
    },
  });
  win.on('enter-full-screen', () => {
    if (!win.isDestroyed()) win.webContents.send('fullscreen-change', true);
  });
  win.on('leave-full-screen', () => {
    if (!win.isDestroyed()) win.webContents.send('fullscreen-change', false);
  });
  installMacFullscreenDesyncRecovery(win, {
    windowLabel: options.logLabel,
    trafficLightPosition: { x: 12, y: 16 },
    minSize: { width: options.minWidth, height: options.minHeight },
  });
  markRsbWindowWebContentsId(win.webContents.id);
  markAppContentWindow(win);
  installWindowHiddenBroadcast(win);
  installWindowNavigationGestures(win, { role: 'sidebar' });
  applyAppearanceToWindow(win);
  win.webContents.on('did-finish-load', () => {
    if (win.isDestroyed()) return;
    applyAppearanceToWindow(win);
  });
  installSelectionContextMenu(win);
  windowState.manage(win);

  installExternalLinkGuards(win);

  win.once('ready-to-show', () => {
  });

  const hash = '/sidebar-window';
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    const url = new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
    for (const [key, value] of Object.entries(options.query)) url.searchParams.set(key, value);
    url.hash = hash;
    void win.loadURL(url.toString());
  } else {
    void win.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`), {
      query: options.query,
      hash,
    });
  }

  log.info(`${options.logLabel} created`);
  return win;
}

export function createRightSidebarWindow(): BrowserWindow {
  return createSidebarHostWindow({
    query: { sidebarWindow: '1' },
    stateFile: 'right-sidebar-window-state.json',
    defaultWidth: 520,
    defaultHeight: 860,
    minWidth: 360,
    minHeight: 480,
    logLabel: 'right-sidebar window',
  });
}
