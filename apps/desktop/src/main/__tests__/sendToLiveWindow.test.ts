import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

import { sendToLiveWindow } from '../sendToLiveWindow';

function createFakeMainFrame(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    isDestroyed: vi.fn(() => false),
    detached: false,
    send: vi.fn(),
    ...overrides,
  };
}

function createFakeWindow(options: {
  destroyed?: boolean;
  webContents?: unknown;
  webContentsGetter?: () => unknown;
} = {}) {
  const frame = createFakeMainFrame();
  const defaultContents = {
    isDestroyed: vi.fn(() => false),
    isCrashed: vi.fn(() => false),
    mainFrame: frame,
  };
  const win: Record<string, unknown> = {
    isDestroyed: vi.fn(() => options.destroyed ?? false),
  };
  if (options.webContentsGetter) {
    Object.defineProperty(win, 'webContents', {
      configurable: true,
      get: options.webContentsGetter,
    });
  } else {
    win.webContents = 'webContents' in options ? options.webContents : defaultContents;
  }
  return { win: win as unknown as BrowserWindow, frame, defaultContents };
}

describe('sendToLiveWindow', () => {
  it('sends payload via live mainFrame for a live window', () => {
    const { win, frame } = createFakeWindow();
    sendToLiveWindow(win, 'device-link:update', { ok: true }, 42);
    expect(frame.send).toHaveBeenCalledExactlyOnceWith('device-link:update', { ok: true }, 42);
  });

  it('skips without touching webContents when window is already destroyed', () => {
    const webContentsGetter = vi.fn(() => {
      throw new Error('should not be accessed');
    });
    const { win } = createFakeWindow({ destroyed: true, webContentsGetter });
    expect(() => sendToLiveWindow(win, 'device-link:update', {})).not.toThrow();
    expect(webContentsGetter).not.toHaveBeenCalled();
  });

  it('no-ops without throwing when win.isDestroyed() is false but win.webContents is null', () => {
    const { win } = createFakeWindow({ webContents: null });
    expect(() => sendToLiveWindow(win, 'device-link:update', { phase: 'teardown' })).not.toThrow();
  });

  it('no-ops without throwing when accessing win.webContents throws Object has been destroyed', () => {
    const { win } = createFakeWindow({
      webContentsGetter: () => {
        throw new Error('Object has been destroyed');
      },
    });
    expect(() => sendToLiveWindow(win, 'device-link:update', { phase: 'teardown' })).not.toThrow();
  });

  it('skips when webContents is destroyed or crashed', () => {
    const destroyedFrame = createFakeMainFrame();
    const { win: destroyedWin } = createFakeWindow({
      webContents: {
        isDestroyed: vi.fn(() => true),
        isCrashed: vi.fn(() => false),
        mainFrame: destroyedFrame,
      },
    });
    sendToLiveWindow(destroyedWin, 'ch', 1);
    expect(destroyedFrame.send).not.toHaveBeenCalled();

    const crashedFrame = createFakeMainFrame();
    const { win: crashedWin } = createFakeWindow({
      webContents: {
        isDestroyed: vi.fn(() => false),
        isCrashed: vi.fn(() => true),
        mainFrame: crashedFrame,
      },
    });
    sendToLiveWindow(crashedWin, 'ch', 2);
    expect(crashedFrame.send).not.toHaveBeenCalled();
  });

  it('no-ops when mainFrame is missing, destroyed, detached, or getter throws during teardown', () => {
    const detachedFrame = createFakeMainFrame({ detached: true });
    const { win: detachedWin } = createFakeWindow({
      webContents: {
        isDestroyed: vi.fn(() => false),
        isCrashed: vi.fn(() => false),
        mainFrame: detachedFrame,
      },
    });
    sendToLiveWindow(detachedWin, 'ch', 1);
    expect(detachedFrame.send).not.toHaveBeenCalled();

    const destroyedFrame = createFakeMainFrame({ isDestroyed: vi.fn(() => true) });
    const { win: destroyedFrameWin } = createFakeWindow({
      webContents: {
        isDestroyed: vi.fn(() => false),
        isCrashed: vi.fn(() => false),
        mainFrame: destroyedFrame,
      },
    });
    sendToLiveWindow(destroyedFrameWin, 'ch', 2);
    expect(destroyedFrame.send).not.toHaveBeenCalled();

    const throwingContents = {
      isDestroyed: vi.fn(() => false),
      isCrashed: vi.fn(() => false),
      get mainFrame() {
        throw new Error('Object has been destroyed');
      },
    };
    const { win: throwingFrameWin } = createFakeWindow({ webContents: throwingContents });
    expect(() => sendToLiveWindow(throwingFrameWin, 'ch', 3)).not.toThrow();
  });

  it('does not swallow non-teardown errors thrown by frame.send', () => {
    const failingFrame = createFakeMainFrame({
      send: vi.fn(() => {
        throw new TypeError('An object could not be cloned.');
      }),
    });
    const { win } = createFakeWindow({
      webContents: {
        isDestroyed: vi.fn(() => false),
        isCrashed: vi.fn(() => false),
        mainFrame: failingFrame,
      },
    });
    expect(() => sendToLiveWindow(win, 'ch', () => {})).toThrow('An object could not be cloned.');
  });
});
