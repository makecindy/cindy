// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  __resetGlobalTabsForTest,
  addGlobalPluginTab,
  captureSidebarSelection,
  defaultGroupForGhost,
  effectivePluginView,
  getActiveGlobalTabId,
  isGlobalSelectionUnscoped,
  setActiveSidebarSessionId,
  getGlobalTabs,
  getGlobalTabsSnapshot,
  hasPluginPlacementMemory,
  isPluginWindowPlacement,
  isPluginMaximizedPlacement,
  readGlobalSelectionForSession,
  rememberPluginMaximized,
  rememberPluginWindowPlacement,
  removeGlobalTab,
  reconcileGlobalPluginTabs,
  reorderGlobalTabs,
  resetPluginPlacement,
  restoreGlobalSelectionForSession,
  sanitizeGlobalTabsSnapshot,
  setActiveGlobalTabId,
  tabShowsPluginView,
} from '../globalTabs';
import { __resetTabGroupsForTest, getTabGroup, setTabGroup } from '../tabGroups';

it('keeps named resource input across reopening and persisted projection', () => {
  const first = addGlobalPluginTab('planner', { resourceViewId: 'board', resourceInput: { filter: 'one' } })!;
  const next = addGlobalPluginTab('planner', { resourceViewId: 'board', resourceInput: { filter: 'two' } })!;
  addGlobalPluginTab('planner', { resourceViewId: 'settings' });
  expect(next.id).toBe(first.id);
  expect(getGlobalTabs()).toHaveLength(2);
  expect(sanitizeGlobalTabsSnapshot(getGlobalTabsSnapshot()).tabs[0].state).toMatchObject({ resourceInput: { filter: 'two' } });
});

it('clears omitted input when reopening a named global page', () => {
  const first = addGlobalPluginTab('planner', { resourceViewId: 'board', resourceInput: { filter: 'one' } })!;
  const reopened = addGlobalPluginTab('planner', { resourceViewId: 'board' })!;
  expect(reopened.id).toBe(first.id);
  expect(getGlobalTabs()).toHaveLength(1);
  __resetGlobalTabsForTest();
  expect(getGlobalTabs()[0].state).toEqual({ instanceId: 'planner', resourceViewId: 'board', resourceInput: {} });
});

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  __resetGlobalTabsForTest();
  __resetTabGroupsForTest();
  setDataOwnerGeneration('owner-a', 1);
});

afterEach(() => {
  __resetGlobalTabsForTest();
  __resetTabGroupsForTest();
  window.localStorage.clear();
});

describe('globalTabs', () => {
  it('throttles sanitized read and write failures independently without losing the live selection', () => {
    const tab = addGlobalPluginTab('private-plugin')!;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const storage = window.sessionStorage;
    const secret = 'private-session';
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage) {
      if (this === storage) throw new DOMException(secret, 'SecurityError');
      return null;
    });
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException(secret, 'QuotaExceededError');
    });
    try {
      for (const id of [secret, 'other']) {
        setActiveSidebarSessionId(id, { restoreSelection: true });
        expect(getActiveGlobalTabId()).toBeNull();
        setActiveGlobalTabId(tab.id);
        expect(getActiveGlobalTabId()).toBe(tab.id);
      }
      expect(warn.mock.calls).toEqual([
        [expect.any(String), 'sidebar selection storage unavailable', { operation: 'read', reason: 'access' }],
        [expect.any(String), 'sidebar selection storage unavailable', { operation: 'write', reason: 'quota' }],
      ]);
    } finally {
      get.mockRestore();
      set.mockRestore();
      warn.mockRestore();
    }
  });

  it('reads and restores a non-active session selection without altering the active session', () => {
    const tabA = addGlobalPluginTab('alpha')!;
    const tabB = addGlobalPluginTab('beta')!;
    setActiveSidebarSessionId('session-b', { restoreSelection: true });
    setActiveGlobalTabId(tabB.id);
    setActiveSidebarSessionId('session-a', { restoreSelection: true });
    setActiveGlobalTabId(tabA.id);

    expect(readGlobalSelectionForSession('session-b')).toBe(tabB.id);
    expect(getActiveGlobalTabId()).toBe(tabA.id);

    restoreGlobalSelectionForSession('session-b', tabA.id);
    expect(readGlobalSelectionForSession('session-b')).toBe(tabB.id);
    expect(getActiveGlobalTabId()).toBe(tabA.id);

    setActiveSidebarSessionId('session-b', { restoreSelection: true });
    expect(getActiveGlobalTabId()).toBe(tabB.id);
  });

  it('retains a plugin selected before session declaration until a session takes over', () => {
    const tab = addGlobalPluginTab('board')!;
    setActiveGlobalTabId(tab.id);
    setActiveSidebarSessionId('a', { restoreSelection: true });
    expect(getActiveGlobalTabId()).toBe(tab.id);
    setActiveSidebarSessionId('b', { restoreSelection: true });
    expect(getActiveGlobalTabId()).toBe(tab.id);
    setActiveGlobalTabId(tab.id);
    setActiveSidebarSessionId('a', { restoreSelection: true });
    expect(getActiveGlobalTabId()).toBeNull();
    setActiveSidebarSessionId('b', { restoreSelection: true });
    expect(getActiveGlobalTabId()).toBe(tab.id);
  });

  it('prefers a remembered selection over an unscoped plugin and drops it on owner change', () => {
    const first = addGlobalPluginTab('first')!;
    const second = addGlobalPluginTab('second')!;
    setActiveSidebarSessionId('a', { restoreSelection: true });
    setActiveGlobalTabId(first.id);
    setActiveSidebarSessionId(undefined);
    setActiveGlobalTabId(second.id);
    setActiveSidebarSessionId('a', { restoreSelection: true });
    expect(getActiveGlobalTabId()).toBe(first.id);
    setActiveSidebarSessionId(undefined);
    setActiveGlobalTabId(second.id);
    setDataOwnerGeneration('owner-a', 2);
    setActiveSidebarSessionId('b', { restoreSelection: true });
    expect(getActiveGlobalTabId()).toBeNull();
  });

  it('drops a missing global selection without reactivating a later installation', () => {
    const tab = addGlobalPluginTab('alpha')!;
    setActiveSidebarSessionId('a', { restoreSelection: true });
    setActiveGlobalTabId(tab.id);
    setActiveSidebarSessionId('b', { restoreSelection: true });
    removeGlobalTab(tab.id);
    setActiveSidebarSessionId('a', { restoreSelection: true });
    expect(getActiveGlobalTabId()).toBeNull();
    setActiveSidebarSessionId('b', { restoreSelection: true });
    addGlobalPluginTab('alpha');
    setActiveSidebarSessionId('a', { restoreSelection: true });
    expect(getActiveGlobalTabId()).toBeNull();
  });

  it('keeps a pinned page selection local to its conversation across navigation and reload', () => {
    const tab = addGlobalPluginTab('alpha')!;
    setActiveSidebarSessionId('conversation-a', { restoreSelection: true });
    setActiveGlobalTabId(tab.id);
    setActiveSidebarSessionId('conversation-b', { restoreSelection: true });
    expect(getActiveGlobalTabId()).toBeNull();
    __resetGlobalTabsForTest();
    setActiveSidebarSessionId('conversation-a', { restoreSelection: true });
    expect(getActiveGlobalTabId()).toBe(tab.id);
    setActiveGlobalTabId(null);
    setActiveSidebarSessionId('conversation-b', { restoreSelection: true });
    setActiveSidebarSessionId('conversation-a', { restoreSelection: true });
    expect(getActiveGlobalTabId()).toBeNull();
  });

  it('adds one tab per plugin instance, persists per data owner and remembers dismissals', () => {
    const tab = addGlobalPluginTab('alpha')!;
    expect(addGlobalPluginTab('alpha')).toEqual(tab);
    expect(getGlobalTabs()).toHaveLength(1);
    expect(window.localStorage.getItem('xdt:rightSidebarGlobalTabs:v1:owner-a')).toContain('alpha');

    setDataOwnerGeneration('owner-b', 1);
    expect(getGlobalTabs()).toEqual([]);
    setDataOwnerGeneration('owner-a', 1);
    expect(getGlobalTabs()).toHaveLength(1);

    setActiveGlobalTabId(tab.id);
    expect(getActiveGlobalTabId()).toBe(tab.id);
    removeGlobalTab(tab.id);
    expect(getGlobalTabs()).toEqual([]);
    expect(getGlobalTabsSnapshot().dismissedInstanceIds).toEqual(['alpha']);
    expect(getActiveGlobalTabId()).toBeNull();
    addGlobalPluginTab('alpha');
    expect(getGlobalTabsSnapshot().dismissedInstanceIds).toEqual([]);
  });

  it('reorders only with a complete id list and picks up writes from other windows', () => {
    const a = addGlobalPluginTab('alpha')!;
    const b = addGlobalPluginTab('beta')!;
    reorderGlobalTabs([b.id]);
    expect(getGlobalTabs().map((tab) => tab.id)).toEqual([a.id, b.id]);
    reorderGlobalTabs([b.id, a.id]);
    expect(getGlobalTabs().map((tab) => tab.id)).toEqual([b.id, a.id]);

    const key = 'xdt:rightSidebarGlobalTabs:v1:owner-a';
    window.localStorage.setItem(
      key,
      JSON.stringify({
        tabs: [{ id: 'g_other', kind: 'plugin-view', state: { instanceId: 'gamma' } }],
        dismissedInstanceIds: [],
      }),
    );
    window.dispatchEvent(new StorageEvent('storage', { key }));
    expect(getGlobalTabs().map((tab) => tab.id)).toEqual(['g_other']);
  });

  it('drops malformed persisted entries instead of loading them', () => {
    expect(
      sanitizeGlobalTabsSnapshot({
        tabs: [
          { id: 'ok', kind: 'plugin-view', state: { instanceId: 'alpha' } },
          { id: 'ok', kind: 'plugin-view', state: { instanceId: 'dup' } },
          { id: 'bad-kind', kind: 'terminal', state: {} },
          { id: 'bad-state', kind: 'plugin-view', state: null },
          'junk',
        ],
        dismissedInstanceIds: ['x', 3, ''],
      }),
    ).toEqual({
      tabs: [{ id: 'ok', kind: 'plugin-view', state: { instanceId: 'alpha' } }],
      dismissedInstanceIds: ['x'],
      placedInstanceIds: [],
      windowInstanceIds: [],
      maximizedInstanceIds: [],
    });
    expect(sanitizeGlobalTabsSnapshot('nope')).toEqual({
      tabs: [],
      dismissedInstanceIds: [],
      placedInstanceIds: [],
      windowInstanceIds: [],
      maximizedInstanceIds: [],
    });
  });

  it('keeps placement memory per plugin instance and resets it on demand', () => {
    const ghost = (position?: 'left' | 'right' | 'top' | 'bottom', mainView?: object) =>
      ({
        manifest: {
          id: 'beta',
          name: 'Beta',
          ...(position !== undefined || mainView === undefined
            ? { panel: { html: 'p.html', ...(position ? { position } : {}) } }
            : {}),
          ...(mainView ? { mainView: { html: 'm.html', ...mainView } } : {}),
        },
        enabled: true,
      }) as unknown as import('../../../../shared/ghost').InstalledGhost;

    const tab = addGlobalPluginTab('beta', { ghost: ghost('bottom') })!;
    expect(tab.id).toBe('g_beta');
    expect(getTabGroup('g_beta')).toBe('bottom');
    setTabGroup('g_beta', 'top');
    removeGlobalTab('g_beta');
    expect(addGlobalPluginTab('beta', { ghost: ghost('bottom') })!.id).toBe('g_beta');
    expect(getTabGroup('g_beta')).toBe('top');
    expect(hasPluginPlacementMemory('beta')).toBe(true);

    rememberPluginWindowPlacement('beta', true);
    rememberPluginMaximized('beta', true);
    expect(isPluginWindowPlacement('beta')).toBe(true);
    resetPluginPlacement('beta', ghost('bottom'));
    expect(isPluginWindowPlacement('beta')).toBe(false);
    expect(isPluginMaximizedPlacement('beta')).toBe(false);
    expect(getTabGroup('g_beta')).toBe('bottom');

    expect(defaultGroupForGhost(ghost(undefined))).toBe('left');
    expect(defaultGroupForGhost(ghost(undefined, { open: 'sidebar', side: 'right' }))).toBe(
      'right',
    );
    expect(defaultGroupForGhost(ghost(undefined, { open: 'page' }))).toBe('right');
  });
  it('records which page a plugin-view tab hosts and defaults the side per page', () => {
    const ghost = (extra: object = {}) =>
      ({
        manifest: {
          id: 'gamma',
          name: 'Gamma',
          panel: { html: 'panel.html' },
          mainView: { html: 'view.html', open: 'sidebar' },
          ...extra,
        },
        enabled: true,
      }) as unknown as import('../../../../shared/ghost').InstalledGhost;
    const g = ghost();
    const panelTab = addGlobalPluginTab('gamma', { ghost: g })!;
    expect((panelTab.state as { view?: string }).view).toBe('panel');
    expect(defaultGroupForGhost(g, 'panel')).toBe('left');
    expect(defaultGroupForGhost(g, 'main')).toBe('right');
    expect(tabShowsPluginView(panelTab.state as never, g)).toBe(false);
    const mainTab = addGlobalPluginTab('gamma', { ghost: g, view: 'main' })!;
    expect(mainTab.id).toBe(panelTab.id);
    expect((mainTab.state as { view?: string }).view).toBe('main');
    expect(tabShowsPluginView(mainTab.state as never, g)).toBe(true);
    const same = ghost({ mainView: { html: 'panel.html' } });
    expect(tabShowsPluginView({ instanceId: 'gamma', view: 'panel' }, same)).toBe(true);
    expect(effectivePluginView({ instanceId: 'gamma' }, g)).toBe('panel');
    expect(effectivePluginView({ instanceId: 'gamma' }, ghost({ panel: undefined }))).toBe('main');
  });
  it('migrates every stored docked panel and never overwrites another window with a stale cache', () => {
    const many = Array.from({ length: 25 }, (_, i) => ({
      manifest: { id: `p${i}`, name: `P${i}`, panel: { html: 'p.html' } },
      enabled: true,
    })) as unknown as import('../../../../shared/ghost').InstalledGhost[];
    reconcileGlobalPluginTabs(many);
    expect(getGlobalTabs()).toHaveLength(25);

    const key = 'xdt:rightSidebarGlobalTabs:v1:owner-a';
    const other = JSON.parse(window.localStorage.getItem(key)!);
    other.tabs = other.tabs.filter((tab: { id: string }) => tab.id !== 'g_p0');
    window.localStorage.setItem(key, JSON.stringify(other));
    removeGlobalTab('g_p1');
    const ids = getGlobalTabs().map((tab) => tab.id);
    expect(ids).toHaveLength(23);
    expect(ids).not.toContain('g_p0');
    expect(ids).not.toContain('g_p1');
  });

  it('keeps a panel the user had minimized hidden after upgrade instead of auto-adding it', () => {
    window.localStorage.setItem(
      'xdt:ghostPanelBubble:v1',
      JSON.stringify({ p0: { minimized: true }, p1: { minimized: false, x: 1, y: 2 } }),
    );
    const ghosts = ['p0', 'p1'].map((id) => ({
      manifest: { id, name: id, panel: { html: 'p.html' } },
      enabled: true,
    })) as unknown as import('../../../../shared/ghost').InstalledGhost[];
    reconcileGlobalPluginTabs(ghosts);
    expect(getGlobalTabs().map((tab) => tab.id)).toEqual(['g_p1']);
    expect(getGlobalTabsSnapshot().dismissedInstanceIds).toEqual(['p0']);
    reconcileGlobalPluginTabs(ghosts);
    expect(getGlobalTabs()).toHaveLength(1);
    addGlobalPluginTab('p0', { ghost: ghosts[0] });
    expect(getGlobalTabs().map((tab) => tab.id)).toEqual(['g_p1', 'g_p0']);
    reconcileGlobalPluginTabs(ghosts);
    expect(getGlobalTabs()).toHaveLength(2);
  });

  it('keeps a legacy docked panel on the side the user had moved it to', () => {
    const layout = {
      schemaVersion: 1,
      sidebar: { type: 'pane', id: 's', panelKind: 'session-list', edge: 'left' },
      content: {
        type: 'split',
        id: 'root',
        direction: 'row',
        children: [
          { fraction: 0.5, node: { type: 'pane', id: 'c', panelKind: 'chat-main' } },
          { fraction: 0.2, node: { type: 'pane', id: 'g', panelKind: 'ghost:p0' } },
          { fraction: 0.3, node: { type: 'pane', id: 'r', panelKind: 'right-tabs' } },
        ],
      },
      float: [],
    };
    const win = window as unknown as { electronAPI?: unknown };
    win.electronAPI = { layout: { getStateSync: () => ({ layout }) } };
    try {
      const ghosts = ['p0', 'p1'].map((id) => ({
        manifest: { id, name: id, panel: { html: 'p.html' } },
        enabled: true,
      })) as unknown as import('../../../../shared/ghost').InstalledGhost[];
      reconcileGlobalPluginTabs(ghosts);
      expect(getTabGroup('g_p0')).toBe('right');
      expect(getTabGroup('g_p1')).toBe('left');
    } finally {
      delete win.electronAPI;
    }
  });

  it('keeps the recorded plugin view when hydrating a plugin-view tab state', async () => {
    await import('../plugins/plugin-view');
    const { getTabKind } = await import('../registry');
    const plugin = getTabKind('plugin-view');
    const hydrate = (raw: unknown) => plugin?.hydrateState?.(raw);
    expect(hydrate({ instanceId: 'a', view: 'main' })).toEqual({
      instanceId: 'a',
      view: 'main',
    });
    expect(hydrate({ instanceId: 'a', view: 'bogus' })).toEqual({
      instanceId: 'a',
    });
  });

  it('refreshes unscoped ownership when re-selecting the same global tab after leaving a session', () => {
    const tab = addGlobalPluginTab('alpha')!;
    setActiveSidebarSessionId('session-a', { restoreSelection: true });
    setActiveGlobalTabId(tab.id);
    expect(isGlobalSelectionUnscoped()).toBe(false);

    setActiveSidebarSessionId(null, { restoreSelection: false });
    expect(getActiveGlobalTabId()).toBe(tab.id);
    expect(isGlobalSelectionUnscoped()).toBe(false);

    const beforeReselect = captureSidebarSelection();
    setActiveGlobalTabId(tab.id);
    expect(beforeReselect()).toBe(false);
    expect(isGlobalSelectionUnscoped()).toBe(true);

    const afterReselect = captureSidebarSelection();
    setActiveGlobalTabId(tab.id);
    expect(afterReselect()).toBe(true);

    setActiveSidebarSessionId('session-b', { restoreSelection: true });
    expect(getActiveGlobalTabId()).toBe(tab.id);

    setActiveSidebarSessionId('session-a', { restoreSelection: true });
    setActiveGlobalTabId(tab.id);
    expect(isGlobalSelectionUnscoped()).toBe(false);
  });
});
