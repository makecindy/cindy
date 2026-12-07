import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface MockSecondaryWindowInstance {
  destroyed: boolean;
  focused: boolean;
  minimized: boolean;
  currentUrl: string;
  listeners: Map<string, Array<(...args: unknown[]) => void>>;
  webContentsListeners: Map<string, Array<(...args: unknown[]) => void>>;
  webContents: {
    on: ReturnType<typeof vi.fn>;
    once: ReturnType<typeof vi.fn>;
    setWindowOpenHandler: ReturnType<typeof vi.fn>;
    getURL: () => string;
  };
  on: ReturnType<typeof vi.fn>;
  once: ReturnType<typeof vi.fn>;
  isDestroyed: () => boolean;
  isFocused: () => boolean;
  isMinimized: () => boolean;
  emit: (event: string, ...args: unknown[]) => void;
  emitWebContents: (event: string, ...args: unknown[]) => void;
}

const mocks = vi.hoisted(() => ({
  loadURL: vi.fn(),
  loadFile: vi.fn(),
  installWindowZoomRestoration: vi.fn(),
  browserWindowOptions: [] as Array<Record<string, unknown>>,
  readWindowThemeSnapshot: vi.fn<() => { mode: string; needsTransparentWindow?: boolean } | null>(() => null),
  createdWindows: [] as MockSecondaryWindowInstance[],
}));
vi.mock('electron', () => ({
  BrowserWindow: class {
    destroyed = false;
    focused = false;
    minimized = false;
    currentUrl = '';
    listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    webContentsListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    webContents = {
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        const list = this.webContentsListeners.get(event) ?? [];
        list.push(listener);
        this.webContentsListeners.set(event, list);
      }),
      once: vi.fn(),
      isDestroyed: () => this.destroyed,
      send: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      getURL: () => this.currentUrl,
    };
    on = vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
    });
    once = vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
    });
    isDestroyed = () => this.destroyed;
    isFocused = () => this.focused;
    isMinimized = () => this.minimized;
    isVisible = () => false;
    emit = (event: string, ...args: unknown[]) => {
      if (event === 'closed') this.destroyed = true;
      for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args);
    };
    emitWebContents = (event: string, ...args: unknown[]) => {
      for (const listener of [...(this.webContentsListeners.get(event) ?? [])]) listener(...args);
    };
    hookWindowMessage = vi.fn();
    loadURL = mocks.loadURL;
    loadFile = mocks.loadFile;
    constructor(options: Record<string, unknown>) {
      mocks.browserWindowOptions.push(options);
      mocks.createdWindows.push(this);
    }
  },
  app: { isPackaged: false },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  nativeTheme: { shouldUseDarkColors: false },
  screen: {},
  shell: {},
}));
vi.mock('../logger.js', () => ({ createLogger: () => ({ info: vi.fn() }) }));
vi.mock('../app-shortcuts/new-maker-window-shortcut.js', () => ({
  installNewMakerWindowShortcut: vi.fn(),
}));
vi.mock('../windowFocusClassifier.js', () => ({
  markAppContentWindow: vi.fn(),
  isAppContentWindow: vi.fn(),
}));
vi.mock('../window-behavior-settings-store.js', () => ({
  readWindowBehaviorSettings: () => ({ swallowActivationClick: false }),
}));
vi.mock('../selection-context-menu.js', () => ({ installSelectionContextMenu: vi.fn() }));
vi.mock('../appearance-settings-ipc.js', () => ({
  applyAppearanceToWindow: vi.fn(),
  installWindowZoomRestoration: mocks.installWindowZoomRestoration,
}));
vi.mock('../mainWindowFullscreenStartup.js', () => ({
  installWindowFullscreenStateBroadcast: vi.fn(),
}));
vi.mock('../macFullscreenRecovery.js', () => ({
  installMacFullscreenDesyncRecovery: vi.fn(),
}));
vi.mock('../window-theme-mode-store.js', () => ({
  readWindowThemeSnapshot: () => mocks.readWindowThemeSnapshot(),
}));

import {
  __resetSecondaryWindowsForTests,
  findSecondaryWindowForGroupChat,
  findSecondaryWindowForSession,
  openSessionInNewWindow,
  registerSecondaryWindowIpc,
  updateSecondaryWindowVisibleSessions,
} from '../secondary-windows';
import { sidebarWindowExpansion } from '../sidebarWindowExpansion';
import {
  configureGpuRenderingPolicy,
  resetActiveGpuRenderingPolicyForTest,
} from '../gpuRenderingPolicy';
import { createGpuFallbackArgument } from '../../shared/windowBackdrop';
import { createVoiceGlobalShortcutSupportedArgument } from '../../shared/voiceInputData';
import type { BrowserWindow } from 'electron';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.browserWindowOptions.length = 0;
  mocks.readWindowThemeSnapshot.mockReturnValue(null);
  mocks.createdWindows.length = 0;
  vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');
});
afterEach(() => {
  for (const win of mocks.createdWindows) {
    if (!win.destroyed) win.emit('closed');
  }
  mocks.createdWindows.length = 0;
  resetActiveGpuRenderingPolicyForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('session window link targets', () => {
  it('binds the configured foreground input observer to the new app window', () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173/');
    const bindForegroundInput = vi.fn();
    registerSecondaryWindowIpc({ bindForegroundInput });
    try {
      openSessionInNewWindow('task', null);
      expect(bindForegroundInput).toHaveBeenCalledExactlyOnceWith(mocks.createdWindows[0]);
    } finally {
      __resetSecondaryWindowsForTests();
    }
  });

  it('encodes remote device and message anchors into the development window URL', () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173/');
    openSessionInNewWindow('task/1', null, 'remote-device', undefined, 'message/1?x=2&y=3');
    const url = new URL(mocks.loadURL.mock.calls[0]![0]);
    expect(url.hash).toBe('#/cc-agent/boot');
    expect(url.searchParams.get('bootSession')).toBe('task/1');
    expect(url.searchParams.get('bootDevice')).toBe('remote-device');
    expect(url.searchParams.get('bootMessage')).toBe('message/1?x=2&y=3');
    expect(url.searchParams.get('y')).toBeNull();
  });

  it('passes the same target to packaged windows and keeps existing callers compatible', () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined);
    openSessionInNewWindow('task', null, 'remote-device', undefined, 'message');
    expect(mocks.loadFile.mock.calls[0]![1]).toEqual({
      query: {
        secondaryWindow: '1',
        bootSession: 'task',
        bootDevice: 'remote-device',
        bootMessage: 'message',
      },
      hash: '/cc-agent/boot',
    });
    openSessionInNewWindow('local-task', null);
    expect(mocks.loadFile.mock.calls[1]![1].query).toEqual({
      secondaryWindow: '1',
      bootSession: 'local-task',
    });
  });

  // 副窗从 /cc-agent/boot 导航到 canonical route（以及后续切换任务）都是页面内
  // hash 导航，不会触发 did-finish-load。漏装这个 hook 的后果是副窗切任务后
  // 缩放掉回该 URL 的旧记录，用户看到字体变小。
  it('installs zoom restoration for the boot-route in-page navigation', () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined);
    openSessionInNewWindow('task', null);
    expect(mocks.installWindowZoomRestoration).toHaveBeenCalledOnce();
  });

  // 拖出/新开的会话副窗定位为窄陪伴窗（DESIGN.md §8），不能沿用主窗 800×600 下限。
  it('allows dragged-out secondary windows to shrink to a compact 360x420 floor', () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined);
    openSessionInNewWindow('task', null);
    expect(mocks.browserWindowOptions[0]).toMatchObject({
      minWidth: 360,
      minHeight: 420,
    });
  });

  // Regression (#11670): macOS secondary windows previously passed `transparent: true` unconditionally
  // (causing WindowServer GPU overhead) and omitted initial `vibrancy: 'hud'`, which left
  // `contentOpaque = 1` when switched to `transparent: false`. Existing tests only checked URL/zoom.
  it('uses a non-transparent macOS window with hud vibrancy by default and respects persisted transparent hint', () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');

    openSessionInNewWindow('task-default', null);
    expect(mocks.browserWindowOptions[0]).toMatchObject({
      transparent: false,
      backgroundColor: '#00000000',
      vibrancy: 'hud',
    });

    mocks.readWindowThemeSnapshot.mockReturnValue({ mode: 'dark', needsTransparentWindow: true });
    openSessionInNewWindow('task-transparent', null);
    expect(mocks.browserWindowOptions[1]).toMatchObject({
      transparent: true,
      backgroundColor: '#00000000',
      vibrancy: 'hud',
    });
  });

  // 回归（P0-4 × #13221）：软件渲染 GPU 回退启用时，即使持久化了 macOS needsTransparentWindow=true，
  // 副窗口也必须关闭 transparent 与 hud vibrancy 并使用不透明底色，同时传递 gpuFallback 启动参数。
  // 覆盖缺口：上方用例仅验证正常硬件加速路径，未覆盖 gpuFallback 与 #13221 macOS 透明/vibrancy 选项的叠加。
  // 最小失败输入与 tier：unit，darwin + needsTransparentWindow=true + XDT_DISABLE_HARDWARE_ACCELERATION=1。
  it('disables macOS transparency and hud vibrancy for secondary windows when GPU fallback is active', () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    mocks.readWindowThemeSnapshot.mockReturnValue({ mode: 'light', needsTransparentWindow: true });
    configureGpuRenderingPolicy({
      platform: 'darwin',
      env: { XDT_DISABLE_HARDWARE_ACCELERATION: '1' },
      commandLine: { appendSwitch: vi.fn() },
      disableHardwareAcceleration: vi.fn(),
    });

    openSessionInNewWindow('task-gpu-fallback', null);
    const options = mocks.browserWindowOptions[0]!;
    expect(options).toMatchObject({
      transparent: false,
      backgroundColor: '#f8f8f6',
    });
    expect(options.vibrancy).toBeUndefined();
    expect((options.webPreferences as { additionalArguments?: string[] }).additionalArguments).toContain(
      createGpuFallbackArgument(),
    );
  });

  // 测试价值:
  // - 生产入口与可观察结果: openSessionInNewWindow 的 BrowserWindow webPreferences；验证会话副窗具备完整
  //   Electron 安全边界（sandbox/contextIsolation/webSecurity/navigateOnDragDrop:false）且开启 webviewTag，
  //   使新窗口内嵌右侧栏的内置浏览器/预览/插件 webview 可正常挂载。
  // - Bug／规则依据: docs/dev-rules/electron-security-and-process-boundaries.md §3；此前副窗遗漏 webviewTag:true
  //   导致带右侧栏浏览器页签的任务在新窗口打开后无法渲染 webview。
  // - 现有覆盖缺口: 此前仅测 URL 与 macOS 外观选项，未断言副窗 webPreferences 安全基线与 webviewTag。
  // - 最小失败输入: openSessionInNewWindow('task-rsb', null) 读取 BrowserWindow 构造选项。
  // - tier: unit（纯内存 Electron mock）。
  it('enables webviewTag with explicit Electron security webPreferences on secondary windows', () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined);
    openSessionInNewWindow('task-rsb', null);
    expect(mocks.browserWindowOptions[0]?.webPreferences).toMatchObject({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      plugins: false,
      webviewTag: true,
      navigateOnDragDrop: false,
    });
  });

  // 测试价值:
  // - 生产入口与可观察结果: openSessionInNewWindow + sidebarWindowExpansion；验证当来源窗口因打开右侧栏处于
  //   扩宽态时，新窗口初始宽度取来源窗口未扩宽的 standalone 尺寸，而非复制已扩宽尺寸导致新窗再扩宽一次。
  // - Bug／规则依据: 带右侧栏任务在新窗口打开时应避免窗口双重扩宽。
  // - 现有覆盖缺口: 此前未覆盖 sourceWindow 处于 sidebarWindowExpansion 扩宽态时开副窗的初始 bounds。
  // - 最小失败输入: sourceWindow 原始宽 1000，因右栏扩宽 400 至 1400 后调 openSessionInNewWindow('task-rsb', sourceWin)。
  // - tier: unit（纯内存 Electron mock）。
  it('uses standalone bounds when source window is expanded for its right sidebar', () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined);
    let bounds = { x: 100, y: 80, width: 1000, height: 760 };
    const sourceWin = {
      isDestroyed: () => false,
      isMaximized: () => false,
      isFullScreen: () => false,
      isSimpleFullScreen: () => false,
      getBounds: () => ({ ...bounds }),
      setBounds: (next: typeof bounds) => {
        bounds = { ...next };
      },
      once: vi.fn(),
    } as unknown as BrowserWindow;
    const workArea = { x: 0, y: 0, width: 2560, height: 1440 };

    sidebarWindowExpansion.update(sourceWin, 400, workArea);
    expect(bounds.width).toBe(1400);

    try {
      openSessionInNewWindow('task-rsb', sourceWin);
      expect(mocks.browserWindowOptions[0]).toMatchObject({
        x: 130,
        y: 110,
        width: 1000,
        height: 760,
      });
    } finally {
      sidebarWindowExpansion.update(sourceWin, 0, workArea);
    }
  });

  // 依据：沙箱 preload 拿不到 process.env，副窗口同样可打开设置页，必须由 main 通过 additionalArguments
  // 下发全局语音快捷键会话能力（Linux X11 为 1、Wayland 为 0）。
  // 覆盖缺口：secondary-windows.test.ts 此前只检查了 gpuFallback 参数，未检查语音快捷键能力参数。
  // 最小失败输入：linux + DISPLAY=:160/XDG_SESSION_TYPE=x11 与 WAYLAND_DISPLAY=wayland-0 下打开副窗口。
  // tier: unit。
  it('passes computed voice global shortcut support via additionalArguments for Linux X11 and Wayland secondary windows', () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');

    vi.stubEnv('DISPLAY', ':160');
    vi.stubEnv('XDG_SESSION_TYPE', 'x11');
    vi.stubEnv('WAYLAND_DISPLAY', '');
    try {
      openSessionInNewWindow('task-linux-x11', null);
      const x11Args = (mocks.browserWindowOptions[0]!.webPreferences as { additionalArguments?: string[] })
        .additionalArguments;
      expect(x11Args).toContain(createVoiceGlobalShortcutSupportedArgument(true));

      vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      openSessionInNewWindow('task-linux-wayland', null);
      const waylandArgs = (mocks.browserWindowOptions[1]!.webPreferences as { additionalArguments?: string[] })
        .additionalArguments;
      expect(waylandArgs).toContain(createVoiceGlobalShortcutSupportedArgument(false));
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// 测试价值:
// - 生产入口与可观察结果: openSessionInNewWindow / findSecondaryWindowForSession / findSecondaryWindowForGroupChat / updateSecondaryWindowVisibleSessions;
//   验证灵动岛或其它入口按任务、远程任务、伙伴、群聊与分屏查回已拖出的副窗口并按状态排序。
// - Bug／规则依据: 灵动岛点击任务或消息时应优先打开已拖出的副窗口而非主窗口。
// - 现有覆盖缺口: 此前 secondary-windows.test.ts 仅覆盖建窗启动参数，未覆盖副窗口目标索引与匹配优先级。
// - 最小失败输入: 拖出任务或群聊后副窗口仍在启动、已导航离开、含分屏或多开重复窗口。
// - tier: unit（纯内存 Electron mock）。
describe('secondary window target matching', () => {
  it('matches booting, navigated, Orca worker, companion, and group secondary windows', () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173/');

    openSessionInNewWindow('task/1', null, 'remote-mac');
    const remoteTaskWin = mocks.createdWindows.at(-1)!;
    // 刚建窗尚未 load 完时应通过 boot 参数命中且隔离设备归属
    expect(findSecondaryWindowForSession({ sessionId: 'task/1', deviceId: 'remote-mac' })).toEqual({
      window: remoteTaskWin,
      matchKind: 'booting',
    });
    expect(findSecondaryWindowForSession({ sessionId: 'task/1' })).toBeNull();
    expect(findSecondaryWindowForSession({ sessionId: 'task/1', deviceId: 'other-mac' })).toBeNull();

    // 导航到 canonical route 后切换为 direct 命中；导航去其它任务后不再命中旧任务
    remoteTaskWin.currentUrl =
      'http://localhost:5173/?secondaryWindow=1&bootSession=task%2F1&bootDevice=remote-mac#/cc-agent/task%2F1';
    expect(findSecondaryWindowForSession({ sessionId: 'task/1', deviceId: 'remote-mac' })).toEqual({
      window: remoteTaskWin,
      matchKind: 'direct',
    });
    remoteTaskWin.currentUrl =
      'http://localhost:5173/?secondaryWindow=1&bootSession=task%2F1&bootDevice=remote-mac#/cc-agent/other-task';
    expect(findSecondaryWindowForSession({ sessionId: 'task/1', deviceId: 'remote-mac' })).toBeNull();
    expect(findSecondaryWindowForSession({ sessionId: 'other-task' })).toEqual({
      window: remoteTaskWin,
      matchKind: 'direct',
    });

    // Orca worker 路由 (?worker=<workerSessionId>) 与分屏上报命中
    remoteTaskWin.currentUrl =
      'http://localhost:5173/?secondaryWindow=1&bootSession=lead-1#/cc-agent/lead-1?worker=worker-1';
    expect(findSecondaryWindowForSession({ sessionId: 'worker-1' })).toEqual({
      window: remoteTaskWin,
      matchKind: 'direct',
    });
    updateSecondaryWindowVisibleSessions(remoteTaskWin as unknown as BrowserWindow, ['lead-1', 'split-2']);
    expect(findSecondaryWindowForSession({ sessionId: 'split-2' })).toEqual({
      window: remoteTaskWin,
      matchKind: 'navigate',
    });

    // 文件浏览页聊天栏折叠（未上报可见会话）需要导航切回对话；聊天栏展开时保持 direct
    remoteTaskWin.currentUrl =
      'http://localhost:5173/?secondaryWindow=1&bootSession=file-task#/cc-agent/files/file-task';
    updateSecondaryWindowVisibleSessions(remoteTaskWin as unknown as BrowserWindow, null);
    expect(findSecondaryWindowForSession({ sessionId: 'file-task' })).toEqual({
      window: remoteTaskWin,
      matchKind: 'navigate',
    });
    updateSecondaryWindowVisibleSessions(remoteTaskWin as unknown as BrowserWindow, 'file-task');
    expect(findSecondaryWindowForSession({ sessionId: 'file-task' })).toEqual({
      window: remoteTaskWin,
      matchKind: 'direct',
    });

    // 远程伙伴拖出后 URL 不含 sessionId，按 companion 身份命中
    openSessionInNewWindow('/bots/remote/studio/bot%2Fa', null);
    const companionWin = mocks.createdWindows.at(-1)!;
    companionWin.currentUrl =
      'http://localhost:5173/?secondaryWindow=1&bootSession=%2Fbots%2Fremote%2Fstudio%2Fbot%252Fa#/bots/remote/studio/bot%2Fa';
    expect(
      findSecondaryWindowForSession({
        sessionId: 'bot-session-1',
        deviceId: 'studio',
        companion: { botId: 'bot/a', deviceId: 'studio' },
      }),
    ).toEqual({ window: companionWin, matchKind: 'direct' });

    // 群聊与直聊区分 conversationKind
    openSessionInNewWindow('/bots/groups/group-1', null);
    const groupWin = mocks.createdWindows.at(-1)!;
    expect(findSecondaryWindowForGroupChat({ groupId: 'group-1' })).toEqual({
      window: groupWin,
      isBooting: true,
    });
    groupWin.currentUrl =
      'http://localhost:5173/?secondaryWindow=1&bootSession=%2Fbots%2Fgroups%2Fgroup-1#/bots/groups/group-1';
    expect(findSecondaryWindowForGroupChat({ groupId: 'group-1' })).toEqual({
      window: groupWin,
      isBooting: false,
    });
    expect(
      findSecondaryWindowForGroupChat({ groupId: 'group-1', conversationKind: 'direct' }),
    ).toBeNull();

    // 关窗后立即从索引移除
    groupWin.emit('closed');
    expect(findSecondaryWindowForGroupChat({ groupId: 'group-1' })).toBeNull();
  });

  it('prefers focused, non-minimized, and most recently focused duplicate secondary windows', () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173/');

    openSessionInNewWindow('shared-task', null);
    const first = mocks.createdWindows.at(-1)!;
    first.currentUrl = 'http://localhost:5173/?secondaryWindow=1&bootSession=shared-task#/cc-agent/shared-task';

    openSessionInNewWindow('shared-task', null);
    const second = mocks.createdWindows.at(-1)!;
    second.currentUrl = 'http://localhost:5173/?secondaryWindow=1&bootSession=shared-task#/cc-agent/shared-task';

    // 默认最近创建/聚焦的 second 优先
    expect(findSecondaryWindowForSession({ sessionId: 'shared-task' })?.window).toBe(second);

    // 重新聚焦 first 后，first 优先
    first.emit('focus');
    expect(findSecondaryWindowForSession({ sessionId: 'shared-task' })?.window).toBe(first);

    // first 最小化而 second 可见时，优先非最小化的 second
    first.minimized = true;
    expect(findSecondaryWindowForSession({ sessionId: 'shared-task' })?.window).toBe(second);

    // 当前正处于焦点中的窗口始终优先
    first.minimized = false;
    first.focused = true;
    expect(findSecondaryWindowForSession({ sessionId: 'shared-task' })?.window).toBe(first);
  });

  it('rejects stale reported sessions after route change, companion mismatches, and cross-device collisions while forcing companion settings back to chat', () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173/');

    // 1. Orca 协同副窗切去群聊/设置/新建页/其它任务后，即使卸载 cleanup 补报旧 leadSessionId，
    //    也不得误命中该副窗；同路由仅切文件 tab 或 subframe 导航则保留已上报状态。
    openSessionInNewWindow('lead-1', null);
    const orcaWin = mocks.createdWindows.at(-1)!;
    orcaWin.currentUrl = 'http://localhost:5173/?secondaryWindow=1&bootSession=lead-1#/cc-agent/lead-1';
    updateSecondaryWindowVisibleSessions(orcaWin as unknown as BrowserWindow, ['lead-1', 'worker-1']);
    expect(findSecondaryWindowForSession({ sessionId: 'worker-1' })).toEqual({
      window: orcaWin,
      matchKind: 'navigate',
    });

    // subframe did-navigate-in-page (isMainFrame=false) 不得误清主帧上报
    orcaWin.emitWebContents('did-navigate-in-page', {}, 'about:blank', false);
    expect(findSecondaryWindowForSession({ sessionId: 'worker-1' })).toEqual({
      window: orcaWin,
      matchKind: 'navigate',
    });

    // 切去群聊后 OrcaWorkerPanel 卸载补发单字符串 lead-1，必须被拒绝
    orcaWin.currentUrl = 'http://localhost:5173/?secondaryWindow=1&bootSession=lead-1#/bots/groups/g1';
    orcaWin.emitWebContents('did-navigate-in-page', {}, orcaWin.currentUrl, true);
    updateSecondaryWindowVisibleSessions(orcaWin as unknown as BrowserWindow, 'lead-1');
    expect(findSecondaryWindowForSession({ sessionId: 'lead-1' })).toBeNull();
    expect(findSecondaryWindowForSession({ sessionId: 'worker-1' })).toBeNull();

    // 真正处于群聊+普通任务分屏时（数组上报）仍可命中分屏任务；切到 /settings 或 /cc-agent/new 后立即失效
    updateSecondaryWindowVisibleSessions(orcaWin as unknown as BrowserWindow, ['split-task']);
    expect(findSecondaryWindowForSession({ sessionId: 'split-task' })).toEqual({
      window: orcaWin,
      matchKind: 'navigate',
    });
    orcaWin.currentUrl = 'http://localhost:5173/?secondaryWindow=1&bootSession=lead-1#/settings?tab=providers';
    expect(findSecondaryWindowForSession({ sessionId: 'split-task' })).toBeNull();
    orcaWin.currentUrl = 'http://localhost:5173/?secondaryWindow=1&bootSession=lead-1#/cc-agent/new';
    expect(findSecondaryWindowForSession({ sessionId: 'split-task' })).toBeNull();

    // 文件页切 tab 仅改变 query，不清空聊天栏展开态
    orcaWin.currentUrl = 'http://localhost:5173/?secondaryWindow=1&bootSession=lead-1#/cc-agent/files/lead-1?file=a.ts';
    orcaWin.emitWebContents('did-navigate-in-page', {}, orcaWin.currentUrl, true);
    updateSecondaryWindowVisibleSessions(orcaWin as unknown as BrowserWindow, 'lead-1');
    orcaWin.currentUrl = 'http://localhost:5173/?secondaryWindow=1&bootSession=lead-1#/cc-agent/files/lead-1?file=b.ts';
    orcaWin.emitWebContents('did-navigate-in-page', {}, orcaWin.currentUrl, true);
    expect(findSecondaryWindowForSession({ sessionId: 'lead-1' })).toEqual({
      window: orcaWin,
      matchKind: 'direct',
    });

    // 2. 伙伴设置页 (?settings=1) 必须以 navigate 命中（唤起并切回对话）；
    //    明确停在其它会话/历史会话路由时不得误匹配当前主会话。
    openSessionInNewWindow('/bots/bot-1', null);
    const botWin = mocks.createdWindows.at(-1)!;
    botWin.currentUrl = 'http://localhost:5173/?secondaryWindow=1&bootSession=%2Fbots%2Fbot-1#/bots/bot-1?settings=1';
    expect(
      findSecondaryWindowForSession({
        sessionId: 'bot-current',
        companion: { botId: 'bot-1', deviceId: null },
      }),
    ).toEqual({ window: botWin, matchKind: 'navigate' });

    botWin.currentUrl =
      'http://localhost:5173/?secondaryWindow=1&bootSession=%2Fbots%2Fbot-1#/bots/bot-1/session/bot-current?settings=1&settingsPage=model';
    expect(
      findSecondaryWindowForSession({
        sessionId: 'bot-current',
        companion: { botId: 'bot-1', deviceId: null },
      }),
    ).toEqual({ window: botWin, matchKind: 'navigate' });

    botWin.currentUrl =
      'http://localhost:5173/?secondaryWindow=1&bootSession=%2Fbots%2Fbot-1#/bots/bot-1/session/bot-old';
    expect(
      findSecondaryWindowForSession({
        sessionId: 'bot-current',
        companion: { botId: 'bot-1', deviceId: null },
      }),
    ).toBeNull();
    expect(findSecondaryWindowForSession({ sessionId: 'bot-old' })).toEqual({
      window: botWin,
      matchKind: 'direct',
    });
    // 本地伙伴会话不得被远程同 ID 任务误命中
    expect(findSecondaryWindowForSession({ sessionId: 'bot-old', deviceId: 'remote-mac' })).toBeNull();

    botWin.currentUrl =
      'http://localhost:5173/?secondaryWindow=1&bootSession=%2Fbots%2Fbot-1#/bots/bot-1/history/bot-old';
    expect(
      findSecondaryWindowForSession({
        sessionId: 'bot-current',
        companion: { botId: 'bot-1', deviceId: null },
      }),
    ).toBeNull();

    // 远程伙伴设置页同样以 navigate 命中；显式停在旧会话时不匹配新会话
    openSessionInNewWindow('/bots/remote/studio/bot-r', null);
    const remoteBotWin = mocks.createdWindows.at(-1)!;
    remoteBotWin.currentUrl =
      'http://localhost:5173/?secondaryWindow=1&bootSession=%2Fbots%2Fremote%2Fstudio%2Fbot-r#/bots/remote/studio/bot-r?settings=1';
    expect(
      findSecondaryWindowForSession({
        sessionId: 'remote-current',
        deviceId: 'studio',
        companion: { botId: 'bot-r', deviceId: 'studio' },
      }),
    ).toEqual({ window: remoteBotWin, matchKind: 'navigate' });
    remoteBotWin.currentUrl =
      'http://localhost:5173/?secondaryWindow=1&bootSession=%2Fbots%2Fremote%2Fstudio%2Fbot-r#/bots/remote/studio/bot-r/session/remote-old';
    expect(
      findSecondaryWindowForSession({
        sessionId: 'remote-current',
        deviceId: 'studio',
        companion: { botId: 'bot-r', deviceId: 'studio' },
      }),
    ).toBeNull();

    // 3. 本地副窗不得被远程同 ID 任务误命中；远程 Orca Worker 落到 Lead+?worker= 后仍保留设备隔离
    openSessionInNewWindow('same-id', null);
    const localWin = mocks.createdWindows.at(-1)!;
    expect(findSecondaryWindowForSession({ sessionId: 'same-id', deviceId: 'remote-mac' })).toBeNull();
    localWin.currentUrl = 'http://localhost:5173/?secondaryWindow=1&bootSession=same-id#/cc-agent/same-id';
    expect(findSecondaryWindowForSession({ sessionId: 'same-id' })).toEqual({
      window: localWin,
      matchKind: 'direct',
    });
    expect(findSecondaryWindowForSession({ sessionId: 'same-id', deviceId: 'remote-mac' })).toBeNull();

    openSessionInNewWindow('worker-remote', null, 'remote-mac');
    const remoteWorkerWin = mocks.createdWindows.at(-1)!;
    remoteWorkerWin.currentUrl =
      'http://localhost:5173/?secondaryWindow=1&bootSession=worker-remote&bootDevice=remote-mac#/cc-agent/lead-remote?worker=worker-remote';
    expect(
      findSecondaryWindowForSession({ sessionId: 'worker-remote', deviceId: 'remote-mac' }),
    ).toEqual({ window: remoteWorkerWin, matchKind: 'direct' });
    expect(findSecondaryWindowForSession({ sessionId: 'worker-remote' })).toBeNull();
    expect(
      findSecondaryWindowForSession({ sessionId: 'worker-remote', deviceId: 'other-mac' }),
    ).toBeNull();
  });

  // 测试价值:
  // - 生产入口与可观察结果: openSessionInNewWindow('/cc-agent/new', ...) + findSecondaryWindowForSession;
  //   验证从左侧导航「新建」开出的副窗在启动期和停留在 /cc-agent/new 时不会误匹配任何任务，创建并导航到真实任务后可正常命中。
  // - Bug／规则依据: 左侧导航新建按钮支持在新窗口打开；parseBootTarget 此前把非 /bots/ 路径一律当 sessionId 索引。
  // - 现有覆盖缺口: 此前仅覆盖会话、伙伴与群聊副窗，未覆盖 /cc-agent/new 空白新建副窗的登记与导航后匹配。
  // - 最小失败输入: openSessionInNewWindow('/cc-agent/new', null) 后在启动期查询 sessionId '/cc-agent/new'。
  // - tier: unit（纯内存 Electron mock）。
  it('treats /cc-agent/new boot windows as unbound until they navigate to a created session', () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173/');

    openSessionInNewWindow('/cc-agent/new', null);
    const newTaskWin = mocks.createdWindows.at(-1)!;
    const loadedUrl = new URL(mocks.loadURL.mock.calls.at(-1)![0]);
    expect(loadedUrl.hash).toBe('#/cc-agent/boot');
    expect(loadedUrl.searchParams.get('bootSession')).toBe('/cc-agent/new');
    expect(findSecondaryWindowForSession({ sessionId: '/cc-agent/new' })).toBeNull();
    expect(findSecondaryWindowForSession({ sessionId: 'new' })).toBeNull();

    newTaskWin.currentUrl =
      'http://localhost:5173/?secondaryWindow=1&bootSession=%2Fcc-agent%2Fnew#/cc-agent/new';
    expect(findSecondaryWindowForSession({ sessionId: '/cc-agent/new' })).toBeNull();
    expect(findSecondaryWindowForSession({ sessionId: 'new' })).toBeNull();

    newTaskWin.currentUrl =
      'http://localhost:5173/?secondaryWindow=1&bootSession=%2Fcc-agent%2Fnew#/cc-agent/created-1';
    expect(findSecondaryWindowForSession({ sessionId: 'created-1' })).toEqual({
      window: newTaskWin,
      matchKind: 'direct',
    });

    const remoteDraftBootSession = '/cc-agent/new?workingDir=%2Fremote%2Fapp&deviceName=Remote+Mac';
    openSessionInNewWindow(remoteDraftBootSession, null, 'remote-mac');
    const remoteDraftWin = mocks.createdWindows.at(-1)!;
    const remoteLoadedUrl = new URL(mocks.loadURL.mock.calls.at(-1)![0]);
    expect(remoteLoadedUrl.searchParams.get('bootSession')).toBe(remoteDraftBootSession);
    expect(remoteLoadedUrl.searchParams.get('bootDevice')).toBe('remote-mac');
    expect(findSecondaryWindowForSession({ sessionId: remoteDraftBootSession, deviceId: 'remote-mac' })).toBeNull();
    expect(findSecondaryWindowForSession({ sessionId: 'new', deviceId: 'remote-mac' })).toBeNull();

    remoteDraftWin.currentUrl =
      'http://localhost:5173/?secondaryWindow=1&bootSession=%2Fcc-agent%2Fnew%3FworkingDir%3D%252Fremote%252Fapp&bootDevice=remote-mac#/cc-agent/remote-created-1?device=remote-mac';
    expect(findSecondaryWindowForSession({ sessionId: 'remote-created-1', deviceId: 'remote-mac' })).toEqual({
      window: remoteDraftWin,
      matchKind: 'direct',
    });
  });
});
