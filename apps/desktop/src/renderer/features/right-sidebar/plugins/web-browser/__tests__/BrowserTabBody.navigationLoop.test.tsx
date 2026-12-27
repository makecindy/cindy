// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BROWSER_NAVIGATION_FUSE_LIMIT } from '../../../hooks/useBrowserWebview';
import {
  clearAllBrowserTabNavigations,
  queueBrowserTabNavigation,
  settleBrowserTabNavigation,
} from '../../../lib/browserTabNavigation';
import type { TabKindHostContext } from '../../../types';
import { BrowserTabBody } from '../BrowserTabBody';

interface MockWebview {
  isConnected?: boolean;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  getURL: ReturnType<typeof vi.fn>;
  loadURL: ReturnType<typeof vi.fn>;
  setAttribute: ReturnType<typeof vi.fn>;
  canGoBack: ReturnType<typeof vi.fn>;
  canGoForward: ReturnType<typeof vi.fn>;
  reload: ReturnType<typeof vi.fn>;
  goBack: ReturnType<typeof vi.fn>;
  goForward: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

let mockWebview: MockWebview;

const poolState = vi.hoisted(() => ({
  entry: null as { wrapper: HTMLDivElement; webview: MockWebview; guestFailure: null } | null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock('../../../hooks/useNativePopupSurface', () => ({
  useNativePopupSurface: () => ({
    wrapper: null,
    webview: null,
    url: 'about:blank',
    title: '',
    favicon: null,
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    isAudible: false,
    crash: null,
    resourceAlert: null,
    navigate: vi.fn(),
    reload: vi.fn(),
    goBack: vi.fn(),
    goForward: vi.fn(),
    stop: vi.fn(),
    dismissResourceAlert: vi.fn(),
    closed: false,
  }),
}));

vi.mock('../useLocalHtmlAutoReload', () => ({
  useLocalHtmlAutoReload: vi.fn(),
}));

vi.mock('../../../lib/browserWebviewPool', () => ({
  browserWebviewPool: {
    acquire: vi.fn(() => {
      if (!poolState.entry) {
        poolState.entry = {
          wrapper: document.createElement('div'),
          webview: mockWebview,
          guestFailure: null,
        };
      }
      return poolState.entry;
    }),
    peek: vi.fn(() => poolState.entry),
    onRelease: vi.fn(() => () => undefined),
    onEntryCreated: vi.fn(() => () => undefined),
    release: vi.fn(),
    park: vi.fn(),
    projectToSlot: vi.fn(),
  },
}));

vi.mock('../../../lib/rsbBrowserBridge', () => ({
  reportRsbBrowserTab: vi.fn(),
  subscribeTabResourceEvent: vi.fn(() => () => undefined),
  consumePendingKillCause: vi.fn(() => null),
  forceKillBrowserTab: vi.fn(),
  setForegroundBrowserTab: vi.fn(),
}));

function makeMockWebview(initialUrl: string): MockWebview {
  let currentUrl = initialUrl;
  return {
    isConnected: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    getURL: vi.fn(() => currentUrl),
    loadURL: vi.fn((nextUrl: string) => {
      currentUrl = nextUrl;
    }),
    setAttribute: vi.fn(),
    canGoBack: vi.fn(() => false),
    canGoForward: vi.fn(() => false),
    reload: vi.fn(),
    goBack: vi.fn(),
    goForward: vi.fn(),
    stop: vi.fn(),
  };
}

let externalPatch: TabKindHostContext["patchState"];
function StatefulBrowserTab({ initialUrl }: { initialUrl: string }) {
  const [state, setState] = useState({
    url: initialUrl,
    title: '',
    favicon: null as string | null,
    isAudible: false,
  });

  const ctx: TabKindHostContext = {
    tabId: 'tab-browser',
    sessionId: 'session-a',
    workdir: 'C:/repo',
    remoteHostId: null,
    deviceLinkDeviceId: null,
    patchState: (patch) => {
      setState((prev) => ({ ...prev, ...(patch as Partial<typeof prev>) }));
    },
    onVisibilityChange: vi.fn(),
    setCloseInterceptor: vi.fn(() => () => undefined),
  };

  externalPatch = ctx.patchState;
  return createElement(BrowserTabBody, {
    active: true,
    ctx,
    state,
  });
}

function tripNavigationLoop(prefix = 'https://loop.example.com/step-') {
  for (let i = 0; i <= BROWSER_NAVIGATION_FUSE_LIMIT; i += 1) {
    act(() => {
      queueBrowserTabNavigation('tab-browser', `${prefix}${i}`);
    });
  }
}

describe('BrowserTabBody navigation-loop recovery', () => {
  beforeEach(() => {
    poolState.entry = null;
    mockWebview = makeMockWebview('https://loop.example.com/start');
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        platform: 'win32',
        openExternal: vi.fn().mockResolvedValue({ success: true }),
        openFileInBrowser: vi.fn().mockResolvedValue({ success: true }),
        onRsbBrowserFocusUrlBar: vi.fn(() => vi.fn()),
        onRsbBrowserCommand: vi.fn(() => vi.fn()),
      },
    });
  });

  afterEach(() => {
    clearAllBrowserTabNavigations();
    cleanup();
    poolState.entry = null;
    vi.clearAllMocks();
  });

  it('does not navigate to a deferred preview that fails to save when the loop banner is retried', () => {
    render(createElement(StatefulBrowserTab, { initialUrl: 'https://loop.example.com/start' }));
    tripNavigationLoop();
    const committed = mockWebview.getURL();
    const url = 'http://localhost:8792/unsaved';
    const entry = queueBrowserTabNavigation('tab-browser', url, { deferred: true });
    act(() => externalPatch({ url }));
    mockWebview.loadURL.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.browser.crash.reload' }));
    act(() => {
      externalPatch({ url: committed });
      settleBrowserTabNavigation('tab-browser', entry, false, committed);
    });
    expect(mockWebview.loadURL).not.toHaveBeenCalledWith(url);
    expect(mockWebview.getURL()).toBe(committed);
  });

  it.each(['rightSidebar.browser.crash.reload', 'rightSidebar.browser.reload'])('opens a deferred preview once it is saved after a loop is retried with %s', (button) => {
    render(createElement(StatefulBrowserTab, { initialUrl: 'https://loop.example.com/start' }));
    tripNavigationLoop();
    const url = 'http://localhost:8792/saved';
    const entry = queueBrowserTabNavigation('tab-browser', url, { deferred: true });
    act(() => externalPatch({ url }));
    mockWebview.loadURL.mockClear();
    fireEvent.click(screen.getByRole('button', { name: button }));
    expect(mockWebview.loadURL).not.toHaveBeenCalled();
    act(() => settleBrowserTabNavigation('tab-browser', entry, true));
    expect(mockWebview.loadURL).toHaveBeenCalledExactlyOnceWith(url);
  });

  it('allows a pending preview to settle after ordinary toolbar reload without a loop', () => {
    render(createElement(StatefulBrowserTab, { initialUrl: 'https://loop.example.com/start' }));
    const url = 'http://localhost:8792/saved';
    const entry = queueBrowserTabNavigation('tab-browser', url, { deferred: true });
    act(() => externalPatch({ url }));
    mockWebview.loadURL.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.browser.reload' }));
    expect(mockWebview.reload).toHaveBeenCalledOnce();
    expect(mockWebview.loadURL).not.toHaveBeenCalled();
    act(() => settleBrowserTabNavigation('tab-browser', entry, true));
    expect(mockWebview.loadURL).toHaveBeenCalledExactlyOnceWith(url);
  });

  it('loads a manually entered new address and clears the loop overlay', () => {
    render(createElement(StatefulBrowserTab, { initialUrl: 'https://loop.example.com/start' }));

    tripNavigationLoop();
    expect(screen.getByText('rightSidebar.browser.crash.navigationLoopTitle')).toBeTruthy();
    mockWebview.loadURL.mockClear();

    const addressBtn = screen.getByRole('button', { name: /https:\/\/loop\.example\.com\// });
    fireEvent.click(addressBtn);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'https://example.com/fresh' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(mockWebview.loadURL).toHaveBeenCalledExactlyOnceWith('https://example.com/fresh');
    expect(screen.queryByText('rightSidebar.browser.crash.navigationLoopTitle')).toBeNull();
    expect(screen.getByRole('button', { name: 'https://example.com/fresh' })).toBeTruthy();
  });

  it('reloads and clears the loop overlay when clicking Reload on the banner', () => {
    render(createElement(StatefulBrowserTab, { initialUrl: 'https://loop.example.com/start' }));

    tripNavigationLoop();
    expect(screen.getByText('rightSidebar.browser.crash.navigationLoopTitle')).toBeTruthy();
    mockWebview.reload.mockClear();
    mockWebview.loadURL.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.browser.crash.reload' }));

    expect(mockWebview.reload).toHaveBeenCalledOnce();
    expect(screen.queryByText('rightSidebar.browser.crash.navigationLoopTitle')).toBeNull();
  });

  it('still blocks queued programmatic navigations while tripped and re-trips on a new redirect loop', () => {
    render(createElement(StatefulBrowserTab, { initialUrl: 'https://loop.example.com/start' }));

    tripNavigationLoop();
    expect(screen.getByText('rightSidebar.browser.crash.navigationLoopTitle')).toBeTruthy();
    mockWebview.loadURL.mockClear();
    mockWebview.stop.mockClear();

    act(() => {
      queueBrowserTabNavigation('tab-browser', 'https://loop.example.com/still-blocked');
    });
    expect(mockWebview.loadURL).not.toHaveBeenCalled();
    expect(screen.getByText('rightSidebar.browser.crash.navigationLoopTitle')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /https:\/\/loop\.example\.com\// }));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'https://second-loop.example.com/entry' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(mockWebview.loadURL).toHaveBeenCalledExactlyOnceWith('https://second-loop.example.com/entry');
    expect(screen.queryByText('rightSidebar.browser.crash.navigationLoopTitle')).toBeNull();
    mockWebview.loadURL.mockClear();
    mockWebview.stop.mockClear();

    tripNavigationLoop('https://second-loop.example.com/hop-');
    expect(mockWebview.stop).toHaveBeenCalledOnce();
    expect(screen.getByText('rightSidebar.browser.crash.navigationLoopTitle')).toBeTruthy();
  });
});
