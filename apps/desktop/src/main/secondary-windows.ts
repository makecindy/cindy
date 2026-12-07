import { applyMacWindowBackdrop } from './macosDesktopBlur';
import { setWindowsWindowDarkMode } from './windowsWindowDarkMode';
/**
 * secondary-windows —— 「在新窗口打开」会话多开功能的主进程侧。
 *
 * 对标 Codex 的多开:右键会话「在新窗口打开」→ 新建(或复用后台预热的 spare)一个
 * **完整 MainLayout 窗口**, 启动即定位到该 session。每个窗口都是独立、完整的应用窗口
 * (可拖动 / 触发系统贴边分屏),用户可以四角各钉一个会话同时盯多个 agent。
 *
 * 为什么这么简单:agent 事件早已通过 maker:event 广播给**所有**已指派的 BrowserWindow
 * (见 maker-ipc/register.ts / broadcastTargets.ts),新开的窗口加载同一 renderer 即自动
 * 同步消息流。
 *
 * 性能与体验增强:
 *  - 单扇后台预热 spare 副窗(secondaryWindowSparePool.ts,遵循安全规范 §3.1):主窗首帧稳定
 *    后后台待命,点击「在新窗口打开」时跳过进程冷启、bundle 解析、Auth 与 LocalDbGate,
 *    直接设 bounds + assign IPC + presentation-ready 后 show+focus。
 *  - 右侧栏归属移交(secondaryWindowRightSidebarHandoff.ts):若目标任务在老窗口(含主窗、
 *    其它副窗或主窗 detached 独立侧栏子窗口)正开着右侧栏,新窗口接管展示右侧栏,老窗口自动
 *    关闭右侧栏并释放独占资源(webview / terminal PTY),且不覆写任务的展开偏好。
 *  - 新窗初始尺寸取源窗口的 standalone bounds(sidebarWindowExpansion.getStandaloneBounds),
 *    避免源窗口因侧栏扩宽后,新窗口复制扩宽尺寸并在展开侧栏时再次双重扩宽。
 */

import { BrowserWindow, app, ipcMain, nativeTheme, screen, shell, type Rectangle } from 'electron';
import path from 'node:path';
import { BRAND_NAME } from '@cindy/maker-shared/branding';

import { HOST_CLIENT_MODE_ARGUMENT } from '../shared/windowSlashCommands.js';
import { isHostClientMode } from './host-client-mode.js';
import { createLogger } from './logger.js';
import { installNewMakerWindowShortcut } from './app-shortcuts/new-maker-window-shortcut.js';
import { isAppContentWindow, markAppContentWindow } from './windowFocusClassifier.js';
import {
  isPointInsideAnyWindow,
  resolveWindowBoundsNearPoint,
  type ScreenPoint,
} from './windowBounds.js';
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
import { assertTrustedAppRendererEvent, isTrustedAppRendererEvent } from './security/trustedAppRenderer.js';
import { installWindowHiddenBroadcast } from './windowHiddenBroadcast.js';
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

// 副窗相对主窗右下错开的像素,让用户一眼看出弹出了新窗(而非严丝合缝盖住主窗)。
const OFFSET_PX = 30;

// 副窗默认折叠侧栏，定位是并排盯任务/群聊的窄窗；最小尺寸低于主窗(800×600)一半宽度，
// 对齐 sidebar-tab-window 的 360×420 下限（DESIGN.md §8）。
export const SECONDARY_WINDOW_MIN_WIDTH = 360;
export const SECONDARY_WINDOW_MIN_HEIGHT = 420;

let quittingFlag = false;
let secondaryWindowIpcRegistered = false;
let bindForegroundInput: ((win: BrowserWindow) => void) | undefined;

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
  // frame 配置复刻主窗(bootstrap-electron.ts createWindow): Mac 隐藏标题栏留红绿灯,
  // Windows 无边框 + 自绘标题栏。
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
  // Windows: a transparent window flickers under a system backdrop.
  // macOS: a transparent window triggers high WindowServer GPU usage (#11670) while
  // `transparent: false` + `vibrancy: 'hud'` preserves behind-window vibrancy (see vibrancyConfig).
  // Software-rendering GPU fallback also disables window transparency and vibrancy to prevent compositor artifacts.
  const windowTransparent =
    !gpuFallback &&
    (process.platform === 'win32'
      ? resolveWindowsWindowTransparent(winBackdropConfig, persistedTheme?.needsTransparentWindow)
      : process.platform === 'darwin'
        ? resolveMacWindowTransparent(winBackdropConfig, persistedTheme?.needsTransparentWindow)
        : true);
  // 副窗同样读一次 window-behavior 设置,和主窗保持 acceptFirstMouse 一致——否则
  // macOS 上用户关掉开关重启后, 主窗一次点击透传但副窗仍被 Electron 默认 false
  // 吞掉, 同 app 内两类窗口体验不一致。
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

  // Windows 11:副窗口与主窗口一致地应用 acrylic/mica 材质;切回非 CINDY family 时
  // config.backgroundMaterial 为 'none',显式复位,避免会话副窗口残留上一次的毛玻璃材质。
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

// http(s) 外链一律丢给系统浏览器,与主窗 createWindow 的 will-navigate /
// setWindowOpenHandler 守卫保持一致(dev server origin 视为内部允许导航)。
// 导出供其它子窗口(right-sidebar-window)复用同一守卫。
export function installExternalLinkGuards(win: BrowserWindow): void {
  const devOrigin = MAIN_WINDOW_VITE_DEV_SERVER_URL
    ? new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL).origin
    : null;
  const isInternalUrl = (url: string): boolean => {
    if (!devOrigin) return false;
    try {
      return new URL(url).origin === devOrigin;
    } catch {
      return false;
    }
  };
  win.webContents.on('will-navigate', (event, url) => {
    if (isInternalUrl(url)) return;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        event.preventDefault();
        void shell.openExternal(url);
      }
    } catch {
      // ignore
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        void shell.openExternal(url);
      }
    } catch {
      // ignore
    }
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
    minWidth: SECONDARY_WINDOW_MIN_WIDTH,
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
      // 会话副窗包含完整内嵌右侧栏(内置浏览器 / HTML 预览 / 插件视图)；安全选项由
      // 全局 webview-security.ts 在 will-attach-webview 阶段统一强制覆盖。
      webviewTag: true,
      // A task drag that misses a renderer drop target must never navigate the
      // application window to the dragged plain-text fallback.
      navigateOnDragDrop: false,
    },
  });
  markAppContentWindow(win);
  bindForegroundInput?.(win);
  installWindowHiddenBroadcast(win);
  installWindowNavigationGestures(win, { role: 'main' });
  if (process.platform === 'win32' && ctx.windowTransparent) markWindowsTransparentWindow(win);
  if (process.platform === 'darwin' && ctx.windowTransparent) markMacTransparentWindow(win);
  installWindowsTransparentTitleBar(win);
  applyAppearanceToWindow(win);
  win.webContents.on('did-finish-load', () => {
    if (win.isDestroyed()) return;
    applyAppearanceToWindow(win);
  });
  // 副窗先落在 /cc-agent/boot 网关路由，再由 renderer 导航到 canonical route
  // （后续选择任务也可能再次 hash 导航）。这些页面内导航不触发 did-finish-load，
  // 需要单独恢复已保存的缩放，否则 Chromium 会沿用该 URL 的旧 zoom 记录。
  installWindowZoomRestoration(win);
  installNewMakerWindowShortcut(win);
  installSelectionContextMenu(win);
  installWindowFullscreenStateBroadcast(win, {
    getDisplayBounds: (windowBounds) => screen.getDisplayMatching(windowBounds).bounds,
  });
  installMacFullscreenDesyncRecovery(win, {
    windowLabel: 'secondary',
    trafficLightPosition: { x: 12, y: 16 },
    minSize: { width: SECONDARY_WINDOW_MIN_WIDTH, height: SECONDARY_WINDOW_MIN_HEIGHT },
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
    // 预热首启阶段关闭节流让 BootGate 快速就绪；renderer-ready 后由 SparePool 切回 true 节流待命。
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

/** 判断窗口当前是否仍是未指派的隐藏预热 spare 副窗。 */
export function isPrewarmedSecondaryWindow(win: BrowserWindow | null | undefined): boolean {
  return isUnassignedSecondaryWindow(win);
}

/** 主窗首帧稳定后后台预热 1 扇隐藏待命的会话副窗。 */
export function prewarmSecondaryWindow(): void {
  sparePool.prewarm();
}

/** 账号切换或主窗关闭时销毁待命 spare，不影响已打开的可见副窗。 */
export function destroySecondaryWindowSpare(): void {
  sparePool.destroySpare();
}

/** 应用退出时释放 spare 与补建定时器。 */
export function disposeSecondaryWindowSpare(): void {
  quittingFlag = true;
  sparePool.dispose();
}

/** 注册副窗预热握手与右侧栏归属移交 IPC(仅本机受信任窗口，不进 device-link 白名单)。 */
export function registerSecondaryWindowIpc(deps?: {
  bindForegroundInput?: (win: BrowserWindow) => void;
  getMainWindow?: () => BrowserWindow | null;
  getDetachedSidebarForSession?: (sessionId: string) => BrowserWindow | null;
  closeDetachedSidebarForSession?: (sessionId: string) => boolean;
}): void {
  if (deps) {
    const { getMainWindow, bindForegroundInput: bindInput, ...detached } = deps;
    bindForegroundInput = bindInput;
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

function resolveTargetBounds(
  mainWindow: BrowserWindow | null,
  anchorPoint?: ScreenPoint,
): Partial<Rectangle> & { width: number; height: number } {
  const base =
    mainWindow && !mainWindow.isDestroyed() && typeof mainWindow.getBounds === 'function'
      ? sidebarWindowExpansion.getStandaloneBounds(mainWindow, screen)
      : null;
  const requestedSize = base
    ? { width: base.width, height: base.height }
    : { width: 1280, height: 800 };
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

/**
 * 新开一个完整应用窗口并定位到指定 session。
 * @param mainWindow 源窗口/主窗口,用来取 standalone bounds 作为新窗初始大小(右下错开);可为 null。
 */
export function openSessionInNewWindow(
  sessionId: string,
  mainWindow: BrowserWindow | null,
  deviceId?: string | null,
  anchorPoint?: ScreenPoint,
  messageClientId?: string | null,
): void {
  const createdAt = performance.now();
  const ctx = resolveSecondaryWindowCreateContext();
  const bounds = resolveTargetBounds(mainWindow, anchorPoint);

  // 优先消费后台预热的 spare 副窗:点击路径只剩设 bounds → 刷外观 → 指派 → 首帧 show+focus。
  const assigned = sparePool.assignReadySpare(ctx.compatibility, (win, assignmentId) => {
    applyBoundsToWindow(win, bounds);
    applyAppearanceToWindow(win);
    applyVibrancyToWindow(win, ctx.familyId, ctx.isDark);
    // E4D:正式指派后加入副窗注册表,供 vibrancy 动态开关与灵动岛优先唤起已有副窗使用。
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
  // E4D:副窗加入注册表,供 vibrancy 动态开关与灵动岛优先唤起已有副窗使用;关闭时移除。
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
  // The boot gate intentionally resolves the session route after the document
  // loads. Showing at did-finish-load lets the user see that the new window
  // was created while that async route/database work continues; ready-to-show
  // remains a fallback for platforms that do not emit the load event first.
  win.webContents.once('did-finish-load', () => showWindow('did-finish-load'));
  win.once('ready-to-show', () => showWindow('ready-to-show'));

  // 副窗启动参数:
  //   ?secondaryWindow=1   —— renderer 据此默认折叠侧栏 + 关闭只关本窗
  //   ?bootSession=<id>    —— 要定位到的 sessionId
  //   ?bootDevice=<id>     —— device-link 远程任务的归属设备(可选)
  // hash 固定落到中性的 /cc-agent/boot 网关路由(SecondaryWindowBootGate):由它
  // 在 renderer 侧调 resolveSessionRoute 解析出 canonical route(普通 / Orca lead /
  // worker)再 navigate。main 端**不**写死 /cc-agent/<id> —— 否则 Orca lead/worker
  // 会退化成单栏(main 不该复刻角色查询,角色路由解析单一来源留在 renderer)。
  loadBootPage(win, { sessionId, deviceId, messageClientId });

  log.info('opened session in new window', { sessionId });
}

/**
 * Open a task only when the native drag ended outside every Cindy app window.
 * The cursor is queried in main so renderer coordinates cannot drift across
 * displays or browser zoom, and existing Cindy windows remain valid targets.
 */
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

// 开关 vibrancy(仅 CINDY 透壁纸)。副窗 renderer 首帧/切 family 时 IPC theme:apply-vibrancy
// → main applyWindowVibrancy → 调主窗 + 本函数(副窗)。
export function applyVibrancyToSecondaryWindows(familyId: string, isDark: boolean): void {
  for (const win of getSecondaryAppWindows()) {
    applyVibrancyToWindow(win, familyId, isDark);
  }
}

/** 仅测试用:重置本地模块级预热/移交状态。 */
export function __resetSecondaryWindowsForTests(): void {
  quittingFlag = false;
  bindForegroundInput = undefined;
  sparePool.destroySpare();
  rightSidebarCoordinator.resetForTests();
}
