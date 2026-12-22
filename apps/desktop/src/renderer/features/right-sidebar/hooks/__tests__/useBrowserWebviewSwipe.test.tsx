// @vitest-environment jsdom

import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebviewTag } from 'electron';

import {
  GUEST_SCROLL_LIFECYCLE_CHANNEL,
  RSB_BROWSER_SWIPE_HOST_CHANNEL,
  type GuestBrowserSwipeMessage,
} from '../../../../../shared/navigationGestures';
import { SwipeNavigationIndicator } from '@/components/layout/SwipeNavigationIndicator';
import { useBrowserWebviewSwipe } from '../useBrowserWebviewSwipe';

const ipcMocks = vi.hoisted(() => ({
  listeners: new Map<string, (_event: unknown, payload: unknown) => void>(),
  sendToHost: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcRenderer: {
    on: vi.fn((channel: string, handler: (_event: unknown, payload: unknown) => void) => {
      ipcMocks.listeners.set(channel, handler);
    }),
    removeListener: vi.fn((channel: string) => {
      ipcMocks.listeners.delete(channel);
    }),
    sendToHost: ipcMocks.sendToHost,
  },
}));

import { installGuestSwipeNavigation } from '../../../../../preload/guestSwipeNavigation';

function createFakeWebview() {
  const target = new EventTarget();
  return Object.assign(target, {
    emitIpc(channel: string, payload: unknown) {
      const ev = new Event('ipc-message') as Event & { channel: string; args: unknown[] };
      ev.channel = channel;
      ev.args = [payload];
      target.dispatchEvent(ev);
    },
    emitDidNavigate() {
      target.dispatchEvent(new Event('did-navigate'));
    },
  });
}

function BrowserSwipeHarness(props: {
  webview: WebviewTag | null;
  enabled: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  goBack: () => void;
  goForward: () => void;
}) {
  const indicator = useBrowserWebviewSwipe(props);
  return <SwipeNavigationIndicator state={indicator} scope="local" />;
}

describe('useBrowserWebviewSwipe + guestSwipeNavigation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    ipcMocks.listeners.clear();
    ipcMocks.sendToHost.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('forwards guest two-finger swipe progress and triggers webview goBack only when allowed', () => {
    const fakeWebview = createFakeWebview();
    const goBack = vi.fn();
    const goForward = vi.fn();

    ipcMocks.sendToHost.mockImplementation((channel: string, payload: GuestBrowserSwipeMessage) => {
      fakeWebview.emitIpc(channel, payload);
    });

    const disposeGuest = installGuestSwipeNavigation({ platform: 'darwin' });

    try {
      const { rerender } = render(
        <BrowserSwipeHarness
          webview={fakeWebview as unknown as WebviewTag}
          enabled
          canGoBack
          canGoForward={false}
          goBack={goBack}
          goForward={goForward}
        />,
      );

      act(() => {
        ipcMocks.listeners.get(GUEST_SCROLL_LIFECYCLE_CHANNEL)?.({}, { type: 'scroll-begin' });
        for (let i = 0; i < 4; i += 1) {
          window.dispatchEvent(new WheelEvent('wheel', { deltaX: -28, deltaY: 0, bubbles: true }));
          vi.advanceTimersByTime(16);
        }
      });

      const indicator = screen.getByTestId('browser-swipe-navigation-indicator');
      expect(indicator.getAttribute('data-direction')).toBe('back');
      expect(indicator.getAttribute('data-ready')).toBe('true');
      expect(goBack).not.toHaveBeenCalled();

      act(() => {
        ipcMocks.listeners
          .get(GUEST_SCROLL_LIFECYCLE_CHANNEL)
          ?.({}, { type: 'scroll-end', reason: 'fling' });
      });

      expect(goBack).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('browser-swipe-navigation-indicator')).toBeNull();

      vi.advanceTimersByTime(300);
      act(() => {
        ipcMocks.listeners.get(GUEST_SCROLL_LIFECYCLE_CHANNEL)?.({}, { type: 'scroll-begin' });
        for (let i = 0; i < 4; i += 1) {
          window.dispatchEvent(new WheelEvent('wheel', { deltaX: 30, deltaY: 0, bubbles: true }));
          vi.advanceTimersByTime(16);
        }
      });
      expect(screen.queryByTestId('browser-swipe-navigation-indicator')).toBeNull();

      act(() => {
        ipcMocks.listeners
          .get(GUEST_SCROLL_LIFECYCLE_CHANNEL)
          ?.({}, { type: 'scroll-end', reason: 'end' });
      });
      expect(goForward).not.toHaveBeenCalled();

      rerender(
        <BrowserSwipeHarness
          webview={fakeWebview as unknown as WebviewTag}
          enabled={false}
          canGoBack
          canGoForward
          goBack={goBack}
          goForward={goForward}
        />,
      );
    } finally {
      disposeGuest();
    }
  });

  it('sends mouse side-button navigation from guest only on darwin so Win/Linux app-command does not double-fire', () => {
    const disposeMac = installGuestSwipeNavigation({ platform: 'darwin' });
    const macBack = new MouseEvent('mouseup', { button: 3, bubbles: true, cancelable: true });
    window.dispatchEvent(macBack);
    expect(macBack.defaultPrevented).toBe(true);
    expect(ipcMocks.sendToHost).toHaveBeenCalledWith(RSB_BROWSER_SWIPE_HOST_CHANNEL, {
      type: 'navigate',
      direction: 'back',
      source: 'mouse',
    });
    disposeMac();

    ipcMocks.sendToHost.mockReset();
    const disposeWin = installGuestSwipeNavigation({ platform: 'win32' });
    const winBack = new MouseEvent('mouseup', { button: 3, bubbles: true, cancelable: true });
    window.dispatchEvent(winBack);
    expect(winBack.defaultPrevented).toBe(true);
    expect(ipcMocks.sendToHost).not.toHaveBeenCalled();
    disposeWin();
  });

  it('gives a horizontal scroller inside an open shadow root priority over guest navigation', () => {
    const host = document.body.appendChild(document.createElement('div'));
    const container = host.attachShadow({ mode: 'open' }).appendChild(document.createElement('div'));
    container.style.overflowX = 'auto';
    Object.defineProperty(container, 'scrollWidth', { value: 400 });
    Object.defineProperty(container, 'clientWidth', { value: 200 });
    container.scrollLeft = 100;
    const dispose = installGuestSwipeNavigation();

    try {
      ipcMocks.listeners.get(GUEST_SCROLL_LIFECYCLE_CHANNEL)?.({}, { type: 'scroll-begin' });
      for (const deltaX of [-45, -45]) {
        container.dispatchEvent(new WheelEvent('wheel', { deltaX, bubbles: true, composed: true }));
      }
      ipcMocks.listeners.get(GUEST_SCROLL_LIFECYCLE_CHANNEL)?.({}, { type: 'scroll-end', reason: 'end' });
      expect(ipcMocks.sendToHost).not.toHaveBeenCalled();
    } finally {
      dispose();
      host.remove();
    }
  });

  it('navigates popup history on release without a webview host', () => {
    const historyGo = vi.spyOn(window.history, 'go').mockImplementation(() => undefined);
    const dispose = installGuestSwipeNavigation({
      navigatePopupHistory: (direction) => window.history.go(direction === 'back' ? -1 : 1),
    });

    try {
      ipcMocks.listeners.get(GUEST_SCROLL_LIFECYCLE_CHANNEL)?.({}, { type: 'scroll-begin' });
      for (const deltaX of [-28, -28, -28, -28]) {
        window.dispatchEvent(new WheelEvent('wheel', { deltaX, bubbles: true }));
        vi.advanceTimersByTime(16);
      }
      vi.advanceTimersByTime(500);
      expect(historyGo).not.toHaveBeenCalled();
      ipcMocks.listeners.get(GUEST_SCROLL_LIFECYCLE_CHANNEL)?.({}, { type: 'scroll-end', reason: 'end' });
      expect(historyGo).toHaveBeenCalledExactlyOnceWith(-1);
      expect(ipcMocks.sendToHost).not.toHaveBeenCalled();
    } finally {
      dispose();
      historyGo.mockRestore();
    }
  });

  it('cancels guest swipe navigation when paste or shortcut fires concurrently', () => {
    const dispose = installGuestSwipeNavigation({ platform: 'darwin' });

    try {
      ipcMocks.listeners.get(GUEST_SCROLL_LIFECYCLE_CHANNEL)?.({}, { type: 'scroll-begin', exact: true });
      for (let i = 0; i < 4; i += 1) {
        window.dispatchEvent(new WheelEvent('wheel', { deltaX: -28, bubbles: true }));
        vi.advanceTimersByTime(16);
      }
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', metaKey: true, bubbles: true }));
      window.dispatchEvent(new Event('paste', { bubbles: true }));
      ipcMocks.listeners.get(GUEST_SCROLL_LIFECYCLE_CHANNEL)?.({}, { type: 'scroll-end', reason: 'end', exact: true });
      vi.advanceTimersByTime(32);

      const navCalls = ipcMocks.sendToHost.mock.calls.filter(
        ([channel, payload]) =>
          channel === RSB_BROWSER_SWIPE_HOST_CHANNEL &&
          (payload as GuestBrowserSwipeMessage)?.type === 'navigate',
      );
      expect(navCalls).toHaveLength(0);
    } finally {
      dispose();
    }
  });

  it('cancels an armed guest swipe on main-process interrupt so a shortcut back does not double-navigate on release', () => {
    const fakeWebview = createFakeWebview();
    const goBack = vi.fn();
    const goForward = vi.fn();

    ipcMocks.sendToHost.mockImplementation((channel: string, payload: GuestBrowserSwipeMessage) => {
      fakeWebview.emitIpc(channel, payload);
    });

    const disposeGuest = installGuestSwipeNavigation({ platform: 'darwin' });

    try {
      render(
        <BrowserSwipeHarness
          webview={fakeWebview as unknown as WebviewTag}
          enabled
          canGoBack
          canGoForward
          goBack={goBack}
          goForward={goForward}
        />,
      );

      act(() => {
        ipcMocks.listeners.get(GUEST_SCROLL_LIFECYCLE_CHANNEL)?.({}, { type: 'scroll-begin', exact: true });
        for (let i = 0; i < 4; i += 1) {
          window.dispatchEvent(new WheelEvent('wheel', { deltaX: -28, deltaY: 0, bubbles: true }));
          vi.advanceTimersByTime(16);
        }
      });

      expect(screen.getByTestId('browser-swipe-navigation-indicator').getAttribute('data-ready')).toBe('true');

      act(() => {
        ipcMocks.listeners.get(GUEST_SCROLL_LIFECYCLE_CHANNEL)?.({}, { type: 'interrupt' });
      });

      expect(screen.queryByTestId('browser-swipe-navigation-indicator')).toBeNull();

      act(() => {
        ipcMocks.listeners.get(GUEST_SCROLL_LIFECYCLE_CHANNEL)?.({}, { type: 'scroll-end', reason: 'end', exact: true });
        vi.advanceTimersByTime(32);
      });

      expect(goBack).not.toHaveBeenCalled();
    } finally {
      disposeGuest();
    }
  });
});
