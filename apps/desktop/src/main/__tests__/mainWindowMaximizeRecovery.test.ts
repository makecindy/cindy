import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installWindowsTransparentTitleBar } from '../windowsTransparentTitleBar';

import {
  installMainWindowMaximizeRecovery,
  installMainWindowNativeRestoreIntent,
  readPersistedWindowMaximized,
  type DisplayChangeEvent,
  type MaximizeRecoveryNativeWindow,
} from '../mainWindowMaximizeRecovery';
import {
  commitReplacedNormalBounds,
  manageWindowStatePreservingNormalBounds,
  planWindowRestore,
  type PersistableWindow,
  type WorkAreaRect,
  type WorkAreaScreen,
} from '../mainWindowWorkAreaBounds';

interface KeeperWindow extends PersistableWindow {
  on(event: string, listener: () => void): void;
  maximize(): void;
  close(): void;
}

function createKeeperWindow(initial: {
  x: number;
  y: number;
  width: number;
  height: number;
}): KeeperWindow {
  let bounds = { ...initial };
  let maximized = false;
  const listeners = new Map<string, Array<() => void>>();
  const emit = (event: string): void => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener();
  };
  return {
    isMaximized: () => maximized,
    isMinimized: () => false,
    isFullScreen: () => false,
    getBounds: () => bounds,
    on: (event, listener) => {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    },
    maximize: () => {
      if (maximized) return;
      maximized = true;
      bounds = { x: 0, y: 0, width: 1536, height: 864 };
      emit('maximize');
      emit('resize');
    },
    close: () => {
      emit('close');
    },
  };
}

interface SavedWindowState extends WorkAreaRect {
  isMaximized: boolean;
  isFullScreen: boolean;
}

function applyKeeperUpdate(saved: SavedWindowState, win: PersistableWindow): void {
  if (!win.isMaximized() && !win.isMinimized() && !win.isFullScreen()) {
    Object.assign(saved, win.getBounds());
  }
  saved.isMaximized = win.isMaximized();
  saved.isFullScreen = win.isFullScreen();
}

describe('commitReplacedNormalBounds', () => {
  const workArea = { x: 1920, y: 40, width: 1536, height: 864 };
  const keeperScreen: WorkAreaScreen = {
    getPrimaryDisplay: () => ({ bounds: workArea, workArea }),
    getDisplayMatching: () => ({ bounds: workArea, workArea }),
  };

  it('keeps the replaced restore size when launch maximizes and quit never unmaximizes', () => {
    const saved: SavedWindowState = {
      x: workArea.x,
      y: workArea.y,
      width: workArea.width,
      height: workArea.height,
      isMaximized: false,
      isFullScreen: false,
    };
    expect(planWindowRestore(saved, keeperScreen, { platform: 'win32' })).toEqual({
      restoreMaximized: true,
      replaceWithDefaultSize: true,
    });

    const replaced = { x: saved.x, y: saved.y, width: 1280, height: 800 };
    const win = createKeeperWindow(replaced);
    const keeper = {
      saveState: (target: PersistableWindow) => applyKeeperUpdate(saved, target),
      manage: (target: PersistableWindow) => {
        target.on?.('resize', () => applyKeeperUpdate(saved, target));
        target.on?.('close', () => applyKeeperUpdate(saved, target));
      },
    };

    manageWindowStatePreservingNormalBounds(keeper, win, keeperScreen, 'win32');
    commitReplacedNormalBounds(keeper, win);
    expect(saved).toMatchObject({ ...replaced, isMaximized: false });

    win.maximize();
    expect(win.isMaximized()).toBe(true);
    win.close();

    expect(saved).toMatchObject({ ...replaced, isMaximized: true });
    expect(saved.width).not.toBe(workArea.width);
    expect(
      planWindowRestore(saved, keeperScreen, { platform: 'win32' }),
    ).toEqual({ restoreMaximized: true, replaceWithDefaultSize: false });
    expect({ x: saved.x, y: saved.y, width: saved.width, height: saved.height }).toEqual(replaced);
  });
});

describe('readPersistedWindowMaximized', () => {
  it('reads the flag from the raw window-state file', () => {
    const read = vi.fn(() => JSON.stringify({ width: 1280, height: 812, isMaximized: true }));
    expect(readPersistedWindowMaximized('state.json', read)).toBe(true);
    expect(read).toHaveBeenCalledWith('state.json', 'utf8');
  });

  it('is false for a windowed, malformed or missing file', () => {
    expect(readPersistedWindowMaximized('x', () => JSON.stringify({ isMaximized: false }))).toBe(
      false,
    );
    expect(readPersistedWindowMaximized('x', () => JSON.stringify({ isMaximized: 'yes' }))).toBe(
      false,
    );
    expect(readPersistedWindowMaximized('x', () => '[]')).toBe(false);
    expect(readPersistedWindowMaximized('x', () => 'not json')).toBe(false);
    expect(
      readPersistedWindowMaximized('x', () => {
        throw new Error('ENOENT');
      }),
    ).toBe(false);
  });
});

type Timer = { callback: () => void; ms: number; cleared: boolean };

describe('transparent Windows title bar', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function titleBarHarness(platform: NodeJS.Platform = 'win32') {
    const h = createHarness({ armed: false });
    const hooks = new Map<number, (param: Buffer, position: Buffer) => void>();
    let close = () => {};
    let maximizable = true;
    const win = {
      ...h.win,
      isMaximizable: () => maximizable,
      unmaximize: vi.fn(() => {
        h.state.maximized = false;
        h.windowListeners.get('unmaximize')?.();
      }),
      hookWindowMessage: (id: number, callback: (p: Buffer, l: Buffer) => void) => {
        hooks.set(id, callback);
      },
      unhookWindowMessage: (id: number) => {
        hooks.delete(id);
      },
      once: vi.fn((_event: string, callback: () => void) => {
        close = callback;
      }),
    };
    const dispose = installWindowsTransparentTitleBar(
      win as unknown as Parameters<typeof installWindowsTransparentTitleBar>[0],
      h.recovery.notifyUserUnmaximizeIntent,
      platform,
    );
    const systemCommand = (command: number) => {
      const param = Buffer.alloc(8);
      param.writeUInt32LE(command);
      hooks.get(0x0112)?.(param, Buffer.alloc(8));
    };
    return {
      ...h,
      win,
      hooks,
      doubleClick: () => systemCommand(0xf032),
      systemCommand,
      disposeTitleBar: dispose,
      close: () => {
        h.state.destroyed = true;
        close();
      },
      disableMaximize: () => {
        maximizable = false;
      },
    };
  }

  it('maximizes, then restores without display recovery overriding the second gesture', () => {
    const h = titleBarHarness();
    h.doubleClick();
    expect(h.state.maximized).toBe(false);
    vi.runAllTimers();
    expect(h.state.maximized).toBe(true);
    h.fireDisplay();
    h.doubleClick();
    vi.runAllTimers();
    h.runTimers();
    expect(h.state.maximized).toBe(false);
    expect(h.win.maximize).toHaveBeenCalledTimes(1);
  });

  it('does not toggle twice when native processing already changed the state', () => {
    const h = titleBarHarness();
    h.doubleClick();
    h.win.maximize();
    vi.runAllTimers();
    expect(h.state.maximized).toBe(true);
    expect(h.win.maximize).toHaveBeenCalledTimes(1);
    h.doubleClick();
    h.win.unmaximize();
    vi.runAllTimers();
    expect(h.state.maximized).toBe(false);
    expect(h.win.unmaximize).toHaveBeenCalledTimes(1);
  });

  it('preserves native restore intent and does not toggle for other system commands', () => {
    const h = titleBarHarness();
    h.win.maximize();
    h.fireDisplay();
    h.systemCommand(0xf120);
    h.win.unmaximize();
    h.runTimers();
    expect(h.state.maximized).toBe(false);
    h.win.maximize();
    for (const command of [0xf030, 0xf020, 0xf060]) h.systemCommand(command);
    vi.runAllTimers();
    expect(h.state.maximized).toBe(true);
    expect(h.win.unmaximize).toHaveBeenCalledTimes(1);
  });

  it.each(['fullscreen', 'minimized', 'disabled', 'closed', 'disposed'])(
    'does not resize a window for %s input/state',
    (scenario) => {
      const h = titleBarHarness();
      if (scenario === 'fullscreen') h.state.fullscreen = true;
      if (scenario === 'minimized') h.state.minimized = true;
      if (scenario === 'disabled') h.disableMaximize();
      h.doubleClick();
      if (scenario === 'closed') h.close();
      if (scenario === 'disposed') h.disposeTitleBar();
      vi.runAllTimers();
      expect(h.state.maximized).toBe(false);
      expect(h.win.maximize).not.toHaveBeenCalled();
    },
  );

  it.each(['darwin', 'linux'] as const)('keeps %s native title bar behavior', (platform) => {
    const h = titleBarHarness(platform);
    h.doubleClick();
    vi.runAllTimers();
    expect(h.hooks.size).toBe(0);
    expect(h.win.maximize).not.toHaveBeenCalled();
  });
});

function createHarness(options: { armed?: boolean } = {}) {
  let nowMs = 0;
  const timers: Timer[] = [];
  const windowListeners = new Map<string, () => void>();
  const screenListeners = new Map<string, () => void>();
  const state = {
    visible: true,
    maximized: false,
    minimized: false,
    fullscreen: false,
    destroyed: false,
  };

  const win = {
    isDestroyed: () => state.destroyed,
    isVisible: () => state.visible,
    isMaximized: () => state.maximized,
    isMinimized: () => state.minimized,
    isFullScreen: () => state.fullscreen,
    maximize: vi.fn(() => {
      state.maximized = true;
      windowListeners.get('maximize')?.();
    }),
    on: vi.fn((event: string, listener: () => void) => windowListeners.set(event, listener)),
    removeListener: vi.fn((event: string) => windowListeners.delete(event)),
  };
  const screen = {
    on: vi.fn((event: string, listener: () => void) => screenListeners.set(event, listener)),
    removeListener: vi.fn((event: string) => screenListeners.delete(event)),
  };
  const log = { info: vi.fn() };

  const recovery = installMainWindowMaximizeRecovery(win, screen, {
    armed: options.armed ?? true,
    log,
    now: () => nowMs,
    setTimer: (callback, ms) => {
      const timer: Timer = { callback, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      (handle as Timer).cleared = true;
    },
    settleMs: 300,
    graceMs: 2_000,
  });

  const runTimers = (): void => {
    for (const timer of timers.splice(0)) {
      if (!timer.cleared) timer.callback();
    }
  };
  const advance = (ms: number): void => {
    nowMs += ms;
  };
  const fireDisplay = (event: DisplayChangeEvent = 'display-metrics-changed'): void => {
    screenListeners.get(event)?.();
  };
  const osUnmaximize = (): void => {
    state.maximized = false;
    windowListeners.get('unmaximize')?.();
  };
  const userUnmaximize = (): void => {
    recovery.notifyUserUnmaximizeIntent();
    state.maximized = false;
    windowListeners.get('unmaximize')?.();
  };
  const showWindow = (): void => {
    state.visible = true;
    windowListeners.get('show')?.();
  };
  const restoreWindow = (): void => {
    state.minimized = false;
    windowListeners.get('restore')?.();
  };
  const leaveFullscreen = (): void => {
    state.fullscreen = false;
    windowListeners.get('leave-full-screen')?.();
  };

  return {
    state,
    win,
    screen,
    log,
    timers,
    recovery,
    dispose: recovery.dispose,
    runTimers,
    advance,
    fireDisplay,
    osUnmaximize,
    userUnmaximize,
    showWindow,
    restoreWindow,
    leaveFullscreen,
    windowListeners,
    screenListeners,
  };
}

describe('installMainWindowMaximizeRecovery', () => {
  it('re-maximizes a windowed main window after the display settles', () => {
    const h = createHarness();

    h.fireDisplay('display-added');
    expect(h.win.maximize).not.toHaveBeenCalled();
    expect(h.timers.at(-1)?.ms).toBe(300);

    h.runTimers();
    expect(h.win.maximize).toHaveBeenCalledOnce();
    expect(h.log.info).toHaveBeenCalledWith('re-applying maximized state after display change');
  });

  it('coalesces a burst of display events into a single re-apply', () => {
    const h = createHarness();

    h.fireDisplay('display-removed');
    h.fireDisplay('display-added');
    h.fireDisplay('display-metrics-changed');
    h.runTimers();

    expect(h.win.maximize).toHaveBeenCalledOnce();
  });

  it('does nothing while the window is already maximized', () => {
    const h = createHarness();
    h.state.maximized = true;

    h.fireDisplay();
    h.runTimers();

    expect(h.win.maximize).not.toHaveBeenCalled();
  });

  it.each([
    ['hidden', { visible: false }],
    ['minimized', { minimized: true }],
    ['fullscreen', { fullscreen: true }],
    ['destroyed', { destroyed: true }],
  ])('leaves a %s window alone', (_label, patch) => {
    const h = createHarness();
    Object.assign(h.state, patch);

    h.fireDisplay();
    h.runTimers();

    expect(h.win.maximize).not.toHaveBeenCalled();
  });

  it('keeps recovery armed when the OS unmaximizes right around a display change', () => {
    const h = createHarness();
    h.state.maximized = true;

    h.osUnmaximize();
    h.advance(500);
    h.fireDisplay();
    h.runTimers();
    expect(h.win.maximize).toHaveBeenCalledOnce();

    h.advance(10_000);
    h.fireDisplay();
    h.advance(1_000);
    h.osUnmaximize();
    h.runTimers();
    expect(h.win.maximize).toHaveBeenCalledTimes(2);
  });

  it('retries when the OS unmaximizes after the first settle timer', () => {
    const h = createHarness();
    h.state.maximized = true;

    h.fireDisplay();
    h.runTimers();
    expect(h.win.maximize).not.toHaveBeenCalled();

    h.advance(1_000);
    h.osUnmaximize();
    h.runTimers();

    expect(h.win.maximize).toHaveBeenCalledOnce();
  });

  it('honors an explicit user restore during the display-change grace window', () => {
    const h = createHarness();
    h.state.maximized = true;

    h.fireDisplay();
    h.userUnmaximize();
    h.runTimers();

    expect(h.win.maximize).not.toHaveBeenCalled();

    h.fireDisplay();
    h.runTimers();
    expect(h.win.maximize).not.toHaveBeenCalled();
  });

  it('keeps recovery armed when a native restore intent is not followed by unmaximize', () => {
    const h = createHarness();
    h.state.maximized = true;

    h.fireDisplay();
    h.runTimers();
    expect(h.win.maximize).not.toHaveBeenCalled();

    h.recovery.notifyUserUnmaximizeIntent();
    h.advance(600);
    h.osUnmaximize();
    h.runTimers();

    expect(h.win.maximize).toHaveBeenCalledOnce();
  });

  it('cancels a late OS re-apply when native restore intent follows unmaximize', () => {
    const h = createHarness();
    h.state.maximized = true;

    h.fireDisplay();
    h.runTimers();
    h.advance(1_000);
    h.osUnmaximize();
    h.recovery.notifyUserUnmaximizeIntent('after-unmaximize');
    h.runTimers();

    expect(h.win.maximize).not.toHaveBeenCalled();

    h.fireDisplay();
    h.runTimers();
    expect(h.win.maximize).not.toHaveBeenCalled();
  });

  it('does not pair a late title-bar intent with an earlier OS unmaximize', () => {
    const h = createHarness();
    h.state.maximized = true;

    h.fireDisplay();
    h.runTimers();
    h.advance(1_000);
    h.osUnmaximize();
    h.recovery.notifyUserUnmaximizeIntent('before-unmaximize');
    h.runTimers();

    expect(h.win.maximize).toHaveBeenCalledOnce();
  });

  it('does not let a pre-display native intent confirm the display re-layout', () => {
    const h = createHarness();
    h.state.maximized = true;

    h.recovery.notifyUserUnmaximizeIntent();
    h.advance(100);
    h.fireDisplay();
    h.runTimers();
    h.osUnmaximize();
    h.runTimers();

    expect(h.win.maximize).toHaveBeenCalledOnce();
  });

  it('keeps a native intent created during a display burst across later events', () => {
    const h = createHarness();
    h.state.maximized = true;

    h.fireDisplay();
    h.advance(100);
    h.recovery.notifyUserUnmaximizeIntent();
    h.advance(100);
    h.fireDisplay();
    h.osUnmaximize();
    h.runTimers();

    expect(h.win.maximize).not.toHaveBeenCalled();
  });

  it('expires a native intent before a later display burst', () => {
    const h = createHarness();
    h.state.maximized = true;

    h.fireDisplay();
    h.advance(2_500);
    h.recovery.notifyUserUnmaximizeIntent();
    h.advance(100);
    h.fireDisplay();
    h.osUnmaximize();
    h.runTimers();

    expect(h.win.maximize).toHaveBeenCalledOnce();
  });

  it('disarms after the user unmaximizes away from any display change', () => {
    const h = createHarness();
    h.state.maximized = true;

    h.advance(60_000);
    h.osUnmaximize();
    h.advance(2_000);
    h.runTimers();

    h.fireDisplay();
    h.runTimers();
    expect(h.win.maximize).not.toHaveBeenCalled();
  });

  it.each([
    ['hidden', { visible: false }, 'showWindow'],
    ['minimized', { minimized: true }, 'restoreWindow'],
  ])('retries after a %s window becomes available', (_label, patch, makeAvailable) => {
    const h = createHarness();
    h.state.maximized = true;
    Object.assign(h.state, patch);

    h.fireDisplay();
    h.runTimers();
    expect(h.win.maximize).not.toHaveBeenCalled();

    h.osUnmaximize();
    h.runTimers();
    h.state.maximized = false;
    if (makeAvailable === 'showWindow') h.showWindow();
    else h.restoreWindow();
    h.runTimers();

    expect(h.win.maximize).toHaveBeenCalledOnce();
  });

  it('retries after leaving fullscreen when a display recovery was pending', () => {
    const h = createHarness();
    h.state.maximized = true;
    h.state.fullscreen = true;

    h.fireDisplay();
    h.runTimers();
    h.osUnmaximize();
    h.runTimers();
    expect(h.win.maximize).not.toHaveBeenCalled();

    h.leaveFullscreen();
    h.runTimers();

    expect(h.win.maximize).toHaveBeenCalledOnce();
  });

  it('re-arms when the user maximizes again', () => {
    const h = createHarness({ armed: false });

    h.fireDisplay();
    h.runTimers();
    expect(h.win.maximize).not.toHaveBeenCalled();

    h.windowListeners.get('maximize')?.();
    h.state.maximized = false;
    h.fireDisplay();
    h.runTimers();
    expect(h.win.maximize).toHaveBeenCalledOnce();
  });

  it('tears down its listeners on close and on dispose', () => {
    const h = createHarness();
    h.windowListeners.get('closed')?.();

    expect(h.screen.removeListener).toHaveBeenCalledTimes(3);
    expect(h.win.removeListener).toHaveBeenCalledWith('maximize', expect.any(Function));
    expect(h.win.removeListener).toHaveBeenCalledWith('unmaximize', expect.any(Function));
    expect(h.win.removeListener).toHaveBeenCalledWith('show', expect.any(Function));
    expect(h.win.removeListener).toHaveBeenCalledWith('restore', expect.any(Function));
    expect(h.win.removeListener).toHaveBeenCalledWith('leave-full-screen', expect.any(Function));
    expect(h.screenListeners.size).toBe(0);

    h.fireDisplay();
    h.runTimers();
    expect(h.win.maximize).not.toHaveBeenCalled();

    const again = createHarness();
    again.fireDisplay();
    again.dispose();
    again.runTimers();
    expect(again.win.maximize).not.toHaveBeenCalled();
  });
});

describe('installMainWindowNativeRestoreIntent', () => {
  function createNativeHarness() {
    type Listener = (...args: unknown[]) => void;
    const windowListeners = new Map<string, Listener>();
    const webContentsListeners = new Map<string, Listener>();
    const native = { destroyed: false };
    const assertAlive = () => {
      if (native.destroyed) throw new TypeError('Object has been destroyed');
    };
    const removeListener = vi.fn((event: string) => {
      assertAlive();
      return windowListeners.delete(event);
    });
    const removeWebContentsListener = vi.fn((event: string) => {
      assertAlive();
      return webContentsListeners.delete(event);
    });
    const win = {
      isDestroyed: () => native.destroyed,
      isVisible: () => true,
      isMaximized: () => true,
      isMinimized: () => false,
      isFullScreen: () => false,
      maximize: vi.fn(),
      on: vi.fn((event: string, listener: Listener) => windowListeners.set(event, listener)),
      removeListener,
      webContents: {
        on: vi.fn((event: string, listener: Listener) => webContentsListeners.set(event, listener)),
        removeListener: removeWebContentsListener,
      },
    } as unknown as MaximizeRecoveryNativeWindow;
    return {
      win,
      native,
      windowListeners,
      webContentsListeners,
      removeListener,
      removeWebContentsListener,
    };
  }

  it('disposes without touching a window that is already destroyed', () => {
    const h = createNativeHarness();
    const dispose = installMainWindowNativeRestoreIntent(h.win, vi.fn(), 'win32');

    h.native.destroyed = true;

    expect(() => dispose()).not.toThrow();
    expect(h.removeListener).not.toHaveBeenCalled();
    expect(h.removeWebContentsListener).not.toHaveBeenCalled();
  });

  it('marks Windows native restore gestures before unmaximize', () => {
    const h = createNativeHarness();
    const notify = vi.fn();
    const dispose = installMainWindowNativeRestoreIntent(h.win, notify, 'win32');

    h.windowListeners.get('will-move')?.();
    h.windowListeners.get('will-resize')?.();
    h.webContentsListeners.get('before-mouse-event')?.(
      {},
      {
        type: 'mouseDown',
        button: 'left',
        clickCount: 2,
        y: 24,
      },
    );
    h.webContentsListeners.get('before-input-event')?.(
      {},
      {
        type: 'keyDown',
        key: 'ArrowDown',
        meta: true,
        isAutoRepeat: false,
        modifiers: ['meta'],
      },
    );
    expect(notify).toHaveBeenCalledTimes(4);

    dispose();
    expect(h.removeListener).toHaveBeenCalledWith('will-move', expect.any(Function));
    expect(h.removeListener).toHaveBeenCalledWith('will-resize', expect.any(Function));
    expect(h.removeWebContentsListener).toHaveBeenCalledWith(
      'before-mouse-event',
      expect.any(Function),
    );
    expect(h.removeWebContentsListener).toHaveBeenCalledWith(
      'before-input-event',
      expect.any(Function),
    );
    expect(h.windowListeners.size).toBe(0);
    expect(h.webContentsListeners.size).toBe(0);
  });

  it('ignores unrelated input and non-Windows platforms', () => {
    const h = createNativeHarness();
    const notify = vi.fn();
    const dispose = installMainWindowNativeRestoreIntent(h.win, notify, 'darwin');

    expect(h.windowListeners.size).toBe(0);
    expect(h.webContentsListeners.size).toBe(0);

    dispose();
    expect(notify).not.toHaveBeenCalled();

    const windows = createNativeHarness();
    const windowsNotify = vi.fn();
    installMainWindowNativeRestoreIntent(windows.win, windowsNotify, 'win32');
    windows.webContentsListeners.get('before-mouse-event')?.(
      {},
      {
        type: 'mouseDown',
        button: 'right',
        clickCount: 2,
        y: 24,
      },
    );
    windows.webContentsListeners.get('before-mouse-event')?.(
      {},
      {
        type: 'mouseDown',
        button: 'left',
        clickCount: 2,
        y: 60,
      },
    );
    windows.webContentsListeners.get('before-input-event')?.(
      {},
      {
        type: 'keyDown',
        key: 'ArrowDown',
        meta: false,
        isAutoRepeat: false,
        modifiers: [],
      },
    );
    expect(() =>
      windows.webContentsListeners.get('before-input-event')?.(
        {},
        {
          type: 'keyDown',
          key: 'a',
          meta: false,
          isAutoRepeat: false,
        },
      ),
    ).not.toThrow();
    windows.webContentsListeners.get('before-input-event')?.(
      {},
      {
        type: 'keyDown',
        key: 'ArrowDown',
        meta: true,
        isAutoRepeat: true,
        modifiers: ['meta'],
      },
    );

    expect(windowsNotify).not.toHaveBeenCalled();
  });
});
