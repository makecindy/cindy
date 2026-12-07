// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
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

type MainViewMock = {
  defaultAtTop?: boolean;
  ghostId: string;
  instanceId: string;
  title: string;
  icon: 'globe';
  installedGhost: { iconDataUrl?: string };
};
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
const SITES: MainViewMock = {
  ghostId: 'xd-sites',
  instanceId: 'xd-sites',
  title: '站点',
  icon: 'globe',
  installedGhost: {},
};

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
// SortableJS needs real pointer geometry; jsdom cannot drive it. Capture the list
// props so tests can assert the drag contract and replay a finished drag.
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
    // Rows drag from anywhere except the checkbox, which stays a plain toggle.
    expect(sortableMock.props?.filter).toBe("input[type='checkbox']");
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
    // A changing placement policy must project the same unsaved override.
    const next = getSidebarNavigationPrefs(OWNER, ['app:organization']);
    expect(next.visible).not.toContain('search');
    expect(next.appsAtTop).toEqual(['app:organization']);
  });

  // Unit, engineering-conventions §§8.4–8.5: an arriving default changes the
  // derived preferences, but cannot send another synchronous owner-storage read.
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
    // Unchecking only moves the plugin into More; its own sidebar switch is untouched.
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
    const off = {
      ghostId: 'off', instanceId: 'off', title: 'Off', icon: 'globe' as const, installedGhost: {},
    };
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
    // No overrides remain, so later product defaults keep applying.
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
    // Teammates are a sidebar section of their own now, not a customizable entry.
    expect(screen.queryByRole('checkbox', { name: 'sidebar.navigation.items.bots' })).toBeNull();
    expect(rowOf('sidebar.navigation.items.search').querySelector('.lucide-search')).not.toBeNull();
    expect(rowOf('站点').querySelector('.lucide-globe')).not.toBeNull();
  });
  it('shows the installed logo and falls back to the declared icon when it fails', () => {
    const app = { ...SITES, installedGhost: { iconDataUrl: 'data:image/png;base64,logo' } };
    mainViewsMock.routeCapable = [app];
    mainViewsMock.sidebarVisible = [app];
    render(<SidebarNavigationCustomize onDone={() => {}} />);
    const row = screen.getByRole('checkbox', { name: '站点' }).closest('div')!;
    const image = row.querySelector('img')!;
    expect(image.getAttribute('src')).toBe(app.installedGhost.iconDataUrl);
    fireEvent.error(image);
    expect(row.querySelector('.lucide-globe')).not.toBeNull();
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
    // A fresh window reads each account's layout back from its own key.
    navigationTesting.resetPrefsCache();
    expect(getSidebarNavigationPrefs(OWNER).visible).toEqual(['search']);
    // Without an account the defaults apply and nothing is written.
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
    // The real roster arriving afterwards is the first run: existing plugins stay at the top.
    reconcileSidebarAppArrivals(OWNER, ['xd-sites'], true);
    expect(getSidebarKnownApps(OWNER)).toEqual(['xd-sites']);
    expect(getSidebarNavigationPrefs(OWNER).appsAtTop).toEqual(['app:xd-sites']);
  });

  it('starts the first sidebar plugin in More after an empty but known baseline', () => {
    reconcileSidebarAppArrivals(OWNER, [], true);
    expect(getSidebarKnownApps(OWNER)).toEqual([]);
    reconcileSidebarAppArrivals(OWNER, ['xd-sites'], true);
    // No placement is written: plugins default to More.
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
    // Once storage accepts the placement, the same first run is recorded.
    reconcileSidebarAppArrivals(OWNER, ['xd-sites'], true);
    expect(getSidebarKnownApps(OWNER)).toEqual(['xd-sites']);
    expect(JSON.parse(localStorage.getItem(PREFS_KEY)!).visibility).toEqual({
      'app:xd-sites': true,
    });
  });
});

// Unit, configuration-and-overrides §2: unlike static-roster tests, these cases
// change the Host defaults after opening the production customization panel.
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

// Production Customize + owner storage, configuration-and-overrides §2. Existing tests
// assume all plugins default to More. Minimal failure: one org default and its root sibling.
// Unit/jsdom, no external resources; measured timing in delivery report.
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

// PR #16328 review regression (unit/jsdom, configuration-and-overrides §2):
// Production SidebarNavigationCustomize + sidebarNavigationPrefs; existing tests keep
// sidebarVisible fixed until Done. Minimal failure: a plugin toggled in Customize leaves
// sidebarVisible (while remaining routeCapable), or an untouched hidden default plugin sits
// only in routeCapable during an edit or Reset.
it('preserves pending plugin toggles that leave sidebarVisible and avoids writing false for untouched hidden defaults', () => {
  const plain = { ...SITES, instanceId: '_root__helper', title: 'Public' };
  const org = { ...SITES, instanceId: '_ns__acme__helper', title: 'Organization', defaultAtTop: true };
  const hiddenOrg = { ...SITES, instanceId: '_ns__acme__hidden', title: 'HiddenOrg', defaultAtTop: true };

  // 1) Non-default plugin with a saved true override: uncheck, hide in sidebar, then Done -> clears true override.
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

  // 2) Organization defaultAtTop plugin: uncheck, hide in sidebar (still routeCapable), then Done -> persists false override.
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

  // 3) Untouched hidden org default (only in routeCapable): toggling another entry or Reset never writes false for it.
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

  // 4) Disabled org defaultAtTop plugin: uncheck, disable in another window (remains only in declared), then Done -> persists false override.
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

  // 5) Untouched disabled org default (only in declared): editing another entry or Reset never writes false for it.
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
