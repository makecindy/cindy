// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement, type ReactElement } from 'react';
import userEvent from '@testing-library/user-event';
import type { WebviewTag } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UseBrowserWebviewResult } from '../../../hooks/useBrowserWebview';
import type { TabKindHostContext } from '../../../types';
import {
  _resetNativePopupTabsForTests,
  registerNativePopupTab,
} from '../../../lib/nativePopupTabs';
import {
  applyBrowserAutomationFeedback,
  resetBrowserAutomationFeedback,
} from '../../../lib/browserAutomationFeedback';
import {
  clearAllBrowserTabNavigations,
  queueBrowserTabNavigation,
  settleBrowserTabNavigation,
} from '../../../lib/browserTabNavigation';
import { browserWebviewPool } from '../../../lib/browserWebviewPool';
import * as sidebarTabs from '../../../store';
import { BrowserTabBody } from '../BrowserTabBody';
import { getTabKind, hydrateTabState } from '../../../registry';
import '../index';
import { useLocalHtmlAutoReload } from '../useLocalHtmlAutoReload';
import { TabStrip } from '../../../TabBar';
import * as appShortcutStore from '@/lib/appShortcutStore';
import { getEffectiveAppShortcuts } from '../../../../../../shared/appShortcuts';

const toastMocks = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
}));

const browserNavigate = vi.fn();
let browserState: UseBrowserWebviewResult;
const browserStatesByTab = new Map<string, UseBrowserWebviewResult>();
const nativePopupHook = vi.hoisted(() => vi.fn());

const poolMocks = vi.hoisted(() => ({
  currentWrapper: null as HTMLDivElement | null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/lib/toast', () => ({ toast: toastMocks }));

vi.mock('@/components/ui/dropdown-menu', () => {
  const react = require('react') as typeof import('react');
  return {
    DropdownMenu: ({
      children,
      onOpenChange,
    }: {
      children: React.ReactNode;
      onOpenChange?: (open: boolean) => void;
    }) =>
      react.createElement(
        react.Fragment,
        null,
        react.createElement('button', {
          type: 'button',
          'aria-label': 'mock.dropdown.open',
          onClick: () => onOpenChange?.(true),
        }),
        react.createElement('button', {
          type: 'button',
          'aria-label': 'mock.dropdown.close',
          onClick: () => onOpenChange?.(false),
        }),
        children,
      ),
    DropdownMenuSub: () => null,
    DropdownMenuSubTrigger: () => null,
    DropdownMenuSubContent: () => null,
    DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) =>
      react.createElement(react.Fragment, null, children),
    DropdownMenuContent: ({ children }: { children: React.ReactNode }) =>
      react.createElement('div', null, children),
    DropdownMenuItem: ({
      children,
      onSelect,
      disabled,
    }: {
      children: React.ReactNode;
      onSelect?: () => void;
      disabled?: boolean;
    }) =>
      react.createElement(
        'button',
        { type: 'button', disabled, onClick: () => onSelect?.() },
        children,
      ),
  };
});

vi.mock('../../../hooks/useBrowserWebview', () => ({
  useBrowserWebview: (tabId: string) => browserStatesByTab.get(tabId) ?? browserState,
}));

vi.mock('../../../AddTabDropdown', () => ({ AddTabDropdown: () => null }));

vi.mock('../../../hooks/useNativePopupSurface', () => ({
  useNativePopupSurface: (...args: unknown[]) => nativePopupHook(...args),
}));

vi.mock('../useLocalHtmlAutoReload', () => ({
  useLocalHtmlAutoReload: vi.fn(),
}));

vi.mock('../../../lib/browserWebviewPool', () => ({
  browserWebviewPool: {
    release: vi.fn(),
    park: vi.fn(),
    projectToSlot: vi.fn(),
    setPauseOrigin: vi.fn(),
    peek: vi.fn(() => poolMocks.currentWrapper
      ? { wrapper: poolMocks.currentWrapper, webview: null }
      : null),
  },
}));

const sharedWrapper = document.createElement('div');

function makeBrowserState(
  patch: Partial<UseBrowserWebviewResult> = {},
): UseBrowserWebviewResult {
  return {
    wrapper: sharedWrapper,
    webview: null,
    url: 'https://www.taptap.cn/',
    title: '',
    favicon: '',
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    isAudible: false,
    crash: null,
    resourceAlert: null,
    navigate: browserNavigate,
    reload: vi.fn(),
    reuseNavigation: (url, reloadIfSame) => {
      if (url !== browserState.url) return false;
      if (reloadIfSame) browserState.reload();
      return true;
    },
    goBack: vi.fn(),
    goForward: vi.fn(),
    stop: vi.fn(),
    dismissResourceAlert: vi.fn(),
    ...patch,
  };
}

function renderBrowserTab(
  stateUrl: string,
  patchState = vi.fn(),
  active = true,
  statePatch: Partial<{
    title: string;
    favicon: string | null;
    isAudible: boolean;
    pluginPreview: { instanceId: string; dataOwnerId: string; slot?: string; pauseOrigin?: string };
  }> = {},
  deviceLinkDeviceId?: string | null,
  tabId = 'tab-browser',
): ReactElement {
  const resolvedDeviceLinkDeviceId = arguments.length >= 5 ? deviceLinkDeviceId : null;
  const ctx: TabKindHostContext = {
    tabId,
    sessionId: 'session-a',
    workdir: 'C:/repo',
    remoteHostId: null,
    deviceLinkDeviceId: resolvedDeviceLinkDeviceId,
    patchState,
    onVisibilityChange: vi.fn(),
    setCloseInterceptor: vi.fn(() => () => undefined),
  };
  return createElement(BrowserTabBody, {
    active,
    ctx,
    state: {
      url: stateUrl,
      title: '',
      favicon: null,
      isAudible: false,
      ...statePatch,
    },
  });
}

const bookmarkStorageKey = 'xdt:browserBookmarks:v1:none';

function seedStartPageBookmark() {
  const url = 'https://example.com/';
  localStorage.setItem(bookmarkStorageKey, JSON.stringify([{ url, title: 'Example', favicon: null }]));
  return url;
}

function shortcutTabStrip(
  groupId: 'left' | 'right' | 'bottom',
  activeTabId: string,
  tabs: Array<{ id: string; kind: 'web-browser' | 'file-browser'; state: null }>,
) {
  return createElement(TabStrip, {
    groupId, activeTabId, tabs, onActivate: vi.fn(), onClose: vi.fn(), onReorder: vi.fn(),
    creationMenu: { items: [], select: vi.fn() },
  });
}

function focusPill(tabId: string, buttonIndex = 0) {
  const button = document.querySelectorAll<HTMLButtonElement>(`[data-tab-pill="${tabId}"] > button`)[buttonIndex];
  if (!button) throw new Error(`Missing button ${buttonIndex} for ${tabId}`);
  button.focus();
  expect(document.activeElement).toBe(button);
  return button;
}

describe('BrowserTabBody navigation', () => {
  const scrollToDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
    _resetNativePopupTabsForTests();
    nativePopupHook.mockReturnValue({
      ...makeBrowserState({ wrapper: null, webview: null, url: 'about:blank' }),
      closed: false,
    });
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
    cleanup();
    if (scrollToDescriptor) Object.defineProperty(HTMLElement.prototype, 'scrollTo', scrollToDescriptor);
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
    localStorage.removeItem(bookmarkStorageKey);
    _resetNativePopupTabsForTests();
    poolMocks.currentWrapper = null;
    document.getElementById('browser-webview-pool')?.remove();
    vi.clearAllMocks();
    toastMocks.error.mockReset();
    toastMocks.success.mockReset();
    browserState = makeBrowserState();
    browserStatesByTab.clear();
  });

  it.each(['darwin', 'win32', 'linux'])('runs all four browser shortcuts on the active tab button (%s)', async (platform) => {
    browserState = makeBrowserState({ canGoBack: true, canGoForward: true });
    const bindings = getEffectiveAppShortcuts({}, platform);
    const shortcuts = vi.spyOn(appShortcutStore, 'getAppShortcutCombos').mockImplementation(id => bindings.get(id) ?? []);
    const mod = platform === 'darwin' ? { metaKey: true } : { ctrlKey: true };
    try {
      render(createElement('div', null,
        shortcutTabStrip('right', 'tab-browser', [{ id: 'tab-browser', kind: 'web-browser', state: null }]),
        renderBrowserTab(browserState.url),
      ));
      const button = focusPill('tab-browser');
      fireEvent.keyDown(button, { key: 'r', code: 'KeyR', ...mod });
      fireEvent.keyDown(button, { key: 'ArrowLeft', code: 'ArrowLeft', altKey: true });
      fireEvent.keyDown(button, { key: 'ArrowRight', code: 'ArrowRight', altKey: true });
      fireEvent.keyDown(button, { key: 'l', code: 'KeyL', ...mod });
      expect(browserState.reload).toHaveBeenCalledOnce();
      expect(browserState.goBack).toHaveBeenCalledOnce();
      expect(browserState.goForward).toHaveBeenCalledOnce();
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox')));
    } finally {
      shortcuts.mockRestore();
    }
  });

  it('ignores inactive, close and non-browser buttons and reloads only the focused group once', () => {
    const left = makeBrowserState({ wrapper: document.createElement('div') });
    const right = makeBrowserState({ wrapper: document.createElement('div') });
    const inactive = makeBrowserState({ wrapper: null });
    browserStatesByTab.set('left-web', left);
    browserStatesByTab.set('tab-browser', right);
    browserStatesByTab.set('inactive-web', inactive);
    const reload = { key: 'r', code: 'KeyR', ctrlKey: true };
    render(createElement('div', null,
      shortcutTabStrip('left', 'left-web', [{ id: 'left-web', kind: 'web-browser', state: null }]),
      shortcutTabStrip('right', 'tab-browser', [
        { id: 'tab-browser', kind: 'web-browser', state: null },
        { id: 'inactive-web', kind: 'web-browser', state: null },
      ]),
      shortcutTabStrip('bottom', 'file', [{ id: 'file', kind: 'file-browser', state: null }]),
      renderBrowserTab(left.url, vi.fn(), true, {}, null, 'left-web'),
      renderBrowserTab(right.url),
      renderBrowserTab(right.url, vi.fn(), false, {}, null, 'inactive-web'),
    ));
    fireEvent.keyDown(focusPill('inactive-web'), reload);
    fireEvent.keyDown(focusPill('tab-browser', 1), reload);
    fireEvent.keyDown(focusPill('file'), reload);
    expect(left.reload).not.toHaveBeenCalled();
    expect(right.reload).not.toHaveBeenCalled();
    fireEvent.keyDown(focusPill('left-web'), reload);
    expect(left.reload).toHaveBeenCalledOnce();
    expect(right.reload).not.toHaveBeenCalled();
    fireEvent.keyDown(focusPill('tab-browser'), reload);
    expect(left.reload).toHaveBeenCalledOnce();
    expect(right.reload).toHaveBeenCalledOnce();
    expect(inactive.reload).not.toHaveBeenCalled();
  });

  it('recovers a live native popup surface after plugin hydration strips its id', () => {
    registerNativePopupTab('tab-browser', 'session-a', 'surface-oauth');
    browserState = makeBrowserState({ wrapper: sharedWrapper, url: 'about:blank' });

    render(renderBrowserTab('about:blank'));

    expect(screen.queryByText('rightSidebar.browser.bookmarks.empty')).toBeNull();
    expect(nativePopupHook).toHaveBeenLastCalledWith(
      'surface-oauth',
      'session-a',
      'tab-browser',
      expect.any(Object),
      true,
      0,
    );
    expect(sharedWrapper.isConnected).toBe(false);
    expect(browserNavigate).not.toHaveBeenCalled();
  });

  it('passes the plugin pause origin to the page pool when the pooled wrapper changes', () => {
    const pauseOrigin = 'http://localhost:8792';
    const studio = `${pauseOrigin}/_studio/`;
    const setPauseOrigin = vi.mocked(browserWebviewPool.setPauseOrigin);
    const show = (url: string, pauseOrigin?: string) => {
      browserState = makeBrowserState({ url });
      return renderBrowserTab(url, vi.fn(), true, {
        pluginPreview: { instanceId: '_root__taptap-play', dataOwnerId: 'owner', slot: 'studio', ...(pauseOrigin ? { pauseOrigin } : {}) },
      });
    };
    const view = render(show(studio));
    expect(setPauseOrigin).toHaveBeenLastCalledWith('tab-browser', undefined);
    view.rerender(show(studio, pauseOrigin));
    expect(setPauseOrigin).toHaveBeenLastCalledWith('tab-browser', pauseOrigin);
    const calls = setPauseOrigin.mock.calls.length;
    view.rerender(show('https://www.taptap.cn/', pauseOrigin));
    expect(setPauseOrigin).toHaveBeenCalledTimes(calls);

    browserState = makeBrowserState({ url: studio, wrapper: document.createElement('div') });
    view.rerender(renderBrowserTab(studio, vi.fn(), true, {
      pluginPreview: { instanceId: '_root__taptap-play', dataOwnerId: 'owner', pauseOrigin },
    }));
    expect(setPauseOrigin.mock.calls.slice(calls)).toEqual([['tab-browser', pauseOrigin]]);
  });

  it('keeps the pause request when a saved tab is restored', () => {
    const plugin = getTabKind('web-browser')!;
    const pluginPreview = { instanceId: '_root__taptap-play', dataOwnerId: 'owner', slot: 'studio', pauseOrigin: 'http://localhost:8792' };
    const restore = (preview: unknown) =>
      (hydrateTabState(plugin, { url: 'http://localhost:8792/', title: '', favicon: null, pluginPreview: preview }) as { pluginPreview: unknown }).pluginPreview;
    expect(restore(pluginPreview)).toEqual(pluginPreview);
    expect(restore({ ...pluginPreview, pauseOrigin: 1 })).not.toHaveProperty('pauseOrigin');
  });

  it('ignores browser shortcuts when a different guest has keyboard focus', () => {
    browserState = makeBrowserState({ canGoBack: true, canGoForward: true });
    const close = vi.spyOn(sidebarTabs, 'closeTab').mockResolvedValue(undefined);
    const other = document.createElement('webview') as HTMLElement;
    try {
      render(renderBrowserTab('https://example.com/'));
      const command = vi.mocked(window.electronAPI.onRsbBrowserCommand).mock.lastCall![0];
      other.tabIndex = 0;
      document.body.appendChild(other);
      other.focus();
      act(() => vi.mocked(window.electronAPI.onRsbBrowserFocusUrlBar).mock.lastCall![0]());
      expect(document.activeElement).toBe(other);
      act(() => command({ command: 'close-tab' }));
      act(() => command({ command: 'reload' }));
      act(() => command({ command: 'go-back' }));
      act(() => command({ command: 'go-forward' }));
      expect(close).not.toHaveBeenCalled();
      expect(browserState.reload).not.toHaveBeenCalled();
      expect(browserState.goBack).not.toHaveBeenCalled();
      expect(browserState.goForward).not.toHaveBeenCalled();
      other.blur();
      localStorage.setItem('right-sidebar-pins-v1:session-a', '["tab-browser"]');
      act(() => command({ command: 'close-tab' }));
      expect(close).not.toHaveBeenCalled();
      localStorage.removeItem('right-sidebar-pins-v1:session-a');
      act(() => command({ command: 'close-tab' }));
      expect(close).toHaveBeenCalledWith('session-a', 'tab-browser', { recordClosed: true });
    } finally {
      localStorage.removeItem('right-sidebar-pins-v1:session-a');
      other.remove();
      close.mockRestore();
    }
  });

  it('hides a native popup view while the renderer more-menu portal is open', () => {
    registerNativePopupTab('tab-browser', 'session-a', 'surface-oauth');
    browserState = makeBrowserState({ wrapper: sharedWrapper, url: 'about:blank' });
    render(renderBrowserTab('about:blank'));

    fireEvent.click(screen.getByRole('button', { name: 'mock.dropdown.open' }));
    expect(nativePopupHook).toHaveBeenLastCalledWith(
      'surface-oauth',
      'session-a',
      'tab-browser',
      expect.any(Object),
      false,
      0,
    );

    fireEvent.click(screen.getByRole('button', { name: 'mock.dropdown.close' }));
    expect(nativePopupHook).toHaveBeenLastCalledWith(
      'surface-oauth',
      'session-a',
      'tab-browser',
      expect.any(Object),
      true,
      0,
    );
  });

  it('keeps a hidden wrapper parked in the pool without navigating or reparenting on activation', () => {
    const parking = document.createElement('div');
    parking.id = 'browser-webview-pool';
    document.body.appendChild(parking);
    parking.appendChild(sharedWrapper);
    poolMocks.currentWrapper = sharedWrapper;
    browserState = makeBrowserState({ wrapper: sharedWrapper, url: '' });

    const view = render(renderBrowserTab('https://example.com/persisted', vi.fn(), false));

    expect(sharedWrapper.parentElement).toBe(parking);
    expect(browserWebviewPool.park).toHaveBeenCalledWith('tab-browser', expect.any(HTMLElement));
    expect(browserNavigate).not.toHaveBeenCalled();

    const slot = view.container.querySelector<HTMLElement>('[data-browser-tab-slot="tab-browser"]')!;
    vi.spyOn(slot, 'getBoundingClientRect').mockReturnValue({
      x: 400, y: 80, left: 400, top: 80, right: 1000, bottom: 720, width: 600, height: 640,
      toJSON: () => ({}),
    } as DOMRect);

    view.rerender(renderBrowserTab('https://example.com/persisted', vi.fn(), true));

    expect(sharedWrapper.parentElement).toBe(parking);
    expect(browserWebviewPool.projectToSlot).toHaveBeenCalledWith(
      'tab-browser',
      slot,
      expect.objectContaining({ left: 400, top: 80, width: 600, height: 640 }),
    );
    expect(browserNavigate).toHaveBeenCalledOnce();
    expect(browserNavigate).toHaveBeenCalledWith('https://example.com/persisted');
  });

  it('parks an opener webview in place without releasing or reparenting when the shell unmounts', () => {
    const parking = document.createElement('div');
    parking.id = 'browser-webview-pool';
    document.body.appendChild(parking);
    parking.appendChild(sharedWrapper);
    poolMocks.currentWrapper = sharedWrapper;
    browserState = makeBrowserState({ wrapper: sharedWrapper });
    const view = render(renderBrowserTab('https://www.taptap.cn/'));

    vi.mocked(browserWebviewPool.park).mockClear();
    view.unmount();

    expect(sharedWrapper.parentElement).toBe(parking);
    expect(browserWebviewPool.park).toHaveBeenCalledWith('tab-browser', expect.any(HTMLElement));
    expect(browserWebviewPool.release).not.toHaveBeenCalled();
  });

  it('does not reconnect a released wrapper when a replacement arrives', () => {
    const parking = document.createElement('div');
    parking.id = 'browser-webview-pool';
    document.body.appendChild(parking);
    parking.appendChild(sharedWrapper);
    poolMocks.currentWrapper = sharedWrapper;
    browserState = makeBrowserState({ wrapper: sharedWrapper });
    const patchState = vi.fn();
    const view = render(renderBrowserTab('https://www.taptap.cn/', patchState));

    expect(sharedWrapper.isConnected).toBe(true);
    poolMocks.currentWrapper = null;
    sharedWrapper.remove();
    browserState = makeBrowserState({ wrapper: null });
    view.rerender(renderBrowserTab('https://www.taptap.cn/', patchState));

    const replacement = document.createElement('div');
    parking.appendChild(replacement);
    poolMocks.currentWrapper = replacement;
    browserState = makeBrowserState({ wrapper: replacement, url: '' });
    view.rerender(renderBrowserTab('https://www.taptap.cn/', patchState));

    expect(sharedWrapper.isConnected).toBe(false);
    expect(replacement.isConnected).toBe(true);
    expect(replacement.parentElement).toBe(parking);
  });

  it('preserves a live background guest URL instead of overwriting it with stale tab state', () => {
    const parking = document.createElement('div');
    parking.id = 'browser-webview-pool';
    document.body.appendChild(parking);
    parking.appendChild(sharedWrapper);
    poolMocks.currentWrapper = sharedWrapper;
    browserState = makeBrowserState({
      wrapper: sharedWrapper,
      url: 'http://127.0.0.1:8721/level-2',
    });

    render(renderBrowserTab('http://127.0.0.1:8721/start', vi.fn(), true));

    expect(browserNavigate).not.toHaveBeenCalled();
  });

  it('handles guest shortcuts when the tab webview inside the pool wrapper has focus', () => {
    const parking = document.createElement('div');
    parking.id = 'browser-webview-pool';
    document.body.appendChild(parking);
    const ownWebview = document.createElement('webview') as HTMLElement;
    ownWebview.tabIndex = 0;
    sharedWrapper.appendChild(ownWebview);
    parking.appendChild(sharedWrapper);
    poolMocks.currentWrapper = sharedWrapper;
    browserState = makeBrowserState({ wrapper: sharedWrapper, canGoBack: true });
    const close = vi.spyOn(sidebarTabs, 'closeTab').mockResolvedValue(undefined);
    try {
      render(renderBrowserTab('https://example.com/'));
      const command = vi.mocked(window.electronAPI.onRsbBrowserCommand).mock.lastCall![0];
      ownWebview.focus();
      expect(document.activeElement).toBe(ownWebview);
      act(() => command({ command: 'go-back' }));
      act(() => command({ command: 'close-tab' }));
      expect(browserState.goBack).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledWith('session-a', 'tab-browser', { recordClosed: true });
    } finally {
      ownWebview.remove();
      close.mockRestore();
    }
  });

  it('only exposes page comments while a WebView generation exists', () => {
    browserState = makeBrowserState({ webview: null });
    const view = render(renderBrowserTab('https://www.taptap.cn/'));

    expect(
      screen.queryByRole('button', { name: 'rightSidebar.browser.comment' }),
    ).toBeNull();

    const webview = {
      send: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as WebviewTag;
    browserState = makeBrowserState({ webview });
    view.rerender(renderBrowserTab('https://www.taptap.cn/'));

    expect(
      screen.getByRole('button', { name: 'rightSidebar.browser.comment' }),
    ).toBeTruthy();
  });

  it('does not patch the old webview URL back over a user-entered navigation while loading', () => {
    browserState = makeBrowserState({
      url: 'https://www.taptap.cn/',
      isLoading: false,
    });
    const patchState = vi.fn();
    const view = render(renderBrowserTab('https://www.taptap.cn/', patchState));

    fireEvent.click(screen.getByRole('button', { name: 'https://www.taptap.cn/' }));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'google' } });
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });

    expect(browserNavigate).toHaveBeenCalledWith('https://www.google.com');
    expect(patchState).toHaveBeenCalledWith({
      url: 'https://www.google.com',
      title: '',
      favicon: null,
      isAudible: false,
    });

    patchState.mockClear();
    browserState = makeBrowserState({
      url: 'https://www.taptap.cn/',
      isLoading: true,
    });
    view.rerender(renderBrowserTab('https://www.google.com', patchState));

    expect(patchState).not.toHaveBeenCalledWith({ url: 'https://www.taptap.cn/' });
  });

  it('does not issue a second webview navigation after a URL-bar submit patches state', () => {
    browserState = makeBrowserState({
      url: 'https://www.taptap.cn/',
      isLoading: false,
    });
    const patchState = vi.fn();
    const view = render(renderBrowserTab('https://www.taptap.cn/', patchState));
    browserNavigate.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'https://www.taptap.cn/' }));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'google' } });
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });

    expect(browserNavigate).toHaveBeenCalledTimes(1);
    expect(browserNavigate).toHaveBeenCalledWith('https://www.google.com');

    view.rerender(renderBrowserTab('https://www.google.com', patchState));

    expect(browserNavigate).toHaveBeenCalledTimes(1);
  });

  it('does not reload when state syncs to an already-current canonical URL', () => {
    browserState = makeBrowserState({
      url: 'https://www.google.com/',
      isLoading: false,
    });
    const patchState = vi.fn();
    const view = render(renderBrowserTab('https://www.google.com', patchState));
    browserNavigate.mockClear();

    view.rerender(renderBrowserTab('https://www.google.com/', patchState));

    expect(browserNavigate).not.toHaveBeenCalled();
  });

  it('keeps a persisted favicon while the new webview has not observed one yet', () => {
    browserState = makeBrowserState({ favicon: null });
    const patchState = vi.fn();

    render(renderBrowserTab(
      'https://www.taptap.cn/',
      patchState,
      true,
      { favicon: 'https://www.taptap.cn/favicon.ico' },
    ));

    expect(patchState).not.toHaveBeenCalledWith({ favicon: null });
  });

  it('clears a persisted favicon after the webview explicitly reports none', () => {
    browserState = makeBrowserState({ favicon: '' });
    const patchState = vi.fn();

    render(renderBrowserTab(
      'https://www.taptap.cn/',
      patchState,
      true,
      { favicon: 'https://www.taptap.cn/favicon.ico' },
    ));

    expect(patchState).toHaveBeenCalledWith({ favicon: null });
  });

  it('clears a persisted favicon when a native popup explicitly reports none', () => {
    registerNativePopupTab('tab-browser', 'session-a', 'surface-oauth');
    nativePopupHook.mockReturnValue({
      ...makeBrowserState({ wrapper: null, webview: null, favicon: '' }),
      closed: false,
    });
    const patchState = vi.fn();

    render(renderBrowserTab(
      'https://www.taptap.cn/',
      patchState,
      true,
      { favicon: 'https://www.taptap.cn/favicon.ico' },
    ));

    expect(patchState).toHaveBeenCalledWith({ favicon: null });
  });

  it('does not persist a non-persistable favicon reported by a native popup', () => {
    registerNativePopupTab('tab-browser', 'session-a', 'surface-oauth');
    nativePopupHook.mockReturnValue({
      ...makeBrowserState({
        wrapper: null,
        webview: null,
        favicon: 'blob:https://oauth.example/favicon',
      }),
      closed: false,
    });
    const patchState = vi.fn();

    render(renderBrowserTab(
      'https://www.taptap.cn/',
      patchState,
      true,
      { favicon: 'https://www.taptap.cn/favicon.ico' },
    ));

    expect(patchState).not.toHaveBeenCalledWith({ favicon: 'blob:https://oauth.example/favicon' });
    expect(patchState).not.toHaveBeenCalledWith({ favicon: null });
  });

  it('persists a small data: favicon reported by a native popup', () => {
    registerNativePopupTab('tab-browser', 'session-a', 'surface-oauth');
    nativePopupHook.mockReturnValue({
      ...makeBrowserState({
        wrapper: null,
        webview: null,
        favicon: 'data:image/png;base64,eA==',
      }),
      closed: false,
    });
    const patchState = vi.fn();

    render(renderBrowserTab(
      'https://www.taptap.cn/',
      patchState,
      true,
      { favicon: 'https://www.taptap.cn/favicon.ico' },
    ));

    expect(patchState).toHaveBeenCalledWith({ favicon: 'data:image/png;base64,eA==' });
  });

  it('does not run browser shortcuts while an editable target has focus', () => {
    const reload = vi.fn();
    const goBack = vi.fn();
    browserState = makeBrowserState({
      url: 'https://www.taptap.cn/',
      canGoBack: true,
      reload,
      goBack,
    });
    render(renderBrowserTab('https://www.taptap.cn/'));

    fireEvent.click(screen.getByRole('button', { name: 'https://www.taptap.cn/' }));
    const input = screen.getByRole('textbox');
    fireEvent.keyDown(input, { key: 'r', ctrlKey: true });
    fireEvent.keyDown(input, { key: 'ArrowLeft', altKey: true });

    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    editable.tabIndex = 0;
    sharedWrapper.append(editable);
    document.body.append(sharedWrapper);
    try {
      editable.focus();
      expect(document.activeElement).toBe(editable);
      fireEvent.keyDown(editable, { key: 'r', code: 'KeyR', ctrlKey: true });
      fireEvent.keyDown(editable, { key: 'ArrowLeft', code: 'ArrowLeft', altKey: true });
    } finally {
      editable.remove();
      sharedWrapper.remove();
    }
    expect(reload).not.toHaveBeenCalled();
    expect(goBack).not.toHaveBeenCalled();
  });

  it('does not patch slash-normalized old URLs back over a user-entered navigation', () => {
    browserState = makeBrowserState({
      url: 'https://www.taptap.cn',
      isLoading: false,
    });
    const patchState = vi.fn();
    const view = render(renderBrowserTab('https://www.taptap.cn', patchState));

    fireEvent.click(screen.getByRole('button', { name: 'https://www.taptap.cn' }));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'google' } });
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });

    expect(browserNavigate).toHaveBeenCalledWith('https://www.google.com');

    patchState.mockClear();
    browserState = makeBrowserState({
      url: 'https://www.taptap.cn/',
      isLoading: false,
    });
    view.rerender(renderBrowserTab('https://www.google.com', patchState));

    expect(patchState).not.toHaveBeenCalledWith({ url: 'https://www.taptap.cn/' });
  });

  it('only suppresses one stale URL report after user-entered navigation', () => {
    browserState = makeBrowserState({
      url: 'https://www.taptap.cn/',
      isLoading: false,
    });
    const patchState = vi.fn();
    const view = render(renderBrowserTab('https://www.taptap.cn/', patchState));

    fireEvent.click(screen.getByRole('button', { name: 'https://www.taptap.cn/' }));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'google' } });
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });

    patchState.mockClear();
    browserState = makeBrowserState({
      url: 'https://www.taptap.cn/',
      isLoading: true,
    });
    view.rerender(renderBrowserTab('https://www.google.com', patchState));
    expect(patchState).not.toHaveBeenCalledWith({ url: 'https://www.taptap.cn/' });

    patchState.mockClear();
    browserState = makeBrowserState({
      url: 'https://accounts.taptap.cn/login',
      isLoading: true,
    });
    view.rerender(renderBrowserTab('https://www.google.com', patchState));
    expect(patchState).toHaveBeenCalledWith({ url: 'https://accounts.taptap.cn/login' });

    patchState.mockClear();
    browserState = makeBrowserState({
      url: 'https://www.taptap.cn/',
      isLoading: false,
    });
    view.rerender(renderBrowserTab('https://accounts.taptap.cn/login', patchState));
    expect(patchState).toHaveBeenCalledWith({ url: 'https://www.taptap.cn/' });
  });

  it('accepts canonical target URLs reported by the webview', () => {
    browserState = makeBrowserState({
      url: 'https://www.taptap.cn',
      isLoading: false,
    });
    const patchState = vi.fn();
    const view = render(renderBrowserTab('https://www.taptap.cn', patchState));

    fireEvent.click(screen.getByRole('button', { name: 'https://www.taptap.cn' }));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'google' } });
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });

    patchState.mockClear();
    browserState = makeBrowserState({
      url: 'https://www.google.com/',
      isLoading: false,
    });
    view.rerender(renderBrowserTab('https://www.google.com', patchState));

    expect(patchState).toHaveBeenCalledWith({ url: 'https://www.google.com/' });
  });

  it.each(['{Enter}', ' ', 'outside focus'])(
    'keeps focus usable when opening a start-page bookmark with %s',
    async (activation) => {
      const user = userEvent.setup();
      const url = seedStartPageBookmark();
      const patchState = vi.fn();
      browserState = makeBrowserState({ url: 'about:blank' });
      const outside = document.createElement('button');
      document.body.append(outside);
      try {
        const view = render(renderBrowserTab('about:blank', patchState));
        const tile = screen.getByRole('button', { name: 'Example' });
        if (activation === 'outside focus') {
          act(() => outside.focus());
          fireEvent.click(tile);
        } else {
          act(() => tile.focus());
          await user.keyboard(activation);
        }
        expect(browserNavigate).toHaveBeenCalledWith(url);

        view.rerender(renderBrowserTab(url, patchState));
        expect(screen.queryByRole('button', { name: 'Example' })).toBeNull();
        if (activation === 'outside focus') {
          expect(document.activeElement).toBe(outside);
        } else {
          const address = screen.getByRole('button', { name: url });
          expect(document.activeElement).toBe(address);
          fireEvent.keyDown(address, { key: 'F5', code: 'F5' });
          expect(browserState.reload).toHaveBeenCalledOnce();
        }
      } finally {
        outside.remove();
      }
    },
  );

  it.each(['open', 'edit'] as const)(
    'does not navigate to an address draft when you %s a start-page bookmark',
    async (action) => {
      const user = userEvent.setup();
      const url = seedStartPageBookmark();
      browserState = makeBrowserState({ url: 'about:blank' });
      const patchState = vi.fn(({ url: nextUrl }: { url: string }) => {
        view.rerender(renderBrowserTab(nextUrl, patchState));
      });
      const view = render(renderBrowserTab('about:blank', patchState));
      await user.click(screen.getByRole('button', { name: 'rightSidebar.browser.newTab' }));
      const address = screen.getByRole('textbox');
      await waitFor(() => expect(document.activeElement).toBe(address));
      await user.clear(address);
      await user.type(address, 'draft.example');
      const tile = screen.getByRole('button', { name: 'Example' });
      if (action === 'open') {
        await user.click(tile);
        expect(browserNavigate.mock.calls).toEqual([[url]]);
        expect(document.activeElement).toBe(screen.getByRole('button', { name: url }));
      } else {
        await act(async () => { fireEvent.contextMenu(tile); });
        const editor = await screen.findByRole('dialog');
        await waitFor(() => expect(editor.contains(document.activeElement)).toBe(true));
        expect(browserNavigate).not.toHaveBeenCalled();
      }
    },
  );

  it('keeps the focused bookmark mounted while reloading a blank tab', () => {
    seedStartPageBookmark();
    const reload = vi.fn();
    browserState = makeBrowserState({ url: 'about:blank', reload });
    const view = render(renderBrowserTab('about:blank'));
    const tile = screen.getByRole('button', { name: 'Example' });
    act(() => tile.focus());

    fireEvent.keyDown(tile, { key: 'F5', code: 'F5' });
    expect(reload).toHaveBeenCalledOnce();
    browserState = { ...browserState, isLoading: true };
    view.rerender(renderBrowserTab('about:blank'));

    expect(screen.getByRole('button', { name: 'Example' })).toBe(tile);
    expect(document.activeElement).toBe(tile);
    expect(screen.getByRole('button', { name: 'rightSidebar.browser.stop' })).toBeTruthy();

    browserState = { ...browserState, isLoading: false };
    view.rerender(renderBrowserTab('about:blank'));
    expect(document.activeElement).toBe(tile);
    fireEvent.keyDown(tile, { key: 'F5', code: 'F5' });
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('does not patch about:blank back over a user-entered navigation before loading flips true', () => {
    browserState = makeBrowserState({
      url: 'about:blank',
      isLoading: false,
    });
    const patchState = vi.fn();
    const view = render(renderBrowserTab('about:blank', patchState));

    expect(screen.getByText('rightSidebar.browser.bookmarks.empty')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.browser.newTab' }));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'baidu.com' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(browserNavigate).toHaveBeenCalledWith('https://baidu.com');
    expect(patchState).toHaveBeenCalledWith({
      url: 'https://baidu.com',
      title: '',
      favicon: null,
      isAudible: false,
    });

    patchState.mockClear();
    browserState = makeBrowserState({
      url: 'about:blank',
      isLoading: false,
    });
    view.rerender(renderBrowserTab('https://baidu.com', patchState));

    expect(patchState).not.toHaveBeenCalledWith({ url: 'about:blank' });
  });

  it('accepts the real webview URL after it leaves the pre-navigation URL', () => {
    browserState = makeBrowserState({
      url: 'about:blank',
      isLoading: false,
    });
    const patchState = vi.fn();
    const view = render(renderBrowserTab('about:blank', patchState));

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.browser.newTab' }));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'google' } });
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });

    patchState.mockClear();
    browserState = makeBrowserState({
      url: 'https://www.google.com/search?q=111',
      isLoading: false,
    });
    view.rerender(renderBrowserTab('https://www.google.com', patchState));

    expect(patchState).toHaveBeenCalledWith({
      url: 'https://www.google.com/search?q=111',
    });
  });

  it('does not let initial about:blank overwrite a popup-created tab target before state navigation runs', () => {
    browserState = makeBrowserState({
      url: '',
      isLoading: false,
    });
    const patchState = vi.fn();

    render(renderBrowserTab('https://accounts.taptap.cn/login', patchState));

    expect(browserNavigate).toHaveBeenCalledWith('https://accounts.taptap.cn/login');
    expect(patchState).not.toHaveBeenCalledWith({ url: 'about:blank' });
  });

  it('never turns lagging persisted redirect state into a new navigation command', () => {
    const login = 'http://127.0.0.1:3360/auth/login';
    const authorize = 'http://127.0.0.1:3370/authorize?state=s';
    const callback = 'http://127.0.0.1:3360/auth/callback?code=c&state=s';
    const patchState = vi.fn();

    browserState = makeBrowserState({ url: login, isLoading: true });
    const view = render(renderBrowserTab(login, patchState));
    browserNavigate.mockClear();

    browserState = makeBrowserState({ url: authorize, isLoading: true });
    view.rerender(renderBrowserTab(login, patchState));
    browserState = makeBrowserState({ url: callback, isLoading: true });
    view.rerender(renderBrowserTab(authorize, patchState));
    browserState = makeBrowserState({ url: authorize, isLoading: true });
    view.rerender(renderBrowserTab(callback, patchState));

    expect(browserNavigate).not.toHaveBeenCalled();
  });

  it('opens a local HTML page through the file opener, preserving URL state', async () => {
    const openExternal = vi.fn().mockResolvedValue({ success: true });
    const openFileInBrowser = vi.fn().mockResolvedValue({ success: true });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        platform: 'win32',
        openExternal,
        openFileInBrowser,
        onRsbBrowserFocusUrlBar: vi.fn(() => vi.fn()),
        onRsbBrowserCommand: vi.fn(() => vi.fn()),
      },
    });
    browserState = makeBrowserState({
      url: 'file:///C:/repo/%E6%B5%8B%E8%AF%95%20page.html?mode=review#section',
    });
    render(
      renderBrowserTab(
        'file:///C:/repo/%E6%B5%8B%E8%AF%95%20page.html?mode=review#section',
      ),
    );

    fireEvent.click(
      screen.getByRole('button', { name: 'rightSidebar.browser.openInSystemBrowser' }),
    );
    await Promise.resolve();

    expect(openFileInBrowser).toHaveBeenCalledWith(
      'file:///C:/repo/%E6%B5%8B%E8%AF%95%20page.html?mode=review#section',
    );
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('shows the file opener error when opening a local HTML page fails', async () => {
    const openFileInBrowser = vi.fn().mockRejectedValue(
      new Error('[BROWSER_FILE_NOT_FOUND] 文件不存在'),
    );
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        platform: 'win32',
        openExternal: vi.fn().mockResolvedValue({ success: true }),
        openFileInBrowser,
        onRsbBrowserFocusUrlBar: vi.fn(() => vi.fn()),
        onRsbBrowserCommand: vi.fn(() => vi.fn()),
      },
    });
    browserState = makeBrowserState({ url: 'file:///tmp/missing.html' });
    render(renderBrowserTab('file:///tmp/missing.html'));

    fireEvent.click(
      screen.getByRole('button', { name: 'rightSidebar.browser.openInSystemBrowser' }),
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(toastMocks.error).toHaveBeenCalledWith(
      'chat.markdownRenderer.BROWSER_FILE_NOT_FOUND',
    );
  });

  it('keeps HTTP pages on the external URL opener', async () => {
    const openExternal = vi.fn().mockResolvedValue({ success: true });
    const openFileInBrowser = vi.fn().mockResolvedValue({ success: true });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        platform: 'win32',
        openExternal,
        openFileInBrowser,
        onRsbBrowserFocusUrlBar: vi.fn(() => vi.fn()),
        onRsbBrowserCommand: vi.fn(() => vi.fn()),
      },
    });
    browserState = makeBrowserState({ url: 'https://example.com/path?q=1' });
    render(renderBrowserTab('https://example.com/path?q=1'));

    fireEvent.click(
      screen.getByRole('button', { name: 'rightSidebar.browser.openInSystemBrowser' }),
    );
    await Promise.resolve();

    expect(openExternal).toHaveBeenCalledWith('https://example.com/path?q=1');
    expect(openFileInBrowser).not.toHaveBeenCalled();
  });

  it('disables system-browser opening for remote local-file URLs', () => {
    browserState = makeBrowserState({ url: 'file:///remote/repo/index.html' });
    const ctx: TabKindHostContext = {
      tabId: 'tab-browser',
      sessionId: 'session-a',
      workdir: 'C:/repo',
      remoteHostId: 'ssh-host',
      patchState: vi.fn(),
      onVisibilityChange: vi.fn(),
      setCloseInterceptor: vi.fn(() => () => undefined),
    };
    render(
      createElement(BrowserTabBody, {
        active: true,
        ctx,
        state: {
          url: 'file:///remote/repo/index.html',
          title: '',
          favicon: null,
          isAudible: false,
        },
      }),
    );

    expect(
      (screen.getByRole('button', {
        name: 'rightSidebar.browser.openInSystemBrowser',
      }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole('button', { name: 'rightSidebar.browser.copyLink' }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it('disables system-browser opening for device-link local-file URLs', async () => {
    browserState = makeBrowserState({ url: 'file:///remote/repo/index.html' });
    render(renderBrowserTab('file:///remote/repo/index.html', vi.fn(), true, {}, 'device-1'));

    expect(
      (screen.getByRole('button', {
        name: 'rightSidebar.browser.openInSystemBrowser',
      }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('disables system-browser opening until device-link ownership is resolved', () => {
    browserState = makeBrowserState({ url: 'file:///remote/repo/index.html' });
    render(renderBrowserTab('file:///remote/repo/index.html', vi.fn(), true, {}, undefined));

    expect(
      (screen.getByRole('button', {
        name: 'rightSidebar.browser.openInSystemBrowser',
      }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it.each([
    ['remote device-link', 'device-1' as string | undefined],
    ['unresolved device-link', undefined],
  ])('disables local HTML auto reload for %s sessions', (_label, deviceLinkDeviceId) => {
    browserState = makeBrowserState({ url: 'file:///remote/repo/index.html' });
    render(renderBrowserTab('file:///remote/repo/index.html', vi.fn(), true, {}, deviceLinkDeviceId));

    expect(vi.mocked(useLocalHtmlAutoReload).mock.lastCall?.[0].enabled).toBe(false);
  });
});

describe('BrowserTabBody hidden audio', () => {
  type FakeWebview = WebviewTag & { muted: boolean; attached: boolean };
  let emitWindowHidden: (hidden: boolean) => void;

  function makeFakeWebview(initial: Partial<{ muted: boolean; attached: boolean }> = {}) {
    const target = new EventTarget() as unknown as FakeWebview;
    target.muted = initial.muted ?? false;
    target.attached = initial.attached ?? true;
    target.isAudioMuted = () => {
      if (!target.attached) throw new Error('The WebView must be attached to the DOM');
      return target.muted;
    };
    target.setAudioMuted = (muted: boolean) => {
      if (!target.attached) throw new Error('The WebView must be attached to the DOM');
      target.muted = muted;
    };
    return target;
  }

  beforeEach(() => {
    emitWindowHidden = () => undefined;
    nativePopupHook.mockReturnValue({
      ...makeBrowserState({ wrapper: null, webview: null, url: 'about:blank' }),
      closed: false,
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        platform: 'darwin',
        onRsbBrowserFocusUrlBar: vi.fn(() => vi.fn()),
        onRsbBrowserCommand: vi.fn(() => vi.fn()),
        onWindowHiddenChange: vi.fn((cb: (hidden: boolean) => void) => {
          emitWindowHidden = cb;
          return vi.fn();
        }),
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    browserState = makeBrowserState();
  });

  it('mutes a page when its tab is no longer shown and restores it without reloading', () => {
    const webview = makeFakeWebview();
    browserState = makeBrowserState({ webview });
    const view = render(renderBrowserTab('https://www.taptap.cn/'));
    expect(webview.muted).toBe(false);

    view.rerender(renderBrowserTab('https://www.taptap.cn/', vi.fn(), false));
    expect(webview.muted).toBe(true);

    view.rerender(renderBrowserTab('https://www.taptap.cn/'));
    expect(webview.muted).toBe(false);
    expect(browserState.reload).not.toHaveBeenCalled();
    expect(browserNavigate).not.toHaveBeenCalled();
  });

  it('keeps a parked page muted across a settings round trip until it is visible again', () => {
    const webview = makeFakeWebview();
    browserState = makeBrowserState({ webview });
    const visible = () => renderBrowserTab(browserState.url);
    const hidden = () => renderBrowserTab(browserState.url, vi.fn(), false);
    const view = render(visible());
    view.rerender(hidden());
    expect(webview.muted).toBe(true);
    view.unmount();
    expect(webview.muted).toBe(true);

    const restored = render(hidden());
    expect(webview.muted).toBe(true);
    restored.rerender(visible());
    expect(webview.muted).toBe(false);
    expect(browserState.reload).not.toHaveBeenCalled();
    expect(browserNavigate).not.toHaveBeenCalled();
  });

  it.each([false, true])('restores the original mute state (%s) after the visible host unmounts', (muted) => {
    const webview = makeFakeWebview({ muted });
    browserState = makeBrowserState({ webview });
    render(renderBrowserTab(browserState.url)).unmount();
    expect(webview.muted).toBe(true);
    render(renderBrowserTab(browserState.url));
    expect(webview.muted).toBe(muted);
  });

  it('keeps a late-attaching guest muted after its hidden host unmounts', () => {
    const webview = makeFakeWebview({ attached: false });
    browserState = makeBrowserState({ webview });
    render(renderBrowserTab(browserState.url, vi.fn(), false)).unmount();
    webview.attached = true;
    webview.dispatchEvent(new Event('dom-ready'));
    expect(webview.muted).toBe(true);
    render(renderBrowserTab(browserState.url));
    expect(webview.muted).toBe(false);
  });

  it('leaves the page audible when a replacement host is already visible', () => {
    const webview = makeFakeWebview();
    browserState = makeBrowserState({ webview });
    const first = render(renderBrowserTab(browserState.url));
    const second = render(renderBrowserTab(browserState.url));
    first.unmount();
    expect(webview.muted).toBe(false);
    second.unmount();
    expect(webview.muted).toBe(true);
  });

  it('mutes the visible page while the window is minimized', () => {
    const webview = makeFakeWebview();
    browserState = makeBrowserState({ webview });
    render(renderBrowserTab('https://www.taptap.cn/'));

    act(() => emitWindowHidden(true));
    expect(webview.muted).toBe(true);

    act(() => emitWindowHidden(false));
    expect(webview.muted).toBe(false);
  });

  it('keeps a page that was already muted muted after it is shown again', () => {
    const webview = makeFakeWebview({ muted: true });
    browserState = makeBrowserState({ webview });
    const view = render(renderBrowserTab('https://www.taptap.cn/', vi.fn(), false));
    expect(webview.muted).toBe(true);

    view.rerender(renderBrowserTab('https://www.taptap.cn/'));
    expect(webview.muted).toBe(true);
  });

  it('mutes a hidden page once its guest finishes attaching', () => {
    const webview = makeFakeWebview({ attached: false });
    browserState = makeBrowserState({ webview });
    render(renderBrowserTab('https://www.taptap.cn/', vi.fn(), false));
    expect(webview.muted).toBe(false);

    webview.attached = true;
    act(() => {
      webview.dispatchEvent(new Event('dom-ready'));
    });
    expect(webview.muted).toBe(true);
  });

  it('mutes a parked guest that attaches after unmount and retries restoring on readiness', () => {
    const webview = makeFakeWebview({ attached: false });
    browserState = makeBrowserState({ webview });
    render(renderBrowserTab(browserState.url)).unmount();

    webview.attached = true;
    webview.dispatchEvent(new Event('dom-ready'));
    expect(webview.muted).toBe(true);

    webview.attached = false;
    render(renderBrowserTab(browserState.url));
    expect(webview.muted).toBe(true);
    webview.attached = true;
    webview.dispatchEvent(new Event('dom-ready'));
    expect(webview.muted).toBe(false);
  });

  it('only mutes when the last visible host leaves and respects a minimized remount', () => {
    const webview = makeFakeWebview();
    browserState = makeBrowserState({ webview });
    const previous = render(renderBrowserTab(browserState.url));
    const current = render(renderBrowserTab(browserState.url));
    previous.unmount();
    expect(webview.muted).toBe(false);
    current.unmount();
    expect(webview.muted).toBe(true);

    vi.stubGlobal('__cindyWindowHidden', true);
    try {
      render(renderBrowserTab(browserState.url));
      expect(webview.muted).toBe(true);
      act(() => emitWindowHidden(false));
      expect(webview.muted).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('BrowserTabBody queued plugin preview navigation', () => {
  beforeEach(() => {
    clearAllBrowserTabNavigations();
    nativePopupHook.mockReturnValue({
      ...makeBrowserState({ wrapper: null, webview: null, url: 'about:blank' }),
      closed: false,
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        platform: 'darwin',
        onRsbBrowserFocusUrlBar: vi.fn(() => vi.fn()),
        onRsbBrowserCommand: vi.fn(() => vi.fn()),
        onWindowHiddenChange: vi.fn(() => vi.fn()),
      },
    });
  });

  afterEach(() => {
    clearAllBrowserTabNavigations();
    cleanup();
    vi.clearAllMocks();
    browserState = makeBrowserState();
  });

  it('stabilizes live audio after the tab state is hydrated again', () => {
    const url = 'https://example.com/audio';
    const plugin = getTabKind('web-browser');
    const patchState = vi.fn();
    const hydrate = (isAudible: boolean) =>
      hydrateTabState(plugin, { url, title: '', favicon: null, isAudible }) as { isAudible: boolean };
    browserState = makeBrowserState({ url, isAudible: true });
    const view = render(renderBrowserTab(url, patchState, true, hydrate(false)));
    expect(patchState).toHaveBeenCalledExactlyOnceWith({ isAudible: true });

    view.rerender(renderBrowserTab(url, patchState, true, hydrate(true)));
    view.rerender(renderBrowserTab(url, patchState, true, hydrate(true)));
    expect(patchState).toHaveBeenCalledTimes(1);

    browserState = makeBrowserState({ url, isAudible: false });
    view.rerender(renderBrowserTab(url, patchState, true, hydrate(true)));
    view.rerender(renderBrowserTab(url, patchState, true, hydrate(false)));
    expect(patchState).toHaveBeenCalledTimes(2);
    expect(patchState).toHaveBeenLastCalledWith({ isAudible: false });
  });

  it('navigates an already-mounted visible tab in place and reloads when URL matches', () => {
    const patchState = vi.fn();
    browserState = makeBrowserState({ url: 'http://localhost:8792/_studio/?view=single' });
    render(renderBrowserTab('http://localhost:8792/_studio/?view=single', patchState, true));
    browserNavigate.mockClear();
    vi.mocked(browserState.reload).mockClear();

    act(() => {
      queueBrowserTabNavigation('tab-browser', 'http://localhost:8794/_studio/?view=wall', { reloadIfSame: true });
    });
    expect(browserNavigate).toHaveBeenCalledExactlyOnceWith('http://localhost:8794/_studio/?view=wall');

    browserState.url = 'http://localhost:8794/_studio/?view=wall';
    act(() => {
      queueBrowserTabNavigation('tab-browser', 'http://localhost:8794/_studio/?view=wall', { reloadIfSame: true });
    });
    expect(browserState.reload).toHaveBeenCalledOnce();
  });

  it('loads the rolled-back address on first reveal when a deferred preview write fails', () => {
    const previous = 'http://localhost:8792/single';
    const next = 'http://localhost:8792/wall';
    const pending = queueBrowserTabNavigation('tab-browser', next, { deferred: true });
    browserState = makeBrowserState({ wrapper: null, url: '' });
    const patchState = vi.fn();
    const view = render(renderBrowserTab(next, patchState, false));
    browserState.wrapper = document.createElement('div');
    view.rerender(renderBrowserTab(next, patchState, true));
    expect(browserNavigate).not.toHaveBeenCalled();

    view.rerender(renderBrowserTab(previous, patchState, true));
    act(() => settleBrowserTabNavigation('tab-browser', pending, false));

    expect(browserNavigate).toHaveBeenCalledExactlyOnceWith(previous);
  });

  it('loads the restored preview on a mounted tab without saving the stale guest address or metadata', () => {
    const displayed = 'http://localhost:8792/single';
    const previous = 'http://localhost:8792/wall';
    const next = 'http://localhost:8792/failed';
    browserState = makeBrowserState({ url: displayed, title: 'Old preview', isAudible: true });
    const patchState = vi.fn();
    const view = render(renderBrowserTab(displayed, patchState, false));
    patchState.mockClear();

    queueBrowserTabNavigation('tab-browser', previous);
    const pending = queueBrowserTabNavigation('tab-browser', next, { deferred: true });
    view.rerender(renderBrowserTab(next, patchState, false));
    view.rerender(renderBrowserTab(previous, patchState, false));
    act(() => settleBrowserTabNavigation('tab-browser', pending, false, previous));
    expect(patchState).not.toHaveBeenCalled();
    expect(browserNavigate).not.toHaveBeenCalled();

    view.rerender(renderBrowserTab(previous, patchState, true));
    expect(browserNavigate).toHaveBeenCalledExactlyOnceWith(previous);
    expect(patchState).not.toHaveBeenCalled();
  });

  it('keeps a manual address navigation when the older preview write finishes', async () => {
    const previous = 'http://localhost:8792/single';
    const preview = 'http://localhost:8792/wall';
    const manual = 'http://localhost:8792/manual';
    browserState = makeBrowserState({ url: previous });
    const patchState = vi.fn();
    const view = render(renderBrowserTab(previous, patchState, true));
    const pending = queueBrowserTabNavigation('tab-browser', preview, { deferred: true });
    view.rerender(renderBrowserTab(preview, patchState, true));

    fireEvent.click(screen.getByRole('button', { name: preview }));
    const address = screen.getByRole('textbox');
    fireEvent.change(address, { target: { value: manual } });
    fireEvent.keyDown(address, { key: 'Enter' });
    act(() => settleBrowserTabNavigation('tab-browser', pending, true));

    expect(browserNavigate).toHaveBeenCalledExactlyOnceWith(manual);
    expect(patchState).toHaveBeenLastCalledWith(expect.objectContaining({ url: manual }));
  });

  it.each(['stop', 'goBack', 'goForward'] as const)(
    'restores the committed address when %s cancels a deferred preview',
    (command) => {
      const committed = 'http://localhost:8792/single';
      const deferred = 'http://localhost:8792/wall';
      browserState = makeBrowserState({
        url: committed, isLoading: true, canGoBack: true, canGoForward: true,
      });
      const patchState = vi.fn();
      const view = render(renderBrowserTab(committed, patchState));
      const pending = queueBrowserTabNavigation('tab-browser', deferred, { deferred: true });
      view.rerender(renderBrowserTab(deferred, patchState));
      expect(patchState).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: `rightSidebar.browser.${command}` }));
      expect(browserState[command]).toHaveBeenCalledOnce();
      expect(patchState).toHaveBeenCalledExactlyOnceWith({ url: committed });

      view.rerender(renderBrowserTab(committed, patchState));
      act(() => settleBrowserTabNavigation('tab-browser', pending, true));
      expect(browserNavigate).not.toHaveBeenCalled();
    },
  );

  it('defers queued navigation while hidden without letting stale browser.url clobber state.url', () => {
    const patchState = vi.fn();
    browserState = makeBrowserState({ url: 'http://localhost:8792/_studio/?view=single' });
    const view = render(renderBrowserTab('http://localhost:8792/_studio/?view=single', patchState, false));
    browserNavigate.mockClear();
    patchState.mockClear();

    act(() => {
      queueBrowserTabNavigation('tab-browser', 'http://localhost:8794/_studio/?view=wall', { reloadIfSame: true });
    });
    view.rerender(renderBrowserTab('http://localhost:8794/_studio/?view=wall', patchState, false));
    expect(browserNavigate).not.toHaveBeenCalled();
    expect(patchState).not.toHaveBeenCalledWith({ url: 'http://localhost:8792/_studio/?view=single' });

    view.rerender(renderBrowserTab('http://localhost:8794/_studio/?view=wall', patchState, true));
    expect(browserNavigate).toHaveBeenCalledExactlyOnceWith('http://localhost:8794/_studio/?view=wall');
  });
});

describe('BrowserTabBody automation visual feedback', () => {
  beforeEach(() => {
    resetBrowserAutomationFeedback();
    nativePopupHook.mockReturnValue({
      ...makeBrowserState({ wrapper: null, webview: null, url: 'about:blank' }),
      closed: false,
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        platform: 'darwin',
        onRsbBrowserFocusUrlBar: vi.fn(() => vi.fn()),
        onRsbBrowserCommand: vi.fn(() => vi.fn()),
        onWindowHiddenChange: vi.fn(() => vi.fn()),
      },
    });
  });

  afterEach(() => {
    cleanup();
    resetBrowserAutomationFeedback();
    vi.clearAllMocks();
    browserState = makeBrowserState();
  });

  it('shows inner glow and enlarged cursor inside the browser slot while controlled, and hides on clear, bookmarks, crash, or inactive tab', () => {
    browserState = makeBrowserState({ url: 'https://demo.example/app' });
    const view = render(renderBrowserTab('https://demo.example/app', vi.fn(), true));

    const slot = view.container.querySelector('[data-browser-tab-slot="tab-browser"]');
    expect(slot?.getAttribute('data-agent-controlling')).toBeNull();
    expect(screen.queryByTestId('browser-agent-control-glow')).toBeNull();

    act(() => {
      applyBrowserAutomationFeedback({
        kind: 'control-state',
        tabId: 'tab-browser',
        active: true,
      });
      applyBrowserAutomationFeedback({
        kind: 'cursor',
        tabId: 'tab-browser',
        cursor: { x: 210, y: 150, action: 'click', pressed: true, seq: 1 },
      });
    });

    expect(slot?.getAttribute('data-agent-controlling')).toBe('true');
    expect(screen.getByTestId('browser-agent-control-glow')).toBeTruthy();
    expect(screen.getByTestId('browser-agent-cursor').getAttribute('data-cursor-x')).toBe('210');

    view.rerender(renderBrowserTab('https://demo.example/app', vi.fn(), false));
    expect(screen.queryByTestId('browser-agent-control-glow')).toBeNull();
    expect(screen.queryByTestId('browser-agent-cursor')).toBeNull();

    browserState = makeBrowserState({
      url: 'https://demo.example/app',
      crash: { reason: 'crashed' },
    });
    view.rerender(renderBrowserTab('https://demo.example/app', vi.fn(), true));
    expect(screen.queryByTestId('browser-agent-control-glow')).toBeNull();

    browserState = makeBrowserState({ url: 'about:blank' });
    view.rerender(renderBrowserTab('about:blank', vi.fn(), true));
    expect(screen.queryByTestId('browser-agent-control-glow')).toBeNull();

    browserState = makeBrowserState({ url: 'https://demo.example/app' });
    view.rerender(renderBrowserTab('https://demo.example/app', vi.fn(), true));
    expect(screen.getByTestId('browser-agent-control-glow')).toBeTruthy();

    act(() => {
      applyBrowserAutomationFeedback({
        kind: 'control-state',
        tabId: 'tab-browser',
        active: false,
      });
    });
    expect(slot?.getAttribute('data-agent-controlling')).toBeNull();
    expect(screen.queryByTestId('browser-agent-control-glow')).toBeNull();
    expect(screen.queryByTestId('browser-agent-cursor')).toBeNull();
  });
});
