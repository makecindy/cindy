// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetStore, addTab, ensureHydrated, getBucket } from '../../store';
import { registerEmbeddedSidebarHost } from '../embeddedSidebarHost';
import { routeSidebarCommand } from '../detachedSidebarRouting';
import { __resetGlobalTabsForTest, addGlobalPluginTab, getActiveGlobalTabId, getGlobalTabs, setActiveGlobalTabId, subscribeRevealSessionTab } from '../../globalTabs';
import { __resetTabGroupsForTest, getGroupActiveTabId, setTabGroup } from '../../tabGroups';
import { openPluginTaskTab } from '../openPluginTaskTab';
import { _resetSidebarCommandsForTests, onRequestRightSidebarVisibility } from '../sidebarCommands';
import { __resetSidebarTabWindowsStateForTest, __setSidebarTabWindowsStateForTest } from '@/lib/sidebarTabWindowState';
import { openPluginUiView } from '../openPluginUiView';
import { type InstalledGhost } from '../../../../../shared/ghost';
import type { PluginViewUsageActivation } from '../../../../../shared/pluginUsage';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const installed = vi.hoisted(() => ({ ghosts: [] as InstalledGhost[] }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({ readInstalledGhostsSnapshot: () => installed.ghosts }));

vi.mock('../detachedSidebarRouting', () => ({ routeSidebarCommand: vi.fn(async () => 'attached') }));

type Row = { id: string; sessionId: string; kind: string; position: number; state: unknown };
const rows = new Map<string, Row>();
const active = new Map<string, string | null>();
const ipc = {
  list: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
    tabs: [...rows.values()].filter((row) => row.sessionId === sessionId).sort((a, b) => a.position - b.position),
    activeTabId: active.get(sessionId) ?? null,
  })),
  upsert: vi.fn(async (row: Row) => { rows.set(row.id, row); }),
  close: vi.fn(async ({ id }: { id: string }) => { rows.delete(id); }),
  setActive: vi.fn(async ({ sessionId, id }: { sessionId: string; id: string | null }) => { active.set(sessionId, id); }),
  reorder: vi.fn(async () => {}),
};
const visibility = vi.fn();
const recordViewActivation = vi.fn(async () => {});
const usageActivation: PluginViewUsageActivation = {
  eventId: '78b1bb39-21ef-46fd-b525-5c38ab3ea4dc', instanceId: 'sim', kind: 'task-view',
  source: 'user', owner: { dataOwnerId: 'tab-owner', ownerGeneration: 1 }, revision: 'd11380ed-5774-459d-b93e-b7ab6779c18f',
};

beforeEach(() => {
  __resetGlobalTabsForTest(); __resetTabGroupsForTest();
  __resetSidebarTabWindowsStateForTest();
  _resetStore(); _resetSidebarCommandsForTests();
  rows.clear(); active.clear(); localStorage.clear(); vi.clearAllMocks();
  installed.ghosts = [];
  vi.mocked(routeSidebarCommand).mockResolvedValue('attached');
  window.electronAPI = { localDb: { rightSidebarTabs: ipc }, platform: 'darwin',
    ghosts: { recordViewActivation } } as unknown as Window['electronAPI'];
  onRequestRightSidebarVisibility(visibility);
});
afterEach(() => { _resetStore(); _resetSidebarCommandsForTests(); __resetGlobalTabsForTest(); __resetTabGroupsForTest(); });

const taskTabs = (sessionId: string) =>
  getBucket(sessionId).tabs.filter((tab) => tab.kind === 'plugin-task').map((tab) => tab.state);

describe('openPluginTaskTab', () => {
  it.each(['routed', 'queued'] as const)('records the original event in the accepting window after %s', async route => {
    const previous = getDataOwnerGeneration();
    setDataOwnerGeneration('tab-owner', 1);
    try {
      vi.mocked(routeSidebarCommand).mockResolvedValueOnce(route);
      await openPluginTaskTab('task-1', 'sim', { usageActivation });
      expect(routeSidebarCommand).toHaveBeenCalledWith({ type: 'open-plugin-task', sessionId: 'task-1',
        instanceId: 'sim', usageActivation }, { userInitiated: true });
      expect(taskTabs('task-1')).toHaveLength(0);
      expect(recordViewActivation).not.toHaveBeenCalled();

      await openPluginTaskTab('task-1', 'sim', { usageActivation });
      expect(taskTabs('task-1')).toHaveLength(1);
      expect(recordViewActivation).toHaveBeenCalledExactlyOnceWith(usageActivation);
    } finally {
      setDataOwnerGeneration(previous.dataOwnerId, previous.generation);
    }
  });

  it('does not record failed task tabs or successful opens from a superseded owner', async () => {
    const previous = getDataOwnerGeneration();
    setDataOwnerGeneration('tab-owner', 1);
    try {
      ipc.upsert.mockRejectedValueOnce(new Error('write failed'));
      await expect(openPluginTaskTab('task-1', 'sim', { usageActivation })).rejects.toThrow('write failed');
      expect(taskTabs('task-1')).toHaveLength(0);
      expect(recordViewActivation).not.toHaveBeenCalled();

      setDataOwnerGeneration('new-owner', 2);
      await openPluginTaskTab('task-1', 'sim', { usageActivation });
      expect(taskTabs('task-1')).toHaveLength(1);
      expect(recordViewActivation).not.toHaveBeenCalled();
    } finally {
      setDataOwnerGeneration(previous.dataOwnerId, previous.generation);
    }
  });

  it.each(['attached', 'routed', 'stale-context'] as const)('opens global named pages through the sidebar owner: %s', async route => {
    const ghost: InstalledGhost = { enabled: true, dir: '/fixture', uiCapabilityApproved: true,
      approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3,
        id: 'sim', name: 'Sim', kind: 'chip', entry: 'main.js', version: '1',
        mcpApps: { ui: { resources: [{ uri: 'ui://board', file: 'board.html' }], tools: {} },
          host: { views: [{ id: 'board', title: 'Board', resourceUri: 'ui://board' }] } } } };
    installed.ghosts = [ghost];
    const previous = addGlobalPluginTab('previous')!; setActiveGlobalTabId(previous.id);
    vi.mocked(routeSidebarCommand).mockResolvedValue(route);
    const opening = openPluginUiView('sim', 'board', null, { selected: 'one' });
    if (route === 'stale-context') await expect(opening).rejects.toThrow('MCP_APP_HOST_NOT_READY');
    else await opening;
    expect(routeSidebarCommand).toHaveBeenCalledWith({ type: 'open-plugin-view', instanceId: 'sim',
      resourceViewId: 'board', resourceInput: { selected: 'one' } }, { userInitiated: true });
    const target = getGlobalTabs().find(tab => (tab.state as { resourceViewId?: string } | null)?.resourceViewId === 'board');
    expect(getActiveGlobalTabId()).toBe(route === 'attached' ? target!.id : previous.id);
    if (route !== 'attached') expect(target).toBeUndefined();
  });
  it('forwards explicit navigation for a global view to the detached sidebar owner', async () => {
    const ghost: InstalledGhost = { enabled: true, dir: '/fixture', uiCapabilityApproved: true,
      approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3,
        id: 'sim', name: 'Sim', kind: 'chip', entry: 'main.js', version: '1',
        mcpApps: { ui: { resources: [{ uri: 'ui://board', file: 'board.html' }], tools: {} },
          host: { views: [{ id: 'board', title: 'Board', resourceUri: 'ui://board' }] } } } };
    installed.ghosts = [ghost];
    vi.mocked(routeSidebarCommand).mockResolvedValue('routed');
    await openPluginUiView('sim', 'board', null, undefined, undefined, { userInitiated: false, navigate: true });
    expect(routeSidebarCommand).toHaveBeenLastCalledWith(
      { type: 'open-plugin-view', instanceId: 'sim', resourceViewId: 'board', navigate: true }, { userInitiated: false });
    expect(visibility).toHaveBeenLastCalledWith('open', { userInitiated: false, navigate: true });
  });
  it('keeps a programmatic host-ui open from being treated as a user toggle', async () => {
    const ghost: InstalledGhost = { enabled: true, dir: '/fixture', uiCapabilityApproved: true,
      approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3,
        id: 'sim', name: 'Sim', kind: 'chip', entry: 'main.js', version: '1',
        mcpApps: { ui: { resources: [{ uri: 'ui://board', file: 'board.html' }, { uri: 'ui://panel', file: 'panel.html' }], tools: {} },
          host: { views: [{ id: 'board', title: 'Board', resourceUri: 'ui://board' },
            { id: 'panel', title: 'Panel', resourceUri: 'ui://panel', scope: 'task' }] } } } };
    installed.ghosts = [ghost];
    await openPluginUiView('sim', 'board', null, undefined, undefined, { userInitiated: false });
    expect(visibility).toHaveBeenCalledWith('open', { userInitiated: false });
    await openPluginUiView('sim', 'panel', 'task-1', undefined, undefined, { userInitiated: false });
    expect(routeSidebarCommand).toHaveBeenLastCalledWith({ type: 'open-plugin-task', sessionId: 'task-1',
      instanceId: 'sim', resourceViewId: 'panel' }, { userInitiated: false });
  });
  it.each([true, false])('opens the selected worktree only with task context permission (%s)', async allowed => {
    installed.ghosts = [{ enabled: true, dir: '/fixture', approval: { state: 'approved', revision: 'one' },
      manifest: { schemaVersion: 3, id: 'sim', name: 'Sim', kind: 'chip', entry: 'main.js', version: '1',
        mcpApps: { ui: { resources: [{ uri: 'ui://board', file: 'board.html' }], tools: {} },
          host: { capabilities: allowed ? ['context'] : [], views: [{ id: 'board', title: 'Board', resourceUri: 'ui://board', scope: 'task' }] } } } }];
    await openPluginUiView('sim', 'board', 'task-1', { label: 'open' }, '/repo/worktrees/selected');
    const expected = { instanceId: 'sim', resourceViewId: 'board', resourceInput: { label: 'open' },
      ...(allowed ? { resourceWorkingDir: '/repo/worktrees/selected' } : {}) };
    expect(taskTabs('task-1')).toEqual([expected]);
    expect(routeSidebarCommand).toHaveBeenLastCalledWith({ type: 'open-plugin-task', sessionId: 'task-1', ...expected }, { userInitiated: true });
    await openPluginUiView('sim', 'board', 'task-1');
    expect(taskTabs('task-1')).toEqual([{ instanceId: 'sim', resourceViewId: 'board', resourceInput: {} }]);
  });
  it('keeps an embedded task on its own computer while another consumer holds the host route', async () => {
    const releaseDetail = registerEmbeddedSidebarHost('remote-child', 'local-partner', 'other-mac');
    const releasePlugin = registerEmbeddedSidebarHost('remote-child', 'local-partner', 'other-mac');
    try {
      releaseDetail();
      await openPluginTaskTab('remote-child', 'sim');
      const target = { instanceId: 'sim', targetSessionId: 'remote-child', targetDeviceId: 'other-mac' };
      expect(taskTabs('local-partner')).toEqual([target]);
      expect(routeSidebarCommand).toHaveBeenLastCalledWith(
        { type: 'open-plugin-task', sessionId: 'local-partner', ...target }, { userInitiated: true });
    } finally {
      releaseDetail();
      releasePlugin();
    }
    await openPluginTaskTab('remote-child', 'sim');
    expect(taskTabs('remote-child')).toEqual([{ instanceId: 'sim' }]);
  });

  it('opens named task resources through the original owner and updates their input in place', async () => {
    await openPluginTaskTab('task-1', 'sim', { resourceViewId: 'one', resourceInput: { selected: 'a' } });
    await openPluginTaskTab('task-1', 'sim', { resourceViewId: 'two' });
    await openPluginTaskTab('task-1', 'sim', { resourceViewId: 'one', resourceInput: { selected: 'b' } });
    expect(taskTabs('task-1')).toEqual([
      { instanceId: 'sim', resourceViewId: 'one', resourceInput: { selected: 'b' } },
      { instanceId: 'sim', resourceViewId: 'two' },
    ]);
    expect(routeSidebarCommand).toHaveBeenLastCalledWith({ type: 'open-plugin-task', sessionId: 'task-1',
      instanceId: 'sim', resourceViewId: 'one', resourceInput: { selected: 'b' } }, { userInitiated: true });
  });
  it('clears omitted input when reopening a named task page', async () => {
    await openPluginTaskTab('task-1', 'sim', { resourceViewId: 'one', resourceInput: { selected: 'a' } });
    const firstId = getBucket('task-1').tabs[0].id;
    await openPluginTaskTab('task-1', 'sim', { resourceViewId: 'one' });
    expect(getBucket('task-1').tabs.map(tab => tab.id)).toEqual([firstId]);
    const expected = { instanceId: 'sim', resourceViewId: 'one', resourceInput: {} };
    expect(taskTabs('task-1')).toEqual([expected]);
    expect(rows.get(firstId)?.state).toEqual(expected);
  });
  it.each(['same-group', 'other-group', 'popped-out', 'passive'] as const)(
    'selects the target before its shell mounts without disturbing unrelated views: %s',
    async (state) => {
      const global = addGlobalPluginTab('manager')!;
      setActiveGlobalTabId(global.id);
      await openPluginTaskTab('task-2', 'sim', { userInitiated: false });
      const tab = getBucket('task-2').tabs[0];
      setTabGroup(tab.id, 'left');
      setTabGroup(global.id, state === 'other-group' ? 'right' : 'left');
      if (state === 'popped-out') {
        __setSidebarTabWindowsStateForTest({ [tab.id]: { windowId: 'window-1', sessionId: 'task-2', open: true } });
        window.electronAPI.sidebarTabWindow = { focus: vi.fn(async () => {}) } as unknown as Window['electronAPI']['sidebarTabWindow'];
      }
      await openPluginTaskTab('task-2', 'sim', { userInitiated: state !== 'passive' });
      expect(getBucket('task-2').activeTabId).toBe(tab.id);
      expect(getActiveGlobalTabId()).toBe(state === 'same-group' ? null : global.id);
      expect(getGroupActiveTabId('left', 'task-2')).toBe(
        state === 'same-group' || state === 'other-group' ? tab.id : null,
      );
    },
  );

  it('selects the target tab for explicit navigate without treating it as a user toggle', async () => {
  const global = addGlobalPluginTab('manager')!;
  await openPluginTaskTab('task-2', 'sim');
  const tab = getBucket('task-2').tabs[0];
  setTabGroup(tab.id, 'left');
  setTabGroup(global.id, 'left');
  setActiveGlobalTabId(global.id);
  await openPluginTaskTab('task-2', 'sim', { userInitiated: false, navigate: true });
  expect(getActiveGlobalTabId()).toBeNull();
  expect(getGroupActiveTabId('left', 'task-2')).toBe(tab.id);
  expect(getBucket('task-2').activeTabId).toBe(tab.id);
});

it('reveals an existing popped-out tab without stealing native focus', async () => {
    await openPluginTaskTab('task-1', 'sim');
    const tab = getBucket('task-1').tabs[0];
    __setSidebarTabWindowsStateForTest({ [tab.id]: { windowId: 'window-1', sessionId: 'task-1', open: true } });
    const focus = vi.fn(async () => {});
    window.electronAPI.sidebarTabWindow = { focus } as unknown as Window['electronAPI']['sidebarTabWindow'];
    await openPluginTaskTab('task-1', 'sim', { userInitiated: false });
    expect(focus).toHaveBeenCalledWith(tab.id, { userInitiated: false });
    expect(taskTabs('task-1')).toEqual([{ instanceId: 'sim' }]);
  });
  it('keeps one task page per plugin per task, refocusing it instead of adding another', async () => {
    const reveal = vi.fn();
    const stop = subscribeRevealSessionTab(reveal);
    await openPluginTaskTab('task-1', 'sim', { userInitiated: false });
    await ensureHydrated('task-1');
    const files = await addTab('task-1', 'file-browser');
    expect(getBucket('task-1').activeTabId).toBe(files.id);
    await openPluginTaskTab('task-1', 'sim', { userInitiated: false });
    expect(taskTabs('task-1')).toEqual([{ instanceId: 'sim' }]);
    const simTab = getBucket('task-1').tabs.find((tab) => tab.kind === 'plugin-task')!;
    expect(getBucket('task-1').activeTabId).toBe(simTab.id);
    expect(reveal.mock.calls).toEqual([['task-1', simTab.id], ['task-1', simTab.id]]);
    expect(visibility).toHaveBeenLastCalledWith('open', { sessionId: 'task-1', userInitiated: false });
    stop();
  });

  it('gives every task its own page, and every plugin its own tab within a task', async () => {
    await openPluginTaskTab('task-1', 'sim');
    await openPluginTaskTab('task-2', 'sim');
    await openPluginTaskTab('task-1', 'other');
    expect(taskTabs('task-1')).toEqual([{ instanceId: 'sim' }, { instanceId: 'other' }]);
    expect(taskTabs('task-2')).toEqual([{ instanceId: 'sim' }]);
  });

  it('leaves the tab to the detached sidebar window when the command is routed there', async () => {
    vi.mocked(routeSidebarCommand).mockResolvedValue('routed');
    await openPluginTaskTab('task-1', 'sim', { userInitiated: false });
    expect(routeSidebarCommand).toHaveBeenCalledWith({ type: 'open-plugin-task', sessionId: 'task-1', instanceId: 'sim' }, { userInitiated: false });
    expect(ipc.upsert).not.toHaveBeenCalled();
    expect(visibility).toHaveBeenCalledWith('open', { sessionId: 'task-1', userInitiated: false });
  });
});

it('forwards explicit navigation separately from the user toggle flag', async () => {
  await openPluginTaskTab('task-1', 'sim', { userInitiated: false, navigate: true });
  expect(routeSidebarCommand).toHaveBeenLastCalledWith(
    { type: 'open-plugin-task', sessionId: 'task-1', instanceId: 'sim', navigate: true }, { userInitiated: false });
  expect(visibility).toHaveBeenLastCalledWith('open', { sessionId: 'task-1', userInitiated: false, navigate: true });
});
