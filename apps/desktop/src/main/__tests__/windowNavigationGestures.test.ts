import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, WebContents } from 'electron';

import {
  GUEST_SCROLL_LIFECYCLE_CHANNEL,
  WINDOW_NAVIGATION_GESTURE_CHANNEL,
} from '../../shared/navigationGestures';
import {
  installBrowserGuestNavigationGestures,
  installWindowNavigationGestures,
} from '../windowNavigationGestures';

function createFakeWebContents(id: number, overrides: Partial<Record<string, unknown>> = {}) {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    id,
    isDestroyed: vi.fn(() => false),
    send: vi.fn(),
    canGoBack: vi.fn(() => true),
    canGoForward: vi.fn(() => true),
    goBack: vi.fn(),
    goForward: vi.fn(),
    ...overrides,
  });
}

function createFakeWindow(id: number) {
  const emitter = new EventEmitter();
  const wc = createFakeWebContents(id * 10);
  return Object.assign(emitter, {
    id,
    isDestroyed: vi.fn(() => false),
    webContents: wc,
  });
}

describe('windowNavigationGestures', () => {
  it('routes macOS swipe and Windows/Linux app-command to main window renderer', () => {
    const win = createFakeWindow(1);
    installWindowNavigationGestures(win as unknown as BrowserWindow, {
      role: 'main',
      getFocusedWebContents: () => win.webContents as unknown as WebContents,
    });

    win.emit('swipe', {}, 'right');
    win.emit('swipe', {}, 'left');
    win.emit('swipe', {}, 'up');

    expect(win.webContents.send).toHaveBeenNthCalledWith(1, WINDOW_NAVIGATION_GESTURE_CHANNEL, {
      type: 'navigate',
      direction: 'back',
      source: 'swipe',
    });
    expect(win.webContents.send).toHaveBeenNthCalledWith(2, WINDOW_NAVIGATION_GESTURE_CHANNEL, {
      type: 'navigate',
      direction: 'forward',
      source: 'swipe',
    });
    expect(win.webContents.send).toHaveBeenCalledTimes(2);

    const preventDefault = vi.fn();
    win.emit('app-command', { preventDefault }, 'browser-backward');
    win.emit('app-command', { preventDefault }, 'browser-forward');
    win.emit('app-command', { preventDefault }, 'volume-up');

    expect(preventDefault).toHaveBeenCalledTimes(2);
    expect(win.webContents.send).toHaveBeenNthCalledWith(3, WINDOW_NAVIGATION_GESTURE_CHANNEL, {
      type: 'navigate',
      direction: 'back',
      source: 'app-command',
    });
    expect(win.webContents.send).toHaveBeenNthCalledWith(4, WINDOW_NAVIGATION_GESTURE_CHANNEL, {
      type: 'navigate',
      direction: 'forward',
      source: 'app-command',
    });
  });

  it('forwards only gesture scroll lifecycle transitions from input-event', () => {
    const win = createFakeWindow(2);
    installWindowNavigationGestures(win as unknown as BrowserWindow, {
      role: 'main',
      platform: 'win32',
      getFocusedWebContents: () => win.webContents as unknown as WebContents,
    });

    win.webContents.emit('input-event', {}, { type: 'mouseWheel' });
    win.webContents.emit('input-event', {}, { type: 'gestureScrollBegin' });
    win.webContents.emit('input-event', {}, { type: 'gestureScrollUpdate' });
    win.webContents.emit('input-event', {}, { type: 'gestureFlingStart' });
    win.webContents.emit('input-event', {}, { type: 'gestureScrollEnd' });

    expect(win.webContents.send.mock.calls).toEqual([
      [WINDOW_NAVIGATION_GESTURE_CHANNEL, { type: 'scroll-begin' }],
      [WINDOW_NAVIGATION_GESTURE_CHANNEL, { type: 'scroll-end', reason: 'fling' }],
      [WINDOW_NAVIGATION_GESTURE_CHANNEL, { type: 'scroll-end', reason: 'end' }],
    ]);
  });

  it('routes app-command and swipe directly to focused RSB browser guest owned by the window', () => {
    const win = createFakeWindow(3);
    const otherWin = createFakeWindow(4);
    const guest = createFakeWebContents(301, { hostWebContents: win.webContents });
    const otherGuest = createFakeWebContents(401, { hostWebContents: otherWin.webContents });

    installBrowserGuestNavigationGestures(guest as unknown as WebContents, win as unknown as BrowserWindow);
    installBrowserGuestNavigationGestures(otherGuest as unknown as WebContents, otherWin as unknown as BrowserWindow);

    let focused: WebContents = guest as unknown as WebContents;
    installWindowNavigationGestures(win as unknown as BrowserWindow, {
      role: 'main',
      getFocusedWebContents: () => focused,
    });

    const preventDefault = vi.fn();
    win.emit('app-command', { preventDefault }, 'browser-backward');
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(guest.goBack).toHaveBeenCalledTimes(1);
    expect(win.webContents.send).not.toHaveBeenCalled();

    win.emit('swipe', {}, 'left');
    expect(guest.goForward).toHaveBeenCalledTimes(1);

    // Guest belonging to a different window must not be hijacked by this window.
    focused = otherGuest as unknown as WebContents;
    win.emit('app-command', { preventDefault }, 'browser-backward');
    expect(otherGuest.goBack).not.toHaveBeenCalled();
    expect(win.webContents.send).toHaveBeenCalledWith(WINDOW_NAVIGATION_GESTURE_CHANNEL, {
      type: 'navigate',
      direction: 'back',
      source: 'app-command',
    });

    // Guest input-event forwards scroll lifecycle to guest preload.
    guest.emit('input-event', {}, { type: 'gestureScrollBegin' });
    guest.emit('input-event', {}, { type: 'gestureScrollEnd' });
    expect(guest.send.mock.calls).toEqual([
      [GUEST_SCROLL_LIFECYCLE_CHANNEL, { type: 'scroll-begin' }],
      [GUEST_SCROLL_LIFECYCLE_CHANNEL, { type: 'scroll-end', reason: 'end' }],
    ]);
  });

  it('uses native macOS watchScrollPhase for exact host and guest lifecycles and unwatches on close', () => {
    const win = Object.assign(createFakeWindow(6), {
      getNativeWindowHandle: () => Buffer.alloc(8),
    });
    const guest = createFakeWebContents(601, { hostWebContents: win.webContents });
    const watcher: { emit: ((phase: string) => void) | null } = { emit: null };
    const unwatchScrollPhase = vi.fn();

    installWindowNavigationGestures(win as unknown as BrowserWindow, {
      role: 'main',
      platform: 'darwin',
      loadNativeAddon: () => ({
        watchScrollPhase: (_handle, cb) => {
          watcher.emit = cb;
          return 42;
        },
        unwatchScrollPhase,
      }),
      getFocusedWebContents: () => win.webContents as unknown as WebContents,
    });
    installBrowserGuestNavigationGestures(
      guest as unknown as WebContents,
      win as unknown as BrowserWindow,
    );

    // Chromium input-event is suppressed while native AppKit watcher owns scroll phases.
    win.webContents.emit('input-event', {}, { type: 'gestureScrollBegin' });
    guest.emit('input-event', {}, { type: 'gestureScrollBegin' });
    expect(win.webContents.send).not.toHaveBeenCalled();
    expect(guest.send).not.toHaveBeenCalled();

    watcher.emit?.('begin');
    watcher.emit?.('end');
    watcher.emit?.('momentum-begin');
    watcher.emit?.('momentum-end');

    expect(win.webContents.send.mock.calls).toEqual([
      [WINDOW_NAVIGATION_GESTURE_CHANNEL, { type: 'scroll-begin', exact: true }],
      [WINDOW_NAVIGATION_GESTURE_CHANNEL, { type: 'scroll-end', reason: 'end', exact: true }],
      [WINDOW_NAVIGATION_GESTURE_CHANNEL, { type: 'scroll-end', reason: 'fling', exact: true }],
      [WINDOW_NAVIGATION_GESTURE_CHANNEL, { type: 'momentum-end' }],
    ]);
    expect(guest.send.mock.calls).toEqual([
      [GUEST_SCROLL_LIFECYCLE_CHANNEL, { type: 'scroll-begin', exact: true }],
      [GUEST_SCROLL_LIFECYCLE_CHANNEL, { type: 'scroll-end', reason: 'end', exact: true }],
      [GUEST_SCROLL_LIFECYCLE_CHANNEL, { type: 'scroll-end', reason: 'fling', exact: true }],
      [GUEST_SCROLL_LIFECYCLE_CHANNEL, { type: 'momentum-end' }],
    ]);

    win.emit('closed');
    expect(unwatchScrollPhase).toHaveBeenCalledExactlyOnceWith(42);
  });

  it('routes detached sidebar window app-command to rsb:browser-command when host has focus', () => {
    const sidebarWin = createFakeWindow(5);
    installWindowNavigationGestures(sidebarWin as unknown as BrowserWindow, {
      role: 'sidebar',
      getFocusedWebContents: () => sidebarWin.webContents as unknown as WebContents,
    });

    sidebarWin.emit('app-command', { preventDefault: vi.fn() }, 'browser-backward');
    expect(sidebarWin.webContents.send).toHaveBeenCalledExactlyOnceWith('rsb:browser-command', {
      command: 'go-back',
    });
  });

  it('ignores input-event, app-command, swipe, and native scroll phases when win.webContents is null during teardown', () => {
    const win = createFakeWindow(7);
    const detachedContents = win.webContents;
    installWindowNavigationGestures(win as unknown as BrowserWindow, {
      role: 'main',
      platform: 'win32',
      getFocusedWebContents: () => detachedContents as unknown as WebContents,
    });

    // Simulate Electron's BrowserWindow.destroy() window on Windows where webContents
    // is detached (null) while win.isDestroyed() and wc.isDestroyed() are still false.
    (win as unknown as { webContents: WebContents | null }).webContents = null;

    expect(() => {
      detachedContents.emit('input-event', {}, { type: 'gestureScrollBegin' });
      win.emit('app-command', { preventDefault: vi.fn() }, 'browser-backward');
      win.emit('swipe', {}, 'right');
    }).not.toThrow();
    expect(detachedContents.send).not.toHaveBeenCalled();

    // Same teardown window on macOS native scroll phase callback.
    const macWin = Object.assign(createFakeWindow(8), {
      getNativeWindowHandle: () => Buffer.alloc(8),
    });
    const macDetachedContents = macWin.webContents;
    const watcher: { emit: ((phase: string) => void) | null } = { emit: null };
    const unwatchScrollPhase = vi.fn();
    installWindowNavigationGestures(macWin as unknown as BrowserWindow, {
      role: 'main',
      platform: 'darwin',
      loadNativeAddon: () => ({
        watchScrollPhase: (_handle, cb) => {
          watcher.emit = cb;
          return 99;
        },
        unwatchScrollPhase,
      }),
      getFocusedWebContents: () => macDetachedContents as unknown as WebContents,
    });

    (macWin as unknown as { webContents: WebContents | null }).webContents = null;
    expect(() => watcher.emit?.('begin')).not.toThrow();
    expect(macDetachedContents.send).not.toHaveBeenCalled();

    // Closing should not re-read win.id after destruction.
    Object.defineProperty(macWin, 'id', {
      configurable: true,
      get() {
        throw new Error('Object has been destroyed');
      },
    });
    expect(() => macWin.emit('closed')).not.toThrow();
    expect(unwatchScrollPhase).toHaveBeenCalledExactlyOnceWith(99);
  });

  it('ignores teardown events when reading win.webContents throws Object has been destroyed', () => {
    const win = createFakeWindow(9);
    const detachedContents = win.webContents;
    installWindowNavigationGestures(win as unknown as BrowserWindow, {
      role: 'main',
      platform: 'win32',
      getFocusedWebContents: () => detachedContents as unknown as WebContents,
    });

    Object.defineProperty(win, 'webContents', {
      configurable: true,
      get() {
        throw new Error('Object has been destroyed');
      },
    });

    expect(() => {
      detachedContents.emit('input-event', {}, { type: 'gestureScrollEnd' });
      win.emit('app-command', { preventDefault: vi.fn() }, 'browser-forward');
      win.emit('swipe', {}, 'left');
    }).not.toThrow();
    expect(detachedContents.send).not.toHaveBeenCalled();

    // Installing onto an already tearing-down window must also not throw.
    expect(() => {
      installWindowNavigationGestures(win as unknown as BrowserWindow, {
        role: 'main',
        platform: 'win32',
      });
    }).not.toThrow();
  });
});
