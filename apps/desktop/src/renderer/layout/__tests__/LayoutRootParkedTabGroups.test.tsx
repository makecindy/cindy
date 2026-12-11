// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const probe = vi.hoisted(() => ({
  mounts: {} as Record<string, number>,
  unmounts: {} as Record<string, number>,
}));
const installedGhostsMock = vi.hoisted(() => ({ list: [] as unknown[] }));

vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => installedGhostsMock.list,
  readInstalledGhostsSnapshot: () => installedGhostsMock.list,
}));
vi.mock('../../cindy-brain/ghostPanels', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cindy-brain/ghostPanels')>();
  return { ...actual, useGhostPanelsSync: () => 0 };
});
vi.mock('@/features/right-sidebar/TabGroupPanel', async () => {
  const React = await import('react');
  const { usePaneVisible } = await import('../panePlacement');
  const cache: Record<string, () => unknown> = {};
  return {
    tabGroupPanelComponent: (groupId: string) => {
      cache[groupId] ??= function TabBodyProbe() {
        React.useEffect(() => {
          probe.mounts[groupId] = (probe.mounts[groupId] ?? 0) + 1;
          return () => {
            probe.unmounts[groupId] = (probe.unmounts[groupId] ?? 0) + 1;
          };
        }, []);
        return React.createElement('div', { 'data-testid': `tab-body-${groupId}`, 'data-visible': usePaneVisible() });
      };
      return cache[groupId];
    },
  };
});

import { createDefaultLayout, type Layout } from '../../../shared/layoutTree';
import { LayoutResetControl } from '@/components/settings/LayoutResetControl';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  __resetGlobalTabsForTest,
  addGlobalPluginTab,
} from '@/features/right-sidebar/globalTabs';
import { _resetStore } from '@/features/right-sidebar/store';
import { useTabGroupPanes } from '@/features/right-sidebar/tabGroupPanes';
import {
  __resetTabGroupsForTest,
  getTabGroup,
  setTabGroup,
} from '@/features/right-sidebar/tabGroups';
import { __resetSidebarTabWindowsStateForTest } from '@/lib/sidebarTabWindowState';
import {
  BuiltinPanelBridgeProvider,
  type BuiltinPanelBridge,
} from '../../panels/BuiltinPanelBridge';
import { __resetBuiltinPanelsForTest } from '../../panels/builtinPanels';
import { __resetPanelRegistryForTest } from '../../panels/registry';
import { LayoutRoot } from '../LayoutRoot';

let currentLayout: Layout;
type LayoutChangedPayload = { layout: Layout; reset?: true; tabGroupResetToken?: string };
type LayoutResetResult = { layout: Layout; persisted: boolean };
let changedListeners: Array<(payload: LayoutChangedPayload) => void>;
const setLayoutMock = vi.fn(async (layout: Layout) => {
  currentLayout = layout;
  changedListeners.forEach((cb) => cb({ layout }));
});
const resetLayoutMock = vi.fn<(token?: string) => Promise<LayoutResetResult>>();

const bridge: BuiltinPanelBridge = {
  sessionList: <div data-testid="p-sessions" />,
  chatMain: <div data-testid="p-chat" />,
  rightTabs: <div data-testid="p-right" />,
};

function Harness({ onChatRoute, enabled = true }: { onChatRoute: boolean; enabled?: boolean }) {
  useTabGroupPanes({ sessionId: null, enabled, onChatRoute, remoteHostId: null });
  return (
    <BuiltinPanelBridgeProvider value={bridge}>
      <LayoutRoot />
    </BuiltinPanelBridgeProvider>
  );
}

const GROUPS = ['left', 'top', 'bottom'] as const;

beforeEach(() => {
  window.localStorage.clear();
  __resetGlobalTabsForTest();
  __resetTabGroupsForTest();
  __resetPanelRegistryForTest();
  __resetBuiltinPanelsForTest();
  __resetSidebarTabWindowsStateForTest();
  _resetStore();
  setDataOwnerGeneration('owner-a', 1);
  probe.mounts = {};
  probe.unmounts = {};
  currentLayout = createDefaultLayout();
  changedListeners = [];
  setLayoutMock.mockClear();
  resetLayoutMock.mockReset();
  resetLayoutMock.mockImplementation(async (token) => {
    broadcastReset(token);
    return { layout: createDefaultLayout(), persisted: true };
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    layout: {
      getStateSync: () => ({ layout: currentLayout }),
      onChanged: (cb: (payload: LayoutChangedPayload) => void) => {
        changedListeners.push(cb);
        return () => {
          changedListeners = changedListeners.filter((l) => l !== cb);
        };
      },
      set: setLayoutMock,
      reset: resetLayoutMock,
    },
    sidebarTabWindow: {},
  };
  installedGhostsMock.list = ['alpha', 'beta', 'gamma'].map((id) => ({
    manifest: { id, name: id, panel: { html: 'p.html', title: id } },
    enabled: true,
  }));
});

afterEach(() => {
  cleanup();
  __resetGlobalTabsForTest();
  __resetTabGroupsForTest();
  __resetPanelRegistryForTest();
  __resetBuiltinPanelsForTest();
  installedGhostsMock.list = [];
  delete window.__cindyLayout;
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

function rootChild(group: 'left'): HTMLElement {
  return document.querySelector(`[data-layout-root-child-id="tab-group-${group}"]`) as HTMLElement;
}
function columnCell(group: 'top' | 'bottom'): HTMLElement {
  return document.querySelector(`[data-layout-node-id="tab-group-${group}"]`) as HTMLElement;
}
function dividerCount(): number {
  return document.querySelectorAll('[data-testid="layout-divider"]').length;
}

function broadcastReset(token?: string, persisted = true): void {
  currentLayout = createDefaultLayout();
  changedListeners.forEach((cb) => cb({
    layout: currentLayout,
    ...(persisted && { reset: true as const }),
    ...(persisted && token && { tabGroupResetToken: token }),
  }));
}

function clickSettingsReset(): HTMLButtonElement {
  const settings = render(<LayoutResetControl />);
  const button = settings.container.querySelector<HTMLButtonElement>('#settings-layout-reset button')!;
  fireEvent.click(button);
  expect(button.disabled).toBe(true);
  return button;
}

it('恢复默认布局后，已停靠到左侧的标签回右侧且重开后不再生成左面板', async () => {
  const tab = addGlobalPluginTab('alpha')!;
  setTabGroup(tab.id, 'left');
  const { rerender, unmount } = render(<Harness onChatRoute />);
  expect(rootChild('left')).toBeTruthy();
  expect(screen.getByTestId('tab-body-left')).toBeTruthy();

  rerender(<Harness onChatRoute={false} />);
  const settings = render(<LayoutResetControl />);
  const reset = settings.container.querySelector<HTMLButtonElement>('#settings-layout-reset button')!;
  fireEvent.click(reset);
  await waitFor(() => expect(reset.disabled).toBe(false));
  settings.unmount();
  rerender(<Harness onChatRoute />);

  expect(screen.queryByTestId('tab-body-left')).toBeNull();
  expect(getTabGroup(tab.id)).toBe('right');
  unmount();
  __resetTabGroupsForTest();
  render(<Harness onChatRoute />);
  expect(screen.queryByTestId('tab-body-left')).toBeNull();
  expect(getTabGroup(tab.id)).toBe('right');
});

it('聊天窗口先收到恢复通知时，不用旧标签位置重写默认布局，完成后可以重新停靠', async () => {
  const tab = addGlobalPluginTab('alpha')!;
  setTabGroup(tab.id, 'left');
  render(<Harness onChatRoute />);
  expect(rootChild('left')).toBeTruthy();
  setLayoutMock.mockClear();

  const pending = Promise.withResolvers<LayoutResetResult>();
  resetLayoutMock.mockReturnValueOnce(pending.promise);
  const button = clickSettingsReset();
  const token = resetLayoutMock.mock.calls[0][0];
  act(() => broadcastReset(token));
  expect(getTabGroup(tab.id)).toBe('left');
  expect(setLayoutMock).not.toHaveBeenCalled();
  expect(currentLayout).toEqual(createDefaultLayout());

  await act(async () => pending.resolve({ layout: createDefaultLayout(), persisted: true }));
  expect(button.disabled).toBe(false);
  expect(getTabGroup(tab.id)).toBe('right');
  act(() => setTabGroup(tab.id, 'bottom'));
  expect(setLayoutMock).toHaveBeenCalledOnce();
  expect(columnCell('bottom')).toBeTruthy();
});

it('重置发起窗口未完成存储清理时，不无限期隐藏仍停靠的标签', () => {
  vi.useFakeTimers();
  try {
    const tab = addGlobalPluginTab('alpha')!;
    setTabGroup(tab.id, 'left');
    render(<Harness onChatRoute />);
    const pending = Promise.withResolvers<LayoutResetResult>();
    resetLayoutMock.mockReturnValueOnce(pending.promise);
    clickSettingsReset();
    const token = resetLayoutMock.mock.calls[0][0];
    act(() => broadcastReset(token));
    expect(rootChild('left')).toBeNull();
    act(() => vi.advanceTimersByTime(30_000));
    expect(getTabGroup(tab.id)).toBe('left');
    expect(rootChild('left')).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it('布局写盘成功但标签位置清理失败时，仍停靠的标签立即重新可见', async () => {
  const tab = addGlobalPluginTab('alpha')!;
  setTabGroup(tab.id, 'left');
  render(<Harness onChatRoute />);
  const pending = Promise.withResolvers<LayoutResetResult>();
  resetLayoutMock.mockReturnValueOnce(pending.promise);
  const button = clickSettingsReset();
  const token = resetLayoutMock.mock.calls[0][0];
  act(() => broadcastReset(token));
  expect(rootChild('left')).toBeNull();
  const remove = Storage.prototype.removeItem;
  const denied = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, key) {
    if (key === 'xdt:sidebarTabGroups:v1:owner-a') throw new Error('storage cleanup denied');
    return remove.call(this, key);
  });
  try {
    await act(async () => pending.resolve({ layout: createDefaultLayout(), persisted: true }));
    expect(button.disabled).toBe(false);
    expect(getTabGroup(tab.id)).toBe('left');
    expect(rootChild('left')).toBeTruthy();
  } finally {
    denied.mockRestore();
  }
});

it('账号 A 的恢复通知晚于切换到账号 B 时，B 的已停靠标签仍显示原位置', async () => {
  const aTab = addGlobalPluginTab('alpha')!;
  setTabGroup(aTab.id, 'left');
  const { rerender } = render(<Harness onChatRoute />);
  expect(rootChild('left')).toBeTruthy();

  const pending = Promise.withResolvers<LayoutResetResult>();
  resetLayoutMock.mockReturnValueOnce(pending.promise);
  const button = clickSettingsReset();
  const token = resetLayoutMock.mock.calls[0][0];

  let bTabId = '';
  act(() => {
    setDataOwnerGeneration('owner-b', 2);
    bTabId = addGlobalPluginTab('beta')!.id;
    setTabGroup(bTabId, 'bottom');
  });
  rerender(<Harness onChatRoute />);
  expect(columnCell('bottom')).toBeTruthy();
  setLayoutMock.mockClear();

  act(() => broadcastReset(token));
  expect(getTabGroup(bTabId)).toBe('bottom');
  expect(columnCell('bottom')).toBeTruthy();
  expect(setLayoutMock).toHaveBeenCalledOnce();

  await act(async () => pending.resolve({ layout: createDefaultLayout(), persisted: true }));
  expect(button.disabled).toBe(false);
  expect(getTabGroup(bTabId)).toBe('bottom');
  expect(columnCell('bottom')).toBeTruthy();
  act(() => setDataOwnerGeneration('owner-a', 3));
  expect(getTabGroup(aTab.id)).toBe('right');
});

it('恢复回执先于通知到达时，重新停靠的标签不会被迟到的通知隐藏', async () => {
  const tab = addGlobalPluginTab('alpha')!;
  setTabGroup(tab.id, 'left');
  render(<Harness onChatRoute />);
  expect(rootChild('left')).toBeTruthy();

  const pending = Promise.withResolvers<LayoutResetResult>();
  resetLayoutMock.mockReturnValueOnce(pending.promise);
  const button = clickSettingsReset();
  const token = resetLayoutMock.mock.calls[0][0];
  currentLayout = createDefaultLayout();
  await act(async () => pending.resolve({ layout: currentLayout, persisted: true }));
  expect(button.disabled).toBe(false);
  expect(getTabGroup(tab.id)).toBe('right');

  setLayoutMock.mockClear();
  act(() => {
    setTabGroup(tab.id, 'top');
    broadcastReset(token);
  });
  expect(getTabGroup(tab.id)).toBe('top');
  expect(columnCell('top')).toBeTruthy();
  expect(setLayoutMock).toHaveBeenCalledOnce();
});

it('开发调试 reset 只重置布局树，仍按已保存的标签位置重建边组', async () => {
  const tab = addGlobalPluginTab('alpha')!;
  setTabGroup(tab.id, 'left');
  render(<Harness onChatRoute />);
  expect(rootChild('left')).toBeTruthy();
  setLayoutMock.mockClear();

  await act(async () => { await window.__cindyLayout!.reset(); });
  expect(resetLayoutMock).toHaveBeenCalledWith();
  expect(getTabGroup(tab.id)).toBe('left');
  expect(rootChild('left')).toBeTruthy();
  expect(setLayoutMock).toHaveBeenCalledOnce();
});

it('恢复布局树写盘失败时，保留标签位置并重建原边组', async () => {
  const tab = addGlobalPluginTab('alpha')!;
  setTabGroup(tab.id, 'left');
  render(<Harness onChatRoute />);
  expect(rootChild('left')).toBeTruthy();
  setLayoutMock.mockClear();

  const pending = Promise.withResolvers<LayoutResetResult>();
  resetLayoutMock.mockReturnValueOnce(pending.promise);
  const button = clickSettingsReset();
  act(() => broadcastReset(resetLayoutMock.mock.calls[0][0], false));
  await act(async () => pending.resolve({ layout: createDefaultLayout(), persisted: false }));
  expect(button.disabled).toBe(false);
  expect(getTabGroup(tab.id)).toBe('left');
  expect(rootChild('left')).toBeTruthy();
  expect(setLayoutMock).toHaveBeenCalledOnce();
});

describe('边组 pane 往返不重建(#8081)', () => {
  it.each(GROUPS)('%s 组:聊天页 → /plugins → 聊天页,TabBody 挂载 1 次、卸载 0 次', (group) => {
    const tab = addGlobalPluginTab('alpha')!;
    act(() => setTabGroup(tab.id, group));
    const { rerender } = render(<Harness onChatRoute />);
    expect(probe.mounts[group]).toBe(1);
    const body = screen.getByTestId(`tab-body-${group}`);
    expect(body.dataset.visible).toBe('true');
    const treeBefore = JSON.stringify(currentLayout);
    const writesBefore = setLayoutMock.mock.calls.length;

    rerender(<Harness onChatRoute={false} />);
    expect(probe.mounts[group]).toBe(1);
    expect(probe.unmounts[group] ?? 0).toBe(0);
    expect(screen.getByTestId(`tab-body-${group}`)).toBe(body);
    expect(body.dataset.visible).toBe('false');
    rerender(<Harness onChatRoute />);
    expect(body.dataset.visible).toBe('true');

    expect(probe.mounts[group]).toBe(1);
    expect(probe.unmounts[group] ?? 0).toBe(0);
    expect(screen.getByTestId(`tab-body-${group}`)).toBe(body);
    expect(JSON.stringify(currentLayout)).toBe(treeBefore);
    expect(setLayoutMock.mock.calls.length).toBe(writesBefore);
  });

  it('三组同时有页签:往返后各组仍只挂载 1 次', () => {
    GROUPS.forEach((group, index) => {
      const tab = addGlobalPluginTab(['alpha', 'beta', 'gamma'][index])!;
      act(() => setTabGroup(tab.id, group));
    });
    const { rerender } = render(<Harness onChatRoute />);
    rerender(<Harness onChatRoute={false} />);
    rerender(<Harness onChatRoute />);
    for (const group of GROUPS) {
      expect(probe.mounts[group]).toBe(1);
      expect(probe.unmounts[group] ?? 0).toBe(0);
    }
  });
});

describe('停放中的边组版面', () => {
  it('左组:容器 0 宽、aria-hidden,分割线只剩聊天区与右栏之间那条', () => {
    const tab = addGlobalPluginTab('alpha')!;
    act(() => setTabGroup(tab.id, 'left'));
    const { rerender } = render(<Harness onChatRoute />);
    expect(rootChild('left').getAttribute('aria-hidden')).toBeNull();
    expect(dividerCount()).toBe(2);

    rerender(<Harness onChatRoute={false} />);
    const parked = rootChild('left');
    expect(parked.getAttribute('aria-hidden')).toBe('true');
    expect(parked.className).toContain('w-0');
    expect(parked.contains(screen.getByTestId('tab-body-left'))).toBe(true);
    expect(dividerCount()).toBe(1);
    expect(screen.getByTestId('p-chat').closest('[style*="width"]')).toBeNull();

    rerender(<Harness onChatRoute />);
    expect(rootChild('left').getAttribute('aria-hidden')).toBeNull();
    expect(dividerCount()).toBe(2);
  });

  it.each(['top', 'bottom'] as const)('%s 组:容器 0 高、aria-hidden,聊天列里没有横缝', (group) => {
    const tab = addGlobalPluginTab('alpha')!;
    act(() => setTabGroup(tab.id, group));
    const { rerender } = render(<Harness onChatRoute />);
    expect(columnCell(group).getAttribute('aria-hidden')).toBeNull();
    expect(dividerCount()).toBe(2);

    rerender(<Harness onChatRoute={false} />);
    const parked = columnCell(group);
    expect(parked.getAttribute('aria-hidden')).toBe('true');
    expect(parked.style.height).toBe('0px');
    expect(parked.contains(screen.getByTestId(`tab-body-${group}`))).toBe(true);
    expect(dividerCount()).toBe(1);
  });
});

describe('从未在聊天页出现过的边组', () => {
  it('启动直接停在 /plugins:不挂载;进入聊天页才挂载', () => {
    const tab = addGlobalPluginTab('alpha')!;
    act(() => setTabGroup(tab.id, 'left'));
    const { rerender } = render(<Harness onChatRoute={false} />);
    expect(probe.mounts.left ?? 0).toBe(0);
    expect(screen.queryByTestId('tab-body-left')).toBeNull();

    rerender(<Harness onChatRoute />);
    expect(probe.mounts.left).toBe(1);
  });
});

describe('停放不改变注销条件', () => {
  it('停放期间整栏分离 / 窗口状态未加载(enabled=false):卸载边组', () => {
    const tab = addGlobalPluginTab('alpha')!;
    act(() => setTabGroup(tab.id, 'left'));
    const { rerender } = render(<Harness onChatRoute />);
    rerender(<Harness onChatRoute={false} />);
    rerender(<Harness onChatRoute={false} enabled={false} />);
    expect(probe.unmounts.left).toBe(1);
    expect(screen.queryByTestId('tab-body-left')).toBeNull();
  });
});
