import { applyMacWindowBackdrop } from './macosDesktopBlur';
import { setWindowsWindowDarkMode } from './windowsWindowDarkMode';
/**
 * secondary-windows —— 「在新窗口打开」会话多开功能的主进程侧。
 *
 * 对标 Codex 的多开:右键会话「在新窗口打开」→ 新建一个**完整 MainLayout 窗口**,
 * 启动即定位到该 session。每个窗口都是独立、完整的应用窗口(可拖动 / 触发系统贴边
 * 分屏),用户可以四角各钉一个会话同时盯多个 agent。
 *
 * 为什么这么简单:agent 事件早已通过 maker:event 广播给**所有** BrowserWindow
 * (见 maker-ipc/register.ts),新开的窗口加载同一 renderer 即自动同步消息流。所以
 * 多开本身基本是免费的 —— 本模块只负责"按启动参数建一个完整窗口"。
 *
 * 窗口里的标题栏窗口控件(min/max/close)复用主窗那套 TitleBar/WindowControls,
 * 配合 bootstrap-electron 里 window-minimize/maximize/close 改为按 event.sender
 * 解析目标窗口(主窗 close=app.quit、副窗 close=只关自己)。副窗启动参数带
 * `?secondaryWindow=1`,renderer 据此默认折叠侧栏 + 关闭走"只关本窗"语义。
 */

import { BrowserWindow, app, nativeTheme, screen, shell } from 'electron';
import path from 'node:path';
import { BRAND_NAME } from '@cindy/maker-shared/branding';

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
import {
  findSecondaryWindowForGroupChat,
  findSecondaryWindowForSession,
  getSecondaryAppWindows,
  isSecondaryAppWindow,
  parseSecondaryWindowUrlTarget,
  registerSecondaryAppWindow,
  updateSecondaryWindowVisibleSessions,
} from './secondaryWindowRegistry.js';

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
      const protocol = new URL(url).protocol;
      if (protocol === 'http:' || protocol === 'https:') {
        event.preventDefault();
        void shell.openExternal(url);
      }
    } catch {
      // malformed URL — 不拦截
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isInternalUrl(url)) return { action: 'allow' };
    try {
      const protocol = new URL(url).protocol;
      if (protocol === 'http:' || protocol === 'https:') {
        void shell.openExternal(url);
      }
    } catch {
      // ignore
    }
    return { action: 'deny' };
  });
}

/**
 * 新开一个完整应用窗口并定位到指定 session。
 * @param mainWindow 主窗口,用来取当前 bounds 作为新窗初始大小(右下错开);可为 null。
 */
export function openSessionInNewWindow(
  sessionId: string,
  mainWindow: BrowserWindow | null,
  deviceId?: string | null,
  anchorPoint?: ScreenPoint,
  messageClientId?: string | null,
): void {
  const createdAt = performance.now();
  // frame 配置复刻主窗(bootstrap-electron.ts createWindow): Mac 隐藏标题栏留红绿灯,
  // Windows 无边框 + 自绘标题栏。
  const platformOptions =
    process.platform === 'darwin'
      ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 12, y: 16 } }
      : { frame: false };
  const persistedTheme =
    process.platform === 'win32' || process.platform === 'darwin'
      ? readWindowThemeSnapshot()
      : null;
  const isDark = process.platform === 'win32'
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

  const base = mainWindow && !mainWindow.isDestroyed() ? mainWindow.getBounds() : null;
  const requestedSize = base
    ? { width: base.width, height: base.height }
    : { width: 1280, height: 800 };
  const bounds = anchorPoint
    ? resolveWindowBoundsNearPoint(
        anchorPoint,
        requestedSize,
        screen.getDisplayNearestPoint(anchorPoint).workArea,
      )
    : base
      ? { x: base.x + OFFSET_PX, y: base.y + OFFSET_PX, ...requestedSize }
      : requestedSize;

  // 副窗同样读一次 window-behavior 设置,和主窗保持 acceptFirstMouse 一致——否则
  // macOS 上用户关掉开关重启后, 主窗一次点击透传但副窗仍被 Electron 默认 false
  // 吞掉, 同 app 内两类窗口体验不一致。
  const swallowActivationClick = readWindowBehaviorSettings().swallowActivationClick;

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
    backgroundColor: bgColor,
    transparent: windowTransparent,
    ...(process.platform === 'win32' && winBackdropConfig.backgroundMaterial
      ? {
          backgroundMaterial: winBackdropConfig.backgroundMaterial,
          backgroundColor: winBackdropConfig.backgroundColor,
        }
      : {}),
    ...(process.platform === 'darwin' && !gpuFallback ? { vibrancy: 'hud' as const } : {}),
    acceptFirstMouse: !swallowActivationClick,
    ...platformOptions,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: [
        createWindowBackdropMaterialArgument(winBackdropConfig.backgroundMaterial ?? 'none'),
        createVoiceGlobalShortcutSupportedArgument(
          supportsGlobalVoiceShortcut(process.platform, process.env),
        ),
        ...(gpuFallback ? [createGpuFallbackArgument()] : []),
      ],
      spellcheck: false,
      // A task drag that misses a renderer drop target must never navigate the
      // application window to the dragged plain-text fallback.
      navigateOnDragDrop: false,
    },
  });
  markAppContentWindow(win);
  if (process.platform === 'win32' && windowTransparent) markWindowsTransparentWindow(win);
  if (process.platform === 'darwin' && windowTransparent) markMacTransparentWindow(win);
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
    getDisplayBounds: (bounds) => screen.getDisplayMatching(bounds).bounds,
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
  // E4D:副窗加入注册表,供 vibrancy 动态开关与灵动岛优先唤起已有副窗使用;关闭时移除。
  registerSecondaryAppWindow(win, {
    bootSession: sessionId,
    bootDeviceId: deviceId ?? null,
  });

  installExternalLinkGuards(win);

  let shown = false;
  const showWindow = (trigger: 'did-finish-load' | 'ready-to-show'): void => {
    if (shown || win.isDestroyed()) return;
    shown = true;
    win.show();
    log.info('secondary window visible', {
      sessionId,
      trigger,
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
  const hash = '/cc-agent/boot';
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    const url = new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
    url.searchParams.set('secondaryWindow', '1');
    url.searchParams.set('bootSession', sessionId);
    if (deviceId) url.searchParams.set('bootDevice', deviceId);
    if (messageClientId) url.searchParams.set('bootMessage', messageClientId);
    url.hash = hash;
    void win.loadURL(url.toString());
  } else {
    void win.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`), {
      query: {
        secondaryWindow: '1',
        bootSession: sessionId,
        ...(deviceId ? { bootDevice: deviceId } : {}),
        ...(messageClientId ? { bootMessage: messageClientId } : {}),
      },
      hash,
    });
  }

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
    if (win.isDestroyed()) continue;
    const requested = resolveWindowVibrancyConfig(win, familyId, isDark, process.platform);
    const config =
      process.platform === 'win32'
        ? fitWindowsBackdropToWindow(requested, isWindowsTransparentWindow(win))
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
}
