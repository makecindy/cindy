// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SidebarNavigationCustomize } from '../SidebarNavigationCustomize';
import {
  __testing as navigationTesting,
  getSidebarKnownApps,
  mergeAbsentOrderEntries,
  reconcileSidebarAppArrivals,
  getSidebarNavigationPrefs,
  setSidebarNavigationPrefs,
} from '../sidebarNavigationPrefs';

type MainViewMock = { defaultAtTop?: boolean; ghostId: string; instanceId: string; title: string; icon: 'globe' };
const OWNER = 'owner-1';
const PREFS_KEY = `sidebar-navigation:v2.owner.${OWNER}`;
const mainViewsMock = vi.hoisted(() => ({
  declared: undefined as MainViewMock[] | undefined,
  routeCapable: [] as MainViewMock[],
  sidebarVisible: [] as MainViewMock[],
}));
const visibilityMock = vi.hoisted(() => ({
  write: vi.fn<(owner: unknown, ghostId: string, visible: boolean) => Promise<boolean>>(
    async () => true,
  ),
}));
const SITES: MainViewMock = { ghostId: 'xd-sites', instanceId: 'xd-sites', title: '站点', icon: 'globe' };

vi.mock('@/cindy-brain/ghostMainViews', () => ({
  useGhostMainViews: () => ({
    declared: mainViewsMock.declared ?? mainViewsMock.routeCapable,
    routeCapable: mainViewsMock.routeCapable,
    sidebarVisible: mainViewsMock.sidebarVisible,
  }),
}));
vi.mock('@/cindy-brain/mainViewVisibilityStore', () => ({
  currentMainViewVisibilityOwner: () => ({ dataOwnerId: 'owner', generation: 1 }),
  writeMainViewSidebarVisible: visibilityMock.write,
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'owner-1' }) }));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => false }));
const sortableMock = vi.hoisted(() => ({
  props: null as null | { onReorder: (ids: string[]) => void; filter?: string },
}));
vi.mock('../SortableList', () => ({
  SortableList: (props: {
    items: readonly string[];
    renderItem: (item: string, index: number) => React.ReactNode;
    onReorder: (ids: string[]) => void;
    filter?: string;
  }) => {
    sortableMock.props = props;
    return (
      <div>
        {props.items.map((item, index) => (
          <div key={item}>{props.renderItem(item, index)}</div>
        ))}
      </div>
    );
  },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: { name?: string }) => (vars?.name ? `${key}: ${vars.name}` : key),
  }),
}));

const defaults = () => ({
  order: ['automations', 'plugins', 'search'] as const,
  visible: ['automations', 'plugins', 'search'] as const,
});

beforeEach(() => {
  localStorage.clear();
  navigationTesting.resetArrivals();
  navigationTesting.resetPrefsCache();
  mainViewsMock.declared = undefined;
  mainViewsMock.routeCapable = [];
  mainViewsMock.sidebarVisible = [];
  visibilityMock.write.mockClear();
  setSidebarNavigationPrefs(OWNER, {
    order: [...defaults().order],
    visible: [...defaults().visible],
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function order(): string[] {
  return screen.getAllByRole('checkbox').map((element) => element.getAttribute('aria-label') ?? '');
}

describe('sidebar navigation customization', () => {
  it('applies a finished drag and saves only explicit overrides', () => {
    render(<SidebarNavigationCustomize onDone={() => {}} />);
    expect(sortableMock.props?.filter).toBe("input[type='checkbox'], [data-sidebar-app-pin]");
    act(() => sortableMock.props!.onReorder(['plugins', 'search', 'automations']));
    expect(order()).toEqual([
      'sidebar.navigation.items.plugins',
      'sidebar.navigation.items.search',
      'sidebar.navigation.items.automations',
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
    expect(getSidebarNavigationPrefs(OWNER).order).toEqual([
      'plugins',
      'search',
      'automations',
    ]);
    expect(JSON.parse(localStorage.getItem(PREFS_KEY)!)).toEqual({
      order: ['plugins', 'search', 'automations'],
    });
  });

  it('reorders with arrow keys and preserves untouched external changes', () => {
    render(<SidebarNavigationCustomize onDone={() => {}} />);
    const grip = screen.getByRole('button', {
      name: 'sidebar.navigation.customize.reorder: sidebar.navigation.items.plugins',
    });
    fireEvent.keyDown(grip, { key: 'ArrowUp' });
    fireEvent.click(screen.getByRole('checkbox', { name: 'sidebar.navigation.items.search' }));
    act(() =>
      setSidebarNavigationPrefs(OWNER, {
        order: [...defaults().order],
        visible: ['plugins', 'search'],
      }),
    );
    expect(order()[0]).toBe('sidebar.navigation.items.plugins');
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
    expect(getSidebarNavigationPrefs(OWNER)).toEqual({
      order: ['plugins', 'automations', 'search'],
      visible: ['plugins'],
      appsAtTop: [],
    });
  });

  it('keeps the saved state in memory if storage fails', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('full');
    });
    expect(setSidebarNavigationPrefs(OWNER, {
      order: [...defaults().order],
      visible: ['automations', 'plugins'],
    })).toBe(false);
    expect(getSidebarNavigationPrefs(OWNER).visible).not.toContain('search');
    const next = getSidebarNavigationPrefs(OWNER, ['app:organization']);
    expect(next.visible).not.toContain('search');
    expect(next.appsAtTop).toEqual(['app:organization']);
  });

  it('reprojects new defaults from one storage read and reuses the same snapshot', () => {
    navigationTesting.resetPrefsCache();
    const reads = vi.spyOn(Storage.prototype, 'getItem');
    expect(getSidebarNavigationPrefs(OWNER).appsAtTop).toEqual([]);
    const next = getSidebarNavigationPrefs(OWNER, ['app:organization']);
    expect(next.appsAtTop).toEqual(['app:organization']);
    expect(getSidebarNavigationPrefs(OWNER, ['app:organization'])).toBe(next);
    expect(reads.mock.calls.filter(([key]) => key === PREFS_KEY)).toHaveLength(1);
  });

  it('invalidates only the owner named by an encoded storage event', () => {
    const other = 'other:account';
    const otherKey = 'sidebar-navigation:v2.owner.other%3Aaccount';
    const current = getSidebarNavigationPrefs(OWNER);
    const before = getSidebarNavigationPrefs(other);
    localStorage.setItem(otherKey, JSON.stringify({ visibility: { search: false } }));
    window.dispatchEvent(new StorageEvent('storage', { key: otherKey }));
    expect(getSidebarNavigationPrefs(other)).not.toBe(before);
    expect(getSidebarNavigationPrefs(other).visible).not.toContain('search');
    expect(getSidebarNavigationPrefs(OWNER)).toBe(current);
  });

  it('clears overrides when resetting to the product defaults', () => {
    setSidebarNavigationPrefs(OWNER, {
      order: ['search', 'plugins', 'automations'],
      visible: ['search'],
    });
    render(<SidebarNavigationCustomize onDone={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.reset' }));
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
    expect(getSidebarNavigationPrefs(OWNER)).toEqual({
      order: [...defaults().order],
      visible: [...defaults().visible],
      appsAtTop: [],
    });
    expect(JSON.parse(localStorage.getItem(PREFS_KEY)!)).toEqual({});
  });

  it('drops the retired Issue and Teammates entries from saved v2 preferences', () => {
    localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({
        order: ['plugins', 'issues', 'bots', 'automations'],
        visibility: { issues: true, bots: false, plugins: false },
      }),
    );
    act(() => window.dispatchEvent(new StorageEvent('storage', { key: PREFS_KEY })));
    expect(getSidebarNavigationPrefs(OWNER)).toEqual({
      order: ['plugins', 'automations', 'search'],
      visible: ['automations', 'search'],
      appsAtTop: [],
    });
    render(<SidebarNavigationCustomize onDone={() => {}} />);
    expect(order()).not.toContain('sidebar.navigation.items.issues');
    expect(order()).not.toContain('sidebar.navigation.items.bots');
  });

  it('keeps edits made after choosing reset', () => {
    setSidebarNavigationPrefs(OWNER, {
      order: ['plugins', 'automations', 'search'],
      visible: ['plugins'],
    });
    render(<SidebarNavigationCustomize onDone={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.reset' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'sidebar.navigation.items.search' }));
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
    expect(getSidebarNavigationPrefs(OWNER)).toEqual({
      order: [...defaults().order],
      visible: ['automations', 'plugins'],
      appsAtTop: [],
    });
  });
  it('lists sidebar plugins and saves unchecking as a move into More', () => {
    mainViewsMock.routeCapable = [SITES];
    mainViewsMock.sidebarVisible = [SITES];
    setSidebarNavigationPrefs(OWNER, {
      order: ['automations', 'plugins', 'search'],
      visible: ['automations', 'plugins', 'search'],
      appsAtTop: ['app:xd-sites'],
    });
    render(<SidebarNavigationCustomize onDone={() => {}} />);
    expect(order()).toEqual([
      'sidebar.navigation.items.automations',
      'sidebar.navigation.items.plugins',
      'sidebar.navigation.items.search',
      '站点',
    ]);
    const sites = screen.getByRole('checkbox', { name: '站点' });
    expect((sites as HTMLInputElement).checked).toBe(true);
    fireEvent.click(sites);
    expect((sites as HTMLInputElement).checked).toBe(false);
    fireEvent.keyDown(
      screen.getByRole('button', { name: 'sidebar.navigation.customize.reorder: 站点' }),
      { key: 'ArrowUp' },
    );
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
    expect(visibilityMock.write).not.toHaveBeenCalled();
    expect(getSidebarNavigationPrefs(OWNER).appsAtTop).toEqual([]);
    expect(getSidebarNavigationPrefs(OWNER).order).toEqual([
      'automations',
      'plugins',
      'app:xd-sites',
      'search',
    ]);
  });

  it('shows a sidebar plugin without a placement unchecked, as it sits in More', () => {
    mainViewsMock.routeCapable = [SITES];
    mainViewsMock.sidebarVisible = [SITES];
    render(<SidebarNavigationCustomize onDone={() => {}} />);
    expect((screen.getByRole('checkbox', { name: '站点' }) as HTMLInputElement).checked).toBe(false);
  });
  it.each([
    { label: 'short', namespace: 'acme' },
    { label: 'maximum-length', namespace: 'a'.repeat(128) },
  ])('saves independent placement and order for same-name root and enterprise instances with $label namespace', ({ namespace }) => {
    const root = { ...SITES, instanceId: '_root__xd-sites', title: 'Root sites' };
    const organization = { ...SITES, instanceId: '_ns__' + namespace + '__xd-sites', title: 'Enterprise sites' };
    const organizationEntryId = `app:${organization.instanceId}` as const;
    mainViewsMock.routeCapable = [root, organization];
    mainViewsMock.sidebarVisible = [root, organization];
    const savedOrder = ['app:_root__xd-sites', organizationEntryId, ...defaults().order] as const;
    setSidebarNavigationPrefs(OWNER, { order: [...savedOrder], visible: [...defaults().visible],
      appsAtTop: ['app:_root__xd-sites'] });
    render(<SidebarNavigationCustomize onDone={() => {}} />);
    expect((screen.getByRole('checkbox', { name: 'Root sites' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('checkbox', { name: 'Enterprise sites' }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Root sites' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Enterprise sites' }));
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
    navigationTesting.resetPrefsCache();
    expect(getSidebarNavigationPrefs(OWNER)).toEqual({ order: [...savedOrder],
      visible: [...defaults().visible], appsAtTop: [organizationEntryId] });
  });

  it('leaves out plugins switched off in their own settings and keeps their saved place', () => {
    mainViewsMock.routeCapable = [SITES];
    setSidebarNavigationPrefs(OWNER, {
      order: ['automations', 'plugins', 'search'],
      visible: ['automations', 'plugins', 'search'],
      appsAtTop: ['app:xd-sites'],
    });
    render(<SidebarNavigationCustomize onDone={() => {}} />);
    expect(screen.queryByRole('checkbox', { name: '站点' })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'sidebar.navigation.items.search' }));
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
    expect(getSidebarNavigationPrefs(OWNER).appsAtTop).toEqual(['app:xd-sites']);
  });

  it('drops every plugin placement on reset, including ones switched off for now', () => {
    const off = { ghostId: 'off', instanceId: 'off', title: 'Off', icon: 'globe' as const };
    mainViewsMock.routeCapable = [SITES, off];
    mainViewsMock.sidebarVisible = [SITES];
    setSidebarNavigationPrefs(OWNER, {
      order: ['app:xd-sites', 'automations', 'plugins', 'search'],
      visible: ['automations', 'plugins'],
      appsAtTop: ['app:xd-sites', 'app:off'],
    });
    render(<SidebarNavigationCustomize onDone={() => {}} />);
    expect((screen.getByRole('checkbox', { name: '站点' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.reset' }));
    expect((screen.getByRole('checkbox', { name: '站点' }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
    expect(getSidebarNavigationPrefs(OWNER)).toEqual({
      order: ['automations', 'plugins', 'search'],
      visible: ['automations', 'plugins', 'search'],
      appsAtTop: [],
    });
    expect(JSON.parse(localStorage.getItem(PREFS_KEY)!)).toEqual({});
  });

  it('keeps a plugin re-checked after reset at the top level', () => {
    mainViewsMock.routeCapable = [SITES];
    mainViewsMock.sidebarVisible = [SITES];
    render(<SidebarNavigationCustomize onDone={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.reset' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '站点' }));
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
    expect(getSidebarNavigationPrefs(OWNER).appsAtTop).toEqual(['app:xd-sites']);
  });

  it('toggles from anywhere in the row except the drag handle', () => {
    render(<SidebarNavigationCustomize onDone={() => {}} />);
    const plugins = screen.getByRole('checkbox', { name: 'sidebar.navigation.items.plugins' });
    expect((plugins as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByText('sidebar.navigation.items.plugins'));
    expect((plugins as HTMLInputElement).checked).toBe(false);
    fireEvent.click(plugins.parentElement!);
    expect((plugins as HTMLInputElement).checked).toBe(true);
    fireEvent.click(plugins);
    expect((plugins as HTMLInputElement).checked).toBe(false);
    fireEvent.click(
      screen.getByRole('button', {
        name: 'sidebar.navigation.customize.reorder: sidebar.navigation.items.plugins',
      }),
    );
    expect((plugins as HTMLInputElement).checked).toBe(false);
  });
  it('shows each entry with the icon it uses in the sidebar', () => {
    mainViewsMock.routeCapable = [SITES];
    mainViewsMock.sidebarVisible = [SITES];
    render(<SidebarNavigationCustomize onDone={() => {}} />);
    const rowOf = (name: string) => screen.getByRole('checkbox', { name }).closest('div')!;
    expect(
      rowOf('sidebar.navigation.items.automations').querySelector('.lucide-timer'),
    ).not.toBeNull();
    expect(rowOf('sidebar.navigation.items.plugins').querySelector('.lucide-plug')).not.toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'sidebar.navigation.items.bots' })).toBeNull();
    expect(rowOf('sidebar.navigation.items.search').querySelector('.lucide-search')).not.toBeNull();
    expect(rowOf('站点').querySelector('.lucide-globe')).not.toBeNull();
  });
  it('keeps a separate layout for each account', () => {
    setSidebarNavigationPrefs(OWNER, {
      order: ['search', 'automations', 'plugins'],
      visible: ['search'],
    });
    expect(getSidebarNavigationPrefs('owner-2')).toEqual({
      order: [...defaults().order],
      visible: [...defaults().visible],
      appsAtTop: [],
    });
    expect(localStorage.getItem('sidebar-navigation:v2.owner.owner-2')).toBeNull();
    navigationTesting.resetPrefsCache();
    expect(getSidebarNavigationPrefs(OWNER).visible).toEqual(['search']);
    setSidebarNavigationPrefs(null, { order: [...defaults().order], visible: [] });
    expect(getSidebarNavigationPrefs(null).visible).toEqual([...defaults().visible]);
  });
  it('keeps a switched-off plugin at its place when other entries are reordered', () => {
    mainViewsMock.routeCapable = [SITES];
    setSidebarNavigationPrefs(OWNER, {
      order: ['automations', 'app:xd-sites', 'plugins', 'search'],
      visible: ['automations', 'plugins', 'search'],
    });
    render(<SidebarNavigationCustomize onDone={() => {}} />);
    expect(order()).not.toContain('站点');
    act(() => sortableMock.props!.onReorder(['plugins', 'automations', 'search']));
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
    expect(getSidebarNavigationPrefs(OWNER).order).toEqual([
      'plugins',
      'automations',
      'app:xd-sites',
      'search',
    ]);
  });

  it('keeps a plugin switched off in another window at its place on save', () => {
    mainViewsMock.routeCapable = [SITES];
    mainViewsMock.sidebarVisible = [SITES];
    setSidebarNavigationPrefs(OWNER, {
      order: ['app:xd-sites', 'automations', 'plugins', 'search'],
      visible: ['automations', 'plugins', 'search'],
    });
    const view = render(<SidebarNavigationCustomize onDone={() => {}} />);
    mainViewsMock.sidebarVisible = [];
    view.rerender(<SidebarNavigationCustomize onDone={() => {}} />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'sidebar.navigation.items.search' }));
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
    expect(getSidebarNavigationPrefs(OWNER).order).toEqual([
      'app:xd-sites',
      'automations',
      'plugins',
      'search',
    ]);
  });

  it('keeps a reorder made after choosing reset', () => {
    setSidebarNavigationPrefs(OWNER, {
      order: ['search', 'plugins', 'automations'],
      visible: ['search'],
    });
    render(<SidebarNavigationCustomize onDone={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.reset' }));
    act(() => sortableMock.props!.onReorder(['plugins', 'automations', 'search']));
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
    expect(getSidebarNavigationPrefs(OWNER).order).toEqual([
      'plugins',
      'automations',
      'search',
    ]);
  });

  it('places entries missing from an edited order after their previous neighbour', () => {
    expect(
      mergeAbsentOrderEntries(
        ['plugins', 'automations', 'search'],
        ['app:first', 'automations', 'app:mid', 'plugins', 'search', 'app:last'],
      ),
    ).toEqual(['app:first', 'plugins', 'automations', 'app:mid', 'search', 'app:last']);
  });

  it('records nothing until the installed roster is known', () => {
    reconcileSidebarAppArrivals(OWNER, [], false);
    expect(localStorage.getItem('sidebar-navigation:apps:v1')).toBeNull();
    reconcileSidebarAppArrivals(OWNER, ['xd-sites'], true);
    expect(getSidebarKnownApps(OWNER)).toEqual(['xd-sites']);
    expect(getSidebarNavigationPrefs(OWNER).appsAtTop).toEqual(['app:xd-sites']);
  });

  it('starts the first sidebar plugin in More after an empty but known baseline', () => {
    reconcileSidebarAppArrivals(OWNER, [], true);
    expect(getSidebarKnownApps(OWNER)).toEqual([]);
    reconcileSidebarAppArrivals(OWNER, ['xd-sites'], true);
    expect(getSidebarNavigationPrefs(OWNER).appsAtTop).toEqual([]);
    expect(getSidebarKnownApps(OWNER)).toEqual(['xd-sites']);
  });

  it('retries the first run when the top-level placement of existing plugins cannot be stored', () => {
    const originalSetItem = Storage.prototype.setItem;
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key.startsWith('sidebar-navigation:v2.owner.')) throw new Error('refused');
      originalSetItem.call(this, key, value);
    });
    reconcileSidebarAppArrivals(OWNER, ['xd-sites'], true);
    expect(localStorage.getItem('sidebar-navigation:apps:v1')).toBeNull();
    setItem.mockRestore();
    reconcileSidebarAppArrivals(OWNER, ['xd-sites'], true);
    expect(getSidebarKnownApps(OWNER)).toEqual(['xd-sites']);
    expect(JSON.parse(localStorage.getItem(PREFS_KEY)!).visibility).toEqual({
      'app:xd-sites': true,
    });
  });
});

it.each(['joined', 'promoted', 'joined after reset', 'promoted after reset'] as const)(
  'follows a default plugin %s without freezing its placement', change => {
    const org = { ...SITES, instanceId: '_ns__acme__helper', title: 'Organization' };
    const afterReset = change.endsWith('after reset');
    if (change.startsWith('promoted')) mainViewsMock.sidebarVisible = [org];
    const view = render(<SidebarNavigationCustomize onDone={() => {}} />);
    if (afterReset) {
      fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.reset' }));
    }
    mainViewsMock.sidebarVisible = [{ ...org, defaultAtTop: true }];
    view.rerender(<SidebarNavigationCustomize onDone={() => {}} />);
    const checkbox = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Organization' });
    expect(checkbox.checked).toBe(true);
    if (!afterReset) {
      fireEvent.click(checkbox);
      expect(checkbox.checked).toBe(false);
    }
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
    expect(JSON.parse(localStorage.getItem(PREFS_KEY)!)).toEqual(
      afterReset ? {} : { visibility: { 'app:_ns__acme__helper': false } },
    );
  },
);

it('follows organization defaults, stores both override directions, and resets hidden overrides', () => {
  const org = { ...SITES, instanceId: '_ns__acme__helper', title: 'Organization', defaultAtTop: true };
  const root = { ...SITES, instanceId: '_root__helper', title: 'Public' };
  mainViewsMock.sidebarVisible = [org, root];
  const done = vi.fn();
  const mount = () => render(<SidebarNavigationCustomize onDone={done} />);
  let view = mount();
  expect((screen.getByRole('checkbox', { name: 'Organization' }) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Organization' }));
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
  expect(JSON.parse(localStorage.getItem(PREFS_KEY)!).visibility).toEqual({ 'app:_ns__acme__helper': false });
  view.unmount(); view = mount();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Organization' }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Public' }));
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
  expect(JSON.parse(localStorage.getItem(PREFS_KEY)!).visibility).toEqual({ 'app:_root__helper': true });
  view.unmount();
  mainViewsMock.sidebarVisible = [org];
  view = mount();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Organization' }));
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
  expect(JSON.parse(localStorage.getItem(PREFS_KEY)!).visibility).toEqual({ 'app:_root__helper': true, 'app:_ns__acme__helper': false });
  view.unmount(); view = mount();
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.reset' }));
  expect((screen.getByRole('checkbox', { name: 'Organization' }) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
  expect(JSON.parse(localStorage.getItem(PREFS_KEY)!)).toEqual({});
  view.unmount(); view = mount();
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.reset' }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Organization' }));
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
  expect(JSON.parse(localStorage.getItem(PREFS_KEY)!).visibility).toEqual({ 'app:_ns__acme__helper': false });
});

it('preserves pending plugin toggles that leave sidebarVisible and avoids writing false for untouched hidden defaults', () => {
  const plain = { ...SITES, instanceId: '_root__helper', title: 'Public' };
  const org = { ...SITES, instanceId: '_ns__acme__helper', title: 'Organization', defaultAtTop: true };
  const hiddenOrg = { ...SITES, instanceId: '_ns__acme__hidden', title: 'HiddenOrg', defaultAtTop: true };

  setSidebarNavigationPrefs(OWNER, {
    order: [...defaults().order],
    visible: [...defaults().visible],
    appsAtTop: ['app:_root__helper'],
  });
  mainViewsMock.routeCapable = [plain, hiddenOrg];
  mainViewsMock.sidebarVisible = [plain];
  let view = render(<SidebarNavigationCustomize onDone={() => {}} />);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Public' }));
  mainViewsMock.sidebarVisible = [];
  view.rerender(<SidebarNavigationCustomize onDone={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
  expect(JSON.parse(localStorage.getItem(PREFS_KEY)!)).toEqual({});
  view.unmount();

  mainViewsMock.routeCapable = [org, hiddenOrg];
  mainViewsMock.sidebarVisible = [org];
  view = render(<SidebarNavigationCustomize onDone={() => {}} />);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Organization' }));
  mainViewsMock.sidebarVisible = [];
  view.rerender(<SidebarNavigationCustomize onDone={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
  expect(JSON.parse(localStorage.getItem(PREFS_KEY)!)).toEqual({
    visibility: { 'app:_ns__acme__helper': false },
  });
  view.unmount();

  mainViewsMock.routeCapable = [hiddenOrg];
  mainViewsMock.sidebarVisible = [];
  view = render(<SidebarNavigationCustomize onDone={() => {}} />);
  fireEvent.click(screen.getByRole('checkbox', { name: 'sidebar.navigation.items.search' }));
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
  expect(JSON.parse(localStorage.getItem(PREFS_KEY)!)).toEqual({
    visibility: { search: false, 'app:_ns__acme__helper': false },
  });
  view.unmount();

  view = render(<SidebarNavigationCustomize onDone={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.reset' }));
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
  expect(JSON.parse(localStorage.getItem(PREFS_KEY)!)).toEqual({});
  view.unmount();

  const disabledOrg = { ...SITES, instanceId: '_ns__acme__disabled', title: 'DisabledOrg', defaultAtTop: true };
  mainViewsMock.declared = [org, disabledOrg];
  mainViewsMock.routeCapable = [org];
  mainViewsMock.sidebarVisible = [org];
  view = render(<SidebarNavigationCustomize onDone={() => {}} />);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Organization' }));
  mainViewsMock.routeCapable = [];
  mainViewsMock.sidebarVisible = [];
  view.rerender(<SidebarNavigationCustomize onDone={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
  expect(JSON.parse(localStorage.getItem(PREFS_KEY)!)).toEqual({
    visibility: { 'app:_ns__acme__helper': false },
  });
  view.unmount();

  mainViewsMock.declared = [disabledOrg];
  mainViewsMock.routeCapable = [];
  mainViewsMock.sidebarVisible = [];
  view = render(<SidebarNavigationCustomize onDone={() => {}} />);
  fireEvent.click(screen.getByRole('checkbox', { name: 'sidebar.navigation.items.search' }));
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
  expect(JSON.parse(localStorage.getItem(PREFS_KEY)!)).toEqual({
    visibility: { search: false, 'app:_ns__acme__helper': false },
  });
  view.unmount();

  view = render(<SidebarNavigationCustomize onDone={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.reset' }));
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
  expect(JSON.parse(localStorage.getItem(PREFS_KEY)!)).toEqual({});
});

function pinControl(title: string, pressed: boolean) {
  const row = screen.getByRole('checkbox', { name: title }).parentElement!.parentElement!;
  const key = pressed ? 'unpinFromTop' : 'pinToTop';
  return within(row).queryByRole('button', {
    name: new RegExp(`^sidebar\\.navigation\\.${key}(?::|$)`),
    pressed,
  });
}

function installVisiblePlugins() {
  const apps = [
    SITES,
    { ...SITES, instanceId: 'team-sites', title: 'Team sites' },
    { ...SITES, ghostId: 'notes', instanceId: 'notes', title: 'Notes' },
    { ...SITES, ghostId: 'files', instanceId: 'files', title: 'Files' },
  ];
  mainViewsMock.routeCapable = apps;
  mainViewsMock.sidebarVisible = apps;
  const appsAtTop = apps.map(({ instanceId }) => `app:${instanceId}` as const);
  setSidebarNavigationPrefs(OWNER, {
    order: ['automations', ...appsAtTop, 'plugins', 'search'],
    visible: [...defaults().visible],
    appsAtTop,
  });
  return appsAtTop;
}

it('discards a pin draft and its order changes without saving', () => {
  installVisiblePlugins();
  const { unmount } = render(<SidebarNavigationCustomize onDone={() => {}} />);
  const savedOrder = order();
  fireEvent.click(pinControl(SITES.title, false)!);
  expect(pinControl(SITES.title, true)).not.toBeNull();
  fireEvent.keyDown(
    screen.getByRole('button', { name: 'sidebar.navigation.customize.reorder: 站点' }),
    { key: 'ArrowDown' },
  );
  expect(order()).not.toEqual(savedOrder);
  unmount();

  render(<SidebarNavigationCustomize onDone={() => {}} />);
  expect(pinControl(SITES.title, false)).not.toBeNull();
  expect(order()).toEqual(savedOrder);
});

it('caps draft pins at three without capping visible apps or changing their saved order', () => {
  const appsAtTop = installVisiblePlugins();
  const savedOrder = getSidebarNavigationPrefs(OWNER).order;
  const { unmount } = render(<SidebarNavigationCustomize onDone={() => {}} />);
  for (const title of [SITES.title, 'Team sites', 'Notes']) {
    fireEvent.click(pinControl(title, false)!);
    expect(pinControl(title, true)).not.toBeNull();
  }
  const fourth = pinControl('Files', false);
  if (fourth) fireEvent.click(fourth);
  expect(pinControl('Files', true)).toBeNull();
  fireEvent.click(pinControl(SITES.title, true)!);
  fireEvent.click(pinControl('Files', false)!);
  expect(pinControl('Team sites', true)).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
  expect(getSidebarNavigationPrefs(OWNER)).toMatchObject({
    order: savedOrder,
    appsAtTop,
    pinnedApps: expect.arrayContaining(['app:team-sites', 'app:notes', 'app:files']),
  });
  expect(getSidebarNavigationPrefs(OWNER)).toMatchObject({
    pinnedApps: expect.not.arrayContaining(['app:xd-sites']),
  });
  expect(getSidebarNavigationPrefs('owner-2')).not.toMatchObject({
    pinnedApps: expect.arrayContaining(['app:team-sites']),
  });
  unmount();

  render(<SidebarNavigationCustomize onDone={() => {}} />);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Team sites' }));
  expect(pinControl('Team sites', true)).toBeNull();
  expect(pinControl('Team sites', false)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
  expect(getSidebarNavigationPrefs(OWNER)).not.toMatchObject({
    pinnedApps: expect.arrayContaining(['app:team-sites']),
  });
});

it('restores an unavailable pin unless saving a replacement takes its slot', () => {
  installVisiblePlugins();
  const originalPrefs = getSidebarNavigationPrefs(OWNER);
  setSidebarNavigationPrefs(OWNER, {
    ...originalPrefs,
    pinnedApps: ['app:xd-sites', 'app:team-sites', 'app:notes'],
  });
  const allViews = mainViewsMock.routeCapable;
  mainViewsMock.declared = allViews;
  const availableViews = allViews.filter(({ instanceId }) => instanceId !== 'team-sites');
  mainViewsMock.routeCapable = availableViews;
  mainViewsMock.sidebarVisible = availableViews;
  const done = () =>
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));

  let view = render(<SidebarNavigationCustomize onDone={() => {}} />);
  expect(screen.queryByRole('checkbox', { name: 'Team sites' })).toBeNull();
  done();
  view.unmount();

  mainViewsMock.routeCapable = allViews;
  mainViewsMock.sidebarVisible = allViews;
  view = render(<SidebarNavigationCustomize onDone={() => {}} />);
  expect(pinControl('Team sites', true)).not.toBeNull();
  const originalOrder = order();
  view.unmount();

  mainViewsMock.routeCapable = availableViews;
  mainViewsMock.sidebarVisible = availableViews;
  view = render(<SidebarNavigationCustomize onDone={() => {}} />);
  fireEvent.click(pinControl('Files', false)!);
  expect(pinControl('Files', true)).not.toBeNull();
  done();
  view.unmount();

  mainViewsMock.routeCapable = allViews;
  mainViewsMock.sidebarVisible = allViews;
  render(<SidebarNavigationCustomize onDone={() => {}} />);
  expect(pinControl('Team sites', false)).not.toBeNull();
  for (const title of [SITES.title, 'Notes', 'Files']) {
    expect(pinControl(title, true)).not.toBeNull();
  }
  expect(order()).toEqual(originalOrder);
  const savedPrefs = getSidebarNavigationPrefs(OWNER);
  expect([...savedPrefs.appsAtTop].sort()).toEqual([...originalPrefs.appsAtTop].sort());
  expect(savedPrefs).toMatchObject({
    order: originalPrefs.order,
    pinnedApps: expect.arrayContaining(['app:xd-sites', 'app:notes', 'app:files']),
  });
  expect(getSidebarNavigationPrefs(OWNER).pinnedApps).toHaveLength(3);
});

it('clears saved pins on reset, including an unavailable plugin', () => {
  installVisiblePlugins();
  setSidebarNavigationPrefs(OWNER, {
    ...getSidebarNavigationPrefs(OWNER),
    pinnedApps: ['app:xd-sites', 'app:team-sites'],
  });
  const allViews = mainViewsMock.routeCapable;
  mainViewsMock.declared = allViews;
  mainViewsMock.routeCapable = [SITES];
  mainViewsMock.sidebarVisible = [SITES];
  render(<SidebarNavigationCustomize onDone={() => {}} />);
  expect(pinControl(SITES.title, true)).not.toBeNull();
  expect(screen.queryByRole('checkbox', { name: 'Team sites' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.reset' }));
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.navigation.customize.done' }));
  expect(getSidebarNavigationPrefs(OWNER).pinnedApps ?? []).toEqual([]);
});
