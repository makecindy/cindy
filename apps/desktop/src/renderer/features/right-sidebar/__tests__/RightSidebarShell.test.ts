// @vitest-environment jsdom

import { createElement, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AppShortcutOverrides } from '../../../../shared/appShortcuts';
import {
  BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL,
  BROWSER_COMMENT_EXIT_MODE_CHANNEL,
} from '../../../../shared/browserComment';
import { Globe, type LucideIcon } from 'lucide-react';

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

vi.mock('../plugins', () => ({}));
vi.mock('../plugins/file-browser/FileBrowserBody', () => ({ FileBrowserBody: () => null }));

const installedGhostsMock = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => installedGhostsMock.list,
  readInstalledGhostsSnapshot: () => installedGhostsMock.list,
}));

const commentIpc = vi.hoisted(() => ({
  listeners: new Map<string, (event: unknown, payload: unknown) => void>(),
  sendToHost: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcRenderer: {
    on: (channel: string, listener: (event: unknown, payload: unknown) => void) =>
      commentIpc.listeners.set(channel, listener),
    sendToHost: (channel: string, payload: unknown) => commentIpc.sendToHost(channel, payload),
  },
}));

const eagerSpawnAndReport = vi.fn(async (_s: string, _t: string, _u: string) => undefined);
vi.mock('../lib/rsbBrowserBridge', async () => {
  const actual =
    await vi.importActual<typeof import('../lib/rsbBrowserBridge')>('../lib/rsbBrowserBridge');
  return {
    ...actual,
    eagerSpawnAndReport: (s: string, t: string, u: string) => eagerSpawnAndReport(s, t, u),
  };
});

import { openSubagentsTab } from '../lib/openSubagentsTab';
import { startSubagentTabDiscovery } from '../../cc-agent/subagentTabDiscovery';
import { RightSidebarShell } from '../RightSidebarShell';
import { sharedTaskHostPeer } from '@cindy/device-link';
import '../plugins/plugin-task';
import { BrowserTabBody } from '../plugins/web-browser/BrowserTabBody';
import { InlineHtmlPreview } from '../plugins/file-browser/InlineHtmlPreview';
import type { WebBrowserState } from '../plugins/web-browser';
import type { TabKindBodyProps } from '../types';
import { browserWebviewPool } from '../lib/browserWebviewPool';
import { registerTabKind, unregisterTabKind } from '../registry';
import { _resetRsbBrowserBridgeForTests } from '../lib/rsbBrowserBridge';
import { _resetPopupRouterForTests } from '../lib/popupRouter';
import { _resetNativePopupTabsForTests } from '../lib/nativePopupTabs';
import {
  _resetSidebarCommandsForTests,
  onRequestRightSidebarVisibility,
  type SidebarVisibilityRequest,
  type SidebarVisibilityRequestOptions,
} from '../lib/sidebarCommands';
import { _resetStore, addTab, closeTab, getBucket, setActiveTab } from '../store';
import { closeSidebarTabShortcut } from '../closeSidebarTabShortcut';
import {
  __resetSidebarTabWindowsStateForTest,
  __setSidebarTabWindowsStateForTest,
} from '@/lib/sidebarTabWindowState';
import {
  __resetGlobalTabsForTest,
  addGlobalPluginTab,
  getActiveGlobalTabId,
  getGlobalTabs,
  setActiveGlobalTabId,
  requestRevealSessionTab,
} from '../globalTabs';
import { __resetTabGroupsForTest, getGroupActiveTabId, getTabGroup, setTabGroup } from '../tabGroups';
import { toast } from '@/lib/toast';
import { writePanelCollapsed } from '@/layout/collapsePrefs';
import { CHROME_ACTIONS_GEOMETRY } from '@/components/layout/chromeActionsGeometry';

interface RightSidebarTabsIpcStub {
  list: ReturnType<typeof vi.fn>;
  upsert: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  setActive: ReturnType<typeof vi.fn>;
  reorder: ReturnType<typeof vi.fn>;
}

type RsbBrowserCommand =
  | 'go-back'
  | 'go-forward'
  | 'reload'
  | 'close-tab'
  | 'right-tab-prev'
  | 'right-tab-next'
  | 'reopen-closed-tab';

let rsbBrowserCommandListeners: Array<(payload: { command: RsbBrowserCommand }) => void> = [];

interface RsbBrowserPopupPayloadStub {
  url: string;
  disposition: string;
  openerTabId?: string;
  openerSessionId?: string;
  nativePopupSurfaceId?: string;
}

let rsbBrowserPopupListeners: Array<(payload: RsbBrowserPopupPayloadStub) => void> = [];
let rsbNativePopupEventListeners: Array<(payload: { surfaceId: string; type: 'closed' }) => void> =
  [];
const rsbNativePopupClaim = vi.fn(async () => ({
  alive: true as const,
  snapshot: {
    url: 'about:blank',
    title: '',
    favicon: null,
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    isAudible: false,
    crash: null,
  },
}));
const rsbNativePopupClose = vi.fn(async () => ({ ok: true as const }));

function makeRightSidebarTabsIpc(): RightSidebarTabsIpcStub {
  return {
    list: vi.fn(async () => ({ tabs: [], activeTabId: null })),
    upsert: vi.fn(async () => ({ ok: true })),
    close: vi.fn(async () => ({ ok: true })),
    setActive: vi.fn(async () => ({ ok: true })),
    reorder: vi.fn(async () => ({ ok: true })),
  };
}

function installElectronApi(tabsIpc: RightSidebarTabsIpcStub, fullscreen = false): void {
  (
    window as unknown as {
      electronAPI: {
        localDb: { rightSidebarTabs: RightSidebarTabsIpcStub };
        rsbBrowserBridge: {
          setActiveSession: ReturnType<typeof vi.fn>;
          release: ReturnType<typeof vi.fn>;
          snapshot: ReturnType<typeof vi.fn>;
          onPin: ReturnType<typeof vi.fn>;
          onUnpin: ReturnType<typeof vi.fn>;
          onTabOpRequest: ReturnType<typeof vi.fn>;
          tabOpResult: ReturnType<typeof vi.fn>;
          setForeground: ReturnType<typeof vi.fn>;
          forceKill: ReturnType<typeof vi.fn>;
          onResourceEvent: ReturnType<typeof vi.fn>;
        };
        rsbNativePopup: {
          claim: typeof rsbNativePopupClaim;
          close: typeof rsbNativePopupClose;
          setBounds: ReturnType<typeof vi.fn>;
          command: ReturnType<typeof vi.fn>;
          onEvent: ReturnType<typeof vi.fn>;
        };
        gitReview: { summary: ReturnType<typeof vi.fn> };
        onRsbBrowserPopup: ReturnType<typeof vi.fn>;
        onRsbBrowserCommand: (
          callback: (payload: { command: RsbBrowserCommand }) => void,
        ) => () => void;
        getFullscreenState: () => Promise<boolean>;
        onFullscreenChange: (callback: (fullscreen: boolean) => void) => () => void;
        appShortcuts: {
          getState: () => { platform: string; overrides: AppShortcutOverrides };
          onChanged: ReturnType<typeof vi.fn>;
        };
        platform: string;
      };
    }
  ).electronAPI = {
    localDb: { rightSidebarTabs: tabsIpc },
    rsbBrowserBridge: {
      setActiveSession: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
      snapshot: vi.fn(async () => ({ ok: true, dropped: [], kept: 0, pinnedTabIds: [] })),
      onPin: vi.fn(() => () => undefined),
      onUnpin: vi.fn(() => () => undefined),
      onTabOpRequest: vi.fn(() => () => undefined),
      tabOpResult: vi.fn(async () => undefined),
      setForeground: vi.fn(async () => undefined),
      forceKill: vi.fn(async () => undefined),
      onResourceEvent: vi.fn(() => () => undefined),
    },
    rsbNativePopup: {
      claim: rsbNativePopupClaim,
      close: rsbNativePopupClose,
      setBounds: vi.fn(async () => ({ ok: true })),
      command: vi.fn(async () => ({ ok: true })),
      onEvent: vi.fn((callback: (payload: { surfaceId: string; type: 'closed' }) => void) => {
        rsbNativePopupEventListeners.push(callback);
        return () => {
          rsbNativePopupEventListeners = rsbNativePopupEventListeners.filter(
            (cb) => cb !== callback,
          );
        };
      }),
    },
    gitReview: {
      summary: vi.fn(async () => ({
        scope: {
          sessionId: 's1',
          workdir: '/tmp/repo',
          worktreePath: '/tmp/repo',
          workingDir: '/tmp/repo',
          repoRoot: '/tmp/repo',
          branch: 'main',
          headOid: null,
          isDetached: false,
          isUnborn: false,
          source: 'worktree',
          aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: true },
          disabledReason: null,
          disabledMessage: null,
          resolutionChain: [],
        },
        dirty: true,
        stagedFiles: 0,
        unstagedFiles: 1,
        untrackedFiles: 0,
        unmergedFiles: 0,
        writeDisabledReasons: [],
      })),
    },
    onRsbBrowserPopup: vi.fn((callback: (payload: RsbBrowserPopupPayloadStub) => void) => {
      rsbBrowserPopupListeners.push(callback);
      return () => {
        rsbBrowserPopupListeners = rsbBrowserPopupListeners.filter((cb) => cb !== callback);
      };
    }),
    onRsbBrowserCommand: (callback) => {
      rsbBrowserCommandListeners.push(callback);
      return () => {
        rsbBrowserCommandListeners = rsbBrowserCommandListeners.filter((cb) => cb !== callback);
      };
    },
    getFullscreenState: vi.fn(async () => fullscreen),
    onFullscreenChange: vi.fn(() => () => undefined),
    appShortcuts: {
      getState: () => ({ platform: 'darwin', overrides: {} }),
      onChanged: vi.fn(() => () => undefined),
    },
    platform: 'darwin',
  };
}

function dispatchShortcut(
  code: string,
  mods: Partial<{
    metaKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
  }> = {},
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    code,
    bubbles: true,
    cancelable: true,
    ...mods,
  });
  act(() => {
    window.dispatchEvent(event);
  });
  return event;
}

describe('RightSidebarShell empty state', () => {
  let tabsIpc: RightSidebarTabsIpcStub;

  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: vi.fn(),
    });
    _resetStore();
    _resetRsbBrowserBridgeForTests();
    _resetPopupRouterForTests();
    _resetNativePopupTabsForTests();
    rsbBrowserCommandListeners = [];
    rsbBrowserPopupListeners = [];
    rsbNativePopupEventListeners = [];
    rsbNativePopupClaim.mockClear();
    rsbNativePopupClose.mockClear();
    eagerSpawnAndReport.mockClear();
    eagerSpawnAndReport.mockImplementation(async () => undefined);
    tabsIpc = makeRightSidebarTabsIpc();
    installElectronApi(tabsIpc);
  });

  afterEach(() => {
    _resetStore();
    _resetRsbBrowserBridgeForTests();
    _resetPopupRouterForTests();
    _resetNativePopupTabsForTests();
    __resetSidebarTabWindowsStateForTest();
    __resetGlobalTabsForTest();
    __resetTabGroupsForTest();
    window.localStorage.clear();
    installedGhostsMock.list = [];
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it.each([
    ['guest', sharedTaskHostPeer('task', 'host'), true],
    ['owner', null, true],
    ['paired device', 'paired-device', true],
  ] as const)('filters both Review creation surfaces for %s', async (_role, deviceLinkDeviceId, available) => {
    const name = 'rightSidebar.tabs.kinds.review';
    registerTabKind({
      kind: 'review',
      menu: { kind: 'review', labelKey: name, icon: (() => null) as unknown as LucideIcon, order: 1, enabled: true },
      TabPillTitle: () => null, TabBody: () => null, defaultState: () => null,
    });
    try {
      render(createElement(RightSidebarShell, {
        sessionId: 's1', workdir: 'repo', remoteHostId: null, deviceLinkDeviceId, shellVisible: true, isMac: true,
      }));
      await screen.findByText('rightSidebar.tabs.empty.title');
      expect(Boolean(screen.queryByRole('button', { name }))).toBe(available);
      const add = screen.getByRole('button', { name: 'rightSidebar.tabs.addAria' });
      vi.spyOn(add.parentElement!, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 24, 24));
      fireEvent.pointerDown(add, { button: 0, ctrlKey: false });
      await screen.findByRole('menu');
      const entry = screen.queryByRole('menuitem', { name });
      expect(Boolean(entry)).toBe(available);
      if (entry) {
        fireEvent.click(entry);
        await waitFor(() => expect(tabsIpc.upsert).toHaveBeenCalled());
      } else {
        expect(tabsIpc.upsert).not.toHaveBeenCalled();
      }
    } finally {
      unregisterTabKind('review');
    }
  });

  it.each(['natural', 'selected', 'empty'])('discovers Pi history in a %s sidebar', async (initial) => {
    installedGhostsMock.list = [
      { manifest: { id: 'alpha', name: 'Alpha', panel: { html: 'p.html' } }, enabled: true },
    ];
    const plugin = initial === 'empty' ? null : addGlobalPluginTab('alpha');
    const displayed = vi.fn();
    render(createElement(RightSidebarShell, {
      sessionId: 's1', workdir: '/tmp/repo', remoteHostId: null, isMac: true,
      subagentsAvailable: true, onActiveTabChange: displayed,
    }));
    await waitFor(() => expect(getBucket('s1').hydrated).toBe(true));
    expect(displayed).toHaveBeenLastCalledWith(plugin?.id ?? null);
    if (initial === 'selected') fireEvent.click(screen.getByText('rightSidebar.tabs.kinds.pluginView'));

    let running = false;
    let notify = () => {};
    const presence = vi.fn();
    const stop = startSubagentTabDiscovery({
      sessionId: 's1',
      listLocal: async () => ({ supported: true, runs: [{
        id: 'child', parentSessionId: 's1', provider: 'pi', logicalAgentId: 'child',
        identityAliases: [], providerRunIds: [], status: running ? 'running' : 'completed',
        startedAt: 1, updatedAt: 2, endedAt: 2,
        capabilities: { viewActivity: true, viewReturnedResult: true, viewFullTranscript: false,
          resume: false, steer: false, stop: false, parentContext: 'none' },
      }] }),
      listRemote: vi.fn(), subscribeLocalChanges: (changed) => { notify = changed; return () => {}; },
      onPresenceChange: presence,
      isRequestOwnerCurrent: () => true,
      registerTab: () => openSubagentsTab('s1', { focusTab: false, revealSidebar: false, userInitiated: false }),
    });
    try {
      await waitFor(() => expect(presence).toHaveBeenCalledWith(true));
      expect(getBucket('s1').tabs).toHaveLength(0);
      expect(displayed).toHaveBeenLastCalledWith(plugin?.id ?? null);
      running = true;
      await act(async () => notify());
      await screen.findByText('rightSidebar.tabs.kinds.subagents');
      const subagentsId = getBucket('s1').tabs[0]?.id;
      expect(displayed).toHaveBeenLastCalledWith(plugin?.id ?? subagentsId);
      expect(getBucket('s1').activeTabId).toBe(plugin ? null : subagentsId);
      expect(getActiveGlobalTabId()).toBe(initial === 'selected' ? plugin?.id : null);
      await act(() => openSubagentsTab('s1', { focusRunId: 'child', focusProvider: 'pi' }));
      expect(displayed).toHaveBeenLastCalledWith(getBucket('s1').tabs[0]?.id);
    } finally {
      stop();
    }
  });

  it('keeps the displayed plugin when a Subagent tab is registered silently', async () => {
    installedGhostsMock.list = [
      { manifest: { id: 'alpha', name: 'Alpha', panel: { html: 'p.html' } }, enabled: true },
    ];
    const plugin = addGlobalPluginTab('alpha')!;
    const active = vi.fn();
    render(createElement(RightSidebarShell, {
      sessionId: 's1', workdir: 'repo', isMac: true, remoteHostId: null,
      shellVisible: true, subagentsAvailable: true, onActiveTabChange: active,
    }));
    await waitFor(() => expect(getBucket('s1').hydrated).toBe(true));
    await act(async () => { await addTab('s1', 'subagents', null, { activate: false }); });
    expect(active).toHaveBeenLastCalledWith(plugin.id);
    expect(getBucket('s1').activeTabId).toBeNull();
    fireEvent.click(screen.getByText('rightSidebar.tabs.kinds.subagents'));
    expect(active).toHaveBeenLastCalledWith(getBucket('s1').tabs[0].id);
  });

  it.each([
    ['files', 'terminal'],
    ['terminal', 'files'],
  ])('selects the visible neighbor after closing %s with interleaved pins', async (activeTabId, neighbor) => {
    const sessionId = 'pin-close';
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'files', kind: 'file-browser', state: null },
        { id: 'browser', kind: 'web-browser', state: null },
        { id: 'terminal', kind: 'terminal', state: null },
        { id: 'review', kind: 'review', state: null },
      ],
      activeTabId,
    });
    render(createElement(RightSidebarShell, {
      sessionId, workdir: '/tmp/repo', remoteHostId: null, deviceLinkDeviceId: null, isMac: true, unifiedTopbar: true,
    }));
    const strip = await screen.findByTestId('right-sidebar-tab-strip');
    const order = () => Array.from(strip.querySelectorAll<HTMLElement>('[data-tab-pill]'), (el) => el.dataset.tabPill);
    await waitFor(() => expect(order()).toEqual(['files', 'browser', 'terminal', 'review']));
    for (const id of ['browser', 'review']) {
      fireEvent.contextMenu(strip.querySelector(`[data-tab-pill="${id}"]`)!);
      fireEvent.click(screen.getByText('rightSidebar.tabs.pin'));
    }
    expect(order()).toEqual(['browser', 'review', 'files', 'terminal']);
    fireEvent.click(strip.querySelector(`[data-tab-pill="${activeTabId}"] [aria-label="rightSidebar.tabs.tabCloseAria"]`)!);
    await waitFor(() => expect(tabsIpc.setActive).toHaveBeenLastCalledWith({ sessionId, id: neighbor }));
    expect(getBucket(sessionId).activeTabId).toBe(neighbor);
    expect(getBucket(sessionId).tabs.map((tab) => tab.id)).toEqual(
      ['files', 'browser', 'terminal', 'review'].filter((id) => id !== activeTabId),
    );
  });

  it.each([true, false])('closes the displayed global fallback before the window (unifiedTopbar=%s)', async (unifiedTopbar) => {
    installedGhostsMock.list = [
      { manifest: { id: 'alpha', name: 'Alpha', panel: { html: 'p.html' } }, enabled: true },
      { manifest: { id: 'beta', name: 'Beta', panel: { html: 'p.html' } }, enabled: true },
    ];
    const alpha = addGlobalPluginTab('alpha')!;
    const beta = addGlobalPluginTab('beta')!;
    const sessionId = 'global-fallback-' + unifiedTopbar;
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [{ id: 'files', kind: 'file-browser', state: null }],
      activeTabId: 'files',
    });
    let displayed: string | null = null;
    const onError = vi.fn();
    const pressClose = () => closeSidebarTabShortcut(sessionId, displayed, onError);
    render(createElement(RightSidebarShell, {
      sessionId, workdir: '/tmp/repo', remoteHostId: null, deviceLinkDeviceId: null, isMac: true, unifiedTopbar,
      onActiveTabChange: (id: string | null) => { displayed = id; },
    }));
    for (const expected of ['files', beta.id, alpha.id]) {
      await waitFor(() => expect(displayed).toBe(expected));
      if (expected === alpha.id) expect(getActiveGlobalTabId()).toBeNull();
      await act(async () => { expect(pressClose()).toBe(true); });
    }
    expect(getGlobalTabs()).toEqual([]);
    expect(tabsIpc.close).toHaveBeenCalledTimes(1);
    expect(pressClose()).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it('selects an adjacent global tab after closing the active task tab', async () => {
    installedGhostsMock.list = [
      { manifest: { id: 'alpha', name: 'Alpha', panel: { html: 'p.html' } }, enabled: true },
    ];
    const plugin = addGlobalPluginTab('alpha')!;
    const sessionId = 'global-close';
    let displayed: string | null = null;
    const onError = vi.fn();
    const pressClose = () => closeSidebarTabShortcut(sessionId, displayed, onError);
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'files', kind: 'file-browser', state: null },
        { id: 'browser', kind: 'web-browser', state: null },
      ],
      activeTabId: 'files',
    });
    render(createElement(RightSidebarShell, {
      sessionId, workdir: '/tmp/repo', remoteHostId: null, deviceLinkDeviceId: null, isMac: true, unifiedTopbar: true,
      onActiveTabChange: (id: string | null) => { displayed = id; },
    }));
    const strip = await screen.findByTestId('right-sidebar-tab-strip');
    const order = () => Array.from(strip.querySelectorAll<HTMLElement>('[data-tab-pill]'), (el) => el.dataset.tabPill);
    await waitFor(() => expect(order()).toEqual([plugin.id, 'files', 'browser']));
    fireEvent.contextMenu(strip.querySelector('[data-tab-pill="browser"]')!);
    fireEvent.click(screen.getByText('rightSidebar.tabs.pin'));
    expect(order()).toEqual(['browser', plugin.id, 'files']);
    fireEvent.click(strip.querySelector('[data-tab-pill="files"] [aria-label="rightSidebar.tabs.tabCloseAria"]')!);
    await waitFor(() => expect(getActiveGlobalTabId()).toBe(plugin.id));
    expect(getBucket(sessionId).activeTabId).toBeNull();
    await act(async () => { expect(pressClose()).toBe(true); });
    await waitFor(() => expect(displayed).toBe('browser'));
    expect(getActiveGlobalTabId()).toBeNull();
    expect(getBucket(sessionId).activeTabId).toBeNull();
    expect(pressClose()).toBe(true);
    expect(tabsIpc.close).not.toHaveBeenCalledWith({ id: 'browser' });
    expect(order()).toEqual(['browser']);
    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.tabs.unpin' }));
    await act(async () => { expect(pressClose()).toBe(true); });
    await waitFor(() => expect(tabsIpc.close).toHaveBeenCalledWith({ id: 'browser' }));
    expect(pressClose()).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each(['disabled', 'invalid-active', 'remote', 'popped-out', 'other-group'])(
    'keeps unavailable task tabs out of close selection and subsequent shortcuts: %s',
    async (scenario) => {
      const sessionId = 'task-successor';
      installedGhostsMock.list = [
        { manifest: { id: 'disabled', name: 'Local', taskView: { html: 'task.html' } }, enabled: scenario === 'remote' },
        { manifest: { id: 'alpha', name: 'Alpha', panel: { html: 'a.html' } }, enabled: true },
      ];
      const alpha = addGlobalPluginTab('alpha')!;
      setActiveGlobalTabId(null);
      if (scenario === 'popped-out') {
        __setSidebarTabWindowsStateForTest({ hidden: { windowId: 'outside', sessionId, open: true } });
      }
      if (scenario === 'other-group') setTabGroup('hidden', 'left');
      localStorage.setItem('right-sidebar-pins-v1:' + sessionId, '["browser"]');
      tabsIpc.list.mockResolvedValueOnce({
        tabs: [
          { id: 'files', kind: 'file-browser', state: null },
          { id: 'browser', kind: 'web-browser', state: null },
          scenario === 'disabled' || scenario === 'invalid-active' || scenario === 'remote'
            ? { id: 'hidden', kind: 'plugin-task', state: { instanceId: 'disabled' } }
            : { id: 'hidden', kind: 'web-browser', state: null },
        ],
        activeTabId: scenario === 'invalid-active' ? 'hidden' : 'files',
      });
      let displayed: string | null = null;
      render(createElement(RightSidebarShell, {
        sessionId, workdir: '/tmp/repo', remoteHostId: null, isMac: true, unifiedTopbar: true,
        deviceLinkDeviceId: scenario === 'remote' ? 'remote-device' : null,
        onActiveTabChange: (id: string | null) => { displayed = id; },
      }));
      await waitFor(() => expect(displayed).toBe('files'));
      const pressClose = () => closeSidebarTabShortcut(sessionId, displayed, vi.fn());
      await act(async () => { expect(pressClose()).toBe(true); });
      expect(tabsIpc.close).toHaveBeenCalledWith({ id: 'files' });
      expect(getBucket(sessionId).activeTabId).toBeNull();
      expect(tabsIpc.setActive).toHaveBeenLastCalledWith({ sessionId, id: null });
      expect(getActiveGlobalTabId()).toBe(alpha.id);
      expect(displayed).toBe(alpha.id);
      await act(async () => { expect(pressClose()).toBe(true); });
      expect(displayed).toBe('browser');
      expect(pressClose()).toBe(true);
      expect(tabsIpc.close).toHaveBeenCalledTimes(1);
      expect(getBucket(sessionId).tabs.map(tab => tab.id)).toEqual(['browser', 'hidden']);
      if (scenario === 'disabled') {
        installedGhostsMock.list = [{
          manifest: { id: 'disabled', name: 'Enabled', taskView: { html: 'task.html' } }, enabled: true,
        }];
        localStorage.removeItem('right-sidebar-pins-v1:' + sessionId);
        await act(async () => { expect(pressClose()).toBe(true); });
        expect(getBucket(sessionId).activeTabId).toBe('hidden');
        expect(tabsIpc.setActive).toHaveBeenLastCalledWith({ sessionId, id: 'hidden' });
      }
    },
  );

  it.each(['disabled', 'disabled-selected', 'popped-out', 'other-group'])(
    'limits close successors and shortcuts to displayed global tabs: %s',
    async (scenario) => {
      const sessionId = 'visible-successor';
      const disabled = scenario.startsWith('disabled');
      installedGhostsMock.list = [
        { manifest: { id: 'alpha', name: 'Alpha', panel: { html: 'a.html' } }, enabled: true },
        { manifest: { id: 'beta', name: 'Beta', panel: { html: 'b.html' } }, enabled: !disabled },
      ];
      const alpha = disabled ? null : addGlobalPluginTab('alpha')!;
      const beta = addGlobalPluginTab('beta')!;
      if (scenario === 'popped-out') {
        __setSidebarTabWindowsStateForTest({ [beta.id]: { windowId: 'beta-window', sessionId, open: true } });
      }
      if (scenario === 'other-group') setTabGroup(beta.id, 'left');
      if (scenario !== 'disabled') setActiveGlobalTabId(beta.id);
      localStorage.setItem('right-sidebar-pins-v1:' + sessionId, '["browser"]');
      tabsIpc.list.mockResolvedValueOnce({
        tabs: [
          { id: 'browser', kind: 'web-browser', state: null },
          { id: 'files', kind: 'file-browser', state: null },
        ],
        activeTabId: 'files',
      });
      let displayed: string | null = null;
      render(createElement(RightSidebarShell, {
        sessionId, workdir: '/tmp/repo', remoteHostId: null, deviceLinkDeviceId: null, isMac: true, unifiedTopbar: true,
        onActiveTabChange: (id: string | null) => { displayed = id; },
      }));
      const strip = await screen.findByTestId('right-sidebar-tab-strip');
      await waitFor(() => expect(displayed).toBe('files'));
      expect(Array.from(strip.querySelectorAll<HTMLElement>('[data-tab-pill]'), el => el.dataset.tabPill))
        .toEqual(alpha ? ['browser', alpha.id, 'files'] : ['browser', 'files']);
      const pressClose = () => closeSidebarTabShortcut(sessionId, displayed, vi.fn());
      await act(async () => { expect(pressClose()).toBe(true); });
      expect(tabsIpc.close).toHaveBeenCalledWith({ id: 'files' });
      expect(getBucket(sessionId).activeTabId).toBe(alpha ? null : 'browser');
      expect(displayed).toBe(alpha?.id ?? 'browser');
      if (alpha) expect(getActiveGlobalTabId()).toBe(alpha.id);
      await act(async () => { expect(pressClose()).toBe(true); });
      expect(getGlobalTabs().map(tab => tab.id)).toEqual([beta.id]);
      expect(getBucket(sessionId).tabs.map(tab => tab.id)).toEqual(['browser']);
      expect(tabsIpc.close).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps the selected global tab when closing an inactive task tab', async () => {
    installedGhostsMock.list = [
      { manifest: { id: 'alpha', name: 'Alpha', panel: { html: 'a.html' } }, enabled: true },
      { manifest: { id: 'beta', name: 'Beta', panel: { html: 'b.html' } }, enabled: true },
    ];
    const alpha = addGlobalPluginTab('alpha')!;
    addGlobalPluginTab('beta');
    const sessionId = 'global-close-inactive';
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [{ id: 'files', kind: 'file-browser', state: null }],
      activeTabId: 'files',
    });
    render(createElement(RightSidebarShell, {
      sessionId, workdir: '/tmp/repo', remoteHostId: null, deviceLinkDeviceId: null, isMac: true, unifiedTopbar: true,
    }));
    const strip = await screen.findByTestId('right-sidebar-tab-strip');
    await waitFor(() => expect(strip.querySelector('[data-tab-pill="files"]')).not.toBeNull());
    fireEvent.click(strip.querySelector(`[data-tab-pill="${alpha.id}"] button`)!);
    await waitFor(() => expect(getActiveGlobalTabId()).toBe(alpha.id));
    fireEvent.click(strip.querySelector('[data-tab-pill="files"] [aria-label="rightSidebar.tabs.tabCloseAria"]')!);
    await waitFor(() => expect(getBucket(sessionId).tabs).toHaveLength(0));
    expect(getActiveGlobalTabId()).toBe(alpha.id);
  });

  it.each(['rollback', 'switch', 'success'])('keeps the global successor during a delayed close: %s', async outcome => {
    installedGhostsMock.list = [
      { manifest: { id: 'alpha', name: 'Alpha', panel: { html: 'a.html' } }, enabled: true },
    ];
    const plugin = addGlobalPluginTab('alpha')!;
    const sessionId = 'global-close-' + outcome;
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'files', kind: 'file-browser', state: null },
        { id: 'browser', kind: 'web-browser', state: null },
      ],
      activeTabId: 'files',
    });
    let finish!: () => void;
    tabsIpc.close.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === 'success' ? resolve({ ok: true }) : reject(new Error('close failed'));
    }));
    let displayed: string | null = null;
    render(createElement(RightSidebarShell, {
      subagentsAvailable: outcome !== 'switch',
      onActiveTabChange: (id: string | null) => { displayed = id; },
      sessionId, workdir: '/tmp/repo', remoteHostId: null, deviceLinkDeviceId: null, isMac: true, unifiedTopbar: true,
    }));
    const strip = await screen.findByTestId('right-sidebar-tab-strip');
    await waitFor(() => expect(strip.querySelector('[data-tab-pill="browser"]')).not.toBeNull());
    fireEvent.contextMenu(strip.querySelector('[data-tab-pill="browser"]')!);
    fireEvent.click(screen.getByText('rightSidebar.tabs.pin'));
    expect(Array.from(strip.querySelectorAll<HTMLElement>('[data-tab-pill]'), (el) => el.dataset.tabPill)).toEqual([
      'browser', plugin.id, 'files',
    ]);
    fireEvent.click(strip.querySelector('[data-tab-pill="files"] [aria-label="rightSidebar.tabs.tabCloseAria"]')!);
    await waitFor(() => expect(tabsIpc.close).toHaveBeenCalledWith({ id: 'files' }));
    expect(displayed).toBe(plugin.id);
    expect(getBucket(sessionId).activeTabId).toBeNull();
    expect(tabsIpc.setActive).not.toHaveBeenCalledWith({ sessionId, id: 'browser' });
    if (outcome === 'switch') {
      fireEvent.click(strip.querySelector('[data-tab-pill="browser"] button')!);
      await waitFor(() => expect(displayed).toBe('browser'));
    }
    await act(async () => { finish(); });
    if (outcome === 'success') {
      expect(getActiveGlobalTabId()).toBe(plugin.id);
      expect(displayed).toBe(plugin.id);
      expect(getBucket(sessionId).tabs.map(tab => tab.id)).toEqual(['browser']);
      expect(tabsIpc.setActive).toHaveBeenLastCalledWith({ sessionId, id: null });
      return;
    }
    const expected = outcome === 'switch' ? 'browser' : 'files';
    expect(getBucket(sessionId).tabs.map(tab => tab.id)).toEqual(['files', 'browser']);
    expect(getBucket(sessionId).activeTabId).toBe(expected);
    expect(displayed).toBe(expected);
    expect(getActiveGlobalTabId()).toBeNull();
  });

  it.each(['success', 'rollback', 'switch'])('keeps global selections independent across groups on close: %s', async outcome => {
    installedGhostsMock.list = [
      { manifest: { id: 'alpha', name: 'Alpha', panel: { html: 'a.html' } }, enabled: true },
      { manifest: { id: 'beta', name: 'Beta', panel: { html: 'b.html' } }, enabled: true },
    ];
    const alpha = addGlobalPluginTab('alpha')!;
    const beta = addGlobalPluginTab('beta')!;
    const sessionId = 'split-close-' + outcome;
    setTabGroup(beta.id, 'left');
    setTabGroup('files', 'left');
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'browser', kind: 'web-browser', state: null },
        { id: 'files', kind: 'file-browser', state: null },
      ],
      activeTabId: 'files',
    });
    let finish!: () => void;
    tabsIpc.close.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === 'success' ? resolve({ ok: true }) : reject(new Error('close failed'));
    }));
    const shown = { left: null as string | null, right: null as string | null };
    const mount = (groupId: 'left' | 'right') => render(createElement(RightSidebarShell, {
      groupId, sessionId, workdir: '/tmp/repo', remoteHostId: null, deviceLinkDeviceId: null,
      isMac: false, subagentsAvailable: true, onActiveTabChange: (id: string | null) => { shown[groupId] = id; },
    })).container;
    const right = mount('right');
    await waitFor(() => expect(getBucket(sessionId).hydrated).toBe(true));
    const left = mount('left');
    fireEvent.click(right.querySelector(`[data-tab-pill="${alpha.id}"] button`)!);
    expect(shown).toEqual({ left: 'files', right: alpha.id });
    fireEvent.click(left.querySelector('[data-tab-pill="files"] [aria-label="rightSidebar.tabs.tabCloseAria"]')!);
    await waitFor(() => expect(tabsIpc.close).toHaveBeenCalledWith({ id: 'files' }));
    try {
      expect(shown).toEqual({ left: beta.id, right: alpha.id });
      if (outcome === 'switch') {
        fireEvent.click(right.querySelector('[data-tab-pill="browser"] button')!);
        expect(shown).toEqual({ left: beta.id, right: 'browser' });
      }
    } finally {
      await act(async () => { finish(); });
    }
    expect(shown).toEqual({
      left: outcome === 'success' ? beta.id : 'files',
      right: outcome === 'switch' ? 'browser' : alpha.id,
    });
  });

  it.each(['success', 'rollback'] as const)('remembers the global successor in its own group across later global clicks: %s', async outcome => {
    installedGhostsMock.list = [
      { manifest: { id: 'alpha', name: 'Alpha', panel: { html: 'a.html' } }, enabled: true },
      { manifest: { id: 'beta', name: 'Beta', panel: { html: 'b.html' } }, enabled: true },
    ];
    const alpha = addGlobalPluginTab('alpha')!;
    const beta = addGlobalPluginTab('beta')!;
    const sessionId = 'split-close-remember-' + outcome;
    setTabGroup(beta.id, 'left');
    setTabGroup('browser', 'left');
    setTabGroup('files', 'left');
    localStorage.setItem('right-sidebar-pins-v1:' + sessionId, '["browser"]');
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'browser', kind: 'web-browser', state: null },
        { id: 'files', kind: 'file-browser', state: null },
      ],
      activeTabId: 'files',
    });
    let finish!: () => void;
    tabsIpc.close.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === 'success' ? resolve({ ok: true }) : reject(new Error('close failed'));
    }));
    const shown = { left: null as string | null, right: null as string | null };
    const mount = (groupId: 'left' | 'right') => render(createElement(RightSidebarShell, {
      groupId, sessionId, workdir: '/tmp/repo', remoteHostId: null, deviceLinkDeviceId: null,
      isMac: false, subagentsAvailable: true, onActiveTabChange: (id: string | null) => { shown[groupId] = id; },
    })).container;
    const right = mount('right');
    await waitFor(() => expect(getBucket(sessionId).hydrated).toBe(true));
    const left = mount('left');
    fireEvent.click(right.querySelector(`[data-tab-pill="${alpha.id}"] button`)!);
    expect(shown).toEqual({ left: 'files', right: alpha.id });

    fireEvent.click(left.querySelector('[data-tab-pill="files"] [aria-label="rightSidebar.tabs.tabCloseAria"]')!);
    await waitFor(() => expect(tabsIpc.close).toHaveBeenCalledWith({ id: 'files' }));
    expect(shown).toEqual({ left: beta.id, right: alpha.id });
    await act(async () => { finish(); });

    if (outcome === 'success') {
      fireEvent.click(right.querySelector(`[data-tab-pill="${alpha.id}"] button`)!);
      expect(shown).toEqual({ left: beta.id, right: alpha.id });
    } else {
      expect(shown).toEqual({ left: 'files', right: alpha.id });
    }
  });

  it('keeps a group remembered task displayed when closing an inactive first task while activeTabId is null', async () => {
    installedGhostsMock.list = [
      { manifest: { id: 'beta', name: 'Beta', panel: { html: 'b.html' } }, enabled: true },
    ];
    const beta = addGlobalPluginTab('beta')!;
    const sessionId = 'split-close-remembered-task';
    setTabGroup(beta.id, 'left');
    setTabGroup('left-files', 'left');
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'one', kind: 'web-browser', state: null },
        { id: 'two', kind: 'web-browser', state: null },
        { id: 'three', kind: 'web-browser', state: null },
        { id: 'left-files', kind: 'file-browser', state: null },
      ],
      activeTabId: 'three',
    });
    const shown = { left: null as string | null, right: null as string | null };
    const mount = (groupId: 'left' | 'right') => render(createElement(RightSidebarShell, {
      groupId, sessionId, workdir: '/tmp/repo', remoteHostId: null, deviceLinkDeviceId: null,
      isMac: false, subagentsAvailable: true, onActiveTabChange: (id: string | null) => { shown[groupId] = id; },
    })).container;
    const right = mount('right');
    await waitFor(() => expect(getBucket(sessionId).hydrated).toBe(true));
    const left = mount('left');
    fireEvent.click(right.querySelector('[data-tab-pill="three"] button')!);
    expect(shown.right).toBe('three');
    fireEvent.click(left.querySelector('[data-tab-pill="left-files"] button')!);
    await waitFor(() => expect(getBucket(sessionId).activeTabId).toBe('left-files'));

    fireEvent.click(left.querySelector('[data-tab-pill="left-files"] [aria-label="rightSidebar.tabs.tabCloseAria"]')!);
    await waitFor(() => expect(getBucket(sessionId).activeTabId).toBeNull());
    expect(shown).toEqual({ left: beta.id, right: 'three' });

    fireEvent.click(right.querySelector('[data-tab-pill="one"] [aria-label="rightSidebar.tabs.tabCloseAria"]')!);
    await waitFor(() => expect(getBucket(sessionId).tabs.some(tab => tab.id === 'one')).toBe(false));
    expect(shown).toEqual({ left: beta.id, right: 'three' });
    expect(getBucket(sessionId).activeTabId).toBeNull();
  });

  it.each(['success', 'rollback'] as const)('preserves the surviving group remembered task when another group becomes empty: %s', async outcome => {
    const sessionId = 'split-close-empty-group-' + outcome;
    setTabGroup('left-files', 'left');
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'one', kind: 'web-browser', state: null },
        { id: 'two', kind: 'web-browser', state: null },
        { id: 'left-files', kind: 'file-browser', state: null },
      ],
      activeTabId: 'two',
    });
    let finish!: () => void;
    tabsIpc.close.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === 'success' ? resolve({ ok: true }) : reject(new Error('close failed'));
    }));
    const shown = { left: null as string | null, right: null as string | null };
    const mount = (groupId: 'left' | 'right') => render(createElement(RightSidebarShell, {
      groupId, sessionId, workdir: '/tmp/repo', remoteHostId: null, deviceLinkDeviceId: null,
      isMac: false, subagentsAvailable: true, onActiveTabChange: (id: string | null) => { shown[groupId] = id; },
    })).container;
    const right = mount('right');
    await waitFor(() => expect(getBucket(sessionId).hydrated).toBe(true));
    const left = mount('left');
    fireEvent.click(right.querySelector('[data-tab-pill="two"] button')!);
    expect(shown.right).toBe('two');
    fireEvent.click(left.querySelector('[data-tab-pill="left-files"] button')!);
    await waitFor(() => expect(getBucket(sessionId).activeTabId).toBe('left-files'));
    expect(shown).toEqual({ left: 'left-files', right: 'two' });

    fireEvent.click(left.querySelector('[data-tab-pill="left-files"] [aria-label="rightSidebar.tabs.tabCloseAria"]')!);
    await waitFor(() => expect(tabsIpc.close).toHaveBeenCalledWith({ id: 'left-files' }));
    expect(shown).toEqual({ left: null, right: 'two' });
    expect(getBucket(sessionId).activeTabId).toBe('two');

    await act(async () => { finish(); });
    if (outcome === 'success') {
      expect(shown).toEqual({ left: null, right: 'two' });
      expect(getBucket(sessionId).activeTabId).toBe('two');
    } else {
      expect(shown).toEqual({ left: 'left-files', right: 'two' });
      expect(getBucket(sessionId).activeTabId).toBe('left-files');
    }
  });

  it.each(['success', 'rollback'] as const)('advances a closing remembered task to its neighbor when activeTabId is null: %s', async outcome => {
    installedGhostsMock.list = [
      { manifest: { id: 'beta', name: 'Beta', panel: { html: 'b.html' } }, enabled: true },
    ];
    const beta = addGlobalPluginTab('beta')!;
    const sessionId = 'split-close-advance-remembered-' + outcome;
    setTabGroup(beta.id, 'left');
    setTabGroup('left-files', 'left');
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'one', kind: 'web-browser', state: null },
        { id: 'two', kind: 'web-browser', state: null },
        { id: 'three', kind: 'web-browser', state: null },
        { id: 'left-files', kind: 'file-browser', state: null },
      ],
      activeTabId: 'three',
    });
    const shown = { left: null as string | null, right: null as string | null };
    const mount = (groupId: 'left' | 'right') => render(createElement(RightSidebarShell, {
      groupId, sessionId, workdir: '/tmp/repo', remoteHostId: null, deviceLinkDeviceId: null,
      isMac: false, subagentsAvailable: true, onActiveTabChange: (id: string | null) => { shown[groupId] = id; },
    })).container;
    const right = mount('right');
    await waitFor(() => expect(getBucket(sessionId).hydrated).toBe(true));
    const left = mount('left');
    fireEvent.click(right.querySelector('[data-tab-pill="three"] button')!);
    expect(shown.right).toBe('three');
    fireEvent.click(left.querySelector('[data-tab-pill="left-files"] button')!);
    await waitFor(() => expect(getBucket(sessionId).activeTabId).toBe('left-files'));

    fireEvent.click(left.querySelector('[data-tab-pill="left-files"] [aria-label="rightSidebar.tabs.tabCloseAria"]')!);
    await waitFor(() => expect(getBucket(sessionId).activeTabId).toBeNull());
    expect(shown).toEqual({ left: beta.id, right: 'three' });

    let finish!: () => void;
    tabsIpc.close.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === 'success' ? resolve({ ok: true }) : reject(new Error('close failed'));
    }));
    fireEvent.click(right.querySelector('[data-tab-pill="three"] [aria-label="rightSidebar.tabs.tabCloseAria"]')!);
    await waitFor(() => expect(tabsIpc.close).toHaveBeenCalledWith({ id: 'three' }));
    expect(shown).toEqual({ left: beta.id, right: 'two' });

    await act(async () => { finish(); });
    if (outcome === 'success') {
      expect(shown).toEqual({ left: beta.id, right: 'two' });
      expect(getBucket(sessionId).activeTabId).toBe('two');
    } else {
      expect(shown).toEqual({ left: beta.id, right: 'three' });
      expect(getBucket(sessionId).activeTabId).toBeNull();
    }
  });

  it.each(['success', 'rollback'] as const)('preserves another group live activeTabId when closing a fallback after restart: %s', async outcome => {
    const sessionId = 'split-close-live-marker-' + outcome;
    setTabGroup('left-files', 'left');
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'one', kind: 'web-browser', state: null },
        { id: 'two', kind: 'web-browser', state: null },
        { id: 'left-files', kind: 'file-browser', state: null },
      ],
      activeTabId: 'two',
    });
    let finish!: () => void;
    tabsIpc.close.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === 'success' ? resolve({ ok: true }) : reject(new Error('close failed'));
    }));
    const shown = { left: null as string | null, right: null as string | null };
    const mount = (groupId: 'left' | 'right') => render(createElement(RightSidebarShell, {
      groupId, sessionId, workdir: '/tmp/repo', remoteHostId: null, deviceLinkDeviceId: null,
      isMac: false, subagentsAvailable: true, onActiveTabChange: (id: string | null) => { shown[groupId] = id; },
    })).container;
    mount('right');
    await waitFor(() => expect(getBucket(sessionId).hydrated).toBe(true));
    const left = mount('left');
    expect(shown).toEqual({ left: 'left-files', right: 'two' });

    fireEvent.click(left.querySelector('[data-tab-pill="left-files"] [aria-label="rightSidebar.tabs.tabCloseAria"]')!);
    await waitFor(() => expect(tabsIpc.close).toHaveBeenCalledWith({ id: 'left-files' }));
    expect(shown).toEqual({ left: null, right: 'two' });
    expect(getBucket(sessionId).activeTabId).toBe('two');

    await act(async () => { finish(); });
    if (outcome === 'success') {
      expect(shown).toEqual({ left: null, right: 'two' });
      expect(getBucket(sessionId).activeTabId).toBe('two');
    } else {
      expect(shown).toEqual({ left: 'left-files', right: 'two' });
      expect(getBucket(sessionId).activeTabId).toBe('two');
    }
  });

  it.each(['success', 'rollback'] as const)('refreshes stale other-group memory from live activeTabId before switching to a global successor: %s', async outcome => {
    const sessionId = 'split-close-refresh-stale-mem-' + outcome;
    installedGhostsMock.list = [
      { manifest: { id: 'beta', name: 'Beta', panel: { html: 'b.html' } }, enabled: true },
    ];
    const beta = addGlobalPluginTab('beta')!;
    setTabGroup(beta.id, 'left');
    setTabGroup('left-files', 'left');
    setActiveGlobalTabId(null);
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'one', kind: 'web-browser', state: null },
        { id: 'left-files', kind: 'file-browser', state: null },
      ],
      activeTabId: 'one',
    });
    let finish!: () => void;
    tabsIpc.close.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === 'success' ? resolve({ ok: true }) : reject(new Error('close failed'));
    }));
    const shown = { left: null as string | null, right: null as string | null };
    const mount = (groupId: 'left' | 'right') => render(createElement(RightSidebarShell, {
      groupId, sessionId, workdir: '/tmp/repo', remoteHostId: null, deviceLinkDeviceId: null,
      isMac: false, subagentsAvailable: true, onActiveTabChange: (id: string | null) => { shown[groupId] = id; },
    })).container;
    const right = mount('right');
    await waitFor(() => expect(getBucket(sessionId).hydrated).toBe(true));
    const left = mount('left');

    fireEvent.click(right.querySelector('[data-tab-pill="one"] button')!);
    expect(getGroupActiveTabId('right', sessionId)).toBe('one');

    const two = await act(async () => addTab(sessionId, 'web-browser', {}));
    expect(getBucket(sessionId).activeTabId).toBe(two.id);
    expect(getGroupActiveTabId('right', sessionId)).toBe('one');
    expect(shown).toEqual({ left: 'left-files', right: two.id });

    fireEvent.click(left.querySelector('[data-tab-pill="left-files"] [aria-label="rightSidebar.tabs.tabCloseAria"]')!);
    await waitFor(() => expect(tabsIpc.close).toHaveBeenCalledWith({ id: 'left-files' }));
    expect(shown).toEqual({ left: beta.id, right: two.id });
    expect(getActiveGlobalTabId()).toBe(beta.id);
    expect(getGroupActiveTabId('right', sessionId)).toBe(two.id);
    expect(getBucket(sessionId).activeTabId).toBeNull();

    await act(async () => { finish(); });
    if (outcome === 'success') {
      expect(shown).toEqual({ left: beta.id, right: two.id });
      expect(getActiveGlobalTabId()).toBe(beta.id);
      expect(getGroupActiveTabId('right', sessionId)).toBe(two.id);
      expect(getBucket(sessionId).activeTabId).toBeNull();
    } else {
      expect(shown).toEqual({ left: 'left-files', right: two.id });
      expect(getActiveGlobalTabId()).toBeNull();
      expect(getGroupActiveTabId('right', sessionId)).toBe('one');
      expect(getBucket(sessionId).activeTabId).toBe(two.id);
    }
  });

  it('does not overwrite a concurrent right-group re-selection when rolling back a global-successor close', async () => {
    const sessionId = 'split-close-refresh-stale-mem-concurrent-rollback';
    installedGhostsMock.list = [
      { manifest: { id: 'beta', name: 'Beta', panel: { html: 'b.html' } }, enabled: true },
    ];
    const beta = addGlobalPluginTab('beta')!;
    setTabGroup(beta.id, 'left');
    setTabGroup('left-files', 'left');
    setActiveGlobalTabId(null);
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'one', kind: 'web-browser', state: null },
        { id: 'three', kind: 'web-browser', state: null },
        { id: 'left-files', kind: 'file-browser', state: null },
      ],
      activeTabId: 'one',
    });
    let failClose!: () => void;
    tabsIpc.close.mockImplementationOnce(() => new Promise((_, reject) => {
      failClose = () => reject(new Error('close failed'));
    }));
    const shown = { left: null as string | null, right: null as string | null };
    const mount = (groupId: 'left' | 'right') => render(createElement(RightSidebarShell, {
      groupId, sessionId, workdir: '/tmp/repo', remoteHostId: null, deviceLinkDeviceId: null,
      isMac: false, subagentsAvailable: true, onActiveTabChange: (id: string | null) => { shown[groupId] = id; },
    })).container;
    const right = mount('right');
    await waitFor(() => expect(getBucket(sessionId).hydrated).toBe(true));
    const left = mount('left');

    fireEvent.click(right.querySelector('[data-tab-pill="one"] button')!);
    const two = await act(async () => addTab(sessionId, 'web-browser', {}));
    expect(getGroupActiveTabId('right', sessionId)).toBe('one');

    fireEvent.click(left.querySelector('[data-tab-pill="left-files"] [aria-label="rightSidebar.tabs.tabCloseAria"]')!);
    await waitFor(() => expect(tabsIpc.close).toHaveBeenCalledWith({ id: 'left-files' }));
    expect(getGroupActiveTabId('right', sessionId)).toBe(two.id);

    fireEvent.click(right.querySelector('[data-tab-pill="three"] button')!);
    await waitFor(() => expect(getGroupActiveTabId('right', sessionId)).toBe('three'));

    await act(async () => { failClose(); });
    expect(getGroupActiveTabId('right', sessionId)).toBe('three');
    expect(shown.right).toBe('three');
  });

  it('skips tabs in other groups and windows when choosing a neighbor beside a pin', async () => {
    const sessionId = 'pin-close-group';
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'files', kind: 'file-browser', state: null },
        { id: 'browser', kind: 'web-browser', state: null },
        { id: 'left-tab', kind: 'web-browser', state: null },
        { id: 'other-window', kind: 'web-browser', state: null },
        { id: 'terminal', kind: 'terminal', state: null },
      ],
      activeTabId: 'files',
    });
    setTabGroup('left-tab', 'left');
    __setSidebarTabWindowsStateForTest({ 'other-window': { windowId: 'w2', sessionId, open: true } });
    localStorage.setItem('right-sidebar-pins-v1:' + sessionId, '["browser"]');
    render(createElement(RightSidebarShell, {
      sessionId, workdir: '/tmp/repo', remoteHostId: null, isMac: true, unifiedTopbar: true,
    }));
    await screen.findByTestId('right-sidebar-fixed-tabs');
    await act(async () => { await closeTab(sessionId, 'files'); });
    expect(getBucket(sessionId).activeTabId).toBe('terminal');
    expect(tabsIpc.setActive).toHaveBeenLastCalledWith({ sessionId, id: 'terminal' });
  });

  it('preserves pinned task tabs when closing all from another tab', async () => {
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-files', kind: 'file-browser', state: null },
        { id: 'tab-web', kind: 'web-browser', state: null },
      ],
      activeTabId: 'tab-files',
    });
    render(createElement(RightSidebarShell, {
      sessionId: 'pin-test',
      workdir: '/tmp/repo',
      remoteHostId: null,
      isMac: true,
      unifiedTopbar: true,
      subagentsAvailable: false,
    }));
    const files = await screen.findByText('rightSidebar.tabs.kinds.fileBrowser');
    fireEvent.contextMenu(files.closest('.group')!);
    fireEvent.click(screen.getByText('rightSidebar.tabs.pin'));
    fireEvent.contextMenu(screen.getByText('rightSidebar.tabs.kinds.browser').closest('.group')!);
    fireEvent.click(screen.getByText('rightSidebar.tabs.contextMenu.closeAll'));
    await waitFor(() => expect(tabsIpc.close).toHaveBeenCalledWith({ id: 'tab-web' }));
    expect(tabsIpc.close).toHaveBeenCalledTimes(1);
    expect(getBucket('pin-test').tabs.map((tab) => tab.id)).toEqual(['tab-files']);
    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.tabs.unpin' }));
  });

  it('pins global plugin-view tabs across tasks without touching the task bucket active marker', async () => {
    installedGhostsMock.list = [
      { manifest: { id: 'alpha', name: 'Alpha', panel: { html: 'p.html', title: 'Alpha Panel' } }, enabled: true },
    ];
    const globalTab = addGlobalPluginTab('alpha')!;
    const onAllTabsClosed = vi.fn();
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [{ id: 'tab-files', kind: 'file-browser', state: null }],
      activeTabId: 'tab-files',
    });
    const { rerender } = render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        subagentsAvailable: false,
        onAllTabsClosed,
      }),
    );
    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.kinds.fileBrowser')).toBeTruthy());
    const pinned = screen.getByTestId('right-sidebar-pinned-tabs');
    expect(pinned.textContent).toContain('rightSidebar.tabs.kinds.pluginView');
    expect(pinned.querySelector('[data-pinned]')).toBeTruthy();

    tabsIpc.setActive.mockClear();
    fireEvent.click(screen.getByText('rightSidebar.tabs.kinds.pluginView'));
    expect(getActiveGlobalTabId()).toBe(globalTab.id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(tabsIpc.setActive).not.toHaveBeenCalled();

    tabsIpc.list.mockResolvedValueOnce({ tabs: [], activeTabId: null });
    rerender(
      createElement(RightSidebarShell, {
        sessionId: 's2',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        subagentsAvailable: false,
        onAllTabsClosed,
      }),
    );
    await waitFor(() => expect(getBucket('s2').hydrated).toBe(true));
    expect(screen.getByTestId('right-sidebar-pinned-tabs').textContent).toContain(
      'rightSidebar.tabs.kinds.pluginView',
    );
    expect(screen.queryByText('rightSidebar.tabs.empty.title')).toBeNull();
    expect(onAllTabsClosed).not.toHaveBeenCalled();

    installedGhostsMock.list = [
      { manifest: { id: 'alpha', name: 'Alpha', panel: { html: 'p.html', title: 'Alpha Panel' } }, enabled: false },
    ];
    rerender(
      createElement(RightSidebarShell, {
        sessionId: 's2',
        workdir: '/tmp/other',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        subagentsAvailable: false,
        onAllTabsClosed,
      }),
    );
    await waitFor(() => expect(screen.queryByTestId('right-sidebar-pinned-tabs')).toBeNull());
    expect(screen.getByText('rightSidebar.tabs.empty.title')).toBeTruthy();
    await waitFor(() => expect(onAllTabsClosed).toHaveBeenCalledOnce());
  });

  it('moves a task tab between groups; each group projects only its own tabs', async () => {
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-files', kind: 'file-browser', state: null },
        { id: 'tab-web', kind: 'web-browser', state: null },
      ],
      activeTabId: 'tab-files',
    });
    const shellProps = {
      sessionId: 's1',
      workdir: '/tmp/repo',
      remoteHostId: null,
      isMac: false,
      subagentsAvailable: false,
    };
    const right = render(createElement(RightSidebarShell, { ...shellProps, groupId: 'right' }));
    await waitFor(() => expect(getBucket('s1').hydrated).toBe(true));
    const left = render(createElement(RightSidebarShell, { ...shellProps, groupId: 'left' }));
    const stripOf = (view: ReturnType<typeof render>) =>
      view.container.querySelector('[data-testid="right-sidebar-tab-strip"]')!;
    expect(stripOf(right).textContent).toContain('rightSidebar.tabs.kinds.browser');
    expect(stripOf(left).textContent).not.toContain('rightSidebar.tabs.kinds.browser');

    const webPill = right.getByText('rightSidebar.tabs.kinds.browser').closest('.group')!;
    fireEvent.contextMenu(webPill);
    fireEvent.click(screen.getByTestId('right-sidebar-tab-move-left'));
    expect(getTabGroup('tab-web')).toBe('left');
    await waitFor(() =>
      expect(stripOf(left).textContent).toContain('rightSidebar.tabs.kinds.browser'),
    );
    expect(stripOf(right).textContent).not.toContain('rightSidebar.tabs.kinds.browser');
    await waitFor(() => expect(getBucket('s1').activeTabId).toBe('tab-web'));
    expect(stripOf(left).querySelector('.group')?.className).toContain('font-medium');
    expect(
      right.getByText('rightSidebar.tabs.kinds.fileBrowser').closest('.group')?.className,
    ).toContain('font-medium');

    tabsIpc.setActive.mockClear();
    fireEvent.click(right.getByText('rightSidebar.tabs.kinds.fileBrowser'));
    await waitFor(() => expect(tabsIpc.setActive).toHaveBeenCalled());
    expect(getBucket('s1').activeTabId).toBe('tab-files');

    fireEvent.contextMenu(right.getByText('rightSidebar.tabs.kinds.fileBrowser').closest('.group')!);
    const closeOthers = screen
      .getByText('rightSidebar.tabs.contextMenu.closeOthers')
      .closest('[role="menuitem"]')!;
    expect(closeOthers.getAttribute('data-disabled')).not.toBeNull();
    left.unmount();
    right.unmount();
  });

  it('preserves an interactive file preview across tasks until its guest is evicted', async () => {
    const report = vi.fn(async () => true);
    Object.assign(window.electronAPI.rsbBrowserBridge, { reportPreviewOpener: report });
    registerTabKind({
      kind: 'file-browser', menu: { kind: 'file-browser', labelKey: 'files', icon: Globe, order: 1, enabled: true },
      TabPillTitle: () => createElement('span', null, 'files'),
      TabBody: ({ ctx, active, shellVisible }: TabKindBodyProps) => createElement(InlineHtmlPreview, {
        sessionId: ctx.sessionId, tabId: ctx.tabId, workdir: ctx.workdir, relPath: 'form.html',
        active: active === true && shellVisible !== false, deviceId: null,
      }), defaultState: () => ({}),
    });
    tabsIpc.list.mockImplementation(async ({ sessionId }: { sessionId: string }) => sessionId === 'task-a'
      ? { tabs: [{ id: 'form', kind: 'file-browser', state: {} }], activeTabId: 'form' }
      : { tabs: [], activeTabId: null });
    const shell = (sessionId: string) => createElement(RightSidebarShell, { sessionId, workdir: '/docs', remoteHostId: null, isMac: true });
    const view = render(shell('task-a'));
    try {
      await waitFor(() => expect(document.querySelector('webview')?.getAttribute('src')).toContain('form.html'));
      const entry = browserWebviewPool.peek('form')!;
      Object.assign(entry.webview, { getWebContentsId: () => 78 });
      fireEvent(entry.webview, new Event('did-attach'));
      expect(report).toHaveBeenCalledWith({ sessionId: 'task-a', tabId: 'form', webContentsId: 78, visible: true });
      const poolContainer = entry.wrapper.parentElement;
      expect(poolContainer?.id).toBe('browser-webview-pool');
      const observer = new MutationObserver(() => {});
      observer.observe(document.body, { childList: true, subtree: true });
      view.rerender(shell('task-b'));
      expect([...observer.takeRecords()].flatMap(record => [...record.removedNodes]).some(node => node.contains(entry.webview))).toBe(false);
      expect(entry.wrapper.isConnected).toBe(true);
      expect(report).toHaveBeenLastCalledWith({ sessionId: 'task-a', tabId: 'form', webContentsId: 78, visible: false });
      view.rerender(shell('task-a'));
      expect(report).toHaveBeenLastCalledWith({ sessionId: 'task-a', tabId: 'form', webContentsId: 78, visible: true });
      expect(document.querySelector('webview')).toBe(entry.webview);
      expect(entry.wrapper.parentElement).toBe(poolContainer);
      observer.disconnect();
      view.rerender(shell('task-b'));
      act(() => { for (let i = 0; i < 5; i++) browserWebviewPool.acquire('pressure-' + i); });
      expect(entry.wrapper.isConnected).toBe(false);
      expect(browserWebviewPool.peek('form')).toBeNull();
      view.rerender(shell('task-a'));
      await waitFor(() => expect(document.querySelector('[data-pool-tab-id="form"] webview')?.getAttribute('src')).toContain('form.html'));
      expect(browserWebviewPool.peek('form')?.webview).not.toBe(entry.webview);
    } finally {
      view.unmount();
      browserWebviewPool.releaseAll();
      unregisterTabKind('file-browser');
    }
  });

  it.each([
    { otherBrowser: false, release: 'close', away: 'task-b' },
    { otherBrowser: true, release: 'close', away: 'task-b' },
    { otherBrowser: false, release: 'evict', away: 'task-b' },
    { otherBrowser: true, release: 'evict', away: 'task-b' },
    { otherBrowser: false, release: 'close', away: null },
  ])('keeps a live browser connected across task switches ($otherBrowser, away: $away) until $release', async ({ otherBrowser, release, away }) => {
    Object.assign(window.electronAPI, { onRsbBrowserFocusUrlBar: () => () => undefined });
    registerTabKind({
      kind: 'web-browser',
      menu: { kind: 'web-browser', labelKey: 'browser', icon: Globe, order: 1, enabled: true },
      TabPillTitle: () => createElement('span', null, 'browser'),
      TabBody: (props: TabKindBodyProps) => createElement(BrowserTabBody, { ...props, state: props.state as WebBrowserState }),
      defaultState: () => ({ url: 'https://example.test/', title: '', favicon: null, isAudible: false }),
    });
    const entry = browserWebviewPool.acquire('browser-a');
    Object.assign(entry.webview, {
      getURL: () => 'https://example.test/',
      getTitle: () => '',
      canGoBack: () => false,
      canGoForward: () => false,
      getWebContentsId: () => 101,
      setAudioMuted: () => undefined,
      executeJavaScript: async () => undefined,
    });
    if (otherBrowser) {
      const b = browserWebviewPool.acquire('browser-b');
      Object.assign(b.webview, {
        getURL: () => 'https://other.test/', getTitle: () => '',
        canGoBack: () => false, canGoForward: () => false,
        getWebContentsId: () => 102, setAudioMuted: () => undefined,
        executeJavaScript: async () => undefined,
      });
    }
    tabsIpc.list.mockImplementation(async ({ sessionId }: { sessionId: string }) => sessionId === 'task-a' ? {
      tabs: [{ id: 'browser-a', kind: 'web-browser', state: { url: 'https://example.test/' } }],
      activeTabId: 'browser-a',
    } : otherBrowser ? {
      tabs: [{ id: 'browser-b', kind: 'web-browser', state: { url: 'https://other.test/' } }],
      activeTabId: 'browser-b',
    } : { tabs: [], activeTabId: null });
    const props = { workdir: '/tmp/task-a', remoteHostId: null, isMac: true };
    const view = render(createElement(RightSidebarShell, { ...props, sessionId: 'task-a' }));
    try {
      await waitFor(() => expect(view.container.querySelector('[data-browser-tab-slot="browser-a"]')).not.toBeNull());
      const slot = view.container.querySelector<HTMLElement>('[data-browser-tab-slot="browser-a"]')!;
      const poolContainer = entry.wrapper.parentElement!;
      expect(poolContainer.id).toBe('browser-webview-pool');
      expect(slot.isConnected).toBe(true);
      const removedAncestors: Node[] = [];
      const observer = new MutationObserver((records) => {
        for (const record of records) for (const node of record.removedNodes) {
          if (node.contains(entry.wrapper)) removedAncestors.push(node);
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      for (let i = 0; i < 3; i++) {
        view.rerender(createElement(RightSidebarShell, { ...props, workdir: '/tmp/task-b', sessionId: away }));
        if (away) await waitFor(() => expect(getBucket(away).hydrated).toBe(true));
        expect(entry.wrapper.parentElement).toBe(poolContainer);
        expect(entry.wrapper.dataset.poolPresentation).toBe('parked');
        expect(entry.wrapper.closest('.hidden')).toBeNull();
        expect(slot.isConnected).toBe(true);
        expect(slot.closest('[aria-hidden="true"]')).not.toBeNull();
        view.rerender(createElement(RightSidebarShell, { ...props, sessionId: 'task-a' }));
        expect(entry.wrapper.parentElement).toBe(poolContainer);
        expect(slot.closest('[aria-hidden="true"]')).toBeNull();
      }
      await act(async () => { await Promise.resolve(); });
      observer.disconnect();
      expect(removedAncestors).toHaveLength(0);
      view.rerender(createElement(RightSidebarShell, { ...props, workdir: '/tmp/task-b', sessionId: away }));
      await act(async () => {
        entry.webview.dispatchEvent(Object.assign(new Event('page-title-updated'), { title: 'A in background' }));
      });
      expect(getBucket('task-a').tabs[0].state).toMatchObject({ title: 'A in background' });
      if (otherBrowser) expect(getBucket('task-b').tabs[0].state).not.toMatchObject({ title: 'A in background' });
      if (release === 'close') {
        await act(async () => { await closeTab('task-a', 'browser-a'); });
      } else {
        act(() => { for (let i = 0; i < 5; i++) browserWebviewPool.acquire('pressure-' + i); });
      }
      expect(browserWebviewPool.peek('browser-a')).toBeNull();
      expect(entry.wrapper.isConnected).toBe(false);
      expect(slot.isConnected).toBe(false);
      if (release === 'evict') {
        view.rerender(createElement(RightSidebarShell, { ...props, sessionId: 'task-a' }));
        await waitFor(() => expect(browserWebviewPool.peek('browser-a')).not.toBeNull());
        const restored = browserWebviewPool.peek('browser-a')!;
        expect(restored.wrapper).not.toBe(entry.wrapper);
        expect(restored.webview.getAttribute('src')).toBe('https://example.test/');
        expect(browserWebviewPool.inspectTabIds().length).toBeLessThanOrEqual(5);
      }
    } finally {
      view.unmount();
      browserWebviewPool.releaseAll();
      unregisterTabKind('web-browser');
    }
  });

  it.each(['task switch', 'sidebar hide'] as const)(
    'closes the retained browser More portal on %s without restoring hidden focus',
    async (transition) => {
      Object.assign(window.electronAPI, { onRsbBrowserFocusUrlBar: () => () => undefined });
      registerTabKind({
        kind: 'web-browser',
        menu: { kind: 'web-browser', labelKey: 'browser', icon: Globe, order: 1, enabled: true },
        TabPillTitle: () => createElement('span', null, 'browser'),
        TabBody: (props: TabKindBodyProps) =>
          createElement(BrowserTabBody, { ...props, state: props.state as WebBrowserState }),
        defaultState: () => ({
          url: 'https://example.test/',
          title: '',
          favicon: null,
          isAudible: false,
        }),
      });
      const entry = browserWebviewPool.acquire('browser-a');
      Object.assign(entry.webview, {
        getURL: () => 'https://example.test/',
        getTitle: () => '',
        canGoBack: () => false,
        canGoForward: () => false,
        getWebContentsId: () => 101,
        setAudioMuted: () => undefined,
        executeJavaScript: async () => undefined,
      });
      tabsIpc.list.mockImplementation(async ({ sessionId }: { sessionId: string }) =>
        sessionId === 'task-a'
          ? {
              tabs: [{ id: 'browser-a', kind: 'web-browser', state: { url: 'https://example.test/' } }],
              activeTabId: 'browser-a',
            }
          : { tabs: [], activeTabId: null },
      );
      const props = {
        sessionId: 'task-a',
        workdir: '/tmp/task-a',
        remoteHostId: null,
        isMac: true,
        shellVisible: true,
      };
      const view = render(createElement(RightSidebarShell, props));
      const nextTaskInput = document.createElement('input');
      document.body.append(nextTaskInput);
      try {
        let trigger = await screen.findByRole('button', { name: 'rightSidebar.browser.moreTools' });
        const poolContainer = entry.wrapper.parentElement;
        expect(poolContainer?.id).toBe('browser-webview-pool');
        act(() => trigger.focus());
        fireEvent.keyDown(trigger, { key: 'Enter' });
        const firstMenu = await screen.findByRole('menu');
        expect(view.container.contains(firstMenu)).toBe(false);
        fireEvent.keyDown(firstMenu, { key: 'Escape' });
        await waitFor(() => expect(firstMenu.isConnected).toBe(false));
        await waitFor(() => expect(document.activeElement).toBe(trigger));

        fireEvent.keyDown(trigger, { key: 'Enter' });
        const menu = await screen.findByRole('menu');
        view.rerender(createElement(
          RightSidebarShell,
          transition === 'task switch'
            ? { ...props, sessionId: 'task-b', workdir: '/tmp/task-b' }
            : { ...props, shellVisible: false },
        ));
        act(() => nextTaskInput.focus());
        await waitFor(() => expect(menu.isConnected).toBe(false));
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(document.activeElement).toBe(nextTaskInput);
        expect(entry.wrapper.parentElement).toBe(poolContainer);
        expect(entry.wrapper.isConnected).toBe(true);

        view.rerender(createElement(RightSidebarShell, props));
        trigger = screen.getByRole('button', { name: 'rightSidebar.browser.moreTools' });
        expect(screen.queryByRole('menu')).toBeNull();
        expect(trigger.getAttribute('data-state')).toBe('closed');
        expect(entry.wrapper.parentElement).toBe(poolContainer);
        fireEvent.keyDown(trigger, { key: 'Enter' });
        expect(await screen.findByRole('menu')).toBeTruthy();
      } finally {
        view.unmount();
        nextTaskInput.remove();
        browserWebviewPool.releaseAll();
        unregisterTabKind('web-browser');
      }
    },
  );

  function renderInteractionBrowser() {
    Object.assign(window.electronAPI, { onRsbBrowserFocusUrlBar: () => () => undefined });
    registerTabKind({
      kind: 'web-browser',
      menu: { kind: 'web-browser', labelKey: 'browser', icon: Globe, order: 1, enabled: true },
      TabPillTitle: () => createElement('span', null, 'browser'),
      TabBody: (props: TabKindBodyProps) =>
        createElement(BrowserTabBody, { ...props, state: props.state as WebBrowserState }),
      defaultState: () => ({ url: 'https://example.test/', title: '', favicon: null, isAudible: false }),
    });
    const entry = browserWebviewPool.acquire('browser-a');
    Object.assign(entry.webview, {
      getURL: () => 'https://example.test/', getTitle: () => '',
      canGoBack: () => false, canGoForward: () => false,
      getWebContentsId: () => 101, setAudioMuted: () => undefined,
      executeJavaScript: async () => undefined,
    });
    tabsIpc.list.mockImplementation(async ({ sessionId }: { sessionId: string }) =>
      sessionId === 'task-a'
        ? { tabs: [{ id: 'browser-a', kind: 'web-browser', state: { url: 'https://example.test/' } }], activeTabId: 'browser-a' }
        : { tabs: [], activeTabId: null },
    );
    const props = { sessionId: 'task-a', workdir: '/tmp/task-a', remoteHostId: null, isMac: true, shellVisible: true };
    const view = render(createElement(RightSidebarShell, props));
    const hide = (transition: 'task switch' | 'sidebar hide') => view.rerender(createElement(
      RightSidebarShell, transition === 'task switch'
        ? { ...props, sessionId: 'task-b', workdir: '/tmp/task-b' }
        : { ...props, shellVisible: false },
    ));
    const show = () => view.rerender(createElement(RightSidebarShell, props));
    return { entry, view, hide, show };
  }

  it('drops pending audio work when a parked guest is released and replaced', async () => {
    const { entry, view, show } = renderInteractionBrowser();
    const isAudioMuted = vi.fn(() => { throw new Error('The WebView must be attached to the DOM'); });
    const setAudioMuted = vi.fn();
    Object.assign(entry.webview, { isAudioMuted, setAudioMuted });
    try {
      await screen.findByRole('button', { name: 'https://example.test/' });
      view.rerender(null);
      expect(isAudioMuted).toHaveBeenCalled();
      browserWebviewPool.release('browser-a');
      const replacement = browserWebviewPool.acquire('browser-a');
      Object.assign(entry.webview, { isAudioMuted: () => false });
      Object.assign(replacement.webview, {
        getURL: () => 'https://example.test/',
        isAudioMuted: () => true,
        setAudioMuted,
      });
      entry.webview.dispatchEvent(new Event('dom-ready'));
      show();
      await screen.findByRole('button', { name: 'https://example.test/' });
      expect(replacement.webview.isConnected).toBe(true);
      expect(setAudioMuted).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      browserWebviewPool.releaseAll();
      unregisterTabKind('web-browser');
    }
  });

  it.each([false, true])('keeps a background page muted across settings until its task returns (initial mute: %s)', async (initialMute) => {
    const { entry, view, hide, show } = renderInteractionBrowser();
    let muted = initialMute;
    const loadURL = vi.fn();
    const reload = vi.fn();
    Object.assign(entry.webview, {
      isAudioMuted: () => muted,
      setAudioMuted: (value: boolean) => { muted = value; },
      loadURL,
      reload,
    });
    try {
      await screen.findByRole('button', { name: 'https://example.test/' });
      hide('task switch');
      await waitFor(() => expect(getBucket('task-b').hydrated).toBe(true));
      expect(muted).toBe(true);

      view.rerender(null);
      expect(entry.webview.isConnected).toBe(true);
      expect(muted).toBe(true);
      hide('task switch');
      expect(view.container.querySelector('[data-browser-tab-slot="browser-a"]')).toBeNull();
      expect(muted).toBe(true);

      show();
      await screen.findByRole('button', { name: 'https://example.test/' });
      expect(browserWebviewPool.peek('browser-a')?.webview).toBe(entry.webview);
      expect(muted).toBe(initialMute);
      expect(loadURL).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      browserWebviewPool.releaseAll();
      unregisterTabKind('web-browser');
    }
  });

  it.each(['task switch', 'sidebar hide'] as const)(
    'cancels retained address editing on %s without background navigation', async (transition) => {
      const { entry, view, hide, show } = renderInteractionBrowser();
      const external = document.createElement('input');
      document.body.append(external);
      try {
        await screen.findByRole('button', { name: 'https://example.test/' });
        const slot = entry.wrapper.parentElement;
        const originalSrc = entry.webview.getAttribute('src');
        fireEvent.click(screen.getByRole('button', { name: 'https://example.test/' }));
        const address = view.container.querySelector('input')!;
        await waitFor(() => expect(document.activeElement).toBe(address));
        fireEvent.change(address, { target: { value: 'https://unfinished.test/' } });
        hide(transition);
        expect(view.container.querySelector('input')).toBeNull();
        expect(getBucket('task-a').tabs[0].state).toMatchObject({ url: 'https://example.test/' });
        expect(entry.webview.getAttribute('src')).toBe(originalSrc);
        show();
        expect(view.container.querySelector('input')).toBeNull();
        expect(entry.wrapper.parentElement).toBe(slot);
        expect(entry.wrapper.isConnected).toBe(true);

        for (const [value, key, want] of [
          ['https://clicked.test/', 'blur', 'https://clicked.test/'],
          ['https://entered.test/', 'Enter', 'https://entered.test/'],
          ['google', 'Ctrl+Enter', 'https://www.google.com'],
        ]) {
          fireEvent.click(screen.getByRole('button', { name: (getBucket('task-a').tabs[0].state as WebBrowserState).url }));
          const input = view.container.querySelector('input')!;
          await waitFor(() => expect(document.activeElement).toBe(input));
          fireEvent.change(input, { target: { value } });
          if (key === 'blur') act(() => external.focus());
          else fireEvent.keyDown(input, { key: 'Enter', ctrlKey: key === 'Ctrl+Enter' });
          expect(getBucket('task-a').tabs[0].state).toMatchObject({ url: want });
          expect(entry.webview.getAttribute('src')).toBe(want);
        }
      } finally {
        view.unmount(); external.remove();
        browserWebviewPool.releaseAll(); unregisterTabKind('web-browser');
      }
    },
  );

  it.each(['task switch', 'sidebar hide'] as const)(
    'removes the real guest comment blocker on %s while retaining its host', async (transition) => {
      await import('../../../../preload/browserCommentPreload');
      let overlay: ShadowRoot | undefined;
      const attachShadow = Element.prototype.attachShadow;
      const shadowSpy = vi.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (this: Element, init) {
        const shadow = attachShadow.call(this, init);
        if (init.mode === 'closed') overlay = shadow;
        return shadow;
      });
      const target = document.createElement('button');
      target.textContent = 'Guest target';
      document.body.append(target);
      const oldHitTest = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint');
      Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [target] });
      const { entry, view, hide, show } = renderInteractionBrowser();
      Object.assign(entry.webview, { send: (channel: string, envelope: unknown) => {
        const handler = commentIpc.listeners.get(channel);
        if (!handler) throw new Error('Missing guest command: ' + channel);
        handler({}, envelope);
      } });
      commentIpc.sendToHost.mockImplementation((channel: string, payload: unknown) => {
        entry.webview.dispatchEvent(Object.assign(new Event('ipc-message'), { channel, args: [payload] }));
      });
      try {
        await screen.findByRole('button', { name: 'https://example.test/' });
        const slot = entry.wrapper.parentElement;
        const src = entry.webview.getAttribute('src');
        fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.browser.comment' }));
        await screen.findByText('rightSidebar.browser.commentModeHint');
        const blocker = overlay!.querySelector<HTMLElement>('.blocker')!;
        const click = new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 });
        fireEvent(blocker, click);
        expect(click.defaultPrevented).toBe(true);
        const editor = await screen.findByPlaceholderText('rightSidebar.browser.commentPlaceholder');
        fireEvent.change(editor, { target: { value: 'Keep my unfinished comment' } });
        const selectionMessage = commentIpc.sendToHost.mock.calls.find(
          ([channel]) => channel === BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL,
        )!;
        hide(transition);
        await waitFor(() => expect(blocker.isConnected).toBe(false));
        act(() => commentIpc.sendToHost(...selectionMessage));
        expect(screen.queryByPlaceholderText('rightSidebar.browser.commentPlaceholder')).toBeNull();
        const staleClick = new MouseEvent('click', { bubbles: true, cancelable: true });
        fireEvent(blocker, staleClick);
        expect(staleClick.defaultPrevented).toBe(false);
        expect(entry.wrapper.parentElement).toBe(slot);
        expect(entry.wrapper.isConnected).toBe(true);
        expect(entry.webview.getAttribute('src')).toBe(src);
        show();
        expect(screen.queryByRole('button', { name: 'rightSidebar.browser.exitCommentMode' })).toBeNull();
        expect(screen.queryByPlaceholderText('rightSidebar.browser.commentPlaceholder')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.browser.comment' }));
        await screen.findByText('rightSidebar.browser.commentModeHint');
        fireEvent.click(overlay!.querySelector('.blocker')!, { clientX: 20, clientY: 30 });
        expect((await screen.findByPlaceholderText('rightSidebar.browser.commentPlaceholder') as HTMLTextAreaElement).value).toBe('Keep my unfinished comment');
      } finally {
        view.unmount();
        commentIpc.listeners.get(BROWSER_COMMENT_EXIT_MODE_CHANNEL)?.({}, { requestId: 'test-cleanup' });
        commentIpc.sendToHost.mockReset();
        shadowSpy.mockRestore(); target.remove();
        if (oldHitTest) Object.defineProperty(document, 'elementsFromPoint', oldHitTest);
        else Reflect.deleteProperty(document, 'elementsFromPoint');
        browserWebviewPool.releaseAll(); unregisterTabKind('web-browser');
      }
    },
  );

  it('clears the active browser session only when a visible detached shell is hidden', async () => {
    const setActiveSession = window.electronAPI.rsbBrowserBridge.setActiveSession;
    const view = render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        shellVisible: false,
        isMac: true,
      }),
    );

    await waitFor(() => expect(tabsIpc.list).toHaveBeenCalledWith({ sessionId: 's1' }));
    expect(setActiveSession).not.toHaveBeenCalled();

    view.rerender(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        shellVisible: true,
        isMac: true,
      }),
    );

    await waitFor(() => expect(setActiveSession).toHaveBeenCalledWith({ sessionId: 's1' }));

    view.rerender(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        shellVisible: false,
        isMac: true,
      }),
    );

    await waitFor(() => expect(setActiveSession).toHaveBeenCalledWith({ sessionId: null }));
  });

  it('hides a persisted Subagents-only sidebar for non-Pi tasks without deleting the tab', async () => {
    const onAllTabsClosed = vi.fn();
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [{ id: 'tab-subagents', kind: 'subagents', state: null }],
      activeTabId: 'tab-subagents',
    });

    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        shellVisible: true,
        isMac: true,
        subagentsAvailable: false,
        onAllTabsClosed,
      }),
    );

    await waitFor(() => expect(onAllTabsClosed).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('rightSidebar.tabs.kinds.subagents')).toBeNull();
    expect(tabsIpc.close).not.toHaveBeenCalled();
    expect(tabsIpc.setActive).toHaveBeenCalledWith({ sessionId: 's1', id: null });
  });

  it('collapses an unavailable retired-only sidebar without deleting its history', async () => {
    const onAllTabsClosed = vi.fn();
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [{ id: 'old-simulator', kind: 'ios-simulator', state: null }],
      activeTabId: 'old-simulator',
    });
    const view = render(createElement(RightSidebarShell, {
      sessionId: 's1', workdir: '/tmp/repo', remoteHostId: null,
      shellVisible: true, isMac: true, subagentsAvailable: false, onAllTabsClosed,
    }));
    await waitFor(() => expect(onAllTabsClosed).toHaveBeenCalledTimes(1));
    expect(tabsIpc.close).not.toHaveBeenCalled();
    expect(getBucket('s1').tabs.map(tab => tab.id)).toEqual(['old-simulator']);
    view.unmount();
  });

  it('keeps visited task trees independent and releases closed, least recent and idle pages', async () => {
    const panel = await import('@/cindy-brain/ghostPanelBody');
    const loadTree = vi.fn();
    const body = vi.spyOn(panel, 'GhostWebviewBody').mockImplementation(({ query }) => {
      useEffect(() => { loadTree(query); }, [query]);
      return createElement('details', { 'data-testid': query });
    });
    installedGhostsMock.list = [{
      manifest: { id: 'alpha', name: 'Alpha', taskView: { html: 'task.html' } },
      enabled: true, dir: '/fixture/alpha',
    }];
    tabsIpc.list.mockImplementation(async ({ sessionId }: { sessionId: string }) => ({
      tabs: [{ id: sessionId, kind: 'plugin-task', state: { instanceId: 'alpha' } }],
      activeTabId: sessionId,
    }));
    const shell = (sessionId: string) => createElement(RightSidebarShell, {
      sessionId, workdir: '/fixture', remoteHostId: null, deviceLinkDeviceId: null, isMac: true,
    });
    let deleted!: (sessionId: string) => void;
    Object.assign(window.electronAPI.localDb, {
      sessionsPush: {
        onPatched(callback: (payload: { sessionId: string; patch: { status: string } }) => void) {
          deleted = sessionId => callback({ sessionId, patch: { status: 'deleted' } });
          return () => {};
        },
      },
    });
    const view = render(shell('a'));
    try {
      const a = await screen.findByTestId('session=a');
      a.setAttribute('open', '');
      a.scrollTop = 42;
      vi.useFakeTimers();
      const visit = async (id: string) => {
        await act(async () => { view.rerender(shell(id)); });
        return screen.getByTestId('session=' + id);
      };
      const b = await visit('b');
      b.scrollTop = 13;
      expect(a.closest('[aria-hidden=true]')).toBeTruthy();
      expect(await visit('a')).toBe(a);
      expect(a.scrollTop).toBe(42);
      expect(a.hasAttribute('open')).toBe(true);
      expect(b.scrollTop).toBe(13);
      expect(b.hasAttribute('open')).toBe(false);
      expect(loadTree).toHaveBeenCalledTimes(2);
      const c = await visit('c');
      await visit('d');
      expect(b.isConnected).toBe(false);
      expect(a.isConnected).toBe(true);
      await act(async () => { await closeTab('c', 'c'); });
      expect(c.isConnected).toBe(false);
      act(() => vi.advanceTimersByTime(60_000));
      expect(a.isConnected).toBe(false);
      expect(await visit('a')).not.toBe(a);
      expect(loadTree).toHaveBeenCalledTimes(5);
      act(() => deleted('d'));
      expect(screen.queryByTestId('session=d')).toBeNull();
      act(() => deleted('a'));
      expect(screen.queryByTestId('session=a')).toBeNull();
      expect(loadTree).toHaveBeenCalledTimes(5);
    } finally {
      view.unmount();
      vi.useRealTimers();
      body.mockRestore();
    }
  });

  it('mounts approved resource task UI only for a confirmed local task', async () => {
    const ui = await import('@/cindy-brain/PluginUiView');
    const resource = vi.spyOn(ui, 'PluginUiView').mockImplementation(() => createElement('div', { 'data-testid': 'resource-task-body' }));
    try {

      const ghost = { enabled: true, dir: '/fixture/planner', uiCapabilityApproved: true,
        approval: { state: 'approved', revision: 'one' }, manifest: { id: 'planner', name: 'Planner', mcpApps: {
          ui: { resources: [{ uri: 'ui://board', file: 'board.html' }], tools: {} },
          host: { views: [{ id: 'board', title: 'Board', resourceUri: 'ui://board', scope: 'task' }] },
        } } };

      installedGhostsMock.list = [ghost];
      tabsIpc.list.mockResolvedValueOnce({ tabs: [{ id: 'resource', kind: 'plugin-task', state: { instanceId: 'planner', resourceViewId: 'board' } }], activeTabId: 'resource' });
      const props = { sessionId: 's1', workdir: '/tmp/repo', remoteHostId: null, deviceLinkDeviceId: null as string | null, isMac: true };
      const view = render(createElement(RightSidebarShell, props));
      await waitFor(() => expect(screen.getByTestId('resource-task-body')).toBeTruthy());
      expect(document.querySelector('webview')).toBeNull();
      Object.assign(ghost.manifest, { taskView: { html: 'task.html', remote: true } });
      view.rerender(createElement(RightSidebarShell, { ...props, deviceLinkDeviceId: 'other-device' }));
      await waitFor(() => expect(screen.queryByTestId('resource-task-body')).toBeNull());
      expect(document.querySelector('webview')).toBeNull();
    } finally { resource.mockRestore(); }
  });

  it.each([
    { device: null, mixed: false }, { device: 'other-device', mixed: false },
    { device: null, mixed: true }, { device: 'other-device', mixed: true },
  ])('preserves plugin task selection until ownership resolves ($device, mixed=$mixed)', async ({ device, mixed }) => {
    installedGhostsMock.list = [{
      manifest: { id: 'alpha', name: 'Alpha', taskView: { html: 'task.html', title: 'Task Page' } },
      enabled: true, dir: '/tmp/alpha',
    }];
    const onAllTabsClosed = vi.fn();
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        ...(mixed ? [{ id: 'files', kind: 'file-browser', state: null }] : []),
        { id: 'plugin-task', kind: 'plugin-task', state: { instanceId: 'alpha' } },
      ], activeTabId: 'plugin-task',
    });
    const props = {
      sessionId: 's1', workdir: '/tmp/repo', remoteHostId: null, isMac: true, onAllTabsClosed,
    };
    const view = render(createElement(RightSidebarShell, props));
    await waitFor(() => expect(getBucket('s1').hydrated).toBe(true));
    expect(screen.getByText('Task Page')).toBeTruthy();
    expect(onAllTabsClosed).not.toHaveBeenCalled();
    expect(tabsIpc.setActive).not.toHaveBeenCalled();
    expect(document.querySelector('webview')).toBeNull();
    view.rerender(createElement(RightSidebarShell, { ...props, deviceLinkDeviceId: device }));
    if (device === null) {
      await waitFor(() => expect(document.querySelector('webview')?.getAttribute('src')).toBe('cindy-ghost://alpha/task.html?session=s1'));
      expect(getBucket('s1').activeTabId).toBe('plugin-task');
      expect(onAllTabsClosed).not.toHaveBeenCalled();
      expect(tabsIpc.setActive).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(screen.queryByText('Task Page')).toBeNull());
      expect(document.querySelector('webview')).toBeNull();
      expect(onAllTabsClosed).toHaveBeenCalledTimes(mixed ? 0 : 1);
    }
    expect(tabsIpc.close).not.toHaveBeenCalled();
  });

  it('keeps a persisted Subagents-only sidebar intact while Pi eligibility is loading', async () => {
    const onAllTabsClosed = vi.fn();
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [{ id: 'tab-subagents', kind: 'subagents', state: null }],
      activeTabId: 'tab-subagents',
    });

    const view = render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        shellVisible: true,
        isMac: true,
        onAllTabsClosed,
      }),
    );

    await waitFor(() => expect(tabsIpc.list).toHaveBeenCalledWith({ sessionId: 's1' }));
    expect(onAllTabsClosed).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.kinds.subagents')).toBeTruthy());
    expect(tabsIpc.setActive).not.toHaveBeenCalled();

    view.rerender(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        shellVisible: true,
        isMac: true,
        subagentsAvailable: true,
        onAllTabsClosed,
      }),
    );

    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.kinds.subagents')).toBeTruthy());
    expect(onAllTabsClosed).not.toHaveBeenCalled();
    expect(tabsIpc.close).not.toHaveBeenCalled();
    expect(getBucket('s1').activeTabId).toBe('tab-subagents');
    expect(tabsIpc.setActive).not.toHaveBeenCalled();
  });

  it('keeps the restored active Subagents tab when eligibility resolves after a mixed-tab cold load', async () => {
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-files', kind: 'file-browser', state: null },
        { id: 'tab-subagents', kind: 'subagents', state: null },
      ],
      activeTabId: 'tab-subagents',
    });

    const view = render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        shellVisible: true,
        isMac: true,
      }),
    );

    await waitFor(() => expect(tabsIpc.list).toHaveBeenCalledWith({ sessionId: 's1' }));
    expect(tabsIpc.setActive).not.toHaveBeenCalled();
    expect(getBucket('s1').activeTabId).toBe('tab-subagents');

    view.rerender(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        shellVisible: true,
        isMac: true,
        subagentsAvailable: true,
      }),
    );

    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.kinds.subagents')).toBeTruthy());
    expect(getBucket('s1').activeTabId).toBe('tab-subagents');
    expect(tabsIpc.setActive).not.toHaveBeenCalled();
  });

  it('still reconciles the active marker once eligibility resolves to unavailable', async () => {
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-files', kind: 'file-browser', state: null },
        { id: 'tab-subagents', kind: 'subagents', state: null },
      ],
      activeTabId: 'tab-subagents',
    });

    const view = render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        shellVisible: true,
        isMac: true,
      }),
    );

    await waitFor(() => expect(tabsIpc.list).toHaveBeenCalledWith({ sessionId: 's1' }));

    view.rerender(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        shellVisible: true,
        isMac: true,
        subagentsAvailable: false,
      }),
    );

    await waitFor(() =>
      expect(tabsIpc.setActive).toHaveBeenCalledWith({ sessionId: 's1', id: 'tab-files' }),
    );
    expect(screen.queryByText('rightSidebar.tabs.kinds.subagents')).toBeNull();
    expect(tabsIpc.close).not.toHaveBeenCalled();
  });

  it('mounts only the active body first, then idle-mounts and keeps the rest alive', async () => {
    const idleCallbacks: Array<{ id: number; callback: IdleRequestCallback }> = [];
    let nextIdleCallbackId = 0;
    Object.defineProperty(window, 'requestIdleCallback', {
      configurable: true,
      value: vi.fn((callback: IdleRequestCallback) => {
        const id = ++nextIdleCallbackId;
        idleCallbacks.push({ id, callback });
        return id;
      }),
    });
    Object.defineProperty(window, 'cancelIdleCallback', {
      configurable: true,
      value: vi.fn((id: number) => {
        const index = idleCallbacks.findIndex((entry) => entry.id === id);
        if (index >= 0) idleCallbacks.splice(index, 1);
      }),
    });
    const mountA = vi.fn();
    const unmountA = vi.fn();
    const mountB = vi.fn();
    const unmountB = vi.fn();
    const BodyA = () => {
      useEffect(() => {
        mountA();
        return unmountA;
      }, []);
      return createElement('div', { 'data-testid': 'body-a' });
    };
    const BodyB = () => {
      useEffect(() => {
        mountB();
        return unmountB;
      }, []);
      return createElement('div', { 'data-testid': 'body-b' });
    };
    const Pill = () => createElement('span');
    const Icon = (() => null) as unknown as LucideIcon;
    registerTabKind({
      kind: 'file-browser',
      menu: {
        kind: 'file-browser',
        labelKey: 'rightSidebar.tabs.kinds.fileBrowser',
        icon: Icon,
        order: 1,
        enabled: true,
      },
      TabPillTitle: Pill,
      TabBody: BodyA,
      defaultState: () => ({}),
    });
    registerTabKind({
      kind: 'terminal',
      menu: {
        kind: 'terminal',
        labelKey: 'rightSidebar.tabs.kinds.terminal',
        icon: Icon,
        order: 2,
        enabled: true,
      },
      TabPillTitle: Pill,
      TabBody: BodyB,
      defaultState: () => ({}),
    });
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-a', kind: 'file-browser', state: null },
        { id: 'tab-b', kind: 'terminal', state: null },
      ],
      activeTabId: 'tab-a',
    });

    try {
      const view = render(
        createElement(RightSidebarShell, {
          sessionId: 's1',
          workdir: '/tmp/repo',
          remoteHostId: null,
          isMac: true,
        }),
      );

      await waitFor(() => expect(screen.getByTestId('body-a')).toBeTruthy());
      expect(screen.queryByTestId('body-b')).toBeNull();
      expect(idleCallbacks).toHaveLength(1);

      act(() => {
        idleCallbacks.shift()?.callback({
          didTimeout: false,
          timeRemaining: () => 50,
        });
      });

      await waitFor(() => expect(screen.getByTestId('body-b')).toBeTruthy());
      expect(screen.getByTestId('body-a')).toBeTruthy();

      await act(async () => {
        await setActiveTab('s1', 'tab-b');
      });

      expect(screen.getByTestId('body-a')).toBeTruthy();
      expect(screen.getByTestId('body-b')).toBeTruthy();
      expect(mountA).toHaveBeenCalledOnce();
      expect(mountB).toHaveBeenCalledOnce();
      expect(unmountA).not.toHaveBeenCalled();
      expect(unmountB).not.toHaveBeenCalled();
      view.unmount();
    } finally {
      unregisterTabKind('file-browser');
      unregisterTabKind('terminal');
      delete (window as unknown as { requestIdleCallback?: unknown }).requestIdleCallback;
      delete (window as unknown as { cancelIdleCallback?: unknown }).cancelIdleCallback;
    }
  });

  it('cycles right sidebar tabs in strip order and wraps around', async () => {
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-file', kind: 'file-browser', state: null },
        { id: 'tab-terminal', kind: 'terminal', state: null },
      ],
      activeTabId: 'tab-terminal',
    });

    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
      }),
    );

    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.kinds.terminal')).toBeTruthy());
    dispatchShortcut('BracketRight', { metaKey: true, shiftKey: true });
    await waitFor(() =>
      expect(tabsIpc.setActive).toHaveBeenCalledWith({ sessionId: 's1', id: 'tab-file' }),
    );
  });

  it('does not cycle when the shell is hidden or only one tab exists', async () => {
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-file', kind: 'file-browser', state: null },
        { id: 'tab-terminal', kind: 'terminal', state: null },
      ],
      activeTabId: 'tab-file',
    });
    const { unmount } = render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        shellVisible: false,
        isMac: true,
        unifiedTopbar: true,
      }),
    );
    await waitFor(() =>
      expect(screen.getByText('rightSidebar.tabs.kinds.fileBrowser')).toBeTruthy(),
    );
    const hiddenShortcut = dispatchShortcut('BracketRight', { metaKey: true, shiftKey: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(hiddenShortcut.defaultPrevented).toBe(true);
    expect(tabsIpc.setActive).not.toHaveBeenCalled();
    unmount();

    tabsIpc.list.mockResolvedValueOnce({
      tabs: [{ id: 'tab-file', kind: 'file-browser', state: null }],
      activeTabId: 'tab-file',
    });
    render(
      createElement(RightSidebarShell, {
        sessionId: 's2',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
      }),
    );
    await waitFor(() =>
      expect(screen.getByText('rightSidebar.tabs.kinds.fileBrowser')).toBeTruthy(),
    );
    const singleTabShortcut = dispatchShortcut('BracketRight', { metaKey: true, shiftKey: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(singleTabShortcut.defaultPrevented).toBe(true);
    expect(tabsIpc.setActive).not.toHaveBeenCalled();
  });

  it('also works in the detached sidebar window path', async () => {
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-file', kind: 'file-browser', state: null },
        { id: 'tab-terminal', kind: 'terminal', state: null },
      ],
      activeTabId: 'tab-file',
    });

    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
      }),
    );

    await waitFor(() =>
      expect(screen.getByText('rightSidebar.tabs.kinds.fileBrowser')).toBeTruthy(),
    );
    dispatchShortcut('Tab', { ctrlKey: true });
    await waitFor(() =>
      expect(tabsIpc.setActive).toHaveBeenCalledWith({ sessionId: 's1', id: 'tab-terminal' }),
    );
  });

  it('cycles in both directions through the displayed order after pinning a middle tab', async () => {
    const sessionId = 'pin-cycle';
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'files', kind: 'file-browser', state: null },
        { id: 'browser', kind: 'web-browser', state: null },
        { id: 'terminal', kind: 'terminal', state: null },
      ],
      activeTabId: 'browser',
    });
    render(createElement(RightSidebarShell, {
      sessionId, workdir: '/tmp/repo', remoteHostId: null, isMac: true, unifiedTopbar: true,
    }));
    const browser = await screen.findByText('rightSidebar.tabs.kinds.browser');
    fireEvent.contextMenu(browser.closest('.group')!);
    fireEvent.click(screen.getByText('rightSidebar.tabs.pin'));
    dispatchShortcut('BracketRight', { metaKey: true, shiftKey: true });
    await waitFor(() => expect(getBucket(sessionId).activeTabId).toBe('files'));
    for (const id of ['browser', 'terminal']) {
      act(() => rsbBrowserCommandListeners.forEach((listener) => listener({ command: 'right-tab-prev' })));
      await waitFor(() => expect(getBucket(sessionId).activeTabId).toBe(id));
    }
    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.tabs.unpin' }));
  });

  it('cycles tabs from a focused webview guest command', async () => {
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-file', kind: 'file-browser', state: null },
        { id: 'tab-browser', kind: 'web-browser', state: null },
      ],
      activeTabId: 'tab-browser',
    });

    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
      }),
    );

    await waitFor(() => expect(rsbBrowserCommandListeners).toHaveLength(1));
    act(() => {
      rsbBrowserCommandListeners.forEach((listener) => listener({ command: 'right-tab-next' }));
    });
    await waitFor(() =>
      expect(tabsIpc.setActive).toHaveBeenCalledWith({ sessionId: 's1', id: 'tab-file' }),
    );
  });

  it('keeps the empty guide visible and uses the mac unified topbar', async () => {
    const { container } = render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
      }),
    );

    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.empty.title')).toBeTruthy());
    expect(tabsIpc.list).toHaveBeenCalledOnce();
    expect(tabsIpc.upsert).not.toHaveBeenCalled();
    expect(window.electronAPI.gitReview.summary as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
    expect(container.firstElementChild?.className).toContain('min-h-0');
    expect(container.firstElementChild?.className).toContain('overflow-hidden');
    expect(screen.queryByTestId('right-sidebar-tab-bar')).toBeNull();
    const topbar = screen.getByTestId('right-sidebar-unified-topbar');
    expect(topbar.className).toContain('h-[46px]');
    expect(topbar.className).toContain('shrink-0');
    expect(topbar.className).toContain('flex-none');
    const strip = screen.getByTestId('right-sidebar-tab-strip');
    expect(strip.className).toContain('flex-1');
    expect(strip.className).toContain('items-center');
    expect(screen.getByRole('button', { name: 'rightSidebar.tabs.addAria' })).toBeTruthy();
  });

  it('reserves the fullscreen ChromeActions area in the maximized unified topbar', async () => {
    installElectronApi(tabsIpc, true);
    const { rerender } = render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        reserveLeftChromeActions: true,
      }),
    );

    await waitFor(() => {
      const spacer = screen.getByTestId('right-sidebar-left-chrome-actions-spacer');
      expect(spacer.style.width).toBe(
        `${CHROME_ACTIONS_GEOMETRY.defaultLeft + CHROME_ACTIONS_GEOMETRY.clusterWidth}px`,
      );
    });
    const spacer = screen.getByTestId('right-sidebar-left-chrome-actions-spacer');
    expect(
      (spacer.style as CSSStyleDeclaration & { WebkitAppRegion: string }).WebkitAppRegion,
    ).toBe('no-drag');

    rerender(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        reserveLeftChromeActions: false,
      }),
    );
    expect(screen.queryByTestId('right-sidebar-left-chrome-actions-spacer')).toBeNull();
  });

  it('keeps the traffic-light offset when reserving ChromeActions outside fullscreen', async () => {
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        reserveLeftChromeActions: true,
      }),
    );

    const spacer = await screen.findByTestId('right-sidebar-left-chrome-actions-spacer');
    expect(spacer.style.width).toBe(
      `${CHROME_ACTIONS_GEOMETRY.macTrafficLightLeft + CHROME_ACTIONS_GEOMETRY.clusterWidth}px`,
    );
  });

  it('adds a no-drag hit hole when the unified topbar is the rail ChromeActions owner', async () => {
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        railChromeActionsHitHole: true,
      }),
    );

    const topbar = await screen.findByTestId('right-sidebar-unified-topbar');
    const hitHole = screen.getByTestId('right-sidebar-rail-chrome-actions-hit-hole');
    expect(topbar.contains(hitHole)).toBe(true);
    expect(hitHole.style.width).toBe(`${CHROME_ACTIONS_GEOMETRY.clusterWidth}px`);
    expect(
      (hitHole.style as CSSStyleDeclaration & { WebkitAppRegion: string }).WebkitAppRegion,
    ).toBe('no-drag');
    const spacer = screen.getByTestId('right-sidebar-rail-chrome-actions-spacer');
    expect(spacer.style.width).toBe(`${CHROME_ACTIONS_GEOMETRY.clusterWidth}px`);
    expect(
      (spacer.style as CSSStyleDeclaration & { WebkitAppRegion: string }).WebkitAppRegion,
    ).toBe('no-drag');
  });

  it('does not reserve rail ChromeActions space in fullscreen', async () => {
    installElectronApi(tabsIpc, true);
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        railChromeActionsHitHole: true,
      }),
    );

    await waitFor(() => expect(screen.getByTestId('right-sidebar-unified-topbar')).toBeTruthy());
    await waitFor(() => {
      expect(screen.queryByTestId('right-sidebar-rail-chrome-actions-hit-hole')).toBeNull();
      expect(screen.queryByTestId('right-sidebar-rail-chrome-actions-spacer')).toBeNull();
    });
  });

  it('keeps mac panel actions in the panel topbar without reserving a hidden show trigger', async () => {
    const onDetachTab = vi.fn();
    const onMaximize = vi.fn();
    const onCloseSidebar = vi.fn();
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [{ id: 'tab-pop', kind: 'file-browser', state: null }],
      activeTabId: 'tab-pop',
    });
    const { unmount } = render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        panelSide: 'left',
        onDetachTab,
        onMaximize,
        onCloseSidebar,
      }),
    );

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'rightSidebar.tabs.controls.detachAria' }),
      ).toBeTruthy(),
    );
    const actions = screen.getByTestId('right-sidebar-topbar-actions');
    expect(actions).toBeTruthy();
    screen.getByRole('button', { name: 'rightSidebar.tabs.controls.detachAria' }).click();
    expect(onDetachTab).toHaveBeenCalledWith('tab-pop');
    screen.getByRole('button', { name: 'rightSidebar.tabs.controls.maximizeAria' }).click();
    expect(onMaximize).toHaveBeenCalledOnce();
    screen.getByRole('button', { name: 'rightSidebar.tabs.controls.closeAria' }).click();
    expect(onCloseSidebar).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('right-sidebar-fixed-trigger-spacer')).toBeNull();
    unmount();
    _resetStore();

    const { unmount: unmountMax } = render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        panelSide: 'left',
        isMaximized: true,
        onDetachTab,
        onMaximize,
        onCloseSidebar,
      }),
    );
    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.empty.title')).toBeTruthy());
    expect(screen.getByTestId('right-sidebar-topbar-actions')).toBeTruthy();
    expect(screen.queryByTestId('right-sidebar-fixed-trigger-spacer')).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'rightSidebar.tabs.controls.detachAria' }),
    ).toBeNull();
    unmountMax();

    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        onDetachTab,
        onMaximize,
        onCloseSidebar,
      }),
    );
    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.empty.title')).toBeTruthy());
    expect(screen.getByTestId('right-sidebar-topbar-actions')).toBeTruthy();
    expect(screen.queryByTestId('right-sidebar-fixed-trigger-spacer')).toBeNull();
    expect(screen.getByRole('button', { name: 'rightSidebar.tabs.controls.closeAria' })).toBeTruthy();
  });

  it('keeps the existing 36px TabBar host on Windows', async () => {
    const onCloseSidebar = vi.fn();
    const onShowSidebar = vi.fn();
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: false,
        onCloseSidebar,
        onShowSidebar,
        onMaximize: vi.fn(),
        onDetachTab: vi.fn(),
      }),
    );

    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.empty.title')).toBeTruthy());
    expect(screen.queryByTestId('right-sidebar-unified-topbar')).toBeNull();
    const tabbar = screen.getByTestId('right-sidebar-tab-bar');
    expect(tabbar.className).toContain('h-[36px]');
    expect(tabbar.className).toContain('shrink-0');
    expect(tabbar.className).toContain('flex-none');
    expect(screen.getByTestId('right-sidebar-tab-strip').className).toContain('items-end');
    const collapseButton = screen.getByRole('button', {
      name: 'rightSidebar.tabs.controls.closeAria',
    });
    collapseButton.click();
    expect(onCloseSidebar).toHaveBeenCalledOnce();
    const showButton = screen.getByRole('button', {
      name: 'rightSidebar.tabs.controls.showAria',
    });
    showButton.click();
    expect(onShowSidebar).toHaveBeenCalledOnce();
    expect(showButton.getAttribute('aria-expanded')).toBe('true');
  });

  it('does not render the fixed show action while the Windows sidebar is already expanded', async () => {
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: false,
        onCloseSidebar: vi.fn(),
        onMaximize: vi.fn(),
        onDetachTab: vi.fn(),
      }),
    );

    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.empty.title')).toBeTruthy());
    expect(
      screen.queryByRole('button', { name: 'rightSidebar.tabs.controls.showAria' }),
    ).toBeNull();
    expect(
      screen.getByRole('button', { name: 'rightSidebar.tabs.controls.closeAria' }),
    ).toBeTruthy();
  });

  it('keeps the legacy TabBar without window controls for the detached mac window (no unifiedTopbar)', async () => {
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
      }),
    );

    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.empty.title')).toBeTruthy());
    expect(screen.queryByTestId('right-sidebar-unified-topbar')).toBeNull();
    const tabbar = screen.getByTestId('right-sidebar-tab-bar');
    expect(tabbar.className).toContain('h-[36px]');
    expect(screen.queryByLabelText('rightSidebar.tabs.controls.closeAria')).toBeNull();
  });

  it('fires onAllTabsClosed exactly once when the last tab is closed', async () => {
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-a', kind: 'file-browser', state: null },
        { id: 'tab-b', kind: 'terminal', state: null },
      ],
      activeTabId: 'tab-a',
    });
    const onAllTabsClosed = vi.fn();
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        onAllTabsClosed,
      }),
    );

    await waitFor(() =>
      expect(screen.getByText('rightSidebar.tabs.kinds.fileBrowser')).toBeTruthy(),
    );
    await act(async () => {
      await closeTab('s1', 'tab-a');
    });
    expect(onAllTabsClosed).not.toHaveBeenCalled();
    await act(async () => {
      await closeTab('s1', 'tab-b');
    });
    expect(onAllTabsClosed).toHaveBeenCalledTimes(1);
  });

  it('does not fire onAllTabsClosed for a session that is empty from the start', async () => {
    tabsIpc.list.mockResolvedValueOnce({ tabs: [], activeTabId: null });
    const onAllTabsClosed = vi.fn();
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        onAllTabsClosed,
      }),
    );

    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.empty.title')).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onAllTabsClosed).not.toHaveBeenCalled();
  });

  it('does not fire onAllTabsClosed when switching to an empty session', async () => {
    tabsIpc.list
      .mockResolvedValueOnce({
        tabs: [{ id: 'tab-a', kind: 'file-browser', state: null }],
        activeTabId: 'tab-a',
      })
      .mockResolvedValueOnce({ tabs: [], activeTabId: null });
    const onAllTabsClosed = vi.fn();
    const { rerender } = render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        onAllTabsClosed,
      }),
    );
    await waitFor(() =>
      expect(screen.getByText('rightSidebar.tabs.kinds.fileBrowser')).toBeTruthy(),
    );

    rerender(
      createElement(RightSidebarShell, {
        sessionId: 's2',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        onAllTabsClosed,
      }),
    );
    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.empty.title')).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onAllTabsClosed).not.toHaveBeenCalled();
  });

  it('reveals a task tab only while the attached shell hosts it', async () => {
    installedGhostsMock.list = [
      { manifest: { id: 'alpha', name: 'Alpha', panel: { html: 'p.html', title: 'Alpha Panel' } }, enabled: true },
    ];
    const globalTab = addGlobalPluginTab('alpha')!;
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-files', kind: 'file-browser', state: null },
        { id: 'tab-web', kind: 'web-browser', state: null },
      ],
      activeTabId: 'tab-files',
    });
    __setSidebarTabWindowsStateForTest({
      'tab-web': { windowId: 'w1', sessionId: 's1', open: true },
    });
    render(createElement(RightSidebarShell, {
      sessionId: 's1', workdir: '/tmp/repo', remoteHostId: null, isMac: true,
      unifiedTopbar: true,
    }));
    await waitFor(() => expect(getBucket('s1').hydrated).toBe(true));
    fireEvent.click(screen.getByText('rightSidebar.tabs.kinds.pluginView'));
    expect(getActiveGlobalTabId()).toBe(globalTab.id);
    act(() => requestRevealSessionTab('s1', 'tab-web'));
    expect(getActiveGlobalTabId()).toBe(globalTab.id);
    act(() => {
      setTabGroup('tab-left-optimistic', 'left');
      requestRevealSessionTab('s1', 'tab-left-optimistic');
    });
    expect(getActiveGlobalTabId()).toBe(globalTab.id);
    act(() => __setSidebarTabWindowsStateForTest({}));
    await waitFor(() => expect(document.querySelector('[data-sortable-id="tab-web"]')).toBeTruthy());
    act(() => requestRevealSessionTab('s1', 'tab-web'));
    expect(getActiveGlobalTabId()).toBeNull();
  });

  it('独立侧栏和弹出标签窗口仅为本机项目 PDF 显示目录并标记当前签', async () => {
    await import('../plugins/file-browser');
    tabsIpc.list.mockResolvedValue({
      tabs: [
        { id: 'east', kind: 'file-browser', state: { selectedFilePath: '东段/A.pdf' } },
        { id: 'west', kind: 'file-browser', state: { selectedFilePath: '西段/A.pdf' } },
      ],
      activeTabId: 'west',
    });
    const local = { sessionId: 's1', workdir: '/project', remoteHostId: null, isMac: false };
    const popped = { ...local, unifiedTopbar: true, hostedTabIds: new Set(['east', 'west']) };
    const checkLocal = () => {
      expect(screen.getByText('东段')).toBeTruthy();
      expect(screen.getByText('西段').closest('[data-keep-tab-visible]')).toBeTruthy();
    };
    try {
      const view = render(createElement(RightSidebarShell, local));
      await screen.findAllByText('A.pdf');
      checkLocal();
      view.rerender(createElement(RightSidebarShell, popped));
      checkLocal();
      for (const origin of [{ remoteHostId: 'remote' }, { deviceLinkDeviceId: 'paired' }, { workdir: '' }]) {
        view.rerender(createElement(RightSidebarShell, { ...popped, ...origin }));
        expect(screen.getAllByText('A.pdf')).toHaveLength(2);
        expect(screen.queryByText('西段')).toBeNull();
        expect(view.container.querySelector('[data-keep-tab-visible]')).toBeNull();
      }
    } finally {
      cleanup();
      unregisterTabKind('file-browser');
    }
  });

  it('selects only hosted tabs when a popped-out window receives a reveal request', async () => {
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-files', kind: 'file-browser', state: null },
        { id: 'tab-web', kind: 'web-browser', state: null },
      ],
      activeTabId: 'tab-files',
    });
    const selected = vi.fn();
    render(createElement(RightSidebarShell, {
      sessionId: 's1', workdir: '/tmp/repo', remoteHostId: null, isMac: true,
      hostedTabIds: new Set(['tab-files', 'tab-web']), onActiveTabChange: selected,
    }));
    await waitFor(() => expect(selected).toHaveBeenLastCalledWith('tab-web'));
    tabsIpc.setActive.mockClear();
    act(() => requestRevealSessionTab('s1', 'tab-files'));
    await waitFor(() => expect(selected).toHaveBeenLastCalledWith('tab-files'));
    act(() => requestRevealSessionTab('s1', 'foreign-tab'));
    expect(selected).toHaveBeenLastCalledWith('tab-files');
    expect(tabsIpc.setActive).not.toHaveBeenCalled();
  });

  it('hides popped-out tabs from the sidebar and keeps the solo window on its own tab', async () => {
    registerTabKind({
      kind: 'terminal',
      menu: { kind: 'terminal', labelKey: 'terminal', icon: Globe, order: 2, enabled: true },
      TabPillTitle: () => createElement('span', null, 'terminal-pill'),
      TabBody: () => createElement('div', null, 'terminal-body'),
      defaultState: () => ({}),
    });
    try {
      tabsIpc.list.mockResolvedValue({
        tabs: [
          { id: 'tab-files', kind: 'file-browser', state: null },
          { id: 'tab-term', kind: 'terminal', state: {} },
        ],
        activeTabId: 'tab-term',
      });
      const { unmount } = render(
        createElement(RightSidebarShell, {
          sessionId: 's1',
          workdir: '/tmp/repo',
          remoteHostId: null,
          isMac: true,
          unifiedTopbar: true,
          subagentsAvailable: false,
        }),
      );
      await waitFor(() => expect(screen.getByText('terminal-pill')).toBeTruthy());
      expect(screen.getByText('rightSidebar.tabs.kinds.fileBrowser')).toBeTruthy();

      act(() => {
        __setSidebarTabWindowsStateForTest({
          'tab-term': { windowId: 'w1', sessionId: 's1', open: true },
        });
      });
      await waitFor(() => expect(screen.queryByText('terminal-pill')).toBeNull());
      expect(screen.queryByText('terminal-body')).toBeNull();
      expect(screen.getByText('rightSidebar.tabs.kinds.fileBrowser')).toBeTruthy();
      await waitFor(() =>
        expect(tabsIpc.setActive).toHaveBeenCalledWith({ sessionId: 's1', id: 'tab-files' }),
      );
      expect(getBucket('s1').tabs).toHaveLength(2);

      act(() => {
        __setSidebarTabWindowsStateForTest({});
      });
      await waitFor(() => expect(screen.getByText('terminal-pill')).toBeTruthy());
      unmount();

      tabsIpc.setActive.mockClear();
      _resetStore();
      render(
        createElement(RightSidebarShell, {
          sessionId: 's1',
          workdir: '/tmp/repo',
          remoteHostId: null,
          isMac: true,
          subagentsAvailable: false,
          hostedTabIds: new Set(['tab-term']),
        }),
      );
      await waitFor(() => expect(screen.getByText('terminal-body')).toBeTruthy());
      expect(screen.getByTestId('right-sidebar-tab-bar')).toBeTruthy();
      expect(screen.getByText('terminal-pill')).toBeTruthy();
      expect(screen.queryByText('rightSidebar.tabs.empty.title')).toBeNull();
      expect(screen.queryByText('rightSidebar.tabs.kinds.fileBrowser')).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(tabsIpc.setActive).not.toHaveBeenCalled();
    } finally {
      unregisterTabKind('terminal');
    }
  });
});

describe('RightSidebarShell 跨 session popup 归属', () => {
  let tabsIpc: RightSidebarTabsIpcStub;
  let requests: Array<{
    visibility: SidebarVisibilityRequest;
    opts: SidebarVisibilityRequestOptions;
  }>;
  let unsubVisibility: () => void;

  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: vi.fn(),
    });
    _resetStore();
    _resetRsbBrowserBridgeForTests();
    _resetPopupRouterForTests();
    _resetNativePopupTabsForTests();
    _resetSidebarCommandsForTests();
    rsbBrowserCommandListeners = [];
    rsbBrowserPopupListeners = [];
    rsbNativePopupEventListeners = [];
    rsbNativePopupClaim.mockClear();
    rsbNativePopupClose.mockClear();
    eagerSpawnAndReport.mockClear();
    eagerSpawnAndReport.mockImplementation(async () => undefined);
    requests = [];
    unsubVisibility = onRequestRightSidebarVisibility((visibility, opts) => {
      requests.push({ visibility, opts });
    });
    tabsIpc = makeRightSidebarTabsIpc();
    installElectronApi(tabsIpc);
  });

  afterEach(() => {
    unsubVisibility();
    _resetSidebarCommandsForTests();
    _resetStore();
    _resetRsbBrowserBridgeForTests();
    _resetPopupRouterForTests();
    _resetNativePopupTabsForTests();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  function renderShell(): void {
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
      }),
    );
  }

  async function emitCrossSessionPopup(): Promise<void> {
    await waitFor(() => expect(rsbBrowserPopupListeners).toHaveLength(1));
    await act(async () => {
      rsbBrowserPopupListeners[0]({
        url: 'https://accounts.example.com/oauth',
        disposition: 'foreground-tab',
        openerTabId: 'tab-opener',
        openerSessionId: 's2',
      });
      await Promise.resolve();
    });
  }

  it('把 popup 落进 opener session,并以 userInitiated:false 请求展开', async () => {
    renderShell();
    await emitCrossSessionPopup();

    await waitFor(() => expect(getBucket('s2').tabs).toHaveLength(1));
    expect(getBucket('s1').tabs).toHaveLength(0);
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0].visibility).toBe('open');
    expect(requests[0].opts.sessionId).toBe('s2');
    expect(requests[0].opts.userInitiated).toBe(false);
  });

  it('native popup claim 原始 WebContents,不再 eagerSpawn 新 webview,并响应 window.close', async () => {
    renderShell();
    await waitFor(() => expect(rsbBrowserPopupListeners).toHaveLength(1));
    await act(async () => {
      rsbBrowserPopupListeners[0]({
        url: 'about:blank',
        disposition: 'foreground-tab',
        openerTabId: 'tab-opener',
        openerSessionId: 's1',
        nativePopupSurfaceId: 'surface-oauth',
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(getBucket('s1').tabs).toHaveLength(1));
    const tab = getBucket('s1').tabs[0];
    await waitFor(() => expect(rsbNativePopupClaim).toHaveBeenCalledTimes(1));
    expect(rsbNativePopupClaim).toHaveBeenCalledWith({
      surfaceId: 'surface-oauth',
      sessionId: 's1',
      tabId: tab.id,
    });
    expect(tab.state).toMatchObject({
      url: 'about:blank',
      nativePopupSurfaceId: 'surface-oauth',
    });
    expect(eagerSpawnAndReport).not.toHaveBeenCalled();

    await act(async () => {
      for (const listener of rsbNativePopupEventListeners) {
        listener({ surfaceId: 'surface-oauth', type: 'closed' });
      }
      await Promise.resolve();
    });
    await waitFor(() => expect(getBucket('s1').tabs).toHaveLength(0));
    expect(rsbNativePopupClose).toHaveBeenCalledWith({ surfaceId: 'surface-oauth' });
  });

  it('Shell 卸载(route 切换)后 popup 仍被常驻 router 路由,不丢事件', async () => {
    const view = render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
      }),
    );
    await waitFor(() => expect(rsbBrowserPopupListeners).toHaveLength(1));
    view.unmount();
    expect(rsbBrowserPopupListeners).toHaveLength(1);

    await act(async () => {
      rsbBrowserPopupListeners[0]({
        url: 'https://accounts.example.com/oauth',
        disposition: 'foreground-tab',
        openerTabId: 'tab-opener',
        openerSessionId: 's2',
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(getBucket('s2').tabs).toHaveLength(1));
    await waitFor(() => expect(eagerSpawnAndReport).toHaveBeenCalledTimes(1));
  });

  it('无归属 popup 在 Shell 卸载后回落到最后已知 session(不丢弃)', async () => {
    const view = render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
      }),
    );
    await waitFor(() => expect(rsbBrowserPopupListeners).toHaveLength(1));
    view.unmount();

    await act(async () => {
      rsbBrowserPopupListeners[0]({
        url: 'https://plain.example.com/page',
        disposition: 'foreground-tab',
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(getBucket('s1').tabs).toHaveLength(1));
  });

  it('当前 session 的 popup 也离屏物化并请求展开(折叠侧栏下 OAuth 不再卡死)', async () => {
    renderShell();
    await waitFor(() => expect(rsbBrowserPopupListeners).toHaveLength(1));
    await act(async () => {
      rsbBrowserPopupListeners[0]({
        url: 'https://accounts.example.com/oauth',
        disposition: 'foreground-tab',
        openerTabId: 'tab-opener',
        openerSessionId: 's1',
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(getBucket('s1').tabs).toHaveLength(1));
    await waitFor(() => expect(eagerSpawnAndReport).toHaveBeenCalledTimes(1));
    expect(eagerSpawnAndReport).toHaveBeenCalledWith(
      's1',
      getBucket('s1').tabs[0].id,
      'https://accounts.example.com/oauth',
    );
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0].visibility).toBe('open');
    expect(requests[0].opts.sessionId).toBe('s1');
    expect(requests[0].opts.userInitiated).toBe(false);
  });

  it('物化期间 tab 已被关掉时,不再请求展开(否则把"收起"翻回"展开")', async () => {
    eagerSpawnAndReport.mockImplementation(async (sessionId: string, tabId: string) => {
      await closeTab(sessionId, tabId);
    });

    renderShell();
    await emitCrossSessionPopup();

    await waitFor(() => expect(eagerSpawnAndReport).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(getBucket('s2').tabs).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });
});

describe('RightSidebarShell add-tab failure toast', () => {
  const toastError = vi.mocked(toast.error);
  let tabsIpc: RightSidebarTabsIpcStub;

  beforeEach(() => {
    toastError.mockClear();
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: vi.fn(),
    });
    _resetStore();
    _resetRsbBrowserBridgeForTests();
    _resetPopupRouterForTests();
    _resetNativePopupTabsForTests();
    _resetSidebarCommandsForTests();
    rsbBrowserCommandListeners = [];
    rsbBrowserPopupListeners = [];
    rsbNativePopupEventListeners = [];
    rsbNativePopupClaim.mockClear();
    rsbNativePopupClose.mockClear();
    eagerSpawnAndReport.mockClear();
    eagerSpawnAndReport.mockImplementation(async () => undefined);
    tabsIpc = makeRightSidebarTabsIpc();
    installElectronApi(tabsIpc);
  });

  afterEach(() => {
    _resetSidebarCommandsForTests();
    _resetStore();
    _resetRsbBrowserBridgeForTests();
    _resetPopupRouterForTests();
    _resetNativePopupTabsForTests();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  function renderShellWithTerminalKind(): void {
    registerTabKind({
      kind: 'terminal',
      menu: {
        kind: 'terminal',
        labelKey: 'rightSidebar.tabs.kinds.terminal',
        icon: (() => null) as unknown as LucideIcon,
        order: 1,
        enabled: true,
      },
      TabPillTitle: () => createElement('span'),
      TabBody: () => createElement('div'),
      defaultState: () => null,
    });
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        shellVisible: true,
        isMac: true,
      }),
    );
  }

  it.each([
    ['RIGHT_SIDEBAR_TOO_MANY_TABS', 'ipcError.RIGHT_SIDEBAR_TOO_MANY_TABS'],
    ['RIGHT_SIDEBAR_STATE_TOO_LARGE', 'ipcError.RIGHT_SIDEBAR_STATE_TOO_LARGE'],
    ['RIGHT_SIDEBAR_UNKNOWN_KIND', 'ipcError.RIGHT_SIDEBAR_UNKNOWN_KIND'],
  ])('toasts the %s message when addTab fails', async (code, expectedKey) => {
    tabsIpc.upsert.mockRejectedValueOnce(new Error(`[${code}] tab rejected`));
    try {
      renderShellWithTerminalKind();
      await waitFor(() => expect(tabsIpc.list).toHaveBeenCalledWith({ sessionId: 's1' }));
      const addButton = screen.getByRole('button', { name: 'rightSidebar.tabs.addAria' });
      vi.spyOn(addButton.parentElement as HTMLElement, 'getBoundingClientRect').mockReturnValue({
        x: 20,
        y: 20,
        top: 20,
        right: 44,
        bottom: 44,
        left: 20,
        width: 24,
        height: 24,
        toJSON: () => ({}),
      });
      fireEvent.pointerDown(addButton, { button: 0, ctrlKey: false });
      fireEvent.click(screen.getByRole('menuitem', { name: 'rightSidebar.tabs.kinds.terminal' }));
      await waitFor(() => expect(toastError).toHaveBeenCalledWith(expectedKey));
    } finally {
      unregisterTabKind('terminal');
    }
  });

  it('falls back to the generic addFailed toast for uncoded errors', async () => {
    tabsIpc.upsert.mockRejectedValueOnce(new Error('boom'));
    try {
      renderShellWithTerminalKind();
      await waitFor(() => expect(tabsIpc.list).toHaveBeenCalledWith({ sessionId: 's1' }));
      const addButton = screen.getByRole('button', { name: 'rightSidebar.tabs.addAria' });
      vi.spyOn(addButton.parentElement as HTMLElement, 'getBoundingClientRect').mockReturnValue({
        x: 20,
        y: 20,
        top: 20,
        right: 44,
        bottom: 44,
        left: 20,
        width: 24,
        height: 24,
        toJSON: () => ({}),
      });
      fireEvent.pointerDown(addButton, { button: 0, ctrlKey: false });
      fireEvent.click(screen.getByRole('menuitem', { name: 'rightSidebar.tabs.kinds.terminal' }));
      await waitFor(() => expect(toastError).toHaveBeenCalledWith('rightSidebar.tabs.addFailed'));
    } finally {
      unregisterTabKind('terminal');
    }
  });
});

describe('RightSidebarShell 全局页签跨任务存活', () => {
  let tabsIpc: RightSidebarTabsIpcStub;
  const lifecycle = { mounted: new Map<string, number>(), unmounted: new Map<string, number>() };
  const bump = (counts: Map<string, number>, key: string) =>
    counts.set(key, (counts.get(key) ?? 0) + 1);
  const mounted = (key: string) => lifecycle.mounted.get(key) ?? 0;
  const unmounted = (key: string) => lifecycle.unmounted.get(key) ?? 0;
  const bodyKey = (props: TabKindBodyProps) =>
    (props.state as { instanceId?: string } | null)?.instanceId ?? props.ctx.tabId;

  function LifecycleBody(props: TabKindBodyProps) {
    const key = bodyKey(props);
    useEffect(() => {
      bump(lifecycle.mounted, key);
      return () => {
        bump(lifecycle.unmounted, key);
      };
    }, [key]);
    return createElement('div', { 'data-testid': `body-${key}` });
  }

  const renderShell = (sessionId: string | null) =>
    createElement(RightSidebarShell, {
      sessionId,
      workdir: '/tmp/repo',
      remoteHostId: null,
      isMac: true,
      unifiedTopbar: true,
      subagentsAvailable: false,
    });

  function stubTaskTabs(
    tabsBySession: Record<string, Array<{ id: string; kind: string }>>,
    hold: Record<string, Promise<void>> = {},
  ) {
    tabsIpc.list.mockImplementation(async ({ sessionId }: { sessionId: string }) => {
      await hold[sessionId];
      const tabs = (tabsBySession[sessionId] ?? []).map((tab) => ({ ...tab, state: null }));
      return { tabs, activeTabId: tabs[0]?.id ?? null };
    });
  }

  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: vi.fn(),
    });
    _resetStore();
    _resetRsbBrowserBridgeForTests();
    _resetPopupRouterForTests();
    _resetNativePopupTabsForTests();
    rsbBrowserCommandListeners = [];
    rsbBrowserPopupListeners = [];
    rsbNativePopupEventListeners = [];
    lifecycle.mounted.clear();
    lifecycle.unmounted.clear();
    tabsIpc = makeRightSidebarTabsIpc();
    installElectronApi(tabsIpc);
    installedGhostsMock.list = ['alpha', 'beta'].map((id) => ({
      manifest: { id, name: id, panel: { html: 'p.html', title: id } },
      enabled: true,
    }));
    registerTabKind({
      kind: 'plugin-view',
      menu: { kind: 'plugin-view', labelKey: 'pluginView', icon: Globe, order: 90, enabled: true, hiddenFromMenu: true },
      TabPillTitle: ({ state }: { state: unknown }) =>
        createElement('span', null, `pill-${(state as { instanceId: string }).instanceId}`),
      TabBody: LifecycleBody,
      defaultState: () => ({ instanceId: '' }),
      hydrateState: (raw: unknown) => ({ instanceId: (raw as { instanceId?: string } | null)?.instanceId ?? '' }),
    });
    registerTabKind({
      kind: 'terminal',
      menu: { kind: 'terminal', labelKey: 'terminal', icon: Globe, order: 2, enabled: true },
      TabPillTitle: () => createElement('span', null, 'terminal-pill'),
      TabBody: LifecycleBody,
      defaultState: () => ({}),
    });
  });

  afterEach(() => {
    cleanup();
    unregisterTabKind('plugin-view');
    unregisterTabKind('terminal');
    unregisterTabKind('web-browser');
    _resetStore();
    _resetRsbBrowserBridgeForTests();
    _resetPopupRouterForTests();
    _resetNativePopupTabsForTests();
    __resetSidebarTabWindowsStateForTest();
    __resetGlobalTabsForTest();
    __resetTabGroupsForTest();
    window.localStorage.clear();
    installedGhostsMock.list = [];
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  async function mountTwoGlobalsOnTaskA(tabsBySession: Parameters<typeof stubTaskTabs>[0], hold?: Parameters<typeof stubTaskTabs>[1]) {
    addGlobalPluginTab('alpha');
    addGlobalPluginTab('beta');
    stubTaskTabs(tabsBySession, hold);
    const view = render(renderShell('task-a'));
    await waitFor(() => expect(getBucket('task-a').hydrated).toBe(true));
    fireEvent.click(screen.getByText('pill-alpha'));
    await waitFor(() => expect(mounted('beta')).toBe(1));
    expect(mounted('alpha')).toBe(1);
    return view;
  }


  it('keeps mounted global tabs alive across task a → b → a, while task tabs follow the task', async () => {
    const { rerender } = await mountTwoGlobalsOnTaskA({
      'task-a': [{ id: 'term-a', kind: 'terminal' }],
      'task-b': [{ id: 'term-b', kind: 'terminal' }],
    });
    await waitFor(() => expect(mounted('term-a')).toBe(1));

    rerender(renderShell('task-b'));
    await waitFor(() => expect(mounted('term-b')).toBe(1));
    expect(unmounted('term-a')).toBe(1);
    expect([mounted('alpha'), unmounted('alpha')]).toEqual([1, 0]);
    expect([mounted('beta'), unmounted('beta')]).toEqual([1, 0]);

    rerender(renderShell('task-a'));
    await waitFor(() => expect(mounted('term-a')).toBe(2));
    expect(unmounted('term-b')).toBe(1);
    expect([mounted('alpha'), unmounted('alpha')]).toEqual([1, 0]);
    expect([mounted('beta'), unmounted('beta')]).toEqual([1, 0]);
  });

  it('does not unmount global tabs while the target task bucket is still hydrating', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { rerender } = await mountTwoGlobalsOnTaskA(
      {
        'task-a': [{ id: 'term-a', kind: 'terminal' }],
        'task-b': [{ id: 'term-b', kind: 'terminal' }],
      },
      { 'task-b': gate },
    );
    await waitFor(() => expect(mounted('term-a')).toBe(1));

    rerender(renderShell('task-b'));
    expect(getBucket('task-b').hydrated).toBe(false);
    expect([unmounted('alpha'), unmounted('beta')]).toEqual([0, 0]);
    expect(screen.getByTestId('body-alpha')).toBeTruthy();
    expect(screen.getByTestId('body-beta')).toBeTruthy();
    expect(screen.queryByTestId('body-term-a')).toBeNull();
    expect(screen.queryByTestId('body-term-b')).toBeNull();

    await act(async () => release());
    await waitFor(() => expect(mounted('term-b')).toBe(1));
    expect([mounted('alpha'), unmounted('alpha')]).toEqual([1, 0]);
    expect([mounted('beta'), unmounted('beta')]).toEqual([1, 0]);
  });

  it('keeps mounted global tabs alive when the session id becomes null', async () => {
    const { rerender } = await mountTwoGlobalsOnTaskA({
      'task-a': [{ id: 'term-a', kind: 'terminal' }],
    });

    rerender(renderShell(null));
    expect([unmounted('alpha'), unmounted('beta')]).toEqual([0, 0]);
    expect(screen.getByTestId('body-alpha')).toBeTruthy();
    expect(screen.getByTestId('body-beta')).toBeTruthy();

    rerender(renderShell('task-a'));
    await waitFor(() => expect(getBucket('task-a').hydrated).toBe(true));
    expect([mounted('alpha'), unmounted('alpha')]).toEqual([1, 0]);
    expect([mounted('beta'), unmounted('beta')]).toEqual([1, 0]);
  });

  it('does not move global tab wrappers when browser tabs are retained or switch with the task', async () => {
    registerTabKind({
      kind: 'web-browser',
      menu: { kind: 'web-browser', labelKey: 'browser', icon: Globe, order: 1, enabled: true },
      TabPillTitle: () => createElement('span', null, 'browser-pill'),
      TabBody: LifecycleBody,
      defaultState: () => ({}),
    });
    const moved: string[] = [];
    const wrapperKey = (node: Node) =>
      node instanceof HTMLElement
        ? (node.querySelector('[data-testid="body-alpha"],[data-testid="body-beta"]')?.getAttribute('data-testid') ?? null)
        : null;
    const realInsertBefore = Node.prototype.insertBefore;
    const realAppendChild = Node.prototype.appendChild;
    Node.prototype.insertBefore = function (this: Node, node: Node, before: Node | null) {
      const key = node.parentNode ? wrapperKey(node) : null;
      if (key) moved.push(key);
      return realInsertBefore.call(this, node, before) as never;
    } as typeof Node.prototype.insertBefore;
    Node.prototype.appendChild = function (this: Node, node: Node) {
      const key = node.parentNode ? wrapperKey(node) : null;
      if (key) moved.push(key);
      return realAppendChild.call(this, node) as never;
    } as typeof Node.prototype.appendChild;
    try {
      const { rerender } = await mountTwoGlobalsOnTaskA({
        'task-a': [{ id: 'web-a', kind: 'web-browser' }],
        'task-b': [{ id: 'web-b', kind: 'web-browser' }],
      });
      await waitFor(() => expect(mounted('web-a')).toBe(1));
      browserWebviewPool.acquire('web-a');

      rerender(renderShell('task-b'));
      await waitFor(() => expect(mounted('web-b')).toBe(1));
      expect(unmounted('web-a')).toBe(0);
      expect([unmounted('alpha'), unmounted('beta')]).toEqual([0, 0]);
      expect(moved).toEqual([]);
    } finally {
      Node.prototype.insertBefore = realInsertBefore;
      Node.prototype.appendChild = realAppendChild;
      browserWebviewPool.releaseAll();
    }
  });

  it('skips idle pre-mounting for group-thread tabs and caps retained hidden thread mounts to three', async () => {
    registerTabKind({
      kind: 'group-thread',
      menu: { kind: 'group-thread', labelKey: 'thread', icon: Globe, order: 3, enabled: true, hiddenFromMenu: true },
      TabPillTitle: () => createElement('span', null, 'thread-pill'),
      TabBody: LifecycleBody,
      defaultState: () => ({}),
    });
    const idleCallbacks: Array<() => void> = [];
    const realRequestIdle = (window as unknown as { requestIdleCallback?: unknown }).requestIdleCallback;
    const realCancelIdle = (window as unknown as { cancelIdleCallback?: unknown }).cancelIdleCallback;
    Object.defineProperty(window, 'requestIdleCallback', {
      configurable: true,
      value: (cb: () => void) => {
        idleCallbacks.push(cb);
        return idleCallbacks.length;
      },
    });
    Object.defineProperty(window, 'cancelIdleCallback', {
      configurable: true,
      value: vi.fn(),
    });
    try {
      stubTaskTabs({
        'group-1': [
          { id: 't1', kind: 'group-thread' },
          { id: 't2', kind: 'group-thread' },
          { id: 't3', kind: 'group-thread' },
          { id: 't4', kind: 'group-thread' },
        ],
      });
      render(renderShell('group-1'));
      await waitFor(() => expect(mounted('t1')).toBe(1));
      act(() => {
        while (idleCallbacks.length > 0) idleCallbacks.shift()?.();
      });
      expect([mounted('t2'), mounted('t3'), mounted('t4')]).toEqual([0, 0, 0]);

      await act(async () => { await setActiveTab('group-1', 't2'); });
      await waitFor(() => expect(mounted('t2')).toBe(1));
      await act(async () => { await setActiveTab('group-1', 't3'); });
      await waitFor(() => expect(mounted('t3')).toBe(1));
      expect(unmounted('t1')).toBe(0);

      await act(async () => { await setActiveTab('group-1', 't4'); });
      await waitFor(() => expect(mounted('t4')).toBe(1));
      await waitFor(() => expect(unmounted('t1')).toBe(1));
      expect([unmounted('t2'), unmounted('t3'), unmounted('t4')]).toEqual([0, 0, 0]);
    } finally {
      unregisterTabKind('group-thread');
      Object.defineProperty(window, 'requestIdleCallback', { configurable: true, value: realRequestIdle });
      Object.defineProperty(window, 'cancelIdleCallback', { configurable: true, value: realCancelIdle });
    }
  });
});
