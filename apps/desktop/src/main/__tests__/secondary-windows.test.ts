import { pathToFileURL } from 'node:url';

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
  retentionV2Enabled: false,
  loadURL: vi.fn(),
  loadFile: vi.fn(),
  installWindowZoomRestoration: vi.fn(),
  browserWindowOptions: [] as Array<Record<string, unknown>>,
  readWindowThemeSnapshot: vi.fn<() => { mode: string; needsTransparentWindow?: boolean } | null>(() => null),
  createdWindows: [] as MockSecondaryWindowInstance[],
  openExternal: vi.fn(async () => undefined),
  getDisplayMatching: vi.fn(),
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
    destroy = () => this.emit('closed');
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
  screen: { getDisplayMatching: mocks.getDisplayMatching, getDisplayNearestPoint: mocks.getDisplayMatching },
  shell: { openExternal: mocks.openExternal },
}));
vi.mock('../mcp-apps/retentionV2Flag.js', () => ({
  get mcpAppRetentionV2Enabled() { return mocks.retentionV2Enabled; },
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
  prewarmSecondaryWindow,
  registerSecondaryWindowIpc,
  updateSecondaryWindowVisibleSessions,
} from '../secondary-windows';
import { sidebarWindowExpansion } from '../sidebarWindowExpansion';
import { markRsbWindowWebContentsId } from '../right-sidebar-window/registry';
import {
  configureGpuRenderingPolicy,
  resetActiveGpuRenderingPolicyForTest,
} from '../gpuRenderingPolicy';
import { MCP_APP_RETENTION_V2_ARGUMENT } from '../../shared/mcpAppRetentionFlag';
import { createGpuFallbackArgument } from '../../shared/windowBackdrop';
import { createVoiceGlobalShortcutSupportedArgument } from '../../shared/voiceInputData';
import type { BrowserWindow } from 'electron';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.browserWindowOptions.length = 0;
  mocks.readWindowThemeSnapshot.mockReturnValue(null);
  mocks.getDisplayMatching.mockReturnValue({ workArea: { x: 0, y: 0, width: 2560, height: 1440 } });
  mocks.createdWindows.length = 0;
  vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');
});
afterEach(() => {
  for (const win of mocks.createdWindows) {
    if (!win.destroyed) win.emit('closed');
  }
  mocks.createdWindows.length = 0;
  mocks.retentionV2Enabled = false;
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

  it.each([false, true])('passes retention v2 to regular and prewarmed session preloads (%s)', enabled => {
    mocks.retentionV2Enabled = enabled;
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173/');
    try {
      openSessionInNewWindow('retention-task', null);
      prewarmSecondaryWindow();
      expect(mocks.loadURL.mock.calls.map(([url]) => {
        const query = new URL(url).searchParams;
        return [query.get('bootSession'), query.get('spare')];
      })).toEqual([['retention-task', null], [null, '1']]);
      expect(mocks.browserWindowOptions.map(({ webPreferences }) => {
        const preferences = webPreferences as { preload: string; additionalArguments: string[] };
        expect(preferences.preload).toMatch(/(?:^|[/\\])preload\.js$/);
        return preferences.additionalArguments.filter(arg => arg === MCP_APP_RETENTION_V2_ARGUMENT);
      })).toEqual(enabled ? [[MCP_APP_RETENTION_V2_ARGUMENT], [MCP_APP_RETENTION_V2_ARGUMENT]] : [[], []]);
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

  it.each([
    ['packaged', undefined],
    ['development', 'http://localhost:5173/'],
  ])('keeps a %s session window on Cindy pages', (_mode, devServerUrl) => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', devServerUrl);
    openSessionInNewWindow('task', null);
    const navigate = (url: string) => {
      const event = { preventDefault: vi.fn() };
      mocks.createdWindows[0]!.emitWebContents('will-navigate', event, url);
      return event.preventDefault.mock.calls.length > 0;
    };

    if (devServerUrl) expect(navigate(mocks.loadURL.mock.calls[0]![0])).toBe(false);
    for (const url of [new URL('other.html', pathToFileURL(__filename)).toString(), 'data:text/html,x', 'about:blank', 'custom-app://open', 'not a url']) {
      expect(navigate(url), url).toBe(true);
    }
    expect(mocks.openExternal).not.toHaveBeenCalled();
    expect(navigate('https://example.com/docs')).toBe(true);
    expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith('https://example.com/docs');
  });

  it('installs zoom restoration for the boot-route in-page navigation', () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined);
    openSessionInNewWindow('task', null);
    expect(mocks.installWindowZoomRestoration).toHaveBeenCalledOnce();
  });

  it('allows dragged-out secondary windows to shrink to a compact 360x420 floor', () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined);
    openSessionInNewWindow('task', null);
    expect(mocks.browserWindowOptions[0]).toMatchObject({
      minWidth: 360,
      minHeight: 420,
    });
  });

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

  it('uses standalone bounds when source window is expanded for its right sidebar', () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined);
    let bounds = { x: 100, y: 80, width: 1000, height: 760 };
    const sourceWin = {
      webContents: { id: 1 },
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

  describe('from a detached sidebar window', () => {
    const laptop = { x: 0, y: 33, width: 1710, height: 1079 };
    const external = { x: 1710, y: 0, width: 2560, height: 1415 };
    const fakeWindow = (
      id: number,
      bounds: { x: number; y: number; width: number; height: number },
      state: { maximized?: boolean; fullScreen?: boolean; minimized?: boolean; normal?: typeof bounds } = {},
    ) => ({
      webContents: { id },
      isDestroyed: () => false,
      isMaximized: () => !!state.maximized,
      isFullScreen: () => !!state.fullScreen,
      isSimpleFullScreen: () => false,
      isMinimized: () => !!state.minimized,
      getBounds: () => ({ ...bounds }),
      getNormalBounds: () => ({ ...(state.normal ?? bounds) }),
    }) as unknown as BrowserWindow;
    const sidebar = (x: number, y = 112) => fakeWindow(901, { x, y, width: 520, height: 760 });
    const main = { x: 0, y: 33, width: 1360, height: 860 };

    beforeEach(() => {
      vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined);
      markRsbWindowWebContentsId(901);
      mocks.getDisplayMatching.mockImplementation(({ x }: { x: number }) => ({
        workArea: x < external.x ? laptop : external,
      }));
    });
    afterEach(() => __resetSecondaryWindowsForTests());

    const open = (mainWindow: BrowserWindow | null, source: BrowserWindow, point?: { x: number; y: number }) => {
      registerSecondaryWindowIpc({ getMainWindow: () => mainWindow });
      openSessionInNewWindow('task', source, null, point);
      const { x, y, width, height } = mocks.browserWindowOptions.at(-1)! as unknown as typeof main;
      return { x, y, width, height };
    };

    it('uses the main window size beside the sidebar window on its own display', () => {
      expect(open(fakeWindow(1, main), sidebar(1800))).toEqual({ x: 2332, y: 112, width: 1360, height: 860 });
    });

    it('stays on screen and leaves the sidebar title visible when both cannot fit', () => {
      expect(open(fakeWindow(1, main), sidebar(595))).toEqual({ x: 350, y: 252, width: 1360, height: 860 });
    });

    it.each(['maximized', 'fullScreen', 'minimized'] as const)(
      'uses the restored size of a %s main window',
      (state) => {
        const mainWindow = fakeWindow(1, { ...laptop }, { [state]: true, normal: main });
        expect(open(mainWindow, sidebar(1800))).toMatchObject({ width: 1360, height: 860 });
      },
    );

    it('falls back to the default size without a main window', () => {
      expect(open(null, sidebar(1800))).toEqual({ x: 2332, y: 112, width: 1280, height: 800 });
    });

    it('fits the display when the main window is larger than it', () => {
      expect(open(fakeWindow(1, { x: 1710, y: 0, width: 2400, height: 1300 }), sidebar(595))).toEqual(laptop);
    });

    it('leaves drops and other source windows on their existing sizes and positions', () => {
      const mainWindow = fakeWindow(1, main);
      expect(open(mainWindow, mainWindow)).toEqual({ x: 30, y: 63, width: 1360, height: 860 });
      expect(open(mainWindow, fakeWindow(2, { x: 200, y: 100, width: 700, height: 600 })))
        .toEqual({ x: 230, y: 130, width: 700, height: 600 });
      expect(open(mainWindow, sidebar(1800), { x: 500, y: 300 })).toEqual({ x: 420, y: 276, width: 520, height: 760 });
    });
  });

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

describe('secondary window target matching', () => {
  it('matches booting, navigated, Orca worker, companion, and group secondary windows', () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173/');

    openSessionInNewWindow('task/1', null, 'remote-mac');
    const remoteTaskWin = mocks.createdWindows.at(-1)!;
    expect(findSecondaryWindowForSession({ sessionId: 'task/1', deviceId: 'remote-mac' })).toEqual({
      window: remoteTaskWin,
      matchKind: 'booting',
    });
    expect(findSecondaryWindowForSession({ sessionId: 'task/1' })).toBeNull();
    expect(findSecondaryWindowForSession({ sessionId: 'task/1', deviceId: 'other-mac' })).toBeNull();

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

    expect(findSecondaryWindowForSession({ sessionId: 'shared-task' })?.window).toBe(second);

    first.emit('focus');
    expect(findSecondaryWindowForSession({ sessionId: 'shared-task' })?.window).toBe(first);

    first.minimized = true;
    expect(findSecondaryWindowForSession({ sessionId: 'shared-task' })?.window).toBe(second);

    first.minimized = false;
    first.focused = true;
    expect(findSecondaryWindowForSession({ sessionId: 'shared-task' })?.window).toBe(first);
  });

  it('rejects stale reported sessions after route change, companion mismatches, and cross-device collisions while forcing companion settings back to chat', () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173/');

    openSessionInNewWindow('lead-1', null);
    const orcaWin = mocks.createdWindows.at(-1)!;
    orcaWin.currentUrl = 'http://localhost:5173/?secondaryWindow=1&bootSession=lead-1#/cc-agent/lead-1';
    updateSecondaryWindowVisibleSessions(orcaWin as unknown as BrowserWindow, ['lead-1', 'worker-1']);
    expect(findSecondaryWindowForSession({ sessionId: 'worker-1' })).toEqual({
      window: orcaWin,
      matchKind: 'navigate',
    });

    orcaWin.emitWebContents('did-navigate-in-page', {}, 'about:blank', false);
    expect(findSecondaryWindowForSession({ sessionId: 'worker-1' })).toEqual({
      window: orcaWin,
      matchKind: 'navigate',
    });

    orcaWin.currentUrl = 'http://localhost:5173/?secondaryWindow=1&bootSession=lead-1#/bots/groups/g1';
    orcaWin.emitWebContents('did-navigate-in-page', {}, orcaWin.currentUrl, true);
    updateSecondaryWindowVisibleSessions(orcaWin as unknown as BrowserWindow, 'lead-1');
    expect(findSecondaryWindowForSession({ sessionId: 'lead-1' })).toBeNull();
    expect(findSecondaryWindowForSession({ sessionId: 'worker-1' })).toBeNull();

    updateSecondaryWindowVisibleSessions(orcaWin as unknown as BrowserWindow, ['split-task']);
    expect(findSecondaryWindowForSession({ sessionId: 'split-task' })).toEqual({
      window: orcaWin,
      matchKind: 'navigate',
    });
    orcaWin.currentUrl = 'http://localhost:5173/?secondaryWindow=1&bootSession=lead-1#/settings?tab=providers';
    expect(findSecondaryWindowForSession({ sessionId: 'split-task' })).toBeNull();
    orcaWin.currentUrl = 'http://localhost:5173/?secondaryWindow=1&bootSession=lead-1#/cc-agent/new';
    expect(findSecondaryWindowForSession({ sessionId: 'split-task' })).toBeNull();

    orcaWin.currentUrl = 'http://localhost:5173/?secondaryWindow=1&bootSession=lead-1#/cc-agent/files/lead-1?file=a.ts';
    orcaWin.emitWebContents('did-navigate-in-page', {}, orcaWin.currentUrl, true);
    updateSecondaryWindowVisibleSessions(orcaWin as unknown as BrowserWindow, 'lead-1');
    orcaWin.currentUrl = 'http://localhost:5173/?secondaryWindow=1&bootSession=lead-1#/cc-agent/files/lead-1?file=b.ts';
    orcaWin.emitWebContents('did-navigate-in-page', {}, orcaWin.currentUrl, true);
    expect(findSecondaryWindowForSession({ sessionId: 'lead-1' })).toEqual({
      window: orcaWin,
      matchKind: 'direct',
    });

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
    expect(findSecondaryWindowForSession({ sessionId: 'bot-old', deviceId: 'remote-mac' })).toBeNull();

    botWin.currentUrl =
      'http://localhost:5173/?secondaryWindow=1&bootSession=%2Fbots%2Fbot-1#/bots/bot-1/history/bot-old';
    expect(
      findSecondaryWindowForSession({
        sessionId: 'bot-current',
        companion: { botId: 'bot-1', deviceId: null },
      }),
    ).toBeNull();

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
