import { applyMacWindowBackdrop } from './macosDesktopBlur';
import { setWindowsWindowDarkMode } from './windowsWindowDarkMode';

import { BrowserWindow, app, ipcMain, nativeTheme, screen, type Rectangle } from 'electron';
import path from 'node:path';
import { BRAND_NAME } from '@cindy/maker-shared/branding';

import { HOST_CLIENT_MODE_ARGUMENT } from '../shared/windowSlashCommands.js';
import { MCP_APP_RETENTION_V2_ARGUMENT } from '../shared/mcpAppRetentionFlag.js';
import { networkFileKeyArguments } from './networkFileKey.js';
import { mcpAppRetentionV2Enabled } from './mcp-apps/retentionV2Flag.js';
import { isHostClientMode } from './host-client-mode.js';
import { createLogger } from './logger.js';
import { installNewMakerWindowShortcut } from './app-shortcuts/new-maker-window-shortcut.js';
import { isAppContentWindow, markAppContentWindow } from './windowFocusClassifier.js';
import {
  isPointInsideAnyWindow,
  resolveWindowBoundsBeside,
  resolveWindowBoundsNearPoint,
  type ScreenPoint,
} from './windowBounds.js';
import { isRsbWindowWebContentsId } from './right-sidebar-window/registry.js';
import { readWindowBehaviorSettings } from './window-behavior-settings-store.js';
import {
  fitMacBackdropToWindow,
  fitWindowsBackdropToWindow,
  isMacTransparentWindow,
  isWindowsTransparentWindow,
  markMacTransparentWindow,
  markWindowsTransparentWindow,
  resolveMacWindowTransparent,
  resolveVibrancyConfig,
  resolveWindowVibrancyConfig,
  resolveWindowsWindowTransparent,
} from './vibrancyConfig.js';
import {
  createGpuFallbackArgument,
  createWindowBackdropMaterialArgument,
  WINDOW_BACKDROP_MATERIAL_CHANGED_CHANNEL,
} from '../shared/windowBackdrop.js';
import {
  createVoiceGlobalShortcutSupportedArgument,
  supportsGlobalVoiceShortcut,
} from '../shared/voiceInputData.js';
import { isHardwareAccelerationDisabled } from './gpuRenderingPolicy.js';
import type { WindowsBackdropMaterial } from './vibrancyConfig.js';
import { installSelectionContextMenu } from './selection-context-menu.js';
import { applyAppearanceToWindow, installWindowZoomRestoration } from './appearance-settings-ipc.js';
import { installWindowFullscreenStateBroadcast } from './mainWindowFullscreenStartup.js';
import { installMacFullscreenDesyncRecovery } from './macFullscreenRecovery.js';
import { readPluginUiRegions } from './mcp-apps/visibility.js';
import { installWindowsTransparentTitleBar } from './windowsTransparentTitleBar.js';
import { resolveAppThemeIsDark } from './resolved-app-theme.js';
import { readWindowThemeSnapshot } from './window-theme-mode-store.js';
import { sidebarWindowExpansion } from './sidebarWindowExpansion.js';
import { guardAppWindowNavigation, openExternalLink } from './security/appWindowNavigation.js';
import { assertTrustedAppRendererEvent, isTrustedAppRendererEvent } from './security/trustedAppRenderer.js';
import { installWindowHiddenBroadcast } from './windowHiddenBroadcast.js';
import { installScreenLockedBroadcast } from './screenLockedBroadcast.js';
import { installWindowNavigationGestures } from './windowNavigationGestures.js';
import { sendToLiveWindow } from './sendToLiveWindow.js';
import {
  SECONDARY_WINDOW_ASSIGN_CHANNEL,
  SECONDARY_WINDOW_CLAIM_RIGHT_SIDEBAR_CHANNEL,
  SECONDARY_WINDOW_HANDOFF_RIGHT_SIDEBAR_CHANNEL,
  SECONDARY_WINDOW_PRESENTATION_READY_CHANNEL,
  SECONDARY_WINDOW_RENDERER_READY_CHANNEL,
  type SecondaryWindowAssignment,
} from '../shared/secondaryWindow.js';
import {
  findSecondaryWindowForGroupChat,
  findSecondaryWindowForSession,
  getSecondaryAppWindows,
  isSecondaryAppWindow,
  isPrewarmedSecondaryWindow as isUnassignedSecondaryWindow,
  parseSecondaryWindowUrlTarget,
  registerSecondaryAppWindow,
  updateSecondaryWindowVisibleSessions,
} from './secondaryWindowRegistry.js';
import {
  parseClaimRightSidebarSessionId,
  parseRightSidebarHandoffPayload,
  SecondaryWindowRightSidebarCoordinator,
} from './secondaryWindowRightSidebarHandoff.js';
import {
  SecondaryWindowSparePool,
  type SecondaryWindowSpareCompatibility,
} from './secondaryWindowSparePool.js';

const log = createLogger('secondary-windows');

export {
  findSecondaryWindowForGroupChat,
  findSecondaryWindowForSession,
  isSecondaryAppWindow,
  parseSecondaryWindowUrlTarget,
  updateSecondaryWindowVisibleSessions,
};

const OFFSET_PX = 30;
const DEFAULT_WINDOW_SIZE = { width: 1280, height: 800 };

export const NARROW_CHAT_WINDOW_MIN_WIDTH = 360;
export const SECONDARY_WINDOW_MIN_HEIGHT = 420;

let quittingFlag = false;
let secondaryWindowIpcRegistered = false;
let bindForegroundInput: ((win: BrowserWindow) => void) | undefined;
let getMainAppWindow: (() => BrowserWindow | null) | undefined;

interface SecondaryWindowCreateContext {
  platformOptions:
    | { titleBarStyle: 'hidden'; trafficLightPosition: { x: number; y: number } }
    | { frame: false };
  isDark: boolean;
  gpuFallback: boolean;
  bgColor: string;
  winBackdropConfig: ReturnType<typeof resolveVibrancyConfig>;
  windowTransparent: boolean;
  swallowActivationClick: boolean;
  familyId: string;
  compatibility: SecondaryWindowSpareCompatibility;
}

function resolveSecondaryWindowCreateContext(): SecondaryWindowCreateContext {
  const platformOptions =
    process.platform === 'darwin'
      ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 12, y: 16 } }
      : { frame: false as const };
  const persistedTheme =
    process.platform === 'win32' || process.platform === 'darwin'
      ? readWindowThemeSnapshot()
      : null;
  const isDark =
    process.platform === 'win32'
      ? resolveAppThemeIsDark(
          nativeTheme.shouldUseDarkColors,
          persistedTheme?.mode,
          persistedTheme?.resolvedIsDark,
        )
      : nativeTheme.shouldUseDarkColors;
  const gpuFallback = isHardwareAccelerationDisabled();
  const bgColor =
    process.platform === 'darwin' && !gpuFallback
      ? '#00000000'
      : isDark
        ? '#1f1f1e'
        : '#f8f8f6';
  const winBackdropConfig = resolveVibrancyConfig(
    persistedTheme?.familyId ?? 'cindy',
    isDark,
    process.platform,
  );
  const familyId = persistedTheme?.familyId ?? 'cindy';
  const windowTransparent =
    !gpuFallback &&
    (process.platform === 'win32'
      ? resolveWindowsWindowTransparent(winBackdropConfig, persistedTheme?.needsTransparentWindow)
      : process.platform === 'darwin'
        ? resolveMacWindowTransparent(winBackdropConfig, persistedTheme?.needsTransparentWindow)
        : true);
  const swallowActivationClick = readWindowBehaviorSettings().swallowActivationClick;

  return {
    platformOptions,
    isDark,
    gpuFallback,
    bgColor,
    winBackdropConfig,
    windowTransparent,
    swallowActivationClick,
    familyId,
    compatibility: {
      transparent: windowTransparent,
      gpuFallback,
      swallowActivationClick,
    },
  };
}

function applyVibrancyToWindow(win: BrowserWindow, familyId: string, isDark: boolean): void {
  if (win.isDestroyed()) return;
  const requested = resolveWindowVibrancyConfig(win, familyId, isDark, process.platform);
  const config =
    process.platform === 'win32'
      ? fitWindowsBackdropToWindow(requested, isWindowsTransparentWindow(win), isDark)
      : process.platform === 'darwin'
        ? fitMacBackdropToWindow(requested, isMacTransparentWindow(win))
        : requested;

  if (process.platform === 'win32' && config.backgroundMaterial) {
    const withMaterial = win as typeof win & {
      setBackgroundMaterial?: (material: WindowsBackdropMaterial) => void;
    };
    if (withMaterial.setBackgroundMaterial) {
      withMaterial.setBackgroundMaterial(config.backgroundMaterial);
      win.webContents.send(
        WINDOW_BACKDROP_MATERIAL_CHANGED_CHANNEL,
        config.backgroundMaterial,
      );
    }
  }
  setWindowsWindowDarkMode(win, isDark);
  if (process.platform === 'darwin') applyMacWindowBackdrop(win, config);
  else win.setBackgroundColor(config.backgroundColor);
}

export function installExternalLinkGuards(win: BrowserWindow): void {
  guardAppWindowNavigation(win.webContents);
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalLink(url);
    return { action: 'deny' };
  });
}

function createSecondaryBrowserWindow(
  bounds: Partial<Rectangle> & { width: number; height: number },
  ctx: SecondaryWindowCreateContext,
): BrowserWindow {
  const { winBackdropConfig } = ctx;
  const win = new BrowserWindow({
    ...bounds,
    minWidth: NARROW_CHAT_WINDOW_MIN_WIDTH,
    minHeight: SECONDARY_WINDOW_MIN_HEIGHT,
    title: BRAND_NAME,
    icon: app.isPackaged
      ? path.join(process.resourcesPath, 'icon.png')
      : path.join(__dirname, '../../resources/icon.png'),
    autoHideMenuBar: true,
    show: false,
    backgroundColor: ctx.bgColor,
    transparent: ctx.windowTransparent,
    ...(process.platform === 'win32' && winBackdropConfig.backgroundMaterial
      ? {
          backgroundMaterial: winBackdropConfig.backgroundMaterial,
          backgroundColor: winBackdropConfig.backgroundColor,
        }
      : {}),
    ...(process.platform === 'darwin' && !ctx.gpuFallback ? { vibrancy: 'hud' as const } : {}),
    acceptFirstMouse: !ctx.swallowActivationClick,
    ...ctx.platformOptions,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: [
        createWindowBackdropMaterialArgument(winBackdropConfig.backgroundMaterial ?? 'none'),
        createVoiceGlobalShortcutSupportedArgument(
          supportsGlobalVoiceShortcut(process.platform, process.env),
        ),
        ...(isHostClientMode() ? [HOST_CLIENT_MODE_ARGUMENT] : []),
        ...(mcpAppRetentionV2Enabled ? [MCP_APP_RETENTION_V2_ARGUMENT] : []),
        ...networkFileKeyArguments(),
        ...(ctx.gpuFallback ? [createGpuFallbackArgument()] : []),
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
      spellcheck: false,
      backgroundThrottling: false,
      webviewTag: true,
      navigateOnDragDrop: false,
    },
  });
  markAppContentWindow(win);
  bindForegroundInput?.(win);
  installWindowHiddenBroadcast(win);
  installScreenLockedBroadcast(win);
  installWindowNavigationGestures(win, { role: 'main' });
  if (process.platform === 'win32' && ctx.windowTransparent) markWindowsTransparentWindow(win);
  if (process.platform === 'darwin' && ctx.windowTransparent) markMacTransparentWindow(win);
  installWindowsTransparentTitleBar(win);
  applyAppearanceToWindow(win);
  win.webContents.on('did-finish-load', () => {
    if (win.isDestroyed()) return;
    applyAppearanceToWindow(win);
  });
  installWindowZoomRestoration(win);
  installNewMakerWindowShortcut(win);
  installSelectionContextMenu(win);
  installWindowFullscreenStateBroadcast(win, {
    getDisplayBounds: (windowBounds) => screen.getDisplayMatching(windowBounds).bounds,
  });
  installMacFullscreenDesyncRecovery(win, {
    windowLabel: 'secondary',
    trafficLightPosition: { x: 12, y: 16 },
    minSize: { width: NARROW_CHAT_WINDOW_MIN_WIDTH, height: SECONDARY_WINDOW_MIN_HEIGHT },
    shouldShowWindowButtons: () => {
      const regions = readPluginUiRegions(win);
      return regions.workspace && regions.windowControls;
    },
  });
  installExternalLinkGuards(win);
  return win;
}

function loadBootPage(
  win: BrowserWindow,
  params: {
    spare?: boolean;
    sessionId?: string;
    deviceId?: string | null;
    messageClientId?: string | null;
  },
): void {
  const hash = '/cc-agent/boot';
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    const url = new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
    url.searchParams.set('secondaryWindow', '1');
    if (params.spare) url.searchParams.set('spare', '1');
    if (params.sessionId) url.searchParams.set('bootSession', params.sessionId);
    if (params.deviceId) url.searchParams.set('bootDevice', params.deviceId);
    if (params.messageClientId) url.searchParams.set('bootMessage', params.messageClientId);
    url.hash = hash;
    void win.loadURL(url.toString());
  } else {
    void win.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`), {
      query: {
        secondaryWindow: '1',
        ...(params.spare ? { spare: '1' } : {}),
        ...(params.sessionId ? { bootSession: params.sessionId } : {}),
        ...(params.deviceId ? { bootDevice: params.deviceId } : {}),
        ...(params.messageClientId ? { bootMessage: params.messageClientId } : {}),
      },
      hash,
    });
  }
}

const sparePool = new SecondaryWindowSparePool({
  createSpareWindow: () => {
    const ctx = resolveSecondaryWindowCreateContext();
    const win = createSecondaryBrowserWindow({ width: 1280, height: 800 }, ctx);
    loadBootPage(win, { spare: true });
    return { win, compatibility: ctx.compatibility };
  },
  isQuitting: () => quittingFlag,
});

const rightSidebarCoordinator = new SecondaryWindowRightSidebarCoordinator({
  getLiveAppContentWindows: () => [...getSecondaryAppWindows()],
  sendToWindow: (win, channel, payload) => {
    sendToLiveWindow(win, channel, payload);
  },
});

export function isPrewarmedSecondaryWindow(win: BrowserWindow | null | undefined): boolean {
  return isUnassignedSecondaryWindow(win);
}

export function prewarmSecondaryWindow(): void {
  sparePool.prewarm();
}

export function destroySecondaryWindowSpare(): void {
  sparePool.destroySpare();
}

export function disposeSecondaryWindowSpare(): void {
  quittingFlag = true;
  sparePool.dispose();
}

export function registerSecondaryWindowIpc(deps?: {
  bindForegroundInput?: (win: BrowserWindow) => void;
  getMainWindow?: () => BrowserWindow | null;
  getDetachedSidebarForSession?: (sessionId: string) => BrowserWindow | null;
  closeDetachedSidebarForSession?: (sessionId: string) => boolean;
}): void {
  if (deps) {
    const { getMainWindow, bindForegroundInput: bindInput, ...detached } = deps;
    bindForegroundInput = bindInput;
    getMainAppWindow = getMainWindow;
    rightSidebarCoordinator.configure({
      ...detached,
      getLiveAppContentWindows: () => {
        const main = getMainWindow?.();
        const secondary = getSecondaryAppWindows();
        return main ? [main, ...secondary] : [...secondary];
      },
    });
  }
  if (secondaryWindowIpcRegistered) return;
  secondaryWindowIpcRegistered = true;

  ipcMain.on(SECONDARY_WINDOW_RENDERER_READY_CHANNEL, (event) => {
    if (!isTrustedAppRendererEvent(event)) return;
    sparePool.markRendererReady(event.sender);
  });

  ipcMain.on(SECONDARY_WINDOW_PRESENTATION_READY_CHANNEL, (event, assignmentId: unknown) => {
    if (!isTrustedAppRendererEvent(event)) return;
    if (
      typeof assignmentId !== 'number' ||
      !Number.isSafeInteger(assignmentId) ||
      assignmentId < 0
    ) {
      return;
    }
    sparePool.markPresentationReady(event.sender, assignmentId);
  });

  ipcMain.handle(SECONDARY_WINDOW_CLAIM_RIGHT_SIDEBAR_CHANNEL, (event, sessionIdRaw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const sessionId = parseClaimRightSidebarSessionId(sessionIdRaw);
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    if (!isSecondaryAppWindow(senderWin)) {
      return { reveal: false, snapshot: null };
    }
    return rightSidebarCoordinator.claimForSecondaryWindow(senderWin, sessionId);
  });

  ipcMain.handle(SECONDARY_WINDOW_HANDOFF_RIGHT_SIDEBAR_CHANNEL, (event, payloadRaw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const payload = parseRightSidebarHandoffPayload(payloadRaw);
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    return rightSidebarCoordinator.receiveHandoffFromWindow(senderWin, payload);
  });
}

function readStandaloneBounds(win: BrowserWindow | null | undefined): Rectangle | null {
  return win && !win.isDestroyed() && typeof win.getBounds === 'function'
    ? sidebarWindowExpansion.getStandaloneBounds(win, screen)
    : null;
}

function resolveTargetBounds(
  sourceWindow: BrowserWindow | null,
  anchorPoint?: ScreenPoint,
): Partial<Rectangle> & { width: number; height: number } {
  const base = readStandaloneBounds(sourceWindow);
  if (sourceWindow && base && !anchorPoint && isRsbWindowWebContentsId(sourceWindow.webContents.id)) {
    const neighbor = sourceWindow.getBounds();
    return resolveWindowBoundsBeside(
      neighbor,
      readStandaloneBounds(getMainAppWindow?.()) ?? DEFAULT_WINDOW_SIZE,
      screen.getDisplayMatching(neighbor).workArea,
    );
  }
  const requestedSize = base
    ? { width: base.width, height: base.height }
    : DEFAULT_WINDOW_SIZE;
  return anchorPoint
    ? resolveWindowBoundsNearPoint(
        anchorPoint,
        requestedSize,
        screen.getDisplayNearestPoint(anchorPoint).workArea,
      )
    : base
      ? { x: base.x + OFFSET_PX, y: base.y + OFFSET_PX, ...requestedSize }
      : requestedSize;
}

function applyBoundsToWindow(
  win: BrowserWindow,
  bounds: Partial<Rectangle> & { width: number; height: number },
): void {
  if (typeof bounds.x === 'number' && typeof bounds.y === 'number') {
    if (typeof win.setBounds === 'function') {
      win.setBounds({
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.round(bounds.width),
        height: Math.round(bounds.height),
      });
    }
    return;
  }
  if (typeof win.setSize === 'function') {
    win.setSize(Math.round(bounds.width), Math.round(bounds.height));
  }
}

export function openSessionInNewWindow(
  sessionId: string,
  sourceWindow: BrowserWindow | null,
  deviceId?: string | null,
  anchorPoint?: ScreenPoint,
  messageClientId?: string | null,
): void {
  const createdAt = performance.now();
  const ctx = resolveSecondaryWindowCreateContext();
  const bounds = resolveTargetBounds(sourceWindow, anchorPoint);

  const assigned = sparePool.assignReadySpare(ctx.compatibility, (win, assignmentId) => {
    applyBoundsToWindow(win, bounds);
    applyAppearanceToWindow(win);
    applyVibrancyToWindow(win, ctx.familyId, ctx.isDark);
    registerSecondaryAppWindow(win, {
      bootSession: sessionId,
      bootDeviceId: deviceId ?? null,
    });
    rightSidebarCoordinator.onSecondaryWindowOpened(win, sessionId);

    const assignment: SecondaryWindowAssignment = {
      assignmentId,
      sessionId,
      deviceId: deviceId ?? null,
      messageClientId: messageClientId ?? null,
    };
    sendToLiveWindow(win, SECONDARY_WINDOW_ASSIGN_CHANNEL, assignment);
    log.info('opened session in prewarmed secondary window', { sessionId, assignmentId });
    return (trigger) => {
      win.show();
      if (typeof win.focus === 'function') win.focus();
      log.info('secondary window visible', {
        sessionId,
        trigger,
        hot: true,
        elapsedMs: Math.round(performance.now() - createdAt),
      });
    };
  });
  if (assigned) return;

  const win = createSecondaryBrowserWindow(bounds, ctx);
  registerSecondaryAppWindow(win, {
    bootSession: sessionId,
    bootDeviceId: deviceId ?? null,
  });
  rightSidebarCoordinator.onSecondaryWindowOpened(win, sessionId);

  let shown = false;
  const showWindow = (trigger: 'did-finish-load' | 'ready-to-show'): void => {
    if (shown || win.isDestroyed()) return;
    shown = true;
    win.webContents.setBackgroundThrottling?.(true);
    win.show();
    log.info('secondary window visible', {
      sessionId,
      trigger,
      hot: false,
      elapsedMs: Math.round(performance.now() - createdAt),
    });
  };
  win.webContents.once('did-finish-load', () => showWindow('did-finish-load'));
  win.once('ready-to-show', () => showWindow('ready-to-show'));

  loadBootPage(win, { sessionId, deviceId, messageClientId });

  log.info('opened session in new window', { sessionId });
}

export function openSessionInNewWindowIfDroppedOutside(
  sessionId: string,
  mainWindow: BrowserWindow | null,
  sourceWindow: BrowserWindow | null,
  deviceId?: string | null,
): boolean {
  const point = screen.getCursorScreenPoint();
  const appWindowBounds = BrowserWindow.getAllWindows()
    .filter((win) => isAppContentWindow(win) && win.isVisible() && !win.isMinimized())
    .map((win) => win.getBounds());
  if (isPointInsideAnyWindow(point, appWindowBounds)) return false;

  openSessionInNewWindow(sessionId, sourceWindow ?? mainWindow, deviceId, point);
  return true;
}

export function applyVibrancyToSecondaryWindows(familyId: string, isDark: boolean): void {
  for (const win of getSecondaryAppWindows()) {
    applyVibrancyToWindow(win, familyId, isDark);
  }
}

export function __resetSecondaryWindowsForTests(): void {
  quittingFlag = false;
  bindForegroundInput = undefined;
  getMainAppWindow = undefined;
  sparePool.destroySpare();
  rightSidebarCoordinator.resetForTests();
}
