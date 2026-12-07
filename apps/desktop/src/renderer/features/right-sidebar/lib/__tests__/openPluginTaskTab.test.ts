// @vitest-environment jsdom
// - 生产入口与可观察结果:openPluginTaskTab 对真实 store 的写入(任务桶里的页签、激活页签、可见性请求)。
// - Bug / 规则依据:同一任务里每个插件实例至多一个任务页;不同任务各有自己的一份;
//   全局页签在前时,打开的任务页要请求露出(实机:全局「模拟器」挡住了刚开的任务页)。
// - 现有覆盖缺口:新入口。最小失败输入:同一插件在同一任务里连开两次。
// - tier:unit。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetStore, addTab, ensureHydrated, getBucket } from '../../store';
import { routeSidebarCommand } from '../detachedSidebarRouting';
import { __resetGlobalTabsForTest, addGlobalPluginTab, getActiveGlobalTabId, getGlobalTabs, setActiveGlobalTabId, subscribeRevealSessionTab } from '../../globalTabs';
import { __resetTabGroupsForTest, getGroupActiveTabId, setTabGroup } from '../../tabGroups';
import { openPluginTaskTab } from '../openPluginTaskTab';
import { _resetSidebarCommandsForTests, onRequestRightSidebarVisibility } from '../sidebarCommands';
import { __resetSidebarTabWindowsStateForTest, __setSidebarTabWindowsStateForTest } from '@/lib/sidebarTabWindowState';
import { openPluginUiView } from '../openPluginUiView';
import {
  __testing as ephemeralInputTesting,
  clearEphemeralPluginResourceInputsForInstance,
  globalPluginResourceKey,
  readEphemeralPluginFilePreviewPayload,
  readEphemeralPluginResourceInput,
  taskPluginResourceKey,
} from '../ephemeralPluginResourceInput';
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
  // D2: sender route success means delivery or queueing, while only the receiver's store can accept the tab.
  // Existing routing coverage does not exercise the same Host event across those two stages. tier: unit.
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

  // D2: the minimum negative input is a rejected insert or a queued event from the previous owner.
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

  // Named global pages must be created and activated by the actual sidebar host,
  // not merely persisted by its main-window mirror. Real tab owner/approval; tier: unit.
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
      resourceViewId: 'board', resourceInput: { selected: 'one' } });
    const target = getGlobalTabs().find(tab => (tab.state as { resourceViewId?: string } | null)?.resourceViewId === 'board');
    expect(getActiveGlobalTabId()).toBe(route === 'attached' ? target!.id : previous.id);
    if (route !== 'attached') expect(target).toBeUndefined();
  });
  // PR #12676: the selected worktree may differ from the task's original /repo.
  // Exercise the sidebar router and tab state; static input is readable without context approval.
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
  // 同一实例的不同资源有独立身份；重复打开沿原任务桶更新参数，不产生新页。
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
  // #9496 discussion_r4533414901：省略 input 重开应清空旧参数；已有用例只覆盖显式更新。
  // unit：真实任务桶与持久化回执；最小输入为 { selected: 'a' } 后不传 input。
  it('clears omitted input when reopening a named task page', async () => {
    await openPluginTaskTab('task-1', 'sim', { resourceViewId: 'one', resourceInput: { selected: 'a' } });
    const firstId = getBucket('task-1').tabs[0].id;
    await openPluginTaskTab('task-1', 'sim', { resourceViewId: 'one' });
    expect(getBucket('task-1').tabs.map(tab => tab.id)).toEqual([firstId]);
    const expected = { instanceId: 'sim', resourceViewId: 'one', resourceInput: {} };
    expect(taskTabs('task-1')).toEqual([expected]);
    expect(rows.get(firstId)?.state).toEqual(expected);
  });
  // PR #6939 discussion_r4357791816：先开页、后挂载目标任务时不能丢失选中。
  // unit：无 Shell 订阅，验证真实任务桶与全局/组激活位；保留其他组与弹出窗口选择。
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

  // 弹出窗口自己的激活位与主窗任务桶不同；即使桶已激活目标也必须送选中请求。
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
    expect(await openPluginTaskTab('task-1', 'sim', { userInitiated: false })).toBe(true);
    expect(routeSidebarCommand).toHaveBeenCalledWith({ type: 'open-plugin-task', sessionId: 'task-1', instanceId: 'sim' }, { userInitiated: false });
    expect(ipc.upsert).not.toHaveBeenCalled();
    expect(visibility).toHaveBeenCalledWith('open', { sessionId: 'task-1', userInitiated: false });
  });

  it('reports declined task-scoped routes so callers like fileOpener can fall back', async () => {
    installed.ghosts = [{ enabled: true, dir: '/fixture', approval: { state: 'approved', revision: 'one' },
      manifest: { schemaVersion: 3, id: 'sim', name: 'Sim', kind: 'chip', entry: 'main.js', version: '1',
        mcpApps: { ui: { resources: [{ uri: 'ui://board', file: 'board.html' }], tools: {} },
          host: { views: [{ id: 'board', title: 'Board', resourceUri: 'ui://board', scope: 'task' }] } } } }];
    vi.mocked(routeSidebarCommand).mockResolvedValue('stale-context');
    expect(await openPluginTaskTab('task-1', 'sim', { resourceViewId: 'board' })).toBe(false);
    await expect(openPluginUiView('sim', 'board', 'task-1', { path: 'a.docx' })).rejects.toThrow('MCP_APP_HOST_NOT_READY');
  });

  it('treats queued detached-sidebar commands as handled so callers do not fall back and duplicate-open', async () => {
    installed.ghosts = [{ enabled: true, dir: '/fixture', approval: { state: 'approved', revision: 'one' },
      manifest: { schemaVersion: 3, id: 'sim', name: 'Sim', kind: 'chip', entry: 'main.js', version: '1',
        mcpApps: { ui: { resources: [{ uri: 'ui://board', file: 'board.html' }], tools: {} },
          host: { views: [
            { id: 'board', title: 'Board', resourceUri: 'ui://board', scope: 'task' },
            { id: 'global-board', title: 'Global Board', resourceUri: 'ui://board', scope: 'global' },
          ] } } } }];
    vi.mocked(routeSidebarCommand).mockResolvedValue('queued');
    expect(await openPluginTaskTab('task-1', 'sim', { resourceViewId: 'board' })).toBe(true);
    await expect(openPluginUiView('sim', 'board', 'task-1', { path: 'a.docx' })).resolves.toBeUndefined();
    await expect(openPluginUiView('sim', 'global-board', null, { path: 'a.docx' })).resolves.toBeUndefined();
    expect(ipc.upsert).not.toHaveBeenCalled();
    expect(visibility).not.toHaveBeenCalled();
  });

  it('keeps fileOpener.view inputs ephemeral in memory without persisting local file paths to localStorage or SQLite', async () => {
    ephemeralInputTesting.reset();
    const ghost: InstalledGhost = {
      enabled: true,
      dir: '/fixture',
      approval: { state: 'approved', revision: 'one' },
      manifest: {
        schemaVersion: 3,
        id: 'sim',
        name: 'Sim',
        kind: 'chip',
        entry: 'main.js',
        version: '1',
        mcpApps: {
          ui: { resources: [{ uri: 'ui://board', file: 'board.html' }], tools: {} },
          host: {
            views: [
              { id: 'board', title: 'Board', resourceUri: 'ui://board', scope: 'task' },
              { id: 'global-board', title: 'Global Board', resourceUri: 'ui://board', scope: 'global' },
            ],
          },
        },
      },
    };
    installed.ghosts = [ghost];
    const fileOpenerAuth = {
      filePath: '/repo/secret/report.docx',
      workingDir: '/repo',
      ownerStamp: { dataOwnerId: 'tab-owner', ownerGeneration: 1 },
      approvalToken: 'approved:one',
    };
    const fileInput = { path: 'secret/report.docx', filePath: '/repo/secret/report.docx' };

    // 1. Global view: localStorage must NOT persist resourceInput; live ephemeral store serves it.
    await openPluginUiView('sim', 'global-board', null, fileInput, '/repo', { fileOpenerAuth });
    const globalTab = getGlobalTabs().find((tab) => (tab.state as { resourceViewId?: string }).resourceViewId === 'global-board')!;
    expect((globalTab.state as { resourceInput?: unknown }).resourceInput).toBeUndefined();
    expect(
      readEphemeralPluginResourceInput(globalPluginResourceKey('sim', 'global-board'), ghost),
    ).toEqual(fileInput);

    // 2. Task view: SQLite row must NOT persist resourceInput; live ephemeral store serves it.
    await openPluginUiView('sim', 'board', 'task-1', fileInput, '/repo', { fileOpenerAuth });
    const persistedTaskRow = [...rows.values()].find((row) => row.sessionId === 'task-1' && row.kind === 'plugin-task')!;
    expect((persistedTaskRow.state as { resourceInput?: unknown }).resourceInput).toBeUndefined();
    expect(
      readEphemeralPluginResourceInput(taskPluginResourceKey('task-1', 'sim', 'board'), ghost),
    ).toEqual(fileInput);

    // 3. Approval change invalidates live ephemeral input immediately.
    const updatedGhost: InstalledGhost = { ...ghost, approval: { state: 'approved', revision: 'two' } };
    expect(
      readEphemeralPluginResourceInput(taskPluginResourceKey('task-1', 'sim', 'board'), updatedGhost),
    ).toBeUndefined();

    // 4. Account switch clears all in-memory ephemeral inputs.
    setDataOwnerGeneration('other-owner', 2);
    expect(
      readEphemeralPluginResourceInput(globalPluginResourceKey('sim', 'global-board'), ghost),
    ).toBeUndefined();
    expect(ephemeralInputTesting.size()).toBe(0);
  });

  it('forwards ephemeral fileOpener.view inputs to already-popped-out task and global plugin tabs and falls back if unreachable', async () => {
    ephemeralInputTesting.reset();
    const ghost: InstalledGhost = {
      enabled: true,
      dir: '/fixture',
      approval: { state: 'approved', revision: 'one' },
      manifest: {
        schemaVersion: 3,
        id: 'sim',
        name: 'Sim',
        kind: 'chip',
        entry: 'main.js',
        version: '1',
        mcpApps: {
          ui: { resources: [{ uri: 'ui://board', file: 'board.html' }], tools: {} },
          host: {
            views: [
              { id: 'board', title: 'Board', resourceUri: 'ui://board', scope: 'task' },
              { id: 'global-board', title: 'Global Board', resourceUri: 'ui://board', scope: 'global' },
            ],
          },
        },
      },
    };
    installed.ghosts = [ghost];
    const fileOpenerAuth = {
      filePath: '/repo/docs/second.docx',
      workingDir: '/repo',
      ownerStamp: { dataOwnerId: 'tab-owner', ownerGeneration: 1 },
      approvalToken: 'approved:one',
    };
    const fileInput = { path: 'docs/second.docx', filePath: '/repo/docs/second.docx' };

    // Pre-create task tab and global tab, then mark both as popped out in another window.
    await openPluginTaskTab('task-1', 'sim', { resourceViewId: 'board' });
    const taskTab = getBucket('task-1').tabs[0]!;
    const globalTab = addGlobalPluginTab('sim', { ghost, resourceViewId: 'global-board' })!;
    __setSidebarTabWindowsStateForTest({
      [taskTab.id]: { windowId: 'win-task', sessionId: 'task-1', open: true },
      [globalTab.id]: { windowId: 'win-global', sessionId: null, open: true },
    });

    const focus = vi.fn(async () => true);
    window.electronAPI.sidebarTabWindow = { focus } as unknown as Window['electronAPI']['sidebarTabWindow'];
    visibility.mockClear();

    // 1. Popped-out task tab: forwards pluginFilePreview via sidebarTabWindow.focus, strips SQLite input, leaves local Map clean.
    await expect(
      openPluginUiView('sim', 'board', 'task-1', fileInput, '/repo', { fileOpenerAuth }),
    ).resolves.toBeUndefined();
    expect(focus).toHaveBeenLastCalledWith(taskTab.id, {
      userInitiated: true,
      pluginFilePreview: {
        instanceId: 'sim',
        resourceViewId: 'board',
        scope: 'task',
        resourceInput: fileInput,
        fileOpenerAuth,
      },
    });
    expect(
      readEphemeralPluginResourceInput(taskPluginResourceKey('task-1', 'sim', 'board'), ghost),
    ).toBeUndefined();
    expect((rows.get(taskTab.id)?.state as { resourceInput?: unknown }).resourceInput).toBeUndefined();
    expect(visibility).not.toHaveBeenCalled();

    // 2. Popped-out global tab: forwards pluginFilePreview via sidebarTabWindow.focus, leaves local Map clean.
    await expect(
      openPluginUiView('sim', 'global-board', null, fileInput, '/repo', { fileOpenerAuth }),
    ).resolves.toBeUndefined();
    expect(focus).toHaveBeenLastCalledWith(globalTab.id, {
      userInitiated: true,
      pluginFilePreview: {
        instanceId: 'sim',
        resourceViewId: 'global-board',
        scope: 'global',
        resourceInput: fileInput,
        fileOpenerAuth,
      },
    });
    expect(
      readEphemeralPluginResourceInput(globalPluginResourceKey('sim', 'global-board'), ghost),
    ).toBeUndefined();

    // 3. Unreachable popped-out window (focus returns false): fails closed so caller falls back to native preview.
    focus.mockResolvedValueOnce(false);
    await expect(
      openPluginUiView('sim', 'board', 'task-1', fileInput, '/repo', { fileOpenerAuth }),
    ).rejects.toThrow('MCP_APP_HOST_NOT_READY');

    focus.mockResolvedValueOnce(false);
    await expect(
      openPluginUiView('sim', 'global-board', null, fileInput, '/repo', { fileOpenerAuth }),
    ).rejects.toThrow('MCP_APP_HOST_NOT_READY');

    // 4. Mismatched resourceInput vs fileOpenerAuth.filePath is rejected before touching sidebarTabWindow.focus.
    focus.mockClear();
    await expect(
      openPluginUiView('sim', 'board', 'task-1', { path: '/etc/passwd', filePath: '/etc/passwd' }, '/repo', { fileOpenerAuth }),
    ).rejects.toThrow('MCP_APP_HOST_NOT_READY');
    expect(
      await openPluginTaskTab('task-1', 'sim', {
        resourceViewId: 'board',
        resourceInput: { path: '/etc/passwd', filePath: '/etc/passwd' },
        fileOpenerAuth,
      }),
    ).toBe(false);
    expect(focus).not.toHaveBeenCalled();
  });

  it('retains a revalidatable fileOpenerAuth payload in the ephemeral store for subsequent initial pop-out', async () => {
    const fileOpenerAuth = {
      filePath: '/repo/docs/spec.docx',
      workingDir: '/repo',
      ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      approvalToken: 'approved:v1',
    };
    expect(
      await openPluginTaskTab('task-1', 'sim', {
        resourceViewId: 'board',
        resourceInput: { path: 'docs/spec.docx', filePath: '/repo/docs/spec.docx' },
        resourceWorkingDir: '/repo',
        fileOpenerAuth,
      }),
    ).toBe(true);
    expect(
      readEphemeralPluginFilePreviewPayload({
        sessionId: 'task-1',
        instanceId: 'sim',
        resourceViewId: 'board',
      }),
    ).toEqual({
      instanceId: 'sim',
      resourceViewId: 'board',
      scope: 'task',
      resourceInput: { path: 'docs/spec.docx', filePath: '/repo/docs/spec.docx' },
      fileOpenerAuth,
    });
  });

  it('aborts ephemeral write and tab mutation if fileOpener is disabled or request is cancelled during async hydration/routing', async () => {
    const fileOpenerAuth = {
      filePath: '/repo/docs/spec.docx',
      workingDir: '/repo',
      ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      approvalToken: 'approved:v1',
    };
    const key = taskPluginResourceKey('task-race', 'sim', 'board');
    const approvedGhost = {
      manifest: { id: 'sim', name: 'Sim' },
      enabled: true,
      approval: { state: 'approved', revision: 'v1' },
    } as unknown as InstalledGhost;

    // 1) User toggles fileOpener off (clearEphemeralPluginResourceInputsForInstance) while hydration/routing is pending.
    let releaseRoute!: (value: 'attached') => void;
    vi.mocked(routeSidebarCommand).mockImplementationOnce(
      () => new Promise((resolve) => { releaseRoute = resolve; }),
    );
    const pendingOptOut = openPluginTaskTab('task-race', 'sim', {
      resourceViewId: 'board',
      resourceInput: { path: 'docs/spec.docx', filePath: '/repo/docs/spec.docx' },
      resourceWorkingDir: '/repo',
      fileOpenerAuth,
    });
    clearEphemeralPluginResourceInputsForInstance('sim');
    releaseRoute('attached');
    expect(await pendingOptOut).toBe(false);
    expect(readEphemeralPluginResourceInput(key, approvedGhost)).toBeUndefined();
    expect(getBucket('task-race').tabs).toHaveLength(0);

    // 2) Main/Host revalidation fails after hydration resolves.
    const revalidateFileOpener = vi.fn(async () => false);
    expect(
      await openPluginTaskTab('task-race', 'sim', {
        resourceViewId: 'board',
        resourceInput: { path: 'docs/spec.docx', filePath: '/repo/docs/spec.docx' },
        resourceWorkingDir: '/repo',
        fileOpenerAuth,
        revalidateFileOpener,
      }),
    ).toBe(false);
    expect(revalidateFileOpener).toHaveBeenCalledOnce();
    expect(readEphemeralPluginResourceInput(key, approvedGhost)).toBeUndefined();
    expect(getBucket('task-race').tabs).toHaveLength(0);

    // 3) Request cancelled while routing is pending does not write ephemeral input or open tab.
    let cancelled = false;
    let releaseCancelledRoute!: (value: 'attached') => void;
    vi.mocked(routeSidebarCommand).mockImplementationOnce(
      () => new Promise((resolve) => { releaseCancelledRoute = resolve; }),
    );
    const pendingCancelled = openPluginTaskTab('task-race', 'sim', {
      resourceViewId: 'board',
      resourceInput: { path: 'docs/spec.docx', filePath: '/repo/docs/spec.docx' },
      resourceWorkingDir: '/repo',
      fileOpenerAuth,
      isCancelled: () => cancelled,
    });
    cancelled = true;
    releaseCancelledRoute('attached');
    expect(await pendingCancelled).toBe(false);
    expect(readEphemeralPluginResourceInput(key, approvedGhost)).toBeUndefined();
    expect(getBucket('task-race').tabs).toHaveLength(0);
  });
});
