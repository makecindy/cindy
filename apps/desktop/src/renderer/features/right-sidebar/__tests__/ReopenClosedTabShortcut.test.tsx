// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Globe } from 'lucide-react';
import type { AppShortcutOverrides } from '../../../../shared/appShortcuts';

const toastMock = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/i18n', () => ({
  i18n: {
    t: (key: string) => key,
  },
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
  toast: toastMock,
}));

vi.mock('../plugins', () => ({}));

vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => [],
  readInstalledGhostsSnapshot: () => [],
}));

import { getAppShortcutCombos } from '@/lib/appShortcutStore';
import { setTerminalPreferCtrlShortcuts } from '@/lib/terminalShortcutPriority';
import {
  __resetGlobalTabsForTest,
  setActiveSidebarSessionId,
  subscribeRevealSessionTab,
} from '../globalTabs';
import { _resetClosedTabsForTests, hasClosedTabs } from '../lib/closedTabs';
import { _resetNativePopupTabsForTests } from '../lib/nativePopupTabs';
import { _resetPopupRouterForTests } from '../lib/popupRouter';
import { _resetPopupTabsForTests } from '../lib/popupTabs';
import { _resetRsbBrowserBridgeForTests } from '../lib/rsbBrowserBridge';
import {
  _resetSidebarCommandsForTests,
  onRequestRightSidebarVisibility,
} from '../lib/sidebarCommands';
import { registerTabKind, unregisterTabKind } from '../registry';
import { RightSidebarShell } from '../RightSidebarShell';
import { _resetStore, addTab, closeTab, ensureHydrated, getBucket } from '../store';
import { __resetTabGroupsForTest } from '../tabGroups';

type BrowserCommandPayload = {
  command:
    | 'go-back'
    | 'go-forward'
    | 'reload'
    | 'close-tab'
    | 'right-tab-prev'
    | 'right-tab-next'
    | 'reopen-closed-tab'
    | 'app-shortcut';
};

interface TabsIpcStub {
  list: ReturnType<typeof vi.fn>;
  upsert: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  setActive: ReturnType<typeof vi.fn>;
  reorder: ReturnType<typeof vi.fn>;
}

let commandListeners: Array<(payload: BrowserCommandPayload) => void> = [];
let appShortcutChangedListener: ((payload: { overrides: AppShortcutOverrides }) => void) | null = null;

function makeTabsIpc(): TabsIpcStub {
  return {
    list: vi.fn(async () => ({ tabs: [], activeTabId: null, persistable: true })),
    upsert: vi.fn(async () => ({ ok: true })),
    close: vi.fn(async () => ({ ok: true })),
    setActive: vi.fn(async () => ({ ok: true })),
    reorder: vi.fn(async () => ({ ok: true })),
  };
}

function installElectronApi(
  tabsIpc: TabsIpcStub,
  platform: 'darwin' | 'win32' = 'darwin',
  overrides: AppShortcutOverrides = {},
): void {
  commandListeners = [];
  vi.stubGlobal('electronAPI', {
    platform,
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
      claim: vi.fn(async () => ({ alive: true })),
      close: vi.fn(async () => ({ ok: true })),
      setBounds: vi.fn(async () => ({ ok: true })),
      command: vi.fn(async () => ({ ok: true })),
      onEvent: vi.fn(() => () => undefined),
    },
    sidebarTabWindow: {
      getState: vi.fn(async () => ({})),
      onStateChanged: vi.fn(() => () => undefined),
      closeForTab: vi.fn(async () => undefined),
    },
    onRsbBrowserPopup: vi.fn(() => () => undefined),
    onRsbBrowserCommand: (cb: (payload: BrowserCommandPayload) => void) => {
      commandListeners.push(cb);
      return () => {
        commandListeners = commandListeners.filter((item) => item !== cb);
      };
    },
    getFullscreenState: vi.fn(async () => false),
    onFullscreenChange: vi.fn(() => () => undefined),
    appShortcuts: {
      getState: () => ({ platform, overrides }),
      onChanged: vi.fn((cb: (payload: { overrides: AppShortcutOverrides }) => void) => {
        appShortcutChangedListener = cb;
        return () => undefined;
      }),
    },
  });
}

function registerStubPlugins(): () => void {
  const kinds = ['web-browser', 'file-browser', 'media-preview', 'review'] as const;
  for (const kind of kinds) {
    registerTabKind({
      kind,
      menu: {
        kind,
        labelKey: `stub.${kind}`,
        icon: Globe,
        order: 10,
        enabled: true,
        singleton: kind === 'review',
      },
      TabPillTitle: ({ state }) => {
        const obj = state as { title?: string; selectedFilePath?: string; name?: string } | null;
        return <>{obj?.title || obj?.selectedFilePath || obj?.name || kind}</>;
      },
      TabBody: () => <div data-testid={`body-${kind}`} />,
      defaultState: () => null,
    });
  }
  return () => {
    for (const kind of kinds) unregisterTabKind(kind);
  };
}

function pressReopenShortcut(
  target: EventTarget = window,
  platform: 'darwin' | 'win32' = 'darwin',
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    code: 'KeyT',
    key: 'T',
    metaKey: platform === 'darwin',
    ctrlKey: platform !== 'darwin',
    shiftKey: true,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe('Reopen closed right-sidebar tab shortcut integration', () => {
  let unregisterPlugins: (() => void) | null = null;
  let tabsIpc: TabsIpcStub;
  let origScrollTo: PropertyDescriptor | undefined;

  beforeEach(() => {
    origScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
    window.history.replaceState({}, '', '/');
    window.localStorage.clear();
    toastMock.error.mockReset();
    toastMock.success.mockReset();
    toastMock.warning.mockReset();
    toastMock.info.mockReset();
    _resetStore();
    _resetClosedTabsForTests();
    _resetPopupTabsForTests();
    _resetNativePopupTabsForTests();
    _resetPopupRouterForTests();
    _resetRsbBrowserBridgeForTests();
    _resetSidebarCommandsForTests();
    __resetTabGroupsForTest();
    __resetGlobalTabsForTest();
    setTerminalPreferCtrlShortcuts(true);
    tabsIpc = makeTabsIpc();
    installElectronApi(tabsIpc, 'darwin');
    appShortcutChangedListener?.({ overrides: {} });
    unregisterPlugins = registerStubPlugins();
  });

  afterEach(() => {
    cleanup();
    unregisterPlugins?.();
    unregisterPlugins = null;
    if (origScrollTo) {
      Object.defineProperty(HTMLElement.prototype, 'scrollTo', origScrollTo);
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
    }
    window.history.replaceState({}, '', '/');
    appShortcutChangedListener?.({ overrides: {} });
    vi.unstubAllGlobals();
  });

  it('expands a collapsed right sidebar and restores the tab when history exists, and does not intercept key when empty', async () => {
    const visibilityEvents: string[] = [];
    const offVisibility = onRequestRightSidebarVisibility((vis) => visibilityEvents.push(vis));

    await ensureHydrated('s1');
    const tab = await addTab('s1', 'file-browser', { selectedFilePath: 'notes.md' });

    render(
      <RightSidebarShell
        sessionId="s1"
        workdir="/tmp/repo"
        remoteHostId={null}
        shellVisible={false}
        isMac
      />,
    );

    const emptyEvent = pressReopenShortcut(window, 'darwin');
    expect(emptyEvent.defaultPrevented).toBe(false);
    expect(visibilityEvents).toEqual([]);
    expect(toastMock.error).not.toHaveBeenCalled();

    await act(async () => {
      await closeTab('s1', tab.id, { recordClosed: true });
    });
    expect(getBucket('s1').tabs).toHaveLength(0);

    const restoreEvent = pressReopenShortcut(window, 'darwin');
    expect(restoreEvent.defaultPrevented).toBe(true);

    await waitFor(() => {
      expect(getBucket('s1').tabs).toHaveLength(1);
    });
    expect(visibilityEvents).toEqual(['open']);
    expect((getBucket('s1').tabs[0].state as { selectedFilePath: string }).selectedFilePath).toBe(
      'notes.md',
    );
    offVisibility();
  });

  it('restores a closed tab when triggered via embedded webview guest command', async () => {
    await ensureHydrated('s1');
    const tab = await addTab('s1', 'web-browser', {
      url: 'https://example.com/guide',
      title: 'Guide',
      favicon: null,
      isAudible: false,
    });
    await closeTab('s1', tab.id, { recordClosed: true });

    render(
      <RightSidebarShell
        sessionId="s1"
        workdir="/tmp/repo"
        remoteHostId={null}
        shellVisible
        isMac
      />,
    );

    await waitFor(() => expect(commandListeners).toHaveLength(1));
    act(() => {
      commandListeners.forEach((listener) => listener({ command: 'reopen-closed-tab' }));
    });

    await waitFor(() => {
      expect(getBucket('s1').tabs).toHaveLength(1);
    });
    expect(getBucket('s1').tabs[0].state).toEqual({
      url: 'https://example.com/guide',
      title: 'Guide',
      favicon: null,
      isAudible: false,
    });
  });

  it('works in a detached right sidebar window and restores only once when two shells are mounted', async () => {
    window.history.replaceState({}, '', '?sidebarWindow=1');
    await ensureHydrated('s1');
    const t1 = await addTab('s1', 'file-browser', { selectedFilePath: 'first.ts' });
    const t2 = await addTab('s1', 'file-browser', { selectedFilePath: 'second.ts' });
    await closeTab('s1', t1.id, { recordClosed: true });
    await closeTab('s1', t2.id, { recordClosed: true });

    const { rerender } = render(
      <>
        <RightSidebarShell
          sessionId="s1"
          workdir="/tmp/repo"
          remoteHostId={null}
          shellVisible={false}
          isMac
        />
      </>,
    );

    const hiddenEvent = pressReopenShortcut(window, 'darwin');
    expect(hiddenEvent.defaultPrevented).toBe(false);
    expect(getBucket('s1').tabs).toHaveLength(0);

    rerender(
      <>
        <RightSidebarShell
          sessionId="s1"
          workdir="/tmp/repo"
          remoteHostId={null}
          shellVisible
          isMac
        />
        <RightSidebarShell
          sessionId="s1"
          workdir="/tmp/repo"
          remoteHostId={null}
          shellVisible
          isMac
        />
      </>,
    );

    const event = pressReopenShortcut(window, 'darwin');
    expect(event.defaultPrevented).toBe(true);

    await waitFor(() => {
      expect(getBucket('s1').tabs).toHaveLength(1);
    });
    expect((getBucket('s1').tabs[0].state as { selectedFilePath: string }).selectedFilePath).toBe(
      'second.ts',
    );
    expect(hasClosedTabs('s1')).toBe(true);
  });

  it('does not record closes or handle reopen in solo popped-out tab windows', async () => {
    await ensureHydrated('s1');
    const tab = await addTab('s1', 'file-browser', { selectedFilePath: 'solo.ts' });

    render(
      <RightSidebarShell
        sessionId="s1"
        workdir="/tmp/repo"
        remoteHostId={null}
        hostedTabIds={new Set([tab.id])}
        shellVisible
        isMac
      />,
    );

    const closeBtn = await screen.findByRole('button', { name: 'rightSidebar.tabs.tabCloseAria' });
    fireEvent.click(closeBtn);

    await waitFor(() => {
      expect(getBucket('s1').tabs).toHaveLength(0);
    });
    expect(hasClosedTabs('s1')).toBe(false);

    const event = pressReopenShortcut(window, 'darwin');
    expect(event.defaultPrevented).toBe(false);
  });

  it('records Close Others and Close All one by one and restores them in reverse order', async () => {
    await ensureHydrated('s1');
    const tabA = await addTab('s1', 'file-browser', { selectedFilePath: 'a.ts' });
    const tabB = await addTab('s1', 'file-browser', { selectedFilePath: 'b.ts' });
    const tabC = await addTab('s1', 'file-browser', { selectedFilePath: 'c.ts' });

    render(
      <RightSidebarShell
        sessionId="s1"
        workdir="/tmp/repo"
        remoteHostId={null}
        shellVisible
        isMac
      />,
    );

    const tabLabelA = await screen.findByText('a.ts');
    fireEvent.contextMenu(tabLabelA);
    const closeOthers = await screen.findByText('rightSidebar.tabs.contextMenu.closeOthers');
    fireEvent.click(closeOthers);

    await waitFor(() => {
      expect(getBucket('s1').tabs.map((t) => t.id)).toEqual([tabA.id]);
    });

    pressReopenShortcut(window, 'darwin');
    await waitFor(() => {
      expect(getBucket('s1').tabs).toHaveLength(2);
    });
    expect((getBucket('s1').tabs[1].state as { selectedFilePath: string }).selectedFilePath).toBe(
      'c.ts',
    );

    pressReopenShortcut(window, 'darwin');
    await waitFor(() => {
      expect(getBucket('s1').tabs).toHaveLength(3);
    });
    expect(
      getBucket('s1').tabs.map((t) => (t.state as { selectedFilePath: string }).selectedFilePath),
    ).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(tabB.id).not.toBe(getBucket('s1').tabs[1].id);
    expect(tabC.id).not.toBe(getBucket('s1').tabs[2].id);

    fireEvent.contextMenu(screen.getByText('a.ts'));
    const closeAll = await screen.findByText('rightSidebar.tabs.contextMenu.closeAll');
    fireEvent.click(closeAll);

    await waitFor(() => {
      expect(getBucket('s1').tabs).toHaveLength(0);
    });

    pressReopenShortcut(window, 'darwin');
    await waitFor(() => expect(getBucket('s1').tabs).toHaveLength(1));
    pressReopenShortcut(window, 'darwin');
    await waitFor(() => expect(getBucket('s1').tabs).toHaveLength(2));
    pressReopenShortcut(window, 'darwin');
    await waitFor(() => expect(getBucket('s1').tabs).toHaveLength(3));
    expect(
      getBucket('s1').tabs.map((t) => (t.state as { selectedFilePath: string }).selectedFilePath),
    ).toEqual(['a.ts', 'b.ts', 'c.ts']);
  });

  it('respects terminal Ctrl shortcut priority and input focus identically to sibling shortcuts', async () => {
    getAppShortcutCombos('reopen-closed-tab');
    appShortcutChangedListener?.({
      overrides: {
        'reopen-closed-tab': { code: 'KeyT', meta: false, ctrl: true, alt: false, shift: true },
      },
    });
    setTerminalPreferCtrlShortcuts(true);

    await ensureHydrated('s1');
    const tab = await addTab('s1', 'file-browser', { selectedFilePath: 'term-check.ts' });
    await closeTab('s1', tab.id, { recordClosed: true });

    render(
      <>
        <div className="xterm">
          <textarea data-testid="terminal-input" />
        </div>
        <input data-testid="plain-input" />
        <RightSidebarShell
          sessionId="s1"
          workdir="/tmp/repo"
          remoteHostId={null}
          shellVisible
          isMac={false}
        />
      </>,
    );

    const terminalInput = screen.getByTestId('terminal-input');
    terminalInput.focus();
    const terminalEvent = pressReopenShortcut(terminalInput, 'win32');
    expect(terminalEvent.defaultPrevented).toBe(false);
    expect(getBucket('s1').tabs).toHaveLength(0);

    const plainInput = screen.getByTestId('plain-input');
    plainInput.focus();
    const inputEvent = pressReopenShortcut(plainInput, 'win32');
    expect(inputEvent.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(getBucket('s1').tabs).toHaveLength(1);
    });
  });

  it('does not record or intercept Mod+Shift+T in bot group chats (attached and detached) while normal tasks still restore', async () => {
    const groupSessionId = 'bot-group:g1';
    await ensureHydrated(groupSessionId);
    await addTab(groupSessionId, 'web-browser', {
      url: 'https://example.com/group-web',
      title: 'Group Web',
    });

    const seenDefaultPrevented: boolean[] = [];
    const documentHandler = vi.fn((event: KeyboardEvent) => {
      seenDefaultPrevented.push(event.defaultPrevented);
    });
    document.addEventListener('keydown', documentHandler);

    try {
      const { unmount } = render(
        <RightSidebarShell
          sessionId={groupSessionId}
          workdir="/tmp/repo"
          remoteHostId={null}
          shellVisible
          isMac
        />,
      );

      const closeBtn = await screen.findByRole('button', { name: 'rightSidebar.tabs.tabCloseAria' });
      fireEvent.click(closeBtn);
      await waitFor(() => {
        expect(getBucket(groupSessionId).tabs).toHaveLength(0);
      });
      expect(hasClosedTabs(groupSessionId)).toBe(false);

      const groupEvent = pressReopenShortcut(document.body, 'darwin');
      expect(groupEvent.defaultPrevented).toBe(false);
      expect(documentHandler).toHaveBeenCalledTimes(1);
      expect(seenDefaultPrevented).toEqual([false]);
      expect(getBucket(groupSessionId).tabs).toHaveLength(0);

      act(() => {
        commandListeners.forEach((listener) => listener({ command: 'reopen-closed-tab' }));
      });
      expect(getBucket(groupSessionId).tabs).toHaveLength(0);

      unmount();

      documentHandler.mockClear();
      seenDefaultPrevented.length = 0;
      window.history.replaceState({}, '', '?sidebarWindow=1');
      await addTab(groupSessionId, 'web-browser', {
        url: 'https://example.com/detached-group-web',
        title: 'Detached Group Web',
      });
      const detached = render(
        <RightSidebarShell
          sessionId={groupSessionId}
          workdir="/tmp/repo"
          remoteHostId={null}
          shellVisible
          isMac
        />,
      );

      const detachedCloseBtn = await screen.findByRole('button', {
        name: 'rightSidebar.tabs.tabCloseAria',
      });
      fireEvent.click(detachedCloseBtn);
      await waitFor(() => {
        expect(getBucket(groupSessionId).tabs).toHaveLength(0);
      });
      expect(hasClosedTabs(groupSessionId)).toBe(false);

      const detachedGroupEvent = pressReopenShortcut(document.body, 'darwin');
      expect(detachedGroupEvent.defaultPrevented).toBe(false);
      expect(documentHandler).toHaveBeenCalledTimes(1);
      expect(seenDefaultPrevented).toEqual([false]);
      expect(getBucket(groupSessionId).tabs).toHaveLength(0);
      detached.unmount();

      documentHandler.mockClear();
      seenDefaultPrevented.length = 0;
      window.history.replaceState({}, '', '/');
      await ensureHydrated('s1');
      await addTab('s1', 'web-browser', {
        url: 'https://example.com/normal-web',
        title: 'Normal Web',
      });
      render(
        <RightSidebarShell
          sessionId="s1"
          workdir="/tmp/repo"
          remoteHostId={null}
          shellVisible
          isMac
        />,
      );

      const normalCloseBtn = await screen.findByRole('button', {
        name: 'rightSidebar.tabs.tabCloseAria',
      });
      fireEvent.click(normalCloseBtn);
      await waitFor(() => {
        expect(getBucket('s1').tabs).toHaveLength(0);
      });
      expect(hasClosedTabs('s1')).toBe(true);

      const normalEvent = pressReopenShortcut(document.body, 'darwin');
      expect(normalEvent.defaultPrevented).toBe(true);
      expect(documentHandler).not.toHaveBeenCalled();
      await waitFor(() => {
        expect(getBucket('s1').tabs).toHaveLength(1);
      });
      expect((getBucket('s1').tabs[0].state as { url: string }).url).toBe(
        'https://example.com/normal-web',
      );
    } finally {
      document.removeEventListener('keydown', documentHandler);
    }
  });

  it('does not reveal or expand when detached sidebar window switches session mid-reopen', async () => {
    window.history.replaceState({}, '', '?sidebarWindow=1');
    const ipc = makeTabsIpc();
    installElectronApi(ipc, 'darwin');

    await ensureHydrated('s1');
    const tab = await addTab('s1', 'file-browser', { selectedFilePath: 'detached-bg.ts' });
    await closeTab('s1', tab.id, { recordClosed: true });

    let releaseUpsert!: () => void;
    ipc.upsert.mockImplementationOnce(
      () =>
        new Promise<{ ok: true }>((resolve) => {
          releaseUpsert = () => resolve({ ok: true });
        }),
    );

    const visibilityEvents: string[] = [];
    const revealEvents: Array<{ sessionId: string; tabId: string }> = [];
    const offVis = onRequestRightSidebarVisibility((vis) => visibilityEvents.push(vis));
    const offReveal = subscribeRevealSessionTab((sessionId, tabId) => {
      revealEvents.push({ sessionId, tabId });
    });

    try {
      setActiveSidebarSessionId('s1');
      const view = render(
        <RightSidebarShell
          sessionId="s1"
          workdir="/tmp/repo"
          remoteHostId={null}
          shellVisible
          isMac
        />,
      );

      const event = pressReopenShortcut(window, 'darwin');
      expect(event.defaultPrevented).toBe(true);
      await waitFor(() => expect(releaseUpsert).toBeTypeOf('function'));

      setActiveSidebarSessionId('s2');
      view.rerender(
        <RightSidebarShell
          sessionId="s2"
          workdir="/tmp/repo"
          remoteHostId={null}
          shellVisible
          isMac
        />,
      );

      releaseUpsert();
      await waitFor(() => {
        expect(getBucket('s1').tabs).toHaveLength(1);
      });
      expect((getBucket('s1').tabs[0].state as { selectedFilePath: string }).selectedFilePath).toBe(
        'detached-bg.ts',
      );
      expect(visibilityEvents).toEqual([]);
      expect(revealEvents).toEqual([]);
    } finally {
      offVis();
      offReveal();
    }
  });
});
