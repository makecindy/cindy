// @vitest-environment jsdom

import { createContext, useContext, useState, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __ingestGhostBadgeForTest, __resetGhostUnreadForTest } from '@/cindy-brain/ghostUnreadStore';
import { MainViewHistoryProvider } from '@/contexts/MainViewHistoryContext';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { SidebarRailNavigation, SidebarTopNav, type SidebarRailSearchOptions } from '../SidebarTopNav';
import {
  __testing as navigationTesting,
  getSidebarNavigationPrefs,
  setSidebarNavigationPrefs,
} from '../sidebarNavigationPrefs';
import {
  __testing as updateAttentionTesting,
  ignorePluginUpdateAttention,
} from '@/features/plugin/lib/pluginUpdateAttentionStore';

const OWNER = 'owner-1';
const searchMock = vi.hoisted(() => ({ query: '', lockedProjectKey: null as string | null }));
type MainViewMock = { defaultAtTop?: boolean; ghostId: string; instanceId: string; title: string; icon: 'globe'; manifest: { name: string } };
const mainViewsMock = vi.hoisted(() => ({
  routeCapable: [] as MainViewMock[],
  sidebarVisible: [] as MainViewMock[],
}));
const authMock = vi.hoisted(() => ({ owner: 'owner-1' as string | null }));
const toastError = vi.hoisted(() => vi.fn());
vi.mock('@/lib/toast', () => ({ toast: { error: toastError } }));
const preloadPluginPage = vi.hoisted(() => vi.fn());
vi.mock('@/features/plugin/GhostPluginRoute', () => ({ preloadPluginPage }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: authMock.owner }) }));
const installedMock = vi.hoisted(() => ({ ghosts: [{ manifest: { id: 'bundled' } }] as unknown[] }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({ useInstalledGhosts: () => installedMock.ghosts,
  readInstalledGhostsSnapshot: () => installedMock.ghosts }));
const SITES: MainViewMock = {
  ghostId: 'xd-sites', instanceId: 'xd-sites', title: '站点', icon: 'globe', manifest: { name: 'XD Sites' },
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: { name?: string }) => (vars?.name ? `${key}: ${vars.name}` : key),
  }),
}));
const reviewMock = vi.hoisted(() => ({ updates: [] as Array<{ unread: boolean; status: string }> }));
vi.mock('@/contexts/PluginReviewUpdatesContext', () => ({ usePluginReviewUpdates: () => reviewMock }));
vi.mock('@/cindy-brain/ghostMainViews', () => ({
  useGhostMainViews: () => ({
    declared: mainViewsMock.routeCapable,
    routeCapable: mainViewsMock.routeCapable,
    sidebarVisible: mainViewsMock.sidebarVisible,
  }),
}));
vi.mock('../GhostMainViewNavEntries', () => ({
  GhostMainViewNavEntry: ({ item, variant }: { item: { title: string }; variant: string }) =>
    <button aria-label={item.title} data-variant={variant} />,
  MAIN_VIEW_ICONS: { globe: () => null },
}));
vi.mock('@/features/cc-agent/sidebar/SidebarInlineSearch', () => ({
  SidebarInlineSearch: ({ openSignal, onFocusLeave, onSearchActive }: {
    openSignal: number; onFocusLeave?: () => void; onSearchActive?: () => void;
  }) =>
    <button aria-label="Search row" data-open-signal={openSignal} onBlur={onFocusLeave} onClick={onSearchActive}>Search row</button>,
}));
vi.mock('@/features/cc-agent/sidebar/conversationSearchContext', () => ({
  useConversationSearchContext: () => ({ search: searchMock, allKnownProjects: [], openSignal: 0 }),
}));

afterEach(() => {
  cleanup();
  __resetGhostUnreadForTest();
  vi.unstubAllGlobals();
  setDataOwnerGeneration(null);
});

function seedKnownPlugins(ids: string[]) {
  localStorage.setItem('sidebar-navigation:apps:v1', JSON.stringify({ [OWNER]: { known: ids, unseen: [] } }));
  navigationTesting.resetArrivals();
}
beforeEach(() => {
  toastError.mockClear();
  preloadPluginPage.mockClear();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  searchMock.query = '';
  searchMock.lockedProjectKey = null;
  mainViewsMock.routeCapable = [];
  mainViewsMock.sidebarVisible = [];
  authMock.owner = 'owner-1';
  installedMock.ghosts = [{ manifest: { id: 'bundled' } }];
  reviewMock.updates = [];
  localStorage.removeItem('sidebar-navigation:apps:v1');
  localStorage.removeItem(`cindy.pluginUpdates.ignoredAttention.local.${OWNER}`);
  navigationTesting.resetArrivals();
  updateAttentionTesting.reset();
  setSidebarNavigationPrefs(OWNER, {
    order: ['automations', 'plugins', 'search'],
    visible: ['automations', 'plugins', 'search'],
  });
});

function NavigationHarness() {
  const location = useLocation();
  const navigate = useNavigate();
  const isTask = location.pathname.startsWith('/cc-agent');
  return (
    <>
      <SidebarTopNav section={isTask ? 'pinned' : 'all'} />
      {isTask && <SidebarTopNav section="scrollable" />}
      <output data-testid="location">{location.pathname + location.search + location.hash}</output>
      <output data-testid="location-state">{JSON.stringify(location.state)}</output>
      <button onClick={() => navigate('/bots/teammate-2')}>Open teammate</button>
      <button onClick={() => navigate('/plugins')}>Open plugins</button>
      <button onClick={() => navigate('/cc-agent/new-owner-session?remoteHostId=new-host#message-3')}>Open task</button>
    </>
  );
}

const RouteFixtureContext = createContext<ReactNode>(null);

function RouteFixture() {
  return useContext(RouteFixtureContext);
}

function SidebarTestRouter({ initialEntries, children }: { initialEntries: string[]; children: ReactNode }) {
  const [router] = useState(() => createMemoryRouter(
    [{ path: '*', element: <RouteFixture /> }],
    { initialEntries },
  ));
  return (
    <RouteFixtureContext.Provider value={children}>
      <RouterProvider router={router} />
    </RouteFixtureContext.Provider>
  );
}

function Harness({ initialPath, owner = 'one' }: { initialPath: string; owner?: string }) {
  return (
    <MainViewHistoryProvider key={owner}>
      <SidebarTestRouter initialEntries={[initialPath]}>
        <NavigationHarness />
      </SidebarTestRouter>
    </MainViewHistoryProvider>
  );
}

it('requests an early plugin load only on intent at the sidebar entry', () => {
  render(<Harness initialPath="/cc-agent/session-1" />);
  const plugins = screen.getByRole('button', { name: 'sidebar.tabs.plugins' });
  expect(preloadPluginPage).not.toHaveBeenCalled();
  fireEvent.focus(screen.getByRole('button', { name: 'ccAgent.layout.automations' }));
  expect(preloadPluginPage).not.toHaveBeenCalled();
  fireEvent.mouseEnter(plugins);
  expect(preloadPluginPage).toHaveBeenCalledTimes(1);
  fireEvent.focus(plugins);
  expect(preloadPluginPage).toHaveBeenCalledTimes(2);
});

it('selects Plugins while keeping the task visible until the plugin module is ready', async () => {
  const module = Promise.withResolvers<{ Component: () => React.JSX.Element }>();
  const router = createMemoryRouter([{
    element: <><SidebarTopNav /><Outlet /></>,
    children: [
      { path: '/cc-agent/session-1', element: <main>Current task</main> },
      { path: '/plugins', lazy: () => module.promise },
    ],
  }], { initialEntries: ['/cc-agent/session-1'] });
  render(<MainViewHistoryProvider><RouterProvider router={router} /></MainViewHistoryProvider>);
  const plugins = screen.getByRole('button', { name: 'sidebar.tabs.plugins' });
  const task = screen.getByRole('main');
  expect(plugins.getAttribute('aria-current')).toBeNull();

  await act(async () => { fireEvent.click(plugins); });
  expect(plugins.getAttribute('aria-current')).toBe('page');
  expect(screen.getByRole('main')).toBe(task);
  expect(screen.queryByRole('status')).toBeNull();

  await act(async () => { module.resolve({ Component: () => <main>Installed plugins</main> }); });
  expect(screen.getByRole('main').textContent).toBe('Installed plugins');
  expect(plugins.getAttribute('aria-current')).toBe('page');
  expect(screen.queryByRole('status')).toBeNull();
});

describe('Retirement attention across sidebar navigation placements', () => {
  it.each(['row', 'more', 'rail', 'rail-more'] as const)(
    'keeps the notice visible in %s and clears only its own unread state',
    (placement) => {
      installedMock.ghosts = [{ manifest: { id: 'ios-simulator' }, retirement: { unread: true } }];
      const inMore = placement.endsWith('more');
      if (inMore) {
        setSidebarNavigationPrefs(OWNER, {
          order: ['automations', 'plugins', 'search'],
          visible: ['automations', 'search'],
        });
      }
      const ui = () => (
        <MainViewHistoryProvider>
          <SidebarTestRouter initialEntries={['/cc-agent/session-1']}>
            {placement.startsWith('rail')
              ? <SidebarRailNavigation renderSearch={() => null} />
              : <SidebarTopNav />}
          </SidebarTestRouter>
        </MainViewHistoryProvider>
      );
      const view = render(ui());
      if (inMore) {
        fireEvent.pointerDown(screen.getByRole('button', { name: 'sidebar.navigation.more' }), {
          button: 0, ctrlKey: false,
        });
      }
      const entry = () => screen.getByRole(inMore ? 'menuitem' : 'button', { name: 'sidebar.tabs.plugins' });
      const dot = (tone: string) => Array.from(entry().querySelectorAll('span')).find((span) =>
        span.className.includes(`--card-status-${tone}`),
      );
      expect(dot('awaiting')).toBeTruthy();

      installedMock.ghosts = [{ manifest: { id: 'ios-simulator' }, retirement: { unread: false } }];
      act(() => {
        __ingestGhostBadgeForTest('ordinary', { unread: true });
        view.rerender(ui());
      });
      expect(dot('awaiting')).toBeUndefined();
      expect(dot('done')).toBeTruthy();

      act(() => {
        __ingestGhostBadgeForTest('ordinary', { unread: false });
      });
      expect(dot('done')).toBeUndefined();
    },
  );
});

describe('Sidebar navigation rows and More', () => {
  const openMore = () => {
    fireEvent.pointerDown(screen.getByRole('button', { name: 'sidebar.navigation.more' }), {
      button: 0,
      ctrlKey: false,
    });
  };
  const activateSearch = () => fireEvent.click(screen.getByRole('button', { name: 'Search row' }));

  it('shows a hidden main view badge in More while Plugins still aggregates unread', () => {
    const hiddenSite = { ...SITES, instanceId: '_ns__team__xd-sites' };
    mainViewsMock.sidebarVisible = [hiddenSite];
    mainViewsMock.routeCapable = [hiddenSite];
    seedKnownPlugins([hiddenSite.instanceId]);
    render(<Harness initialPath="/cc-agent/session-1" />);
    openMore();

    const entry = screen.getByRole('menuitem', { name: /站点/ });
    const plugins = screen.getByRole('button', { name: 'sidebar.tabs.plugins' });
    const dot = '[class*="--card-status-done"]';
    expect(entry.querySelector(dot)).toBeNull();

    act(() => {
      __ingestGhostBadgeForTest(SITES.ghostId, { unread: true });
    });
    expect(entry.querySelector(dot)).toBeNull();
    expect(plugins.querySelector(dot)).toBeTruthy();

    act(() => {
      __ingestGhostBadgeForTest(hiddenSite.instanceId, { unread: true, summary: 'One new update' });
      __ingestGhostBadgeForTest(SITES.ghostId, { unread: false });
    });
    expect(entry.querySelector(dot)).toBeTruthy();
    expect(entry.getAttribute('aria-description')).toBe('bots.avatarStatus.unread');
    expect(plugins.querySelector(dot)).toBeTruthy();

    act(() => {
      __ingestGhostBadgeForTest(hiddenSite.instanceId, { unread: false });
    });
    expect(entry.querySelector(dot)).toBeNull();
    expect(plugins.querySelector(dot)).toBeNull();
  });

  it('no longer offers Teammates as a navigation entry or a More item', () => {
    render(<Harness initialPath="/cc-agent" />);
    expect(screen.queryByRole('button', { name: 'sidebar.tabs.bots' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'sidebar.backToSessions' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open teammate' }));
    expect(screen.queryByRole('button', { name: 'sidebar.backToSessions' })).toBeNull();
    expect(screen.getByRole('button', { name: 'sidebar.tabs.plugins' })).toBeTruthy();
    openMore();
    expect(screen.queryByRole('menuitem', { name: /sidebar\.tabs\.bots|sidebar\.backToSessions/ })).toBeNull();
  });

  it('moves every unchecked entry into More and opens the same destination', () => {
    setSidebarNavigationPrefs(OWNER, {
      order: ['plugins', 'search', 'automations'],
      visible: [],
    });
    render(<Harness initialPath="/cc-agent/session-1" />);
    expect(screen.queryByRole('button', { name: 'ccAgent.layout.automations' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'sidebar.tabs.plugins' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Search row' })).toBeNull();

    openMore();
    const hidden = ['sidebar.tabs.plugins', 'sidebar.navigation.items.search', 'ccAgent.layout.automations'];
    const items = hidden.map((name) => screen.getByRole('menuitem', { name }));
    expect(items.every((item, index) =>
      index === 0 || Boolean(items[index - 1].compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING),
    )).toBe(true);
    fireEvent.click(items[0]);
    expect(screen.getByTestId('location').textContent).toBe('/plugins');

    openMore();
    fireEvent.click(screen.getByRole('menuitem', { name: 'ccAgent.layout.automations' }));
    expect(screen.getByTestId('location').textContent).toBe('/cc-agent/scheduled');
  });

  it('opens an unchecked Search from More without changing its saved visibility', () => {
    setSidebarNavigationPrefs(OWNER, {
      order: ['automations', 'plugins', 'search'],
      visible: ['automations', 'plugins'],
    });
    render(<Harness initialPath="/cc-agent" />);
    expect(screen.queryByRole('button', { name: 'Search row' })).toBeNull();
    openMore();
    fireEvent.click(screen.getByRole('menuitem', { name: 'sidebar.navigation.items.search' }));
    expect(screen.getByRole('button', { name: 'Search row' }).getAttribute('data-open-signal')).toBe('1');
    openMore();
    expect(screen.getByRole('menuitem', { name: 'sidebar.navigation.items.search' })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'sidebar.navigation.items.search' }), { key: 'Escape' });
    fireEvent.blur(screen.getByRole('button', { name: 'Search row' }));
    expect(screen.queryByRole('button', { name: 'Search row' })).toBeNull();
  });

  it('opens More on hover, stays open on click, and closes once the pointer leaves', () => {
    vi.useFakeTimers();
    try {
      setSidebarNavigationPrefs(OWNER, {
        order: ['automations', 'plugins', 'search'],
        visible: ['automations', 'search'],
      });
      render(<Harness initialPath="/cc-agent" />);
      const focused = screen.getByRole('button', { name: 'Search row' });
      act(() => { focused.focus(); });
      const more = screen.getByRole('button', { name: 'sidebar.navigation.more' });
      fireEvent.mouseEnter(more);
      expect(screen.queryByRole('menu')).toBeNull();
      act(() => { vi.advanceTimersByTime(100); });
      const menu = screen.getByRole('menu');
      expect(within(menu).getByRole('menuitem', { name: 'sidebar.tabs.plugins' })).toBeTruthy();
      expect(document.activeElement).toBe(focused);
      fireEvent.pointerDown(more, { button: 0, ctrlKey: false });
      expect(screen.getByRole('menu')).toBeTruthy();
      fireEvent.mouseLeave(more);
      fireEvent.mouseEnter(menu);
      act(() => { vi.advanceTimersByTime(300); });
      expect(screen.getByRole('menu')).toBeTruthy();
      fireEvent.mouseLeave(menu);
      act(() => { vi.advanceTimersByTime(300); });
      expect(screen.queryByRole('menu')).toBeNull();
      expect(document.activeElement).toBe(focused);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still moves focus into More when it is opened from the keyboard', () => {
    setSidebarNavigationPrefs(OWNER, {
      order: ['automations', 'plugins', 'search'],
      visible: ['automations', 'search'],
    });
    render(<Harness initialPath="/cc-agent" />);
    const more = screen.getByRole('button', { name: 'sidebar.navigation.more' });
    act(() => { more.focus(); });
    fireEvent.keyDown(more, { key: 'Enter' });
    const menu = screen.getByRole('menu');
    expect(menu.contains(document.activeElement)).toBe(true);
  });

  it('keeps checked entries out of More', () => {
    setSidebarNavigationPrefs(OWNER, {
      order: ['automations', 'plugins', 'search'],
      visible: ['automations', 'search'],
    });
    render(<Harness initialPath="/cc-agent" />);
    openMore();
    expect(screen.queryByRole('menuitem', { name: 'ccAgent.layout.automations' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'sidebar.navigation.items.search' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'sidebar.tabs.plugins' })).toBeTruthy();
  });

  it('places Search in the saved order and does not add an Issue entry', () => {
    setSidebarNavigationPrefs(OWNER, {
      order: ['search', 'plugins', 'automations'],
      visible: ['search', 'plugins', 'automations'],
    });
    render(<Harness initialPath="/cc-agent" />);
    const search = screen.getByRole('button', { name: 'Search row' });
    const plugins = screen.getByRole('button', { name: 'sidebar.tabs.plugins' });
    expect(search.compareDocumentPosition(plugins) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'sidebar.tabs.issues' })).toBeNull();
  });

  it('hides Search until an active query needs its input again', () => {
    setSidebarNavigationPrefs(OWNER, {
      order: ['automations', 'plugins', 'search'],
      visible: ['automations', 'plugins'],
    });
    const view = render(<Harness initialPath="/cc-agent" />);
    expect(screen.queryByRole('button', { name: 'Search row' })).toBeNull();
    searchMock.query = 'needle';
    view.rerender(<Harness initialPath="/cc-agent" />);
    expect(screen.getByRole('button', { name: 'Search row' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'sidebar.navigation.more' })).toBeTruthy();
    searchMock.query = '';
    view.rerender(<Harness initialPath="/cc-agent" />);
    expect(screen.queryByRole('button', { name: 'Search row' })).toBeNull();
  });

  it.each(['', 'needle'])('pins one Search in its saved order with query %j', (query) => {
    setSidebarNavigationPrefs(OWNER, {
      order: ['automations', 'search', 'plugins'],
      visible: ['automations', 'search', 'plugins'],
    });
    searchMock.query = query;
    render(<Harness initialPath="/cc-agent" />);
    const search = screen.getByRole('button', { name: 'Search row' });
    expect(search.closest('.sticky')).toBeTruthy();
    const plugins = screen.getByRole('button', { name: 'sidebar.tabs.plugins' });
    expect(search.compareDocumentPosition(plugins) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('button', { name: 'sidebar.navigation.more' })).toBeTruthy();
  });

  it('clips list content below the pinned Search and restores styles on unmount', () => {
    const { unmount } = render(
      <MainViewHistoryProvider>
        <SidebarTestRouter initialEntries={['/cc-agent']}>
          <div data-testid="scroll-area" style={{ scrollPaddingTop: '4px' }}>
            <SidebarTopNav section="scrollable" />
            <div data-testid="sessions" style={{ clipPath: 'inset(1px)' }} />
          </div>
        </SidebarTestRouter>
      </MainViewHistoryProvider>,
    );
    const scroller = screen.getByTestId('scroll-area');
    const sessions = screen.getByTestId('sessions');
    const row = screen.getByRole('button', { name: 'Search row' }).parentElement!;
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 84, 248, 656));
    const rowBounds = vi.spyOn(row, 'getBoundingClientRect');
    const listBounds = vi.spyOn(sessions, 'getBoundingClientRect');

    rowBounds.mockReturnValue(new DOMRect(0, 152, 248, 32));
    listBounds.mockReturnValue(new DOMRect(0, 224, 248, 800));
    fireEvent.scroll(scroller);
    expect(scroller.style.getPropertyValue('--sidebar-scroll-fade-start')).toBe('0px');
    expect(sessions.style.clipPath).toBe('inset(1px)');

    rowBounds.mockReturnValue(new DOMRect(0, 84, 248, 32));
    listBounds.mockReturnValue(new DOMRect(0, 60, 248, 800));
    fireEvent.scroll(scroller);
    expect(scroller.style.getPropertyValue('--sidebar-scroll-fade-start')).toBe('32px');
    expect(sessions.style.clipPath).toBe('inset(56px 0 0)');
    expect(scroller.style.scrollPaddingTop).toBe('32px');

    const setPropertySpy = vi.spyOn(scroller.style, 'setProperty');
    fireEvent.scroll(scroller);
    expect(setPropertySpy).not.toHaveBeenCalled();
    setPropertySpy.mockRestore();

    unmount();
    expect(scroller.style.scrollPaddingTop).toBe('4px');
    expect(scroller.style.getPropertyValue('--sidebar-scroll-fade-start')).toBe('');
    expect(sessions.style.clipPath).toBe('inset(1px)');
  });

  it('keeps a hidden Search accessible for a project-scoped search', () => {
    setSidebarNavigationPrefs(OWNER, {
      order: ['automations', 'plugins', 'search'],
      visible: ['automations', 'plugins'],
    });
    searchMock.lockedProjectKey = 'project-1';
    render(<Harness initialPath="/cc-agent" />);
    expect(screen.getByRole('button', { name: 'Search row' })).toBeTruthy();
  });
  it('places a plugin main view in the saved order like any other entry', () => {
    mainViewsMock.routeCapable = [SITES];
    mainViewsMock.sidebarVisible = [SITES];
    setSidebarNavigationPrefs(OWNER, {
      order: ['automations', 'app:xd-sites', 'plugins', 'search'],
      visible: ['automations', 'plugins', 'search'],
    });
    render(<Harness initialPath="/cc-agent" />);
    const automations = screen.getByRole('button', { name: 'ccAgent.layout.automations' });
    const sites = screen.getByRole('button', { name: '站点' });
    const plugins = screen.getByRole('button', { name: 'sidebar.tabs.plugins' });
    expect(automations.compareDocumentPosition(sites) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(sites.compareDocumentPosition(plugins) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    openMore();
    expect(screen.queryByRole('menuitem', { name: /站点/ })).toBeNull();
  });
  it('leaves a plugin out of the sidebar and More once its own switch is off', () => {
    mainViewsMock.routeCapable = [SITES];
    render(<Harness initialPath="/cc-agent" />);
    expect(screen.queryByRole('button', { name: '站点' })).toBeNull();
    openMore();
    expect(screen.queryByRole('menuitem', { name: /站点/ })).toBeNull();
  });
  it('keeps a Customize choice from forcing a switched-on plugin to the top level', () => {
    mainViewsMock.routeCapable = [SITES];
    mainViewsMock.sidebarVisible = [SITES];
    render(<Harness initialPath="/cc-agent" />);
    expect(screen.getByRole('button', { name: '站点' })).toBeTruthy();
    act(() => setSidebarNavigationPrefs(OWNER, {
      order: ['automations', 'plugins', 'search'],
      visible: ['automations', 'plugins', 'search'],
      appsAtTop: [],
    }));
    expect(screen.queryByRole('button', { name: '站点' })).toBeNull();
  });
  it.each(['xd-sites', '_root__xd-sites', '_ns__acme__xd-sites'])(
    'opens the page and manage action for the exact %s instance in More', (instanceId) => {
    seedKnownPlugins([instanceId]);
    const sites = { ...SITES, instanceId };
    mainViewsMock.routeCapable = [sites];
    mainViewsMock.sidebarVisible = [sites];
    render(<Harness initialPath="/cc-agent" />);
    expect(screen.queryByRole('button', { name: '站点' })).toBeNull();
    openMore();
    const item = screen.getByRole('menuitem', { name: /站点/ });
    const manage = within(item).getByRole('button', { name: 'settings.ghosts.page.manageAria: XD Sites' });
    fireEvent.click(manage);
    expect(screen.getByTestId('location').textContent).toBe('/settings?tab=ghosts&ghost=' + instanceId);
    openMore();
    fireEvent.click(screen.getByRole('menuitem', { name: /站点/ }));
    expect(screen.getByTestId('location').textContent).toBe('/apps/' + instanceId);
  });
  it('keeps same-name root and enterprise arrivals separate in More', () => {
    const root = { ...SITES, instanceId: '_root__xd-sites', title: 'Root sites' };
    const organization = { ...SITES, instanceId: '_ns__acme__xd-sites', title: 'Enterprise sites' };
    seedKnownPlugins([root.instanceId]);
    mainViewsMock.routeCapable = [root, organization];
    mainViewsMock.sidebarVisible = [root, organization];
    render(<Harness initialPath="/cc-agent" />);
    fireEvent.pointerDown(screen.getByRole('button', { name: 'sidebar.navigation.more · sidebar.navigation.new' }), {
      button: 0,
      ctrlKey: false,
    });
    const rootEntry = screen.getByRole('menuitem', { name: /Root sites/ });
    const orgEntry = screen.getByRole('menuitem', { name: /Enterprise sites/ });
    expect(rootEntry.textContent).not.toContain('sidebar.navigation.new');
    expect(orgEntry.textContent).toContain('sidebar.navigation.new');
    fireEvent.click(orgEntry);
    expect(screen.getByTestId('location').textContent).toBe('/apps/' + organization.instanceId);
    expect(JSON.parse(localStorage.getItem('sidebar-navigation:apps:v1')!)[OWNER].known)
      .toEqual([root.instanceId, organization.instanceId]);
  });
  it('lists only unchecked entries and Customize in More', () => {
    render(<Harness initialPath="/cc-agent" />);
    openMore();
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent))
      .toEqual(['sidebar.navigation.customize.title']);
  });
  it('renders nothing in the rail slot other features borrow', () => {
    const view = render(<MainViewHistoryProvider><SidebarTestRouter initialEntries={['/plugins']}>
      <SidebarTopNav section="rail" />
    </SidebarTestRouter></MainViewHistoryProvider>);
    expect(view.container.childElementCount).toBe(0);
  });

  it('keeps the previous task when visiting automations before plugins', () => {
    const sessionPath = '/cc-agent/session-1?remoteHostId=host-1#message-2';
    render(<Harness initialPath={sessionPath} />);
    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.layout.automations' }));
    expect(screen.getByRole('button', { name: 'ccAgent.layout.automations' }).getAttribute('aria-current')).toBe('page');
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.tabs.plugins' }));
    expect(screen.getByTestId('location').textContent).toBe('/plugins');
    activateSearch();
    expect(screen.getByTestId('location').textContent).toBe(sessionPath);
    expect(screen.getByRole('button', { name: 'ccAgent.layout.automations' }).hasAttribute('aria-current')).toBe(false);
  });

  it.each(['/cc-agent/scheduled', '/cc-agent/scheduled/?filter=enabled#schedule-1'])(
    'returns to the task index after entering plugins from %s without a previous task',
    (initialPath) => {
      render(<Harness initialPath={initialPath} />);
      fireEvent.click(screen.getByRole('button', { name: 'sidebar.tabs.plugins' }));
      activateSearch();
      expect(screen.getByTestId('location').textContent).toBe('/cc-agent');
      expect(screen.getByRole('button', { name: 'ccAgent.layout.automations' }).hasAttribute('aria-current')).toBe(false);
    },
  );

  it('keeps a teammate chat open when search becomes active on it', () => {
    render(<Harness initialPath="/bots/teammate-2" />);
    activateSearch();
    expect(screen.getByTestId('location').textContent).toBe('/bots/teammate-2');
    fireEvent.click(screen.getByRole('button', { name: 'Open plugins' }));
    activateSearch();
    expect(screen.getByTestId('location').textContent).toBe('/cc-agent');
  });

  it('does not seed a new owner from the unchanged router entry', () => {
    const oldPath = '/cc-agent/old-owner-session?remoteHostId=old-host#message-2';
    function OwnerRouter({ owner }: { owner: string }) {
      const location = useLocation();
      return (
        <MainViewHistoryProvider ownerKey={owner} locationKey={location.key}>
          <NavigationHarness key={owner} />
        </MainViewHistoryProvider>
      );
    }
    function PersistentRouter({ owner }: { owner: string }) {
      return <SidebarTestRouter initialEntries={[oldPath]}><OwnerRouter owner={owner} /></SidebarTestRouter>;
    }
    const view = render(<PersistentRouter owner="one" />);
    view.rerender(<PersistentRouter owner="two" />);
    expect(screen.getByTestId('location').textContent).toBe(oldPath);
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.tabs.plugins' }));
    activateSearch();
    expect(screen.getByTestId('location').textContent).toBe('/cc-agent');

    const newPath = '/cc-agent/new-owner-session?remoteHostId=new-host#message-3';
    fireEvent.click(screen.getByRole('button', { name: 'Open task' }));
    view.rerender(<PersistentRouter owner="two" />);
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.tabs.plugins' }));
    activateSearch();
    expect(screen.getByTestId('location').textContent).toBe(newPath);
  });

  it('discards remembered destinations when the account scope changes', () => {
    const view = render(<Harness initialPath="/cc-agent/private-session" />);
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.tabs.plugins' }));
    view.rerender(<Harness initialPath="/plugins" owner="two" />);
    activateSearch();
    expect(screen.getByTestId('location').textContent).toBe('/cc-agent');
  });
});

describe('Narrow rail navigation', () => {
  function RailHarness({ forceSearch = false }: { forceSearch?: boolean }) {
    const location = useLocation();
    return (
      <>
        <SidebarRailNavigation
          forceSearch={forceSearch}
          renderSearch={({ defaultOpen, onOpenChange }: SidebarRailSearchOptions) => (
            <button
              aria-label="Rail search"
              data-default-open={String(defaultOpen)}
              onClick={() => onOpenChange(false)}
            />
          )}
        />
        <output data-testid="location">{location.pathname}</output>
      </>
    );
  }
  const renderRail = (props: { forceSearch?: boolean } = {}) => render(
    <MainViewHistoryProvider>
      <SidebarTestRouter initialEntries={['/cc-agent/session-1']}>
        <RailHarness {...props} />
      </SidebarTestRouter>
    </MainViewHistoryProvider>,
  );
  const openMore = () => {
    fireEvent.pointerDown(screen.getByRole('button', { name: 'sidebar.navigation.more' }), {
      button: 0,
      ctrlKey: false,
    });
  };

  it('lays out checked entries in the saved order', () => {
    setSidebarNavigationPrefs(OWNER, {
      order: ['search', 'plugins', 'automations'],
      visible: ['search', 'plugins', 'automations'],
    });
    renderRail();
    const names = ['Rail search', 'sidebar.tabs.plugins', 'ccAgent.layout.automations'];
    const tiles = names.map((name) => screen.getByRole('button', { name }));
    expect(tiles.every((tile, index) =>
      index === 0 || Boolean(tiles[index - 1].compareDocumentPosition(tile) & Node.DOCUMENT_POSITION_FOLLOWING),
    )).toBe(true);
  });

  it('drops More when nothing is hidden', () => {
    renderRail();
    expect(screen.queryByRole('button', { name: 'sidebar.navigation.more' })).toBeNull();
    act(() => setSidebarNavigationPrefs(OWNER, {
      order: ['automations', 'plugins', 'search'],
      visible: ['automations', 'search'],
    }));
    openMore();
    expect(screen.getByRole('menuitem', { name: 'sidebar.tabs.plugins' })).toBeTruthy();
  });

  it('lays out plugin main views in the saved order and keeps hidden ones in More', () => {
    const other: MainViewMock = { ghostId: 'other', instanceId: 'other', title: 'Other', icon: 'globe', manifest: { name: 'Other' } };
    const off: MainViewMock = { ghostId: 'off', instanceId: 'off', title: 'Off', icon: 'globe', manifest: { name: 'Off' } };
    seedKnownPlugins(['xd-sites', 'other']);
    mainViewsMock.routeCapable = [SITES, other, off];
    mainViewsMock.sidebarVisible = [SITES, other];
    setSidebarNavigationPrefs(OWNER, {
      order: ['app:xd-sites', 'automations', 'plugins', 'search', 'app:other', 'app:off'],
      visible: ['automations', 'plugins', 'search'],
      appsAtTop: ['app:xd-sites'],
    });
    renderRail();
    const sites = screen.getByRole('button', { name: '站点' });
    expect(sites.getAttribute('data-variant')).toBe('rail');
    expect(sites.compareDocumentPosition(screen.getByRole('button', { name: 'ccAgent.layout.automations' }))
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Other' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Off' })).toBeNull();
    openMore();
    expect(screen.queryByRole('menuitem', { name: /Off/ })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: /Other/ }));
    expect(screen.getByTestId('location').textContent).toBe('/apps/other');
  });

  it('moves unchecked entries into More and opens the same destination', () => {
    setSidebarNavigationPrefs(OWNER, {
      order: ['plugins', 'automations', 'search'],
      visible: ['search'],
    });
    renderRail();
    expect(screen.queryByRole('button', { name: 'sidebar.tabs.plugins' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'ccAgent.layout.automations' })).toBeNull();

    openMore();
    expect(screen.queryByRole('menuitem', { name: 'sidebar.navigation.items.search' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'sidebar.navigation.customize.title' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'ccAgent.layout.automations' }));
    expect(screen.getByTestId('location').textContent).toBe('/cc-agent/scheduled');

    openMore();
    fireEvent.click(screen.getByRole('menuitem', { name: 'sidebar.tabs.plugins' }));
    expect(screen.getByTestId('location').textContent).toBe('/plugins');
  });

  it('opens an unchecked Search from More and hides it again once closed', async () => {
    setSidebarNavigationPrefs(OWNER, {
      order: ['automations', 'plugins', 'search'],
      visible: ['automations', 'plugins'],
    });
    renderRail();
    expect(screen.queryByRole('button', { name: 'Rail search' })).toBeNull();
    openMore();
    fireEvent.click(screen.getByRole('menuitem', { name: 'sidebar.navigation.items.search' }));
    const search = await screen.findByRole('button', { name: 'Rail search' });
    expect(search.getAttribute('data-default-open')).toBe('true');
    fireEvent.click(search);
    expect(screen.queryByRole('button', { name: 'Rail search' })).toBeNull();
  });

  it('keeps a hidden Search for a project-scoped search request', () => {
    setSidebarNavigationPrefs(OWNER, {
      order: ['automations', 'plugins', 'search'],
      visible: ['automations', 'plugins'],
    });
    renderRail({ forceSearch: true });
    expect(screen.getByRole('button', { name: 'Rail search' }).getAttribute('data-default-open'))
      .toBe('false');
  });
});

describe('Plugins joining the sidebar', () => {
  const NEWCOMER: MainViewMock = { ghostId: 'newcomer', instanceId: 'newcomer', title: 'Newcomer', icon: 'globe', manifest: { name: 'Newcomer' } };
  const renderNav = () => render(
    <MainViewHistoryProvider>
      <SidebarTestRouter initialEntries={['/cc-agent']}>
        <SidebarTopNav section="all" />
      </SidebarTestRouter>
    </MainViewHistoryProvider>,
  );
  const openMore = (name: string | RegExp = /sidebar\.navigation\.more/) => {
    fireEvent.pointerDown(screen.getByRole('button', { name }), { button: 0, ctrlKey: false });
  };

  it('keeps plugins already in the sidebar where they are on the first run', () => {
    mainViewsMock.routeCapable = [SITES];
    mainViewsMock.sidebarVisible = [SITES];
    renderNav();
    expect(screen.getByRole('button', { name: '站点' })).toBeTruthy();
    expect(screen.queryByText('sidebar.navigation.new')).toBeNull();
    expect(getSidebarNavigationPrefs(OWNER).appsAtTop).toEqual(['app:xd-sites']);
  });

  it('places a newly arrived plugin in More and flags it until More has been opened', () => {
    mainViewsMock.routeCapable = [SITES];
    mainViewsMock.sidebarVisible = [SITES];
    const view = renderNav();
    mainViewsMock.routeCapable = [SITES, NEWCOMER];
    mainViewsMock.sidebarVisible = [SITES, NEWCOMER];
    view.rerender(
      <MainViewHistoryProvider>
        <SidebarTestRouter initialEntries={['/cc-agent']}>
          <SidebarTopNav section="all" />
        </SidebarTestRouter>
      </MainViewHistoryProvider>,
    );
    expect(screen.queryByRole('button', { name: 'Newcomer' })).toBeNull();
    expect(getSidebarNavigationPrefs(OWNER).appsAtTop).toEqual(['app:xd-sites']);
    const more = screen.getByRole('button', { name: 'sidebar.navigation.more · sidebar.navigation.new' });
    expect(within(more).getByText('sidebar.navigation.new')).toBeTruthy();

    openMore();
    const item = screen.getByRole('menuitem', { name: /Newcomer/ });
    expect(within(item).getByText('sidebar.navigation.new')).toBeTruthy();
    fireEvent.keyDown(item, { key: 'Escape' });
    expect(screen.queryByText('sidebar.navigation.new')).toBeNull();
    expect(screen.getByRole('button', { name: 'sidebar.navigation.more' })).toBeTruthy();
  });

  it('waits for the account before deciding which plugins are new', () => {
    authMock.owner = null;
    mainViewsMock.routeCapable = [SITES];
    mainViewsMock.sidebarVisible = [SITES];
    const view = renderNav();
    expect(localStorage.getItem('sidebar-navigation:apps:v1')).toBeNull();
    authMock.owner = 'owner-1';
    view.rerender(
      <MainViewHistoryProvider>
        <SidebarTestRouter initialEntries={['/cc-agent']}>
          <SidebarTopNav section="all" />
        </SidebarTestRouter>
      </MainViewHistoryProvider>,
    );
    expect(screen.getByRole('button', { name: '站点' })).toBeTruthy();
    expect(getSidebarNavigationPrefs(OWNER).appsAtTop).toEqual(['app:xd-sites']);
  });

  it('marks the narrow rail More button while a new plugin waits there', () => {
    localStorage.setItem('sidebar-navigation:apps:v1', JSON.stringify({ 'owner-1': { known: [], unseen: [] } }));
    navigationTesting.resetArrivals();
    mainViewsMock.routeCapable = [NEWCOMER];
    mainViewsMock.sidebarVisible = [NEWCOMER];
    render(
      <MainViewHistoryProvider>
        <SidebarTestRouter initialEntries={['/cc-agent']}>
          <SidebarRailNavigation renderSearch={() => null} />
        </SidebarTestRouter>
      </MainViewHistoryProvider>,
    );
    expect(screen.queryByRole('button', { name: 'Newcomer' })).toBeNull();
    expect(screen.getByRole('button', { name: 'sidebar.navigation.more · sidebar.navigation.new' })).toBeTruthy();
  });

  it('shows each account its own navigation layout', () => {
    setSidebarNavigationPrefs('owner-2', {
      order: ['automations', 'plugins', 'search'],
      visible: ['automations'],
    });
    const view = renderNav();
    expect(screen.getByRole('button', { name: 'sidebar.tabs.plugins' })).toBeTruthy();
    authMock.owner = 'owner-2';
    view.rerender(
      <MainViewHistoryProvider>
        <SidebarTestRouter initialEntries={['/cc-agent']}>
          <SidebarTopNav section="all" />
        </SidebarTestRouter>
      </MainViewHistoryProvider>,
    );
    expect(screen.queryByRole('button', { name: 'sidebar.tabs.plugins' })).toBeNull();
    expect(screen.getByRole('button', { name: 'ccAgent.layout.automations' })).toBeTruthy();
  });

  it('defers the first run while the installed roster is still empty', () => {
    installedMock.ghosts = [];
    mainViewsMock.routeCapable = [SITES];
    mainViewsMock.sidebarVisible = [SITES];
    renderNav();
    expect(localStorage.getItem('sidebar-navigation:apps:v1')).toBeNull();
    expect(getSidebarNavigationPrefs(OWNER).appsAtTop).toEqual([]);
  });

  it('starts a fresh Customize draft when the account changes while it is open', () => {
    setSidebarNavigationPrefs('owner-2', {
      order: ['automations', 'plugins', 'search'],
      visible: ['automations'],
    });
    const view = renderNav();
    openMore();
    fireEvent.click(screen.getByRole('menuitem', { name: 'sidebar.navigation.customize.title' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'sidebar.navigation.items.plugins' }));
    authMock.owner = 'owner-2';
    view.rerender(
      <MainViewHistoryProvider>
        <SidebarTestRouter initialEntries={['/cc-agent']}>
          <SidebarTopNav section="all" />
        </SidebarTestRouter>
      </MainViewHistoryProvider>,
    );
    expect((screen.getByRole('checkbox', { name: 'sidebar.navigation.items.search' }) as HTMLInputElement).checked)
      .toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
    expect(getSidebarNavigationPrefs('owner-2').visible).toEqual(['automations']);
    expect(getSidebarNavigationPrefs(OWNER).visible).toEqual(['automations', 'plugins', 'search']);
  });
});

it.each(['disabled', 'archived', 'revoked', 'enabled', 'approved'])('uses the result tone for an unread %s event', status => {
  reviewMock.updates = [{ status, unread: true }];
  render(<Harness initialPath="/cc-agent/session-1" />);
  const entry = screen.getByRole('button', { name: 'sidebar.tabs.plugins' });
  const tone = status === 'enabled' || status === 'approved' ? 'done' : 'error';
  expect([...entry.querySelectorAll('span')].some(span => span.className.includes(`--card-status-${tone}`))).toBe(true);
});

describe('generic New button from a buddy page', () => {
  it('explains the generic task only on hover or focus while keeping the generic route', async () => {
    render(<Harness initialPath="/bots/teammate-2" />);
    const newButton = screen.getByRole('button', { name: 'ccAgent.layout.new' });
    expect(screen.queryByText('ccAgent.layout.newHint')).toBeNull();
    expect(newButton.getAttribute('aria-description')).toBe('ccAgent.layout.newHint');

    fireEvent.keyDown(document.body, { key: 'Tab' });
    fireEvent.focus(newButton);
    expect((await screen.findByRole('tooltip')).textContent).toBe('ccAgent.layout.newHint');
    expect(newButton.querySelector('span[aria-hidden="true"]')?.textContent).toBeTruthy();

    fireEvent.click(newButton);
    expect(screen.getByTestId('location').textContent).toBe('/cc-agent/new');
    const state = JSON.parse(screen.getByTestId('location-state').textContent!);
    expect(state).toEqual({ workspacePrompt: 'generic' });
    expect(JSON.stringify(state)).not.toMatch(/companion|buddy|botId|teammate-2/i);
  });

  it('keeps restoring the last created workspace without assigning the buddy', () => {
    setDataOwnerGeneration('owner-1');
    localStorage.setItem('cindy:lastCreatedTaskWorkspace:v1:owner-1', JSON.stringify({
      deviceId: null,
      deviceName: null,
      remoteHostId: null,
      workingDir: '/project',
    }));
    render(<Harness initialPath="/bots/teammate-2" />);
    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.layout.new' }));
    expect(screen.getByTestId('location').textContent).toBe('/cc-agent/new');
    const state = JSON.parse(screen.getByTestId('location-state').textContent!);
    expect(state).toEqual({ workspacePrompt: 'generic', restoreLastCreatedWorkspace: true });
    expect(JSON.stringify(state)).not.toMatch(/companion|buddy|botId|teammate-2/i);
  });
});

describe('left navigation New button open-in-new-window', () => {
  const stubDesktopApi = (
    platform: 'darwin' | 'win32' | 'linux',
    openSessionInNewWindow = vi.fn(async () => undefined),
  ) => {
    vi.stubGlobal('electronAPI', {
      platform,
      maker: { openSessionInNewWindow },
    });
    return openSessionInNewWindow;
  };

  it('opens a new window on Command+Click on macOS while keeping plain click and Ctrl+Click in-window', async () => {
    const openSessionInNewWindow = stubDesktopApi('darwin');
    render(<Harness initialPath="/cc-agent/session-1" />);
    const newButton = screen.getByRole('button', { name: 'ccAgent.layout.new' });

    fireEvent.click(newButton, { metaKey: true });
    await waitFor(() => expect(openSessionInNewWindow).toHaveBeenCalledWith('/cc-agent/new', undefined));
    expect(screen.getByTestId('location').textContent).toBe('/cc-agent/session-1');

    openSessionInNewWindow.mockClear();
    fireEvent.click(newButton, { ctrlKey: true });
    expect(openSessionInNewWindow).not.toHaveBeenCalled();
    expect(screen.getByTestId('location').textContent).toBe('/cc-agent/new');
  });

  it('opens a new window on Ctrl+Click on Windows while keeping Meta+Click in-window', async () => {
    const openSessionInNewWindow = stubDesktopApi('win32');
    render(<Harness initialPath="/cc-agent/session-1" />);
    const newButton = screen.getByRole('button', { name: 'ccAgent.layout.new' });

    fireEvent.click(newButton, { ctrlKey: true });
    await waitFor(() => expect(openSessionInNewWindow).toHaveBeenCalledWith('/cc-agent/new', undefined));
    expect(screen.getByTestId('location').textContent).toBe('/cc-agent/session-1');

    openSessionInNewWindow.mockClear();
    fireEvent.click(newButton, { metaKey: true });
    expect(openSessionInNewWindow).not.toHaveBeenCalled();
    expect(screen.getByTestId('location').textContent).toBe('/cc-agent/new');
  });

  it('opens a new window from the right-click and keyboard context menu and reports failures', async () => {
    const openSessionInNewWindow = stubDesktopApi('darwin');
    render(<Harness initialPath="/cc-agent/session-1" />);
    const newButton = screen.getByRole('button', { name: 'ccAgent.layout.new' });

    fireEvent.contextMenu(newButton, { clientX: 48, clientY: 88 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.openInNewWindow' }));
    await waitFor(() => expect(openSessionInNewWindow).toHaveBeenCalledWith('/cc-agent/new', undefined));
    expect(screen.getByTestId('location').textContent).toBe('/cc-agent/session-1');

    openSessionInNewWindow.mockRejectedValueOnce(new Error('window failed'));
    fireEvent.keyDown(newButton, { key: 'F10', shiftKey: true });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.openInNewWindow' }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('ccAgent.common.openFailed'));
  });

  it.each([
    ['darwin', 'ccAgent.sidebar.sessionMenu.openInNewWindowShortcutMac'],
    ['win32', 'ccAgent.sidebar.sessionMenu.openInNewWindowShortcutOther'],
    ['linux', 'ccAgent.sidebar.sessionMenu.openInNewWindowShortcutOther'],
  ] as const)(
    'displays the %s modifier-click shortcut hint beside Open in new window',
    async (platform, expectedShortcutKey) => {
      stubDesktopApi(platform);
      render(<Harness initialPath="/cc-agent/session-1" />);
      const newButton = screen.getByRole('button', { name: 'ccAgent.layout.new' });

      fireEvent.contextMenu(newButton, { clientX: 48, clientY: 88 });
      const menuItem = await screen.findByRole('menuitem', {
        name: 'ccAgent.sidebar.sessionMenu.openInNewWindow',
      });
      const shortcut = within(menuItem).getByText(expectedShortcutKey);
      expect(shortcut.getAttribute('aria-hidden')).toBe('true');
    },
  );
  it('opens a new window on modifier-click from a buddy page without navigating', async () => {
    const openSessionInNewWindow = stubDesktopApi('darwin');
    render(<Harness initialPath="/bots/teammate-2" />);
    const newButton = screen.getByRole('button', { name: 'ccAgent.layout.new' });
    expect(newButton.getAttribute('aria-description')).toBe('ccAgent.layout.newHint');

    fireEvent.click(newButton, { metaKey: true });
    await waitFor(() => expect(openSessionInNewWindow).toHaveBeenCalledWith('/cc-agent/new', undefined));
    expect(screen.getByTestId('location').textContent).toBe('/bots/teammate-2');
  });
});

it.each([false, true])('shows default plugins at top (rail=%s), clears stale arrivals and respects opt-out', rail => {
  const org = { ...SITES, instanceId: '_ns__acme__helper', defaultAtTop: true };
  mainViewsMock.sidebarVisible = [org];
  seedKnownPlugins([]);
  if (rail) render(<MainViewHistoryProvider><SidebarTestRouter initialEntries={['/cc-agent']}><SidebarRailNavigation renderSearch={() => <button aria-label="Rail search" />} /></SidebarTestRouter></MainViewHistoryProvider>);
  else render(<Harness initialPath="/cc-agent" />);
  expect(screen.getByRole('button', { name: '站点' })).toBeTruthy();
  expect(JSON.parse(localStorage.getItem('sidebar-navigation:apps:v1')!)[OWNER].unseen).toEqual([]);
  act(() => setSidebarNavigationPrefs(OWNER, {
    order: ['automations', 'plugins', 'search'], visible: ['automations', 'plugins', 'search'], appsAtTop: [],
  }, ['app:_ns__acme__helper']));
  expect(screen.queryByRole('button', { name: '站点' })).toBeNull();
  fireEvent.pointerDown(screen.getByRole('button', { name: 'sidebar.navigation.more' }), { button: 0, ctrlKey: false });
  const entry = screen.getByRole('menuitem', { name: /站点/ });
  expect(entry.textContent).not.toContain('sidebar.navigation.new');
  cleanup();
});
it('does not snapshot default top placement during first-run upgrade', () => {
  mainViewsMock.sidebarVisible = [{ ...SITES, defaultAtTop: true }];
  render(<Harness initialPath="/cc-agent" />);
  expect(screen.getByRole('button', { name: '站点' })).toBeTruthy();
  expect(JSON.parse(localStorage.getItem(`sidebar-navigation:v2.owner.${OWNER}`)!)).toEqual({});
});
it('keeps a default organization plugin completely hidden when its own sidebar switch is off', () => {
  mainViewsMock.routeCapable = [{ ...SITES, defaultAtTop: true }];
  render(<Harness initialPath="/cc-agent" />);
  expect(screen.queryByRole('button', { name: '站点' })).toBeNull();
  fireEvent.pointerDown(screen.getByRole('button', { name: 'sidebar.navigation.more' }), { button: 0, ctrlKey: false });
  expect(screen.queryByRole('menuitem', { name: /站点/ })).toBeNull();
});

it('clears an unseen arrival when catalog backfill promotes it, before the user moves it into More', () => {
  seedKnownPlugins([]);
  mainViewsMock.sidebarVisible = [SITES];
  const view = render(<Harness initialPath="/cc-agent" />);
  expect(JSON.parse(localStorage.getItem('sidebar-navigation:apps:v1')!)[OWNER].unseen).toEqual([SITES.instanceId]);
  mainViewsMock.sidebarVisible = [{ ...SITES, defaultAtTop: true }];
  view.rerender(<Harness initialPath="/cc-agent" />);
  expect(JSON.parse(localStorage.getItem('sidebar-navigation:apps:v1')!)[OWNER].unseen).toEqual([]);
  act(() => setSidebarNavigationPrefs(OWNER, {
    order: ['automations', 'plugins', 'search'], visible: ['automations', 'plugins', 'search'], appsAtTop: [],
  }, ['app:xd-sites']));
  expect(screen.queryByRole('button', { name: /sidebar.navigation.more · sidebar.navigation.new/ })).toBeNull();
});

it('does not re-run first-run migration or re-pin a plugin when the user unchecks it after a failed first-run write', () => {
  mainViewsMock.sidebarVisible = [SITES];
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('storage unavailable');
  });
  try {
    render(<Harness initialPath="/cc-agent" />);
  } finally {
    setItem.mockRestore();
  }
  expect(screen.getByRole('button', { name: '站点' })).toBeTruthy();
  expect(localStorage.getItem('sidebar-navigation:apps:v1')).toBeNull();

  act(() => setSidebarNavigationPrefs(OWNER, {
    order: ['automations', 'plugins', 'search'],
    visible: ['automations', 'plugins', 'search'],
    appsAtTop: [],
  }, []));
  expect(screen.queryByRole('button', { name: '站点' })).toBeNull();
  expect(getSidebarNavigationPrefs(OWNER).appsAtTop).toEqual([]);
  expect(JSON.parse(localStorage.getItem(`sidebar-navigation:v2.owner.${OWNER}`)!)).toEqual({});
  expect(localStorage.getItem('sidebar-navigation:apps:v1')).toBeNull();
});

describe('Plugin update confirmation attention across sidebar placements', () => {
  const hold = {
    source: 'server' as const,
    pluginId: 'plugin-a',
    releaseKey: 'release-2',
    contentKey: 'release-2',
  };

  function mockPluginUpdateAttention(initialHolds = [hold]) {
    let current = initialHolds;
    const listeners = new Set<() => void>();
    vi.stubGlobal('electronAPI', {
      pluginMarket: {
        listUpdateAttention: vi.fn(async () => current),
        onUpdateConsentHoldsChanged: vi.fn((cb: () => void) => {
          listeners.add(cb);
          return () => {
            listeners.delete(cb);
          };
        }),
      },
    });
    return {
      setHolds(next: typeof initialHolds) {
        current = next;
        listeners.forEach((listener) => listener());
      },
    };
  }

  function findDot(element: HTMLElement, tone: string) {
    return Array.from(element.querySelectorAll('span')).find((span) =>
      span.className.includes(`--card-status-${tone}`),
    );
  }

  it.each(['row', 'rail'] as const)(
    'shows an awaiting dot with confirmation tooltip in %s and clears it when ignored',
    async (placement) => {
      mockPluginUpdateAttention([hold]);
      const ui = () => (
        <MainViewHistoryProvider>
          <SidebarTestRouter initialEntries={['/cc-agent/session-1']}>
            {placement === 'rail'
              ? <SidebarRailNavigation renderSearch={() => null} />
              : <SidebarTopNav />}
          </SidebarTestRouter>
        </MainViewHistoryProvider>
      );
      render(ui());
      const pluginsButton = () => screen.getByRole('button', { name: 'sidebar.tabs.plugins' });
      await waitFor(() => expect(findDot(pluginsButton(), 'awaiting')).toBeTruthy());

      fireEvent.keyDown(document, { key: 'Tab' });
      fireEvent.focus(pluginsButton());
      await waitFor(() => {
        expect(screen.getByRole('tooltip').textContent).toBe('settings.ghosts.page.updateAttention');
      });

      act(() => {
        ignorePluginUpdateAttention('local', OWNER, 0);
      });
      await waitFor(() => expect(findDot(pluginsButton(), 'awaiting')).toBeUndefined());
    },
  );

  it('keeps error tone above plugin update confirmation awaiting tone', async () => {
    mockPluginUpdateAttention([hold]);
    reviewMock.updates = [{ unread: true, status: 'rejected' }];
    render(
      <MainViewHistoryProvider>
        <SidebarTestRouter initialEntries={['/cc-agent/session-1']}>
          <SidebarTopNav />
        </SidebarTestRouter>
      </MainViewHistoryProvider>,
    );
    const pluginsButton = () => screen.getByRole('button', { name: 'sidebar.tabs.plugins' });
    await waitFor(() => expect(findDot(pluginsButton(), 'error')).toBeTruthy());
    expect(findDot(pluginsButton(), 'awaiting')).toBeUndefined();
  });

  it.each(['expanded', 'rail'] as const)(
    'bubbles awaiting dot to More in %s when plugins is hidden and prioritizes unseen arrivals without stacking',
    async (variant) => {
      mockPluginUpdateAttention([hold]);
      setSidebarNavigationPrefs(OWNER, {
        order: ['automations', 'plugins', 'search'],
        visible: ['automations', 'search'],
      });
      const ui = () => (
        <MainViewHistoryProvider>
          <SidebarTestRouter initialEntries={['/cc-agent/session-1']}>
            {variant === 'rail'
              ? <SidebarRailNavigation renderSearch={() => null} />
              : <SidebarTopNav />}
          </SidebarTestRouter>
        </MainViewHistoryProvider>
      );
      const view = render(ui());
      const moreButton = () => screen.getByRole('button', { name: 'sidebar.navigation.more' });
      await waitFor(() => expect(findDot(moreButton(), 'awaiting')).toBeTruthy());

      fireEvent.keyDown(document, { key: 'Tab' });
      fireEvent.focus(moreButton());
      await waitFor(() => {
        expect(screen.getByRole('tooltip').textContent).toBe('settings.ghosts.page.updateAttention');
      });

      fireEvent.pointerDown(moreButton(), { button: 0, ctrlKey: false });
      const pluginsMenuItem = screen.getByRole('menuitem', { name: 'sidebar.tabs.plugins' });
      expect(findDot(pluginsMenuItem, 'awaiting')).toBeTruthy();

      seedKnownPlugins([]);
      mainViewsMock.sidebarVisible = [SITES];
      view.rerender(ui());
      const moreWithNew = await screen.findByRole('button', {
        name: 'sidebar.navigation.more · sidebar.navigation.new',
      });
      expect(findDot(moreWithNew, 'awaiting')).toBeUndefined();
      if (variant === 'expanded') {
        expect(moreWithNew.textContent).toContain('sidebar.navigation.new');
      } else {
        expect(findDot(moreWithNew, 'done')).toBeTruthy();
      }
    },
  );
});
