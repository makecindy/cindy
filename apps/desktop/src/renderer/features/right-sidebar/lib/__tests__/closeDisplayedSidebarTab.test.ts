// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  __resetGlobalTabsForTest,
  addGlobalPluginTab,
  getGlobalTabs,
  setActiveGlobalTabId,
} from '../../globalTabs';
import {
  _resetStore,
  addTab,
  ensureHydrated,
  getBucket,
  setTabCloseInterceptor,
} from '../../store';
import { __resetTabGroupsForTest, setTabGroup } from '../../tabGroups';
import {
  closeDisplayedSidebarTab,
  resolveDisplayedSidebarTabId,
} from '../closeDisplayedSidebarTab';

beforeEach(() => {
  window.localStorage.clear();
  _resetStore();
  __resetGlobalTabsForTest();
  __resetTabGroupsForTest();
  setDataOwnerGeneration('owner-close-test', 1);
});

afterEach(() => {
  _resetStore();
  __resetGlobalTabsForTest();
  __resetTabGroupsForTest();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('closeDisplayedSidebarTab', () => {
  it('closes a displayed global plugin tab without touching session tabs', async () => {
    await ensureHydrated('s1');
    const term = await addTab('s1', 'terminal', { title: 'Term' });
    const plugin = addGlobalPluginTab('board', { groupId: 'right' })!;
    setActiveGlobalTabId(plugin.id);

    expect(closeDisplayedSidebarTab({ sessionId: 's1', tabId: plugin.id }, 's1')).toBe(true);
    expect(getGlobalTabs()).toEqual([]);
    expect(getBucket('s1').tabs.map((tab) => tab.id)).toEqual([term.id]);
  });

  it('closes a displayed global plugin tab even when sessionId changed or is null', () => {
    const plugin = addGlobalPluginTab('board', { groupId: 'right' })!;
    setActiveGlobalTabId(plugin.id);

    expect(closeDisplayedSidebarTab({ sessionId: 's1', tabId: plugin.id }, 's2')).toBe(true);
    expect(getGlobalTabs()).toEqual([]);

    const named = addGlobalPluginTab('board', { groupId: 'right', resourceViewId: 'overview' })!;
    expect(closeDisplayedSidebarTab({ sessionId: null, tabId: named.id }, null)).toBe(true);
    expect(getGlobalTabs()).toEqual([]);
  });

  it('closes a displayed session tab and respects close interceptors', async () => {
    await ensureHydrated('s1');
    const fileTab = await addTab('s1', 'file-browser', { selectedFilePath: 'notes.md' });
    const veto = vi.fn(async () => false);
    const clearInterceptor = setTabCloseInterceptor(fileTab.id, veto);

    expect(closeDisplayedSidebarTab({ sessionId: 's1', tabId: fileTab.id }, 's1')).toBe(true);
    await vi.waitFor(() => {
      expect(veto).toHaveBeenCalledTimes(1);
    });
    expect(getBucket('s1').tabs.map((tab) => tab.id)).toEqual([fileTab.id]);

    clearInterceptor();
    expect(closeDisplayedSidebarTab({ sessionId: 's1', tabId: fileTab.id }, 's1')).toBe(true);
    await vi.waitFor(() => {
      expect(getBucket('s1').tabs).toEqual([]);
    });
  });

  it('returns false when displayed tab is missing, moved to another group, or belongs to another session', async () => {
    await ensureHydrated('s1');
    await ensureHydrated('s2');
    const term = await addTab('s1', 'terminal', { title: 'Term' });

    expect(resolveDisplayedSidebarTabId(null, 's1')).toBeNull();
    expect(resolveDisplayedSidebarTabId({ sessionId: 's1', tabId: null }, 's1')).toBeNull();
    expect(closeDisplayedSidebarTab({ sessionId: 's1', tabId: term.id }, 's2')).toBe(false);
    expect(closeDisplayedSidebarTab({ sessionId: 's1', tabId: term.id }, null)).toBe(false);

    setTabGroup(term.id, 'left');
    expect(closeDisplayedSidebarTab({ sessionId: 's1', tabId: term.id }, 's1')).toBe(false);
    expect(getBucket('s1').tabs.map((tab) => tab.id)).toEqual([term.id]);
  });
});
