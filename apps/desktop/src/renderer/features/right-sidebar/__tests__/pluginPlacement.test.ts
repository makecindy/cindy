// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { InstalledGhost } from '../../../../shared/ghost';

const tabWindow = vi.hoisted(() => ({ solo: false }));
vi.mock('@/lib/sidebarTabWindow', () => ({ isSidebarTabWindow: () => tabWindow.solo }));

import {
  __resetGlobalTabsForTest,
  getActiveGlobalTabId,
  addGlobalPluginTab,
  isPluginWindowPlacement,
} from '../globalTabs';
import { __resetTabGroupsForTest } from '../tabGroups';
import { __setSidebarTabWindowsStateForTest, __resetSidebarTabWindowsStateForTest } from '@/lib/sidebarTabWindowState';
import { focusExistingPluginTab, openPluginInWindow } from '../pluginPlacement';

const ghost = {
  manifest: { id: 'alpha', name: 'Alpha', mainView: { html: 'main.html' } },
  enabled: true,
} as unknown as InstalledGhost;

type Win = { electronAPI?: unknown };

beforeEach(() => {
  window.localStorage.clear();
  __resetGlobalTabsForTest();
  __resetTabGroupsForTest();
  setDataOwnerGeneration('owner-a', 1);
  tabWindow.solo = false;
});

afterEach(() => {
  __resetSidebarTabWindowsStateForTest();
  delete (window as unknown as Win).electronAPI;
  __resetGlobalTabsForTest();
  __resetTabGroupsForTest();
  window.localStorage.clear();
});

describe('openPluginInWindow', () => {
  it('only remembers a window placement when the window really opens', async () => {
    const open = vi.fn(() => Promise.resolve());
    (window as unknown as Win).electronAPI = { sidebarTabWindow: { open, focus: vi.fn() } };

    tabWindow.solo = true;
    openPluginInWindow(ghost);
    expect(open).not.toHaveBeenCalled();
    expect(isPluginWindowPlacement('alpha')).toBe(false);
    expect(getActiveGlobalTabId()).toBe('g_alpha');

    tabWindow.solo = false;
    openPluginInWindow(ghost);
    expect(open).toHaveBeenCalledTimes(1);
    expect(isPluginWindowPlacement('alpha')).toBe(true);

    const failing = vi.fn(() => Promise.reject(new Error('denied')));
    (window as unknown as Win).electronAPI = {
      sidebarTabWindow: { open: failing, focus: vi.fn() },
    };
    openPluginInWindow(ghost);
    await vi.waitFor(() => expect(isPluginWindowPlacement('alpha')).toBe(false));
  });
});

it('focuses a popped-out docked panel only when it contains the requested page', () => {
  const plugin: InstalledGhost = {
    ...ghost,
    manifest: { ...ghost.manifest, panel: { position: 'right', html: 'panel.html' } },
  };
  const tab = addGlobalPluginTab('alpha', { ghost: plugin, view: 'panel' })!;
  __setSidebarTabWindowsStateForTest({ [tab.id]: { windowId: 'panel-window', sessionId: null, open: true } });
  const focus = vi.fn().mockResolvedValue(undefined);
  const returnTab = vi.fn();
  (window as unknown as Win).electronAPI = { sidebarTabWindow: { focus, returnTab } };
  expect(focusExistingPluginTab(plugin)).toBe(false);
  expect(focusExistingPluginTab(plugin, 'panel')).toBe(true);
  expect(focus).toHaveBeenCalledWith(tab.id);
  expect(returnTab).not.toHaveBeenCalled();
});
