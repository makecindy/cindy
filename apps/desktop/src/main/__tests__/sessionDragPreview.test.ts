import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;

  class SimpleEmitter {
    private readonly listeners = new Map<string, Set<Listener>>();

    once(event: string, listener: Listener): this {
      const wrapped: Listener = (...args: unknown[]) => {
        this.removeListener(event, wrapped);
        listener(...args);
      };
      let set = this.listeners.get(event);
      if (!set) {
        set = new Set();
        this.listeners.set(event, set);
      }
      set.add(wrapped);
      return this;
    }

    removeListener(event: string, listener: Listener): this {
      this.listeners.get(event)?.delete(listener);
      return this;
    }

    emit(event: string, ...args: unknown[]): boolean {
      const set = this.listeners.get(event);
      if (!set || set.size === 0) return false;
      for (const listener of [...set]) {
        listener(...args);
      }
      return true;
    }
  }

  const createdWindows: MockBrowserWindow[] = [];
  const logWarn = vi.fn();
  const arm = vi.fn().mockResolvedValue(true);
  const disarm = vi.fn();
  const prewarm = vi.fn().mockResolvedValue(true);
  const disposeNative = vi.fn();
  let nextLoadUrlImpl: ((url: string) => Promise<void>) | null = null;
  let cursorPoint = { x: 900, y: 700 };

  class MockBrowserWindow extends SimpleEmitter {
    static getAllWindows = vi.fn(() => [] as MockBrowserWindow[]);
    readonly options: Record<string, unknown>;
    readonly webContents = new SimpleEmitter();
    destroyed = false;
    setIgnoreMouseEvents = vi.fn();
    setAlwaysOnTop = vi.fn();
    setPosition = vi.fn();
    setOpacity = vi.fn();
    showInactive = vi.fn();
    hide = vi.fn();
    close = vi.fn(() => {
      if (this.options.closable === false) return;
      this.destroy();
    });
    destroy = vi.fn(() => {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('closed');
    });
    isDestroyed = vi.fn(() => this.destroyed);
    loadURL = vi.fn((url: string) => {
      if (nextLoadUrlImpl) {
        const impl = nextLoadUrlImpl;
        nextLoadUrlImpl = null;
        return impl(url);
      }
      return Promise.resolve();
    });

    constructor(options: Record<string, unknown>) {
      super();
      this.options = options;
      createdWindows.push(this);
    }
  }

  return {
    MockBrowserWindow,
    createdWindows,
    logWarn,
    arm,
    disarm,
    prewarm,
    disposeNative,
    setNextLoadUrlImpl: (impl: ((url: string) => Promise<void>) | null) => {
      nextLoadUrlImpl = impl;
    },
    setCursorPoint: (point: { x: number; y: number }) => {
      cursorPoint = point;
    },
    getCursorPoint: () => cursorPoint,
  };
});

vi.mock('electron', () => ({
  BrowserWindow: mocks.MockBrowserWindow,
  screen: {
    getCursorScreenPoint: () => mocks.getCursorPoint(),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 800 } }),
  },
}));

vi.mock('../secondary-windows.js', () => ({
  openSessionInNewWindowIfDroppedOutside: vi.fn(() => false),
}));

vi.mock('../logger.js', () => ({
  createLogger: () => ({
    warn: mocks.logWarn,
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('../sessionDragReleaseNativeHost.js', () => ({
  SessionDragReleaseNativeHost: class {
    arm = mocks.arm;
    disarm = mocks.disarm;
    prewarm = mocks.prewarm;
    dispose = mocks.disposeNative;
  },
}));

import {
  beginSessionDragPreview,
  beginSidebarTabDragPreview,
  createSessionDragPreviewWindow,
  disposeSessionDragPreview,
  endSessionDragPreview,
  endSidebarTabDragPreview,
} from '../session-drag-preview.js';
import type { SessionDragPreviewPalette } from '../../shared/sessionDragPreview.js';

const PALETTE: SessionDragPreviewPalette = {
  surface: 'rgb(31, 32, 34)',
  border: 'rgb(64, 66, 70)',
  text: 'rgb(244, 244, 242)',
};

function createOwnerWindow() {
  const emitter = new EventEmitter();
  let destroyed = false;
  return {
    emitter,
    window: {
      isDestroyed: vi.fn(() => destroyed),
      once: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        emitter.once(event, listener);
      }),
      removeListener: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        emitter.removeListener(event, listener);
      }),
    } as never,
    close: () => {
      destroyed = true;
      emitter.emit('closed');
    },
  };
}

describe('session-drag-preview window lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.createdWindows.length = 0;
    mocks.logWarn.mockReset();
    mocks.arm.mockClear();
    mocks.disarm.mockClear();
    mocks.disposeNative.mockClear();
    mocks.setNextLoadUrlImpl(null);
    mocks.setCursorPoint({ x: 900, y: 700 });
  });

  afterEach(() => {
    disposeSessionDragPreview();
    vi.useRealTimers();
  });

  it('creates a mouse-pass-through preview without global mouse forwarding or closable=false', () => {
    const handle = createSessionDragPreviewWindow('任务 A', PALETTE);
    expect(mocks.createdWindows).toHaveLength(1);
    const win = mocks.createdWindows[0];

    expect(win.options.closable).not.toBe(false);
    expect(win.options.focusable).toBe(false);
    expect(win.setIgnoreMouseEvents).toHaveBeenCalledTimes(1);
    expect(win.setIgnoreMouseEvents).toHaveBeenCalledWith(true);

    handle.destroy();
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    expect(win.destroy).toHaveBeenCalledOnce();
    expect(win.close).not.toHaveBeenCalled();
    expect(handle.isDestroyed()).toBe(true);
  });

  it('suppresses loadURL abort warnings after teardown while still warning on live load failures', async () => {
    let rejectFirstLoad!: (error: Error) => void;
    mocks.setNextLoadUrlImpl(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectFirstLoad = reject;
        }),
    );

    const abortedHandle = createSessionDragPreviewWindow('任务 A', PALETTE);
    abortedHandle.destroy();
    rejectFirstLoad(new Error('ERR_ABORTED'));
    await abortedHandle.ready;
    await Promise.resolve();

    expect(mocks.logWarn).not.toHaveBeenCalled();

    mocks.setNextLoadUrlImpl(() => Promise.reject(new TypeError('load failed')));
    const failedHandle = createSessionDragPreviewWindow('任务 B', PALETTE);
    await failedHandle.ready;

    expect(mocks.logWarn).toHaveBeenCalledWith('session drag preview failed to load', {
      errorName: 'TypeError',
    });
    failedHandle.destroy();
  });

  it('destroys the preview window and detaches owner closed listener on endSessionDragPreview', () => {
    const owner = createOwnerWindow();

    beginSessionDragPreview(owner.window, '任务 A', 'session-1', null, PALETTE);
    expect(mocks.createdWindows).toHaveLength(1);
    expect(owner.emitter.listenerCount('closed')).toBe(1);
    const preview = mocks.createdWindows[0];

    endSessionDragPreview(owner.window);
    expect(preview.hide).toHaveBeenCalledOnce();
    expect(owner.emitter.listenerCount('closed')).toBe(0);

    vi.runOnlyPendingTimers();
    expect(preview.setOpacity).toHaveBeenCalledWith(0);
    expect(preview.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    expect(preview.destroy).toHaveBeenCalledOnce();
    expect(preview.isDestroyed()).toBe(true);
  });

  it('tears down session and sidebar tab drag previews immediately when the owner window closes', () => {
    const sessionOwner = createOwnerWindow();
    beginSessionDragPreview(sessionOwner.window, '任务 A', 'session-1', null, PALETTE);
    const sessionPreview = mocks.createdWindows[0];

    sessionOwner.close();
    vi.runOnlyPendingTimers();
    expect(sessionPreview.hide).toHaveBeenCalledOnce();
    expect(sessionPreview.destroy).toHaveBeenCalledOnce();
    expect(mocks.disarm).toHaveBeenCalled();

    const sidebarOwner = createOwnerWindow();
    beginSidebarTabDragPreview(sidebarOwner.window, '标签 A', PALETTE);
    const sidebarPreview = mocks.createdWindows[1];

    sidebarOwner.close();
    vi.runOnlyPendingTimers();
    expect(sidebarPreview.hide).toHaveBeenCalledOnce();
    expect(sidebarPreview.destroy).toHaveBeenCalledOnce();
    endSidebarTabDragPreview(sidebarOwner.window);
  });

  it('destroys active preview synchronously on disposeSessionDragPreview without waiting for timers', () => {
    const owner = createOwnerWindow();
    beginSessionDragPreview(owner.window, '任务 A', 'session-1', null, PALETTE);
    const preview = mocks.createdWindows[0];

    disposeSessionDragPreview();

    expect(preview.hide).toHaveBeenCalledOnce();
    expect(preview.setOpacity).toHaveBeenCalledWith(0);
    expect(preview.destroy).toHaveBeenCalledOnce();
    expect(preview.isDestroyed()).toBe(true);
    expect(mocks.disposeNative).toHaveBeenCalledOnce();
  });

  it('does not create a preview window for an already-destroyed owner window', () => {
    const owner = createOwnerWindow();
    owner.close();

    beginSessionDragPreview(owner.window, '任务 A', 'session-1', null, PALETTE);
    beginSidebarTabDragPreview(owner.window, '标签 A', PALETTE);

    expect(mocks.createdWindows).toHaveLength(0);
  });
});
