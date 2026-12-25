// @vitest-environment jsdom

import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Globe } from 'lucide-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: () => undefined,
  useRemoteProjectSessions: () => [],
  subscribeRemoteSessionRemoval: () => () => {},
}));

vi.mock('../lib/openSideChatTab', () => ({
  canOpenSideChat: () => false,
  openSideChatTab: vi.fn(async () => true),
}));

vi.mock('@/lib/toast', () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock('@/cindy-brain/ghostPanelTheme', () => ({
  buildGhostMainViewThemeCss: () => '',
  createGhostThemeInjector: () => ({
    inject: vi.fn(),
    onDomReady: vi.fn(),
    dispose: vi.fn(),
  }),
  observeHostTheme: () => vi.fn(),
}));

const installedGhostsMock = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => installedGhostsMock.list,
  readInstalledGhostsSnapshot: () => installedGhostsMock.list,
}));

vi.mock('electron', () => ({
  ipcRenderer: {
    on: vi.fn(),
    sendToHost: vi.fn(),
  },
}));

import { RightSidebarShell } from '../RightSidebarShell';
import { addGlobalPluginTab, __resetGlobalTabsForTest } from '../globalTabs';
import { registerTabKind, unregisterTabKind } from '../registry';
import { _resetStore, getBucket } from '../store';
import { _resetRsbBrowserBridgeForTests } from '../lib/rsbBrowserBridge';
import { _resetPopupRouterForTests } from '../lib/popupRouter';
import { __resetTabGroupsForTest } from '../tabGroups';

const tabsIpc = {
  list: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
    tabs: [{ id: `tab-${sessionId}`, kind: 'terminal', state: null }],
    activeTabId: `tab-${sessionId}`,
  })),
  upsert: vi.fn(async () => ({ ok: true })),
  close: vi.fn(async () => ({ ok: true })),
  setActive: vi.fn(async () => ({ ok: true })),
  reorder: vi.fn(async () => ({ ok: true })),
};

const resolvePanelMedia = vi.fn(async () => ({ url: 'file:///image.png', kind: 'image' }));

function installElectronApi(): void {
  Object.assign(window as unknown as { electronAPI: unknown }, {
    electronAPI: {
      platform: 'darwin',
      localDb: {
        rightSidebarTabs: tabsIpc,
        sessionsPush: { onPatched: () => () => {} },
      },
      onRsbBrowserCommand: () => () => {},
      onRsbBrowserPopup: () => () => {},
      getFullscreenState: async () => false,
      onFullscreenChange: () => () => {},
      appShortcuts: {
        getState: () => ({ platform: 'darwin', overrides: {} }),
        onChanged: () => () => {},
      },
      ghosts: { resolvePanelMedia },
    },
  });
}

const manifestBase = {
  schemaVersion: 2,
  id: 'alpha',
  name: 'Alpha',
  version: '1.0.0',
  kind: 'chip',
  entry: 'main.js',
  slots: ['main-view'],
  minCindyVersion: '1.2.3',
} as const;

function shell(sessionId: string) {
  return createElement(RightSidebarShell, {
    sessionId,
    workdir: '/tmp/repo',
    remoteHostId: null,
    deviceLinkDeviceId: null,
    isMac: true,
    unifiedTopbar: true,
    subagentsAvailable: false,
  });
}

describe('RightSidebarShell plugin-view background media menu', () => {
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: vi.fn(),
    });
    _resetStore();
    _resetRsbBrowserBridgeForTests();
    _resetPopupRouterForTests();
    __resetGlobalTabsForTest();
    __resetTabGroupsForTest();
    tabsIpc.list.mockClear();
    resolvePanelMedia.mockClear();
    installElectronApi();
    unregisterTabKind('terminal');
    registerTabKind({
      kind: 'terminal',
      menu: { kind: 'terminal', labelKey: 'terminal', icon: Globe, order: 2, enabled: true },
      TabPillTitle: () => createElement('span', null, 'terminal-pill'),
      TabBody: () => createElement('div', { 'data-testid': 'terminal-body' }),
      defaultState: () => ({}),
    });
  });

  afterEach(() => {
    cleanup();
    _resetStore();
    _resetRsbBrowserBridgeForTests();
    _resetPopupRouterForTests();
    __resetGlobalTabsForTest();
    __resetTabGroupsForTest();
    window.localStorage.clear();
    installedGhostsMock.list = [];
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it.each([
    ['main view', { ...manifestBase, mainView: { html: 'main.html' } }],
    ['docked panel', { ...manifestBase, panel: { html: 'panel.html', position: 'right' } }],
  ])('closes an open media menu when a %s plugin page goes into the background', async (_name, manifest) => {
    installedGhostsMock.list = [{ manifest, enabled: true, dir: '/plugins/alpha' }];
    addGlobalPluginTab('alpha');
    render(shell('task-a'));
    await waitFor(() => expect(getBucket('task-a').hydrated).toBe(true));
    fireEvent.click(screen.getByText('Alpha'));
    const webview = await waitFor(() => {
      const element = document.querySelector('webview');
      expect(element).toBeTruthy();
      return element as HTMLElement;
    }, { timeout: 15_000 });
    await act(async () => {
      const event = new Event('context-menu');
      Object.defineProperty(event, 'params', {
        value: {
          mediaType: 'image',
          srcURL: 'cindy-ghost://alpha/media/' + 'a'.repeat(64) + '.png',
          x: 10,
          y: 20,
        },
      });
      fireEvent(webview, event);
    });
    expect(await screen.findByRole('menu')).toBeTruthy();

    fireEvent.click(screen.getByText('terminal-pill'));
    await waitFor(() => expect(webview.closest('[aria-hidden=true]')).toBeTruthy());
    expect(webview.closest('[aria-hidden=true]')?.hasAttribute('inert')).toBe(true);
    expect(webview.isConnected).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();
  }, 20_000);
});
