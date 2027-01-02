import type { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeContents extends EventEmitter {
  id: number;
  reload: ReturnType<typeof vi.fn>;
}
interface FakeWindow extends EventEmitter {
  webContents: FakeContents;
  destroyCalls: number;
  closeEvents: number;
  isDestroyed(): boolean;
  destroy(): void;
}
interface FakeApp extends EventEmitter {
  exit: ReturnType<typeof vi.fn>;
  quit: ReturnType<typeof vi.fn>;
}

const state = vi.hoisted(() => ({
  app: undefined as unknown,
  windows: [] as unknown[],
  notify: vi.fn(),
  spawn: vi.fn(() => ({ unref: vi.fn() })),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: state.spawn,
}));
vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  const app = Object.assign(new Emitter(), {
    isPackaged: false,
    name: 'Cindy',
    isReady: () => true,
    quit: vi.fn(),
    exit: vi.fn(),
    getPath: () => '/nonexistent-synthetic',
    getVersion: () => '0.0.0-test',
  });
  state.app = app;
  let sequence = 0;
  class SyntheticWindow extends Emitter {
    readonly id = ++sequence;
    destroyed = false;
    destroyCalls = 0;
    closeEvents = 0;
    url = '';
    readonly webContents = Object.assign(new Emitter(), {
      id: this.id + 1_000,
      isDestroyed: () => this.destroyed,
      getType: () => {
        if (this.destroyed) throw new TypeError('Object has been destroyed');
        return 'window';
      },
      getURL: () => this.url,
      reload: vi.fn(),
      send: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      setBackgroundThrottling: vi.fn(),
    });
    constructor() {
      super();
      const contents = this.webContents;
      contents.on('render-process-gone', (event: unknown, details: unknown) => {
        app.emit('render-process-gone', event, contents, details);
      });
      this.on('close', () => { this.closeEvents += 1; });
      state.windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    isVisible() { return false; }
    isFocused() { return false; }
    isMinimized() { return false; }
    show() {}
    focus() {}
    hookWindowMessage() {}
    async loadURL(url: string) { this.url = url; }
    async loadFile() {}
    destroy() {
      this.destroyCalls += 1;
      if (this.destroyed) return;
      this.destroyed = true;
      this.webContents.emit('destroyed');
      this.emit('closed');
    }
    static getAllWindows() {
      return (state.windows as SyntheticWindow[]).filter((win) => !win.destroyed);
    }
  }
  return {
    app,
    BrowserWindow: SyntheticWindow,
    Notification: class extends Emitter {
      static isSupported() { return true; }
      constructor(readonly options: { title: string; body: string }) { super(); }
      show() {
        state.notify(this.options);
        this.emit('close');
      }
    },
    crashReporter: { start: vi.fn() },
    ipcMain: { on: vi.fn(), handle: vi.fn() },
    nativeTheme: { shouldUseDarkColors: false },
    screen: {},
    session: { defaultSession: { flushStorageData: vi.fn() } },
    shell: {},
    utilityProcess: { fork: vi.fn() },
  };
});
vi.mock('../i18n.desktop.js', () => ({ t: (key: string) => key }));
vi.mock('../logger', () => ({
  createLogger: () => state.log,
  disableDevTerminalMirror: vi.fn(),
  flushMainLogSync: vi.fn(),
  isBrokenStdioError: () => false,
  isTransientNetworkError: () => false,
}));
vi.mock('../rsb-browser-bridge/native-popup-surfaces', () => ({ isRsbNativePopupWebContentsId: () => false }));
vi.mock('../cindy-brain/runtime/electronSandboxAdapter', () => ({ isGhostSandboxWebContentsId: () => false }));
vi.mock('../mcp-apps/retentionV2Flag.js', () => ({ mcpAppRetentionV2Enabled: false }));
vi.mock('../app-shortcuts/new-maker-window-shortcut.js', () => ({ installNewMakerWindowShortcut: vi.fn() }));
vi.mock('../windowFocusClassifier.js', () => ({ markAppContentWindow: vi.fn(), isAppContentWindow: vi.fn() }));
vi.mock('../window-behavior-settings-store.js', () => ({
  readWindowBehaviorSettings: () => ({ swallowActivationClick: false }),
}));
vi.mock('../selection-context-menu.js', () => ({ installSelectionContextMenu: vi.fn() }));
vi.mock('../appearance-settings-ipc.js', () => ({
  applyAppearanceToWindow: vi.fn(),
  installWindowZoomRestoration: vi.fn(),
}));
vi.mock('../mainWindowFullscreenStartup.js', () => ({ installWindowFullscreenStateBroadcast: vi.fn() }));
vi.mock('../macFullscreenRecovery.js', () => ({ installMacFullscreenDesyncRecovery: vi.fn() }));
vi.mock('../window-theme-mode-store.js', () => ({ readWindowThemeSnapshot: () => null }));

const PROCESS_EVENTS = ['SIGINT', 'SIGTERM', 'SIGBREAK', 'exit', 'uncaughtException', 'unhandledRejection'];
const processEvents = process as unknown as EventEmitter;
const app = () => state.app as FakeApp;
const lastWindow = () => state.windows.at(-1) as FakeWindow;
const gone = (win: FakeWindow, reason = 'killed') =>
  win.webContents.emit('render-process-gone', {}, { reason, exitCode: 15 });
const nextTurn = () => new Promise<void>((resolve) => { setImmediate(resolve); });

describe('secondary session window renderer exits', () => {
  let listenersBefore: Map<string, unknown[]>;
  let resetSecondary: () => void;

  beforeEach(() => {
    listenersBefore = new Map(PROCESS_EVENTS.map((name) => [name, processEvents.listeners(name)]));
    vi.clearAllMocks();
    (state.app as FakeApp | undefined)?.removeAllListeners();
    state.windows.length = 0;
    resetSecondary = () => {};
    vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173/');
  });
  afterEach(() => {
    resetSecondary();
    for (const name of PROCESS_EVENTS) {
      for (const listener of processEvents.listeners(name)) {
        if (!listenersBefore.get(name)!.includes(listener)) {
          processEvents.removeListener(name, listener as () => void);
        }
      }
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function boot() {
    // reset-modules: each case starts a fresh app process lifecycle
    vi.resetModules();
    const lifecycle = await import('../lifecycle');
    const secondary = await import('../secondary-windows');
    const { BrowserWindow: WindowClass } = await import('electron');
    resetSecondary = secondary.__resetSecondaryWindowsForTests;
    const fatal = vi.fn();
    const dispose = vi.fn();
    lifecycle.onFatalShutdown(fatal);
    lifecycle.onQuit('synthetic-disposer', dispose);
    const main = new WindowClass() as unknown as FakeWindow;
    lifecycle.trackMainWindow(main as unknown as BrowserWindow, () => false);
    lifecycle.installQuitHandler(50);
    expect(app().listenerCount('render-process-gone')).toBe(1);
    const open = (sessionId: string) => {
      secondary.openSessionInNewWindow(sessionId, null);
      return lastWindow();
    };
    const expectAlive = () => {
      expect(fatal).not.toHaveBeenCalled();
      expect(dispose).not.toHaveBeenCalled();
      expect(state.spawn).not.toHaveBeenCalled();
      expect(app().exit).not.toHaveBeenCalled();
      expect(app().quit).not.toHaveBeenCalled();
      expect(main.isDestroyed()).toBe(false);
    };
    return { secondary, fatal, dispose, main, open, expectAlive };
  }

  it('retires only the killed window after its own listeners have run', async () => {
    const { secondary, main, open, expectAlive } = await boot();
    const target = open('synthetic-a');
    const other = open('synthetic-b');
    const order: string[] = [];
    target.webContents.on('render-process-gone', () => order.push('gone'));
    target.webContents.on('destroyed', () => order.push('destroyed'));
    target.on('closed', () => order.push('closed'));

    gone(target);
    await nextTurn();

    expect(order).toEqual(['gone', 'destroyed', 'closed']);
    expect(target.closeEvents).toBe(0);
    expect(target.webContents.reload).not.toHaveBeenCalled();
    expect(other.isDestroyed()).toBe(false);
    expect(main.webContents.reload).not.toHaveBeenCalled();
    expect(secondary.findSecondaryWindowForSession({ sessionId: 'synthetic-a' })).toBeNull();
    expect(secondary.findSecondaryWindowForSession({ sessionId: 'synthetic-b' })?.window).toBe(other);
    expectAlive();
  });

  it.each(['main first', 'secondary first'])('survives both renderers being killed, %s', async (order) => {
    const { main, open, expectAlive } = await boot();
    const target = open('synthetic-a');
    for (const win of order === 'main first' ? [main, target] : [target, main]) gone(win);
    await nextTurn();
    expect(target.isDestroyed()).toBe(true);
    expect(main.webContents.reload).toHaveBeenCalledOnce();
    expectAlive();
    main.webContents.emit('did-finish-load');
  });

  it('ignores duplicate and late events from a retired window', async () => {
    const { open, expectAlive } = await boot();
    const target = open('synthetic-a');
    gone(target);
    gone(target);
    await nextTurn();
    expect(target.destroyCalls).toBe(1);
    const replacement = open('synthetic-a');
    gone(target);
    await nextTurn();
    expect(target.destroyCalls).toBe(1);
    expect(replacement.isDestroyed()).toBe(false);
    expectAlive();
  });

  it('leaves a user-closed window alone when its kill event arrives late', async () => {
    const { open, expectAlive } = await boot();
    const target = open('synthetic-a');
    target.destroy();
    gone(target);
    await nextTurn();
    expect(target.destroyCalls).toBe(1);
    expectAlive();
  });

  it('lets the spare pool retire and replenish a killed prewarmed window', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { secondary, expectAlive } = await boot();
    secondary.prewarmSecondaryWindow();
    const spare = lastWindow();
    gone(spare);
    await nextTurn();
    expect(spare.destroyCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    const replacement = lastWindow();
    expect(replacement).not.toBe(spare);
    expect(secondary.isPrewarmedSecondaryWindow(replacement as unknown as BrowserWindow)).toBe(true);
    expectAlive();
  });

  it('retires only the crashed secondary window without shutting down the app and logs crash diagnostics', async () => {
    const { secondary, main, open, expectAlive } = await boot();
    const target = open('synthetic-a');
    const other = open('synthetic-b');
    const order: string[] = [];
    target.webContents.on('render-process-gone', () => order.push('gone'));
    target.webContents.on('destroyed', () => order.push('destroyed'));
    target.on('closed', () => order.push('closed'));

    gone(target, 'crashed');
    await nextTurn();

    expect(order).toEqual(['gone', 'destroyed', 'closed']);
    expect(target.closeEvents).toBe(0);
    expect(target.webContents.reload).not.toHaveBeenCalled();
    expect(other.isDestroyed()).toBe(false);
    expect(main.webContents.reload).not.toHaveBeenCalled();
    expect(secondary.findSecondaryWindowForSession({ sessionId: 'synthetic-a' })).toBeNull();
    expect(secondary.findSecondaryWindowForSession({ sessionId: 'synthetic-b' })?.window).toBe(other);
    expect(state.log.error).toHaveBeenCalledWith(
      expect.stringContaining('render-process-gone: reason=crashed exitCode=15'),
    );
    expectAlive();
  });

  it.each(['abnormal-exit', 'launch-failed', 'integrity-failure', 'clean-exit'])(
    'retires only the secondary window whose renderer ended with %s',
    async (reason) => {
      const { secondary, main, open, expectAlive } = await boot();
      const target = open('synthetic-a');
      const other = open('synthetic-b');
      target.webContents.emit('render-process-gone', {}, {
        reason,
        exitCode: reason === 'clean-exit' ? 0 : 1,
      });
      await nextTurn();

      expect(target.isDestroyed()).toBe(true);
      expect(other.isDestroyed()).toBe(false);
      expect(main.webContents.reload).not.toHaveBeenCalled();
      expect(secondary.findSecondaryWindowForSession({ sessionId: 'synthetic-a' })).toBeNull();
      expect(secondary.findSecondaryWindowForSession({ sessionId: 'synthetic-b' })?.window).toBe(other);
      expect(state.log.error).toHaveBeenCalledWith(
        expect.stringContaining(`render-process-gone: reason=${reason}`),
      );
      expectAlive();
    },
  );

  it('lets the spare pool retire and replenish a crashed prewarmed window without shutting down', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { secondary, expectAlive } = await boot();
    secondary.prewarmSecondaryWindow();
    const spare = lastWindow();
    gone(spare, 'crashed');
    await nextTurn();
    expect(spare.destroyCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    const replacement = lastWindow();
    expect(replacement).not.toBe(spare);
    expect(secondary.isPrewarmedSecondaryWindow(replacement as unknown as BrowserWindow)).toBe(true);
    expectAlive();
  });

  it('lets the spare pool retire and replenish a prewarmed window whose renderer ended abnormally', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { secondary, expectAlive } = await boot();
    secondary.prewarmSecondaryWindow();
    const spare = lastWindow();
    gone(spare, 'abnormal-exit');
    await nextTurn();
    expect(spare.destroyCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    const replacement = lastWindow();
    expect(replacement).not.toBe(spare);
    expect(secondary.isPrewarmedSecondaryWindow(replacement as unknown as BrowserWindow)).toBe(true);
    expectAlive();
  });

  it('closes only the out-of-memory session window and lets the user reopen it', async () => {
    const { main, open, secondary, expectAlive } = await boot();
    const target = open('synthetic-a');
    const other = open('synthetic-b');
    gone(target, 'oom');
    expect(target.isDestroyed()).toBe(false);
    await nextTurn();
    expectAlive();
    expect(target.destroyCalls).toBe(1);
    expect(target.webContents.reload).not.toHaveBeenCalled();
    expect(main.webContents.reload).not.toHaveBeenCalled();
    expect(other.isDestroyed()).toBe(false);
    expect(secondary.findSecondaryWindowForSession({ sessionId: 'synthetic-a' })).toBeNull();
    expect(secondary.findSecondaryWindowForSession({ sessionId: 'synthetic-b' })?.window).toBe(other);
    expect(state.notify).toHaveBeenCalledExactlyOnceWith({
      title: 'Cindy',
      body: 'rendererOomRecovery.secondaryClosed',
      silent: true,
    });
    const reopened = open('synthetic-a');
    expect(reopened).not.toBe(target);
    expect(reopened.isDestroyed()).toBe(false);
  });

  it('honors desktop notification changes without suppressing OOM cleanup or the next enabled notice', async () => {
    const { open, expectAlive } = await boot();
    const { setDesktopNotificationsEnabled } = await import('../desktopNotificationPreference');
    setDesktopNotificationsEnabled(false);
    const first = open('synthetic-a');
    gone(first, 'oom');
    await nextTurn();
    expect(first.destroyCalls).toBe(1);
    expect(state.notify).not.toHaveBeenCalled();

    setDesktopNotificationsEnabled(true);
    const second = open('synthetic-b');
    gone(second, 'oom');
    await nextTurn();
    expect(second.destroyCalls).toBe(1);
    expect(state.notify).toHaveBeenCalledOnce();
    expectAlive();
  });

  it('isolates consecutive out-of-memory failures without repeated notifications', async () => {
    const { open, expectAlive } = await boot();
    const targets = [open('synthetic-a'), open('synthetic-b'), open('synthetic-c')];
    for (const target of targets) gone(target, 'oom');
    await nextTurn();
    for (const target of targets) expect(target.destroyCalls).toBe(1);
    expect(state.notify).toHaveBeenCalledOnce();
    expectAlive();
  });

  it('still reports a session window retired by another listener without destroying it twice', async () => {
    const { open, expectAlive } = await boot();
    const target = open('synthetic-a');
    target.webContents.once('render-process-gone', () => target.destroy());
    gone(target, 'oom');
    await nextTurn();
    expect(target.destroyCalls).toBe(1);
    expect(state.notify).toHaveBeenCalledOnce();
    expectAlive();
  });

  it('keeps OOM containment independent of notification availability', async () => {
    const { open, expectAlive } = await boot();
    const rootCause = Object.assign(
      new Error('dbus unavailable at /Users/alice/private token=secret-value\nforged-line'),
      { code: 'ECONNREFUSED' },
    );
    state.notify.mockImplementationOnce(() => {
      throw new Error('notification failed', { cause: rootCause });
    });
    const target = open('synthetic-a');
    gone(target, 'oom');
    await nextTurn();
    expect(target.destroyCalls).toBe(1);
    const warned = state.log.warn.mock.calls.at(-1)?.[0] as string;
    expect(warned).toContain('failed to show secondary window OOM notice:');
    expect(warned).toContain('notification failed <- dbus unavailable');
    expect(warned).toContain('ECONNREFUSED');
    expect(warned).toContain('/Users/<user>/private');
    expect(warned).not.toContain('alice');
    expect(warned).not.toContain('secret-value');
    expect(warned).not.toMatch(/[\r\n]/);
    expectAlive();
  });

  it('limits automatic replacement of failing hidden spares without prompting the user', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { secondary, expectAlive } = await boot();
    secondary.prewarmSecondaryWindow();
    const first = lastWindow();
    gone(first, 'oom');
    await nextTurn();
    expect(first.destroyCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    const replacement = lastWindow();
    expect(replacement).not.toBe(first);
    gone(replacement, 'oom');
    await nextTurn();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(replacement.destroyCalls).toBe(1);
    expect(lastWindow()).toBe(replacement);
    expect(state.notify).not.toHaveBeenCalled();
    expectAlive();
  });

  it('keeps the shutdown policy for a killed window that is not a session window', async () => {
    const { fatal } = await boot();
    const { BrowserWindow: WindowClass } = await import('electron');
    const unknown = new WindowClass() as unknown as FakeWindow;
    gone(unknown);
    expect(fatal.mock.calls).toEqual([['render-process-gone:killed']]);
    await vi.waitFor(() => expect(app().exit).toHaveBeenCalledWith(1));
    expect(unknown.destroyCalls).toBe(0);
  });

  it.each(['quit first', 'kill first'])('does not retire a window during quit, %s', async (order) => {
    const { open, fatal, dispose } = await boot();
    const target = open('synthetic-a');
    const quit = () => app().emit('before-quit', { preventDefault: vi.fn() });
    if (order === 'quit first') quit();
    gone(target);
    if (order === 'kill first') quit();
    await vi.waitFor(() => expect(app().exit).toHaveBeenCalledWith(0));
    await nextTurn();
    expect(app().exit).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    expect(fatal).not.toHaveBeenCalled();
    expect(target.destroyCalls).toBe(0);
  });
});
