// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const installedGhostsMock = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => installedGhostsMock.list,
  readInstalledGhostsSnapshot: () => installedGhostsMock.list,
}));
vi.mock('../TabGroupPanel', () => ({
  tabGroupPanelComponent: () => () => null,
}));

import { createDefaultLayout, type Layout } from '../../../../shared/layoutTree';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  __resetSidebarTabWindowsStateForTest,
  __setSidebarTabWindowsStateForTest,
} from '@/lib/sidebarTabWindowState';
import {
  __resetPanelRegistryForTest,
  hasPanelKind,
  isPanelKindParked,
} from '@/panels/registry';
import { __resetGlobalTabsForTest, addGlobalPluginTab, removeGlobalTab } from '../globalTabs';
import { setFileTabUnsaved } from '../lib/unsavedFileTabs';
import { _resetStore } from '../store';
import { useTabGroupPanes } from '../tabGroupPanes';
import { __resetTabGroupsForTest, setTabGroup } from '../tabGroups';

let currentLayout: Layout;
const setLayout = vi.fn(async (layout: Layout) => {
  currentLayout = layout;
});

beforeEach(() => {
  window.localStorage.clear();
  __resetGlobalTabsForTest();
  __resetTabGroupsForTest();
  __resetPanelRegistryForTest();
  __resetSidebarTabWindowsStateForTest();
  _resetStore();
  setDataOwnerGeneration('owner-a', 1);
  currentLayout = createDefaultLayout();
  setLayout.mockClear();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    layout: {
      getStateSync: () => ({ layout: currentLayout }),
      onChanged: () => () => undefined,
      set: setLayout,
    },
    sidebarTabWindow: {},
  };
  installedGhostsMock.list = [
    {
      manifest: { id: 'alpha', name: 'Alpha', panel: { html: 'p.html', title: 'Alpha' } },
      enabled: true,
    },
  ];
});

afterEach(() => {
  __resetGlobalTabsForTest();
  __resetTabGroupsForTest();
  __resetPanelRegistryForTest();
  installedGhostsMock.list = [];
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('useTabGroupPanes', () => {
  it.each(['right', 'left', 'top', 'bottom'] as const)(
    'shows an explicitly opened global resource on a non-task route in the %s group', group => {
      installedGhostsMock.list = [{ enabled: true, approval: { state: 'approved', revision: 'one' },
        manifest: { id: 'alpha', name: 'Alpha', mcpApps: {
          ui: { resources: [{ uri: 'ui://board', file: 'board.html' }], tools: {} },
          host: { views: [{ id: 'board', title: 'Board', resourceUri: 'ui://board', scope: 'global' }] },
        } } }];
      const { result } = renderHook(() => useTabGroupPanes({
        sessionId: null, enabled: true, onChatRoute: false, remoteHostId: null,
      }));
      const layoutBefore = currentLayout;
      let tabId = '';
      act(() => { tabId = addGlobalPluginTab('alpha', { resourceViewId: 'board', groupId: group })!.id; });
      if (group === 'right') {
        expect(result.current.namedGlobalPage).toBe(true);
        expect(currentLayout).toBe(layoutBefore);
      } else {
        expect(hasPanelKind(`tab-group:${group}`)).toBe(true);
        expect(isPanelKindParked(`tab-group:${group}`)).toBe(false);
      }
      act(() => removeGlobalTab(tabId));
      expect(result.current.namedGlobalPage).toBe(false);
      if (group !== 'right') expect(hasPanelKind(`tab-group:${group}`)).toBe(false);
    },
  );

  it('does not keep a non-task global page present after disabling, detaching or popping it out', () => {
    const ghost = { enabled: true, approval: { state: 'approved', revision: 'one' },
      manifest: { id: 'alpha', mcpApps: {
        ui: { resources: [{ uri: 'ui://board', file: 'board.html' }], tools: {} },
        host: { views: [{ id: 'board', title: 'Board', resourceUri: 'ui://board', scope: 'global' }] },
      } } };
    installedGhostsMock.list = [ghost];
    const tab = addGlobalPluginTab('alpha', { resourceViewId: 'board' })!;
    const { result, rerender } = renderHook(({ enabled }) => useTabGroupPanes({
      sessionId: null, enabled, onChatRoute: false, remoteHostId: null,
    }), { initialProps: { enabled: true } });
    expect(result.current.namedGlobalPage).toBe(true);
    installedGhostsMock.list = [{ ...ghost, enabled: false }];
    rerender({ enabled: true });
    expect(result.current.namedGlobalPage).toBe(false);
    installedGhostsMock.list = [ghost];
    rerender({ enabled: false });
    expect(result.current.namedGlobalPage).toBe(false);
    rerender({ enabled: true });
    expect(result.current.namedGlobalPage).toBe(true);
    act(() => __setSidebarTabWindowsStateForTest({ [tab.id]: { windowId: 'w1', sessionId: null, open: true } }));
    expect(result.current.namedGlobalPage).toBe(false);
  });

  it('records the last global page close on the frame readiness disappears', () => {
    installedGhostsMock.list = [{
      enabled: true,
      approval: { state: 'approved', revision: 'one' },
      manifest: { id: 'alpha', name: 'Alpha', mcpApps: {
        ui: { resources: [{ uri: 'ui://board', file: 'board.html' }], tools: {} },
        host: { views: [{ id: 'board', title: 'Board', resourceUri: 'ui://board', scope: 'global' }] },
      } },
    }];
    const tab = addGlobalPluginTab('alpha', { resourceViewId: 'board' })!;
    const { result, rerender } = renderHook(() =>
      useTabGroupPanes({ sessionId: null, enabled: true, onChatRoute: false, remoteHostId: null }));
    expect(result.current).toEqual({ namedGlobalPage: true, lastNamedGlobalPageClosed: false });
    act(() => removeGlobalTab(tab.id));
    expect(result.current).toEqual({ namedGlobalPage: false, lastNamedGlobalPageClosed: true });
    rerender();
    expect(result.current).toEqual({ namedGlobalPage: false, lastNamedGlobalPageClosed: false });
    let again = '';
    act(() => { again = addGlobalPluginTab('alpha', { resourceViewId: 'board' })!.id; });
    expect(result.current).toEqual({ namedGlobalPage: true, lastNamedGlobalPageClosed: false });
    act(() => removeGlobalTab(again));
    expect(result.current).toEqual({ namedGlobalPage: false, lastNamedGlobalPageClosed: true });
  });

  it('treats moving the last named global page to the other side as a move, not a close', () => {
    installedGhostsMock.list = [{
      enabled: true,
      approval: { state: 'approved', revision: 'one' },
      manifest: { id: 'alpha', name: 'Alpha', mcpApps: {
        ui: { resources: [{ uri: 'ui://board', file: 'board.html' }], tools: {} },
        host: { views: [{ id: 'board', title: 'Board', resourceUri: 'ui://board', scope: 'global' }] },
      } },
    }];
    const tab = addGlobalPluginTab('alpha', { resourceViewId: 'board' })!;
    const { result } = renderHook(() =>
      useTabGroupPanes({ sessionId: null, enabled: true, onChatRoute: false, remoteHostId: null }));
    expect(result.current).toEqual({ namedGlobalPage: true, lastNamedGlobalPageClosed: false });

    act(() => setTabGroup(tab.id, 'left'));
    expect(result.current).toEqual({ namedGlobalPage: false, lastNamedGlobalPageClosed: false });

    act(() => setTabGroup(tab.id, 'right'));
    expect(result.current).toEqual({ namedGlobalPage: true, lastNamedGlobalPageClosed: false });

    act(() => removeGlobalTab(tab.id));
    expect(result.current).toEqual({ namedGlobalPage: false, lastNamedGlobalPageClosed: true });
  });

  it('registers an edge group and inserts its pane when a visible tab lands there; unregisters when it leaves', () => {
    const tab = addGlobalPluginTab('alpha')!;
    const { rerender } = renderHook(
      (props: { enabled: boolean }) =>
        useTabGroupPanes({ sessionId: null, enabled: props.enabled, remoteHostId: null }),
      { initialProps: { enabled: true } },
    );
    expect(hasPanelKind('tab-group:left')).toBe(false);

    act(() => setTabGroup(tab.id, 'left'));
    expect(hasPanelKind('tab-group:left')).toBe(true);
    expect(setLayout).toHaveBeenCalledTimes(1);
    const kinds = (
      currentLayout.content as { children: { node: { panelKind?: string } }[] }
    ).children.map((c) => c.node.panelKind);
    expect(kinds).toEqual(['tab-group:left', 'chat-main', 'right-tabs']);

    act(() => setTabGroup(tab.id, 'right'));
    expect(hasPanelKind('tab-group:left')).toBe(false);
    expect(setLayout).toHaveBeenCalledTimes(1);

    act(() => setTabGroup(tab.id, 'left'));
    expect(hasPanelKind('tab-group:left')).toBe(true);
    expect(setLayout).toHaveBeenCalledTimes(1);

    rerender({ enabled: false });
    expect(hasPanelKind('tab-group:left')).toBe(false);
  });

  it('组里没有当前页签但有未保存文件时停放，保存后注销', () => {
    const tab = addGlobalPluginTab('alpha')!;
    act(() => {
      setTabGroup(tab.id, 'left');
      setTabGroup('file-tab', 'left');
    });
    renderHook(() => useTabGroupPanes({ sessionId: null, enabled: true, remoteHostId: null }));
    act(() => setFileTabUnsaved('file-tab', true));
    expect(isPanelKindParked('tab-group:left')).toBe(false);

    act(() => removeGlobalTab(tab.id));
    expect(hasPanelKind('tab-group:left')).toBe(true);
    expect(isPanelKindParked('tab-group:left')).toBe(true);

    act(() => setFileTabUnsaved('file-tab', false));
    expect(hasPanelKind('tab-group:left')).toBe(false);
  });

  it('伙伴核验时只保留已显示的全局主视图，离开聊天后仍停放', () => {
    installedGhostsMock.list = [{ enabled: true, manifest: {
      id: 'alpha', name: 'Alpha', mainView: { html: 'index.html', open: 'sidebar', side: 'left' },
    } }];
    const tab = addGlobalPluginTab('alpha', { view: 'main', groupId: 'left' })!;
    const { result, rerender } = renderHook(
      ({ chat, pending }) => useTabGroupPanes({
        sessionId: null, enabled: true, onChatRoute: chat, companionVerificationPending: pending, remoteHostId: null,
      }),
      { initialProps: { chat: false, pending: true } },
    );
    expect(hasPanelKind('tab-group:left')).toBe(false);
    rerender({ chat: true, pending: false });
    expect(hasPanelKind('tab-group:left')).toBe(true);
    rerender({ chat: false, pending: true });
    expect(isPanelKindParked('tab-group:left')).toBe(false);
    expect(result.current.namedGlobalPage).toBe(false);
    rerender({ chat: true, pending: false });
    expect(isPanelKindParked('tab-group:left')).toBe(false);
    rerender({ chat: false, pending: false });
    expect(isPanelKindParked('tab-group:left')).toBe(true);
    rerender({ chat: false, pending: true });
    expect(isPanelKindParked('tab-group:left')).toBe(true);
    rerender({ chat: true, pending: false });
    rerender({ chat: false, pending: true });
    act(() => removeGlobalTab(tab.id));
    expect(hasPanelKind('tab-group:left')).toBe(false);
    expect(setLayout).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, 'right'] as const)(
    '伙伴核验时保留右组全局主视图的右栏可用性（side=%s），核验结束后恢复', (side) => {
      installedGhostsMock.list = [{ enabled: true, manifest: {
        id: 'right-view', name: 'Right',
        mainView: { html: 'index.html', open: 'sidebar', ...(side ? { side } : {}) },
      } }];
      const tab = addGlobalPluginTab('right-view', { view: 'main', groupId: 'right' })!;
      const { result, rerender } = renderHook(
        ({ chat, pending, enabled }) => useTabGroupPanes({
          sessionId: null, enabled, onChatRoute: chat, companionVerificationPending: pending, remoteHostId: null,
        }),
        { initialProps: { chat: true, pending: false, enabled: true } },
      );
      expect(result.current.namedGlobalPage).toBe(false);
      rerender({ chat: false, pending: true, enabled: true });
      expect(result.current.namedGlobalPage).toBe(true);
      rerender({ chat: true, pending: false, enabled: true });
      expect(result.current.namedGlobalPage).toBe(false);
      rerender({ chat: false, pending: true, enabled: true });
      expect(result.current.namedGlobalPage).toBe(true);
      rerender({ chat: false, pending: true, enabled: false });
      expect(result.current.namedGlobalPage).toBe(false);
      rerender({ chat: false, pending: true, enabled: true });
      expect(result.current.namedGlobalPage).toBe(true);
      act(() => removeGlobalTab(tab.id));
      expect(result.current.namedGlobalPage).toBe(false);
    },
  );

  it('伙伴核验时右组的停靠面板视图不保留右栏可用性', () => {
    installedGhostsMock.list = [{ enabled: true, manifest: {
      id: 'right-panel', name: 'Right Panel',
      panel: { html: 'panel.html', title: 'Right Panel', position: 'right' },
    } }];
    addGlobalPluginTab('right-panel', { view: 'panel', groupId: 'right' });
    const { result } = renderHook(() => useTabGroupPanes({
      sessionId: null, enabled: true, onChatRoute: false, companionVerificationPending: true, remoteHostId: null,
    }));
    expect(result.current.namedGlobalPage).toBe(false);
  });

  describe('离开聊天路由(onChatRoute=false)', () => {
    const renderPanes = (initial: { enabled?: boolean; onChatRoute: boolean }) =>
      renderHook(
        (props: { enabled?: boolean; onChatRoute: boolean }) =>
          useTabGroupPanes({
            sessionId: null,
            enabled: props.enabled ?? true,
            onChatRoute: props.onChatRoute,
            remoteHostId: null,
          }),
        { initialProps: initial },
      );

    it('在聊天页出现过的组停放:kind 保留并标记停放,回到聊天页解除;期间不写树', () => {
      const tab = addGlobalPluginTab('alpha')!;
      act(() => setTabGroup(tab.id, 'left'));
      const { rerender } = renderPanes({ onChatRoute: true });
      expect(setLayout).toHaveBeenCalledTimes(1);

      rerender({ onChatRoute: false });
      expect(hasPanelKind('tab-group:left')).toBe(true);
      expect(isPanelKindParked('tab-group:left')).toBe(true);

      rerender({ onChatRoute: true });
      expect(hasPanelKind('tab-group:left')).toBe(true);
      expect(isPanelKindParked('tab-group:left')).toBe(false);
      expect(setLayout).toHaveBeenCalledTimes(1);
    });

    it('从未在聊天页出现过的组不挂载:启动直接停在非聊天路由', () => {
      const tab = addGlobalPluginTab('alpha')!;
      act(() => setTabGroup(tab.id, 'left'));
      const { rerender } = renderPanes({ onChatRoute: false });
      expect(hasPanelKind('tab-group:left')).toBe(false);
      expect(setLayout).not.toHaveBeenCalled();

      rerender({ onChatRoute: true });
      expect(hasPanelKind('tab-group:left')).toBe(true);
      expect(isPanelKindParked('tab-group:left')).toBe(false);
    });

    it('停放期间组里没有页签了:注销;页签再回来也不凭空挂载', () => {
      const tab = addGlobalPluginTab('alpha')!;
      act(() => setTabGroup(tab.id, 'left'));
      const { rerender } = renderPanes({ onChatRoute: true });
      rerender({ onChatRoute: false });

      act(() => setTabGroup(tab.id, 'right'));
      expect(hasPanelKind('tab-group:left')).toBe(false);
      expect(isPanelKindParked('tab-group:left')).toBe(false);

      act(() => setTabGroup(tab.id, 'left'));
      expect(hasPanelKind('tab-group:left')).toBe(false);
    });

    it('停放期间页签弹到独立窗口:注销', () => {
      const tab = addGlobalPluginTab('alpha')!;
      act(() => setTabGroup(tab.id, 'left'));
      const { rerender } = renderPanes({ onChatRoute: true });
      rerender({ onChatRoute: false });

      act(() =>
        __setSidebarTabWindowsStateForTest({
          [tab.id]: { windowId: 'w1', sessionId: null, open: true },
        }),
      );
      expect(hasPanelKind('tab-group:left')).toBe(false);
    });

    it('整栏分离或右栏窗口状态未加载(enabled=false):聊天页上和停放中都注销', () => {
      const tab = addGlobalPluginTab('alpha')!;
      act(() => setTabGroup(tab.id, 'left'));
      const { rerender } = renderPanes({ onChatRoute: true });

      rerender({ onChatRoute: true, enabled: false });
      expect(hasPanelKind('tab-group:left')).toBe(false);

      rerender({ onChatRoute: true });
      rerender({ onChatRoute: false });
      expect(isPanelKindParked('tab-group:left')).toBe(true);
      rerender({ onChatRoute: false, enabled: false });
      expect(hasPanelKind('tab-group:left')).toBe(false);
      expect(isPanelKindParked('tab-group:left')).toBe(false);
    });
  });
});
