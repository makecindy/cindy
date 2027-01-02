// @vitest-environment jsdom
import React, { useState } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SidebarFilterPopover } from '../SidebarFilterPopover';
import type { UseSidebarFilterReturn } from '../../hooks/useSidebarFilter';
import { controllerManualOrderForDevice, useRemoteHostProjectOrders } from '../../hooks/useRemoteHostProjectOrders';
import { useTaskListMode } from '@/hooks/useTaskListMode';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import type { ProjectNode } from '../../lib/projectGrouping';
import type { MachineSelection } from '@/features/device-link/selectedMachineStore';
import { buildSwitcherDevices } from '@/features/device-link/switcherDevices';
import { buildSidebarDeviceIndex } from '../../lib/sidebarDeviceGrouping';
import {
  SIDEBAR_APPLY_PROJECT_ORDER_CHANNEL,
  SIDEBAR_GET_PROJECT_ORDER_CHANNEL,
} from '@cindy/maker-shared/project-order-sync';
import translations from '@/i18n/locales/zh-CN/common.json';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => {
      const value = key
        .split('.')
        .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], translations);
      return String(value ?? key).replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
        String(values?.[name] ?? ''),
      );
    },
  }),
}));
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
const mainView = vi.hoisted(() => ({ setMode: (() => {}) as (mode: string) => void }));
vi.mock('@/hooks/useSidebarCardMode', () => ({
  useSidebarMainViewMode: () => ({ mode: 'list', setMode: (mode: string) => mainView.setMode(mode) }),
}));
vi.mock('../../hooks/useTaskInfoFields', () => ({
  useTaskInfoFields: () => ({ fields: ['pr'], toggleField: vi.fn() }),
}));
const identityCalls = vi.hoisted(() => ({ calls: [] as Array<[string | null, string | undefined, boolean | undefined]> }));
vi.mock('@/hooks/usePluginEngines', () => ({
  usePluginEngineIdentity: (providerId: string | null, deviceId?: string, options?: { readRemote?: boolean }) => {
    identityCalls.calls.push([providerId, deviceId, options?.readRemote]);
    return { name: `Engine ${providerId?.split(':').pop()}` };
  },
}));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthDeviceId: () => 'self' }));
vi.mock('@/features/provider-share/providerShareStore', () => ({
  useProviderShareReceived: () => ({ received: [], loaded: true }),
}));
const machine = vi.hoisted(() => ({ selection: 'all' as MachineSelection }));
vi.mock('@/features/device-link/useMachineSwitcher', () => ({
  useEffectiveSelectedMachineId: () => machine.selection,
  useMachineSwitcher: () => ({ devices: [], select: vi.fn() }),
}));

function makeFilter(overrides: Partial<UseSidebarFilterReturn> = {}): UseSidebarFilterReturn {
  return {
    creators: 'all',
    hideAutomations: false,
    setHideAutomations: vi.fn(),
    hideTaskCreated: false,
    setHideTaskCreated: vi.fn(),
    creatorOptions: [],
    toggleCreator: vi.fn(),
    setCreatorsAll: vi.fn(),
    setCreatorsNone: vi.fn(),
    status: 'active',
    projects: 'all',
    projectsAsSet: null,
    tags: 'all',
    setTags: vi.fn(),
    vendor: 'all',
    lastActivity: 'all',
    groupBy: 'project',
    groupDialogue: true,
    groupPlugin: false,
    groupDevice: true,
    sortBy: 'priority',
    projectOrder: 'activity',
    manualProjectOrder: [],
    isFilterActive: true,
    setVendor: vi.fn(),
    toggleVendor: vi.fn(),
    setStatus: vi.fn(),
    setSortBy: vi.fn(),
    setProjectOrder: vi.fn(),
    setLastActivity: vi.fn(),
    resetContentFilters: vi.fn(),
    ...overrides,
  } as UseSidebarFilterReturn;
}
const PLUGIN_HARNESS = { key: 'acp-plugin:demo:alpha', providerId: 'acp-plugin:demo:alpha' };
function Preview({ filter, remote = true }: { filter: UseSidebarFilterReturn; remote?: boolean }) {
  const [open, setOpen] = useState(true);
  return (
    <SidebarFilterPopover
      filter={filter}
      allKnownProjects={[]}
      pluginHarnesses={[PLUGIN_HARNESS]}
      hasRemoteDevices={remote}
      open={open}
      onOpenChange={setOpen}
    />
  );
}
async function openSubmenu(name: RegExp) {
  const trigger = screen.getByRole('menuitem', { name });
  fireEvent.keyDown(trigger, { key: 'ArrowRight' });
  return await screen.findByRole('menu', { name });
}
const rowLabels = (rows: HTMLElement[]) =>
  rows.map((row) => row.getAttribute('aria-label')?.split(' ')[0] ?? row.querySelector('span')?.textContent);
const checkedStates = (menu: HTMLElement) =>
  within(menu).getAllByRole('menuitemradio').map((row) => [rowLabels([row])[0], row.getAttribute('aria-checked')]);
beforeEach(() => {
  machine.selection = 'all';
  identityCalls.calls.length = 0;
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { platform: 'darwin' },
  });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  localStorage.setItem('featureIntro.taskInbox.seen', '1');
  const mode = renderHook(useTaskListMode);
  act(() => mode.result.current.setMode('tasks'));
  mode.unmount();
});
afterEach(cleanup);

describe('sidebar display settings menu', () => {
  it.each([
    {
      name: 'restores hidden and unloaded host projects',
      saved: ['local:C:/Repo/B', 'local:/hidden', 'local:/unloaded', 'local:/A'],
      displayed: ['device:host:c:/repo/b', 'device:host:/hidden', 'device:host:/unloaded', 'device:host:/A'],
    },
    {
      name: 'seeds only the selected host when it has no history',
      saved: [],
      displayed: ['device:host:/A', 'device:host:c:/repo/b'],
    },
  ])('$name when switching project sorting back to manual', async ({ saved, displayed }) => {
    machine.selection = ['host'];
    const ownerStamp = { dataOwnerId: 'owner', ownerGeneration: 7 };
    let order = { projectOrder: 'custom', manualProjectOrder: saved };
    const invoke = vi.fn(async (_deviceId: string, channel: string, [request]: typeof order[]) => {
      if (channel === SIDEBAR_APPLY_PROJECT_ORDER_CHANNEL) order = request;
      return { ...order, authoritative: true, available: true, ownerStamp };
    });
    const connect = () => Object.assign(window.electronAPI, { deviceLink: { invoke, onRemotePush: () => vi.fn() } });
    connect();
    const projects: ProjectNode[] = [
      'device:host:/A', 'device:other:/elsewhere', 'local:/here', 'device:host:c:/repo/b',
    ].map((projectKey) => ({
      projectKey, workingDir: projectKey, displayName: projectKey, segments: 1, sessions: [],
      scope: projectKey.startsWith('local:') ? 'local' : 'remote', remoteHostId: null,
      deviceLinkDeviceId: projectKey.startsWith('device:') ? projectKey.split(':')[1] : null,
      deviceLinkDeviceName: null, deviceLinkConnectionStatus: null, latestActivityAt: '2026-10-01',
    }));
    const filter = makeFilter();
    const menu = render(<SidebarFilterPopover filter={filter} allKnownProjects={projects} open />);
    const submenu = await openSubmenu(/^排序/);
    expect(invoke).toHaveBeenNthCalledWith(1, 'host', SIDEBAR_GET_PROJECT_ORDER_CHANNEL, []);
    const choose = async (name: RegExp) => {
      const item = within(submenu).getByRole('menuitemradio', { name });
      await act(async () => { fireEvent.click(item); });
    };
    for (const call of [2, 3]) {
      await choose(/^跟随任务/);
      expect(invoke).toHaveBeenNthCalledWith(call, 'host', SIDEBAR_APPLY_PROJECT_ORDER_CHANNEL, [{
        ...ownerStamp, projectOrder: 'activity', manualProjectOrder: saved,
      }]);
    }
    await choose(/^手动/);
    expect(invoke).toHaveBeenNthCalledWith(4, 'host', SIDEBAR_APPLY_PROJECT_ORDER_CHANNEL, [{
      ...ownerStamp, projectOrder: 'custom', manualProjectOrder: saved.length ? saved : ['local:/A', 'local:c:/repo/b'],
    }]);
    expect(filter.setProjectOrder).not.toHaveBeenCalled();
    menu.unmount();
    connect();
    const reread = renderHook(() => useRemoteHostProjectOrders(['host']));
    await act(async () => {});
    expect(invoke).toHaveBeenNthCalledWith(5, 'host', SIDEBAR_GET_PROJECT_ORDER_CHANNEL, []);
    expect(controllerManualOrderForDevice('host', reread.result.current.orders.get('host'))).toEqual(displayed);
  });

  it('does not overwrite either order before the selected host supplies its owner stamp', async () => {
    machine.selection = ['host'];
    const invoke = vi.fn().mockResolvedValue({ available: true, authoritative: false });
    Object.assign(window.electronAPI, { deviceLink: { invoke, onRemotePush: () => vi.fn() } });
    const filter = makeFilter();
    render(<Preview filter={filter} />);
    const submenu = await openSubmenu(/^排序/);
    fireEvent.click(within(submenu).getByRole('menuitemradio', { name: /^手动/ }));
    expect(invoke).toHaveBeenCalledExactlyOnceWith('host', SIDEBAR_GET_PROJECT_ORDER_CHANNEL, []);
    expect(filter.setProjectOrder).not.toHaveBeenCalled();
  });

  it('does not enumerate project menu rows while closed, and uses fresh props on open', async () => {
    const projects = [] as NonNullable<
      React.ComponentProps<typeof SidebarFilterPopover>['allKnownProjects']
    >;
    const enumerate = vi.spyOn(projects, 'map');
    const filter = makeFilter();
    const { rerender } = render(
      <SidebarFilterPopover filter={filter} allKnownProjects={projects} open={false} />,
    );
    rerender(
      <SidebarFilterPopover filter={{ ...filter }} allKnownProjects={projects} open={false} />,
    );
    expect(enumerate).not.toHaveBeenCalled();
    rerender(<SidebarFilterPopover filter={filter} allKnownProjects={projects} open />);
    expect(enumerate).toHaveBeenCalled();
    const submenu = await openSubmenu(/^排序/);
    fireEvent.click(within(submenu).getByRole('menuitemradio', { name: /^创建时间/ }));
    expect(filter.setSortBy).toHaveBeenCalledWith('created');
  });

  it('keeps an empty project on cancel and hides only the confirmed directory', async () => {
    const setProjectHidden = vi.fn().mockResolvedValue(true);
    Object.assign(window.electronAPI, { sidebarSettings: { setProjectHidden } });
    const paths = ['/work/demo', '/archive/demo'];
    const projects: ProjectNode[] = paths.map((workingDir) => ({
      workingDir, projectKey: `local:${workingDir}`, displayName: 'demo', scope: 'local',
      sessions: [], segments: 1, latestActivityAt: '2026-10-01', remoteHostId: null,
      deviceLinkDeviceId: null, deviceLinkDeviceName: null, deviceLinkConnectionStatus: null,
    }));
    const toggleProject = vi.fn();
    const filter = makeFilter({ toggleProject });
    const openConfirmation = async () => {
      await openSubmenu(/^筛选/);
      const menu = await openSubmenu(/^项目/);
      const rows = within(menu).getAllByRole('menuitem', { name: /隐藏.*demo/ });
      fireEvent.click(rows[1]);
      return screen.findByRole('alertdialog');
    };
    function ProjectMenu() {
      const [open, setOpen] = useState(true);
      return <SidebarFilterPopover filter={filter} allKnownProjects={projects} open={open} onOpenChange={setOpen} />;
    }
    const mount = () => render(<ConfirmDialogProvider><ProjectMenu /></ConfirmDialogProvider>);
    const first = mount();
    const dialog = await openConfirmation();
    expect(dialog.textContent).toContain('/archive/demo');
    expect(dialog.textContent).toContain('已归档');
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(setProjectHidden).not.toHaveBeenCalled();
    first.unmount();
    mount();
    fireEvent.click(within(await openConfirmation()).getByRole('button', { name: '隐藏项目' }));
    await act(async () => {});
    expect(setProjectHidden).toHaveBeenCalledTimes(1);
    expect(setProjectHidden).toHaveBeenCalledWith('local:/archive/demo', true, expect.objectContaining({
      ownerGeneration: expect.any(Number),
    }));
    expect(toggleProject).not.toHaveBeenCalled();
  });

  it('changes status and row style from submenus, and keeps task and project sorting in one submenu', async () => {
    const setMainViewMode = vi.fn();
    mainView.setMode = setMainViewMode;
    const filter = makeFilter({ groupAutomation: true });
    render(<Preview filter={filter} />);
    const root = screen.getByRole('menu');
    const rows = within(root).getAllByRole('menuitem');
    expect(rowLabels(rows)).toEqual(['任务模式', '分组', '排序', '任务状态', '筛选', '隐藏', '显示', '任务信息']);
    expect(within(rows[1]).getByLabelText('设备、项目、对话、自动化').querySelectorAll('svg')).toHaveLength(4);

    expect(within(root).queryAllByRole('radio').map((radio) => radio.textContent)).toEqual(['任务列表', '收件箱']);
    expect(rows[3].textContent).toContain('活跃');
    const status = await openSubmenu(/^任务状态/);
    expect(checkedStates(status)).toEqual([['活跃', 'true'], ['已归档', 'false'], ['全部', 'false']]);
    fireEvent.click(within(status).getByRole('menuitemradio', { name: '已归档' }));
    expect(filter.setStatus).toHaveBeenCalledWith('archived');
    const display = await openSubmenu(/^显示/);
    expect(checkedStates(display)).toEqual([['文字', 'false'], ['列表', 'true']]);
    fireEvent.click(within(display).getByRole('menuitemradio', { name: '文字' }));
    expect(setMainViewMode).toHaveBeenCalledWith('text');

    const submenu = await openSubmenu(/^排序/);
    expect(root.contains(submenu)).toBe(false);
    expect(document.body.contains(submenu)).toBe(true);
    expect(rowLabels(within(submenu).getAllByRole('menuitemradio'))).toEqual([
      '优先级', '最近活动', '创建时间', '跟随任务', '手动',
    ]);
    expect(within(submenu).getByRole('menuitemradio', { name: /^优先级/ }).textContent).toContain('等你处理的在前');
    fireEvent.click(within(submenu).getByRole('menuitemradio', { name: /^创建时间/ }));
    expect(filter.setSortBy).toHaveBeenCalledWith('created');
    fireEvent.click(within(submenu).getByRole('menuitemradio', { name: /^手动/ }));
    expect(filter.setProjectOrder).toHaveBeenCalledWith('custom');
    expect(screen.getAllByRole('menu')).toHaveLength(2);
  });

  it('keeps task sorting and project order as two named groups with one current choice each', async () => {
    const filter = makeFilter({ sortBy: 'created', projectOrder: 'custom' });
    const { rerender } = render(<Preview filter={filter} />);
    const submenu = await openSubmenu(/^排序/);
    const groups = () => within(submenu).getAllByRole('group').map((group) => [
      group.getAttribute('aria-label'),
      checkedStates(group).filter(([, checked]) => checked === 'true').map(([label]) => label),
    ]);
    expect(groups()).toEqual([['任务排序', ['创建时间']], ['项目排序', ['手动']]]);
    expect(within(submenu).getAllByRole('group').flatMap((group) => within(group).getAllByRole('menuitemradio')))
      .toEqual(within(submenu).getAllByRole('menuitemradio'));
    rerender(<Preview filter={{ ...filter, groupBy: 'flat' }} />);
    expect(groups()).toEqual([['任务排序', ['创建时间']]]);
  });

  it('toggles the plugin-page grouping in the group submenu while leaving the other checks in place', async () => {
    const setGroupPlugin = vi.fn();
    const filter = makeFilter({ groupAutomation: true, groupPlugin: true, setGroupPlugin });
    const { rerender } = render(<Preview filter={filter} remote={false} />);
    const submenu = await openSubmenu(/^分组/);
    const plugin = within(submenu).getByRole('menuitemcheckbox', { name: '插件' });
    expect(plugin.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(plugin);
    expect(setGroupPlugin).toHaveBeenCalledWith(false);
    rerender(<Preview filter={{ ...filter, groupPlugin: false }} remote={false} />);
    expect(within(submenu).getAllByRole('menuitemcheckbox').map(row => [
      row.querySelector('span.truncate')?.textContent, row.getAttribute('aria-checked'),
    ])).toEqual([['项目', 'true'], ['worktree', 'false'], ['对话', 'true'], ['自动化', 'true'], ['插件', 'false']]);
  });

  it('lists plugin harnesses beside the built-in ones and keeps hiding apart from filtering', async () => {
    const filter = makeFilter({ status: 'archived', vendor: ['pi'], hideAutomations: true });
    render(<Preview filter={filter} />);
    expect(screen.getByRole('menuitem', { name: /^筛选/ }).textContent).toContain('1 项生效');
    const submenu = await openSubmenu(/^筛选/);
    expect(within(submenu).queryByText('任务状态')).toBeNull();
    const harness = await openSubmenu(/^Harness/);
    const checked = (name: string) =>
      within(harness).getByRole('menuitemcheckbox', { name }).getAttribute('aria-checked');
    expect(within(harness).getAllByRole('menuitemcheckbox')).toHaveLength(4);
    expect(['Claude Code', 'Codex', 'Pi', 'Engine alpha'].map(checked)).toEqual(['false', 'false', 'true', 'false']);
    fireEvent.click(within(harness).getByRole('menuitemcheckbox', { name: 'Engine alpha' }));
    expect(filter.toggleVendor).toHaveBeenCalledWith(PLUGIN_HARNESS.key);
    fireEvent.click(within(harness).getByRole('menuitemradio', { name: '全部' }));
    expect(filter.setVendor).toHaveBeenCalledWith('all');
    fireEvent.click(within(submenu).getByRole('radio', { name: '7 天' }));
    expect(filter.setLastActivity).toHaveBeenCalledWith('7d');

    const hidden = await openSubmenu(/^隐藏/);
    expect(
      within(hidden).getAllByRole('menuitemcheckbox').map((row) => [row.textContent, row.getAttribute('aria-checked')]),
    ).toEqual([['自动化任务', 'true'], ['由其他任务创建的任务', 'false'], ['伙伴的任务', 'false']]);
    fireEvent.click(within(hidden).getByRole('menuitemcheckbox', { name: '由其他任务创建的任务' }));
    expect(filter.setHideTaskCreated).toHaveBeenCalledWith(true);
    fireEvent.click(within(hidden).getByRole('menuitemcheckbox', { name: '伙伴的任务' }));
    expect(filter.setCreatorsNone).toHaveBeenCalledOnce();
  });

  it('reads plugin names from the Agent computer, including a share routed through the task computer', async () => {
    render(
      <SidebarFilterPopover
        filter={makeFilter()}
        allKnownProjects={[]}
        open
        pluginHarnesses={[
          { key: 'acp-plugin:remote', providerId: 'acp-plugin:remote', agentDeviceId: 'agent-computer' },
          { key: 'acp-plugin:local', providerId: 'acp-plugin:local', agentDeviceId: 'self' },
          { key: 'acp-plugin:share', providerId: 'acp-plugin:share', deviceId: 'task-computer', agentDeviceId: 'share:source' },
        ]}
      />,
    );
    await openSubmenu(/^筛选/);
    await openSubmenu(/^Harness/);
    expect(identityCalls.calls).toContainEqual(['acp-plugin:remote', 'agent-computer', true]);
    expect(identityCalls.calls).toContainEqual(['acp-plugin:local', undefined, true]);
    expect(identityCalls.calls).toContainEqual([
      'acp-plugin:share', 'model-catalog:["task-computer","share:source"]', true,
    ]);
  });

  it('switches between the task list and the inbox from the menu and shows each mode its own rows', async () => {
    render(<Preview filter={makeFilter()} />);
    const root = screen.getByRole('menu');
    fireEvent.click(within(root).getByRole('radio', { name: '收件箱' }));
    expect(rowLabels(within(root).getAllByRole('menuitem'))).toEqual([
      '任务模式', '筛选', '隐藏', '显示', '任务信息', '收件箱使用技巧',
    ]);
    fireEvent.click(within(root).getByRole('radio', { name: '任务列表' }));
    expect(within(root).getByRole('menuitem', { name: /^分组/ })).not.toBeNull();
    expect(within(root).queryByRole('menuitem', { name: '收件箱使用技巧' })).toBeNull();
    fireEvent.click(within(root).getByRole('radio', { name: '收件箱' }));
    fireEvent.click(within(root).getByRole('menuitem', { name: '收件箱使用技巧' }));
    expect(await screen.findByRole('dialog', { name: '认识收件箱' })).not.toBeNull();
  });

  it('shows the segmented focus ring for keyboard focus even while the pointer rests on the row', () => {
    render(<Preview filter={makeFilter()} />);
    const row = screen.getByRole('menuitem', { name: /^任务模式/ });
    const ringShown = () => row.hasAttribute('data-keyboard-focus');
    fireEvent.pointerMove(row);
    fireEvent.focus(row);
    expect(ringShown()).toBe(false);
    fireEvent.keyDown(row, { key: 'ArrowRight' });
    expect(ringShown()).toBe(true);
    fireEvent.blur(row);
    fireEvent.focus(row);
    expect(ringShown()).toBe(true);
    fireEvent.pointerMove(row);
    expect(ringShown()).toBe(false);
  });
  it('does not mark display settings for archived tasks, inbox filters or hidden kinds', () => {
    const dot = (filter: UseSidebarFilterReturn) => {
      const { unmount } = render(<SidebarFilterPopover filter={filter} allKnownProjects={[]} open={false} />);
      const found = screen.getByRole('button', { name: /^侧边栏显示设置/ }).querySelector('[data-filter-reminder]') !== null;
      unmount();
      return found;
    };
    expect(dot(makeFilter({ status: 'archived' }))).toBe(false);
    const mode = renderHook(useTaskListMode);
    act(() => mode.result.current.setMode('inbox'));
    for (const overrides of [{}, { hideAutomations: true }, { hideTaskCreated: true }, { creators: 'none' }, { vendor: ['codex'] }] satisfies Partial<UseSidebarFilterReturn>[]) {
      expect(dot(makeFilter(overrides))).toBe(false);
    }
  });
  it('hides unavailable grouping choices and their summary without clearing saved device preference', async () => {
    const filter = makeFilter({ groupBy: 'flat' });
    render(<Preview filter={filter} remote={false} />);
    expect(within(screen.getByRole('menuitem', { name: /^分组/ })).getByLabelText('对话')).not.toBeNull();
    const group = await openSubmenu(/^分组/);
    expect(within(group).getAllByRole('menuitemcheckbox').map((row) => row.querySelector('span.truncate')?.textContent)).toEqual(['项目', 'worktree', '对话', '自动化', '插件']);
    expect(filter.groupDevice).toBe(true);
    const sort = await openSubmenu(/^排序/);
    expect(within(sort).queryByRole('menuitemradio', { name: /^跟随任务/ })).toBeNull();
  });
  it('offers an explicit worktree grouping mode and switches between project, worktree and flat', async () => {
    const setGroupBy = vi.fn();
    const filter = makeFilter({ groupBy: 'flat', setGroupBy });
    const { rerender } = render(<Preview filter={filter} />);
    let group = await openSubmenu(/^分组/);
    const worktree = within(group).getByRole('menuitemcheckbox', { name: /^worktree/ });
    expect(worktree.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(worktree);
    expect(setGroupBy).toHaveBeenLastCalledWith('worktree');

    rerender(<Preview filter={{ ...filter, groupBy: 'worktree' }} />);
    group = await openSubmenu(/^分组/);
    expect(within(group).getByRole('menuitemcheckbox', { name: '项目' }).getAttribute('aria-checked')).toBe('true');
    expect(within(group).getByRole('menuitemcheckbox', { name: /^worktree/ }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(within(group).getByRole('menuitemcheckbox', { name: /^worktree/ }));
    expect(setGroupBy).toHaveBeenLastCalledWith('project');
    fireEvent.click(within(group).getByRole('menuitemcheckbox', { name: '项目' }));
    expect(setGroupBy).toHaveBeenLastCalledWith('flat');

    rerender(<Preview filter={{ ...filter, groupBy: 'project' }} />);
    group = await openSubmenu(/^分组/);
    fireEvent.click(within(group).getByRole('menuitemcheckbox', { name: /^worktree/ }));
    expect(setGroupBy).toHaveBeenLastCalledWith('worktree');
  });
});

it('keeps tag choices distinct across devices, supports keyboard toggles and counts just one filter', async () => {
  const work = { id: 'preset:work', name: 'Work', color: 'indigo', revision: 1, favoriteOrder: null } as const;
  const filter = makeFilter({
    tags: [[null, work.id], 'untagged'],
    tagSessions: [
      { tags: [work] }, { tags: [work] },
      { tags: [work], deviceLinkDeviceId: 'other', deviceLinkDeviceName: 'Laptop' },
    ],
  });
  render(<Preview filter={filter} />);
  expect(screen.getByRole('menuitem', { name: /^筛选/ }).textContent).toContain('1 项生效');
  await openSubmenu(/^筛选/);
  const menu = await openSubmenu(/^标签/);
  const choice = (name: string) => within(menu).getByRole('menuitemcheckbox', { name });
  expect(within(menu).getAllByRole('menuitemcheckbox')).toHaveLength(3);
  expect(choice('工作 本机').getAttribute('aria-checked')).toBe('true');
  expect(choice('未打标签').getAttribute('aria-checked')).toBe('true');
  fireEvent.keyDown(choice('工作 Laptop'), { key: 'Enter' });
  expect(filter.setTags).toHaveBeenCalledWith([[null, work.id], 'untagged', ['other', work.id]]);
  expect(screen.getAllByRole('menu')).toHaveLength(3);
  const all = within(menu).getByRole('menuitemradio', { name: '全部' });
  expect(all.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(all);
  expect(filter.setTags).toHaveBeenLastCalledWith('all');
});

it('resolves the latest tag name and distinguishes two devices with the same display name', async () => {
  const tag = { id: 'release', name: '旧名称', color: 'indigo', revision: 1, favoriteOrder: null } as const;
  const updated = { ...tag, name: '发布', revision: 2 };
  const filter = makeFilter({
    tags: [['a', tag.id]],
    tagSessions: [
      { tags: [updated], deviceLinkDeviceId: 'b', deviceLinkDeviceName: 'Studio' },
      { tags: [updated], deviceLinkDeviceId: 'a', deviceLinkDeviceName: 'Studio' },
      { tags: [tag], deviceLinkDeviceId: 'a', deviceLinkDeviceName: 'Studio' },
    ],
  });
  render(<Preview filter={filter} />);
  await openSubmenu(/^筛选/);
  const menu = await openSubmenu(/^标签/);
  expect(menu.textContent).not.toContain('旧名称');
  const choice = (name: string) => within(menu).getByRole('menuitemcheckbox', { name });
  expect(choice('发布 Studio (1)').getAttribute('aria-checked')).toBe('true');
  fireEvent.click(choice('发布 Studio (2)'));
  expect(filter.setTags).toHaveBeenCalledWith([['a', tag.id], ['b', tag.id]]);
});

it('keeps switcher numbers when the first namesake has no tags or is out of scope', async () => {
  const tag = { id: 'release', name: '发布', color: 'indigo', revision: 1, favoriteOrder: null } as const;
  const ids = ['c', 'a', 'b'];
  const devices = (online: boolean) => buildSidebarDeviceIndex(buildSwitcherDevices({
    fullList: null, revoked: new Set(),
    syncedDevices: ids.map(deviceId => ({
      deviceId, deviceName: 'Studio', sessionCount: 1, connected: deviceId !== 'b' || online,
    })),
  }));
  const tagSessions = ids.map(deviceId => ({
    deviceLinkDeviceId: deviceId, deviceLinkDeviceName: 'Studio', tags: deviceId === 'a' ? [] : [tag],
  }));
  const filter = makeFilter({ tagSessions, tagDeviceIndex: devices(true) });
  const view = render(<Preview filter={filter} />);
  await openSubmenu(/^筛选/);
  const menu = within(await openSubmenu(/^标签/));
  fireEvent.click(menu.getByRole('menuitemcheckbox', { name: '发布 Studio (2)' }));
  expect(filter.setTags).toHaveBeenCalledWith([['b', tag.id]]);
  expect(menu.queryByRole('menuitemcheckbox', { name: /Studio \(1\)/ })).toBeNull();
  view.rerender(<Preview filter={{ ...filter, tags: [['b', tag.id]], tagDeviceIndex: new Map() }} />);
  expect(menu.getByRole('menuitemcheckbox', { name: '发布 Studio (2)' }).getAttribute('aria-checked')).toBe('true');
  for (const online of [false, true]) {
    view.rerender(<Preview filter={{ ...filter, tags: [['b', tag.id]], tagDeviceIndex: devices(online) }} />);
    expect(menu.getByRole('menuitemcheckbox', { name: '发布 Studio (2)' }).getAttribute('aria-checked')).toBe('true');
    expect(menu.getByRole('menuitemcheckbox', { name: '发布 Studio (3)' }).getAttribute('aria-checked')).toBe('false');
  }
  Object.assign(window.electronAPI, { deviceLink: {
    onRemotePush: () => vi.fn(),
    invoke: async () => ({ projectOrder: 'custom', manualProjectOrder: [], authoritative: true, available: true }),
  } });
  machine.selection = ['c'];
  view.rerender(<Preview filter={{ ...filter, tagSessions: tagSessions.filter(s => s.deviceLinkDeviceId === 'c') }} />);
  expect(menu.queryByRole('menuitemcheckbox', { name: /Studio \(2\)/ })).toBeNull();
  fireEvent.click(menu.getByRole('menuitemcheckbox', { name: '发布 Studio (3)' }));
  expect(filter.setTags).toHaveBeenLastCalledWith([['c', tag.id]]);
});

it('keeps a remote tag selected across disconnect and reconnect without adopting a local namesake', async () => {
  const tag = { id: 'release', name: '发布', color: 'indigo', revision: 1, favoriteOrder: null } as const;
  const local = { tags: [tag] };
  const remote = { tags: [tag], deviceLinkDeviceId: 'studio', deviceLinkDeviceName: 'Studio' };
  const filter = makeFilter({ tags: [['studio', tag.id]], tagSessions: [local, remote] });
  const view = render(<Preview filter={filter} />);
  await openSubmenu(/^筛选/);
  const menu = within(await openSubmenu(/^标签/));
  const checked = (name: RegExp) => menu.getByRole('menuitemcheckbox', { name }).getAttribute('aria-checked');
  expect(checked(/^发布 Studio$/)).toBe('true');
  view.rerender(<Preview filter={{ ...filter, tagSessions: [local] }} />);
  expect(checked(/暂不可用/)).toBe('true');
  expect(checked(/^发布$/)).toBe('false');
  const updated = { ...remote, tags: [{ ...tag, name: '上线', revision: 2 }] };
  view.rerender(<Preview filter={{ ...filter, tagSessions: [updated, local] }} />);
  expect(checked(/^上线 Studio$/)).toBe('true');
  expect(checked(/^发布 本机$/)).toBe('false');
  expect(menu.queryByRole('menuitemcheckbox', { name: /暂不可用/ })).toBeNull();
  expect(filter.setTags).not.toHaveBeenCalled();
});

it('allows an unavailable tag to be deselected without exposing its stored identifiers', async () => {
  const filter = makeFilter({ tags: [['private-device', 'private-id']], tagSessions: [{}] });
  render(<Preview filter={filter} />);
  await openSubmenu(/^筛选/);
  const menu = await openSubmenu(/^标签/);
  expect(menu.textContent).not.toContain('private');
  fireEvent.click(within(menu).getByRole('menuitemcheckbox', { name: /暂不可用/ }));
  expect(filter.setTags).toHaveBeenCalledWith('all');
});

it('keeps the creator submenu open for multiple selections and exposes an all reset', async () => {
  const filter = makeFilter({ creators: ['[null,"a"]'], creatorOptions: [
    { id: 'a', name: 'Dash', avatar: '', avatarColor: 'blue' },
    { id: 'a', name: 'Dash', deviceId: 'remote', deviceName: 'Laptop', avatar: '', avatarColor: 'blue' },
  ] });
  render(<Preview filter={filter} />);
  await openSubmenu(/^筛选/);
  const submenu = await openSubmenu(/^伙伴/);
  expect(within(submenu).getByRole('menuitemcheckbox', { name: 'Dash' }).getAttribute('aria-checked')).toBe('true');
  fireEvent.click(within(submenu).getByRole('menuitemcheckbox', { name: 'Dash Laptop' }));
  expect(filter.toggleCreator).toHaveBeenCalledWith('["remote","a"]');
  expect(screen.getAllByRole('menu')).toHaveLength(3);
  fireEvent.click(within(submenu).getByRole('menuitemradio', { name: '全部' }));
  expect(filter.setCreatorsAll).toHaveBeenCalledOnce();
  expect(within(submenu).queryByRole('menuitemradio', { name: '都不显示' })).toBeNull();
});

it('shows teammate tasks by default without marking filters active, and unhides them from Hide when hidden', async () => {
  const filter = makeFilter({ creators: 'none' });
  render(<Preview filter={filter} />);
  expect(screen.getByRole('menuitem', { name: /^筛选/ }).textContent).toContain('无');
  expect(screen.getByRole('menuitem', { name: /^隐藏/ }).querySelector('[aria-label="伙伴的任务"]')).toBeTruthy();
  const hidden = await openSubmenu(/^隐藏/);
  const hideTeammates = within(hidden).getByRole('menuitemcheckbox', { name: '伙伴的任务' });
  expect(hideTeammates.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(hideTeammates);
  expect(filter.setCreatorsAll).toHaveBeenCalledOnce();
});

it('offers Hide empty projects in grouped tasks, flat tasks with pinned projects and the inbox', async () => {
  const setHideEmptyProjects = vi.fn();
  const filter = makeFilter({ hideEmptyProjects: false, setHideEmptyProjects });
  const { rerender } = render(<Preview filter={filter} />);
  const hidden = await openSubmenu(/^隐藏/);
  const item = within(hidden).getByRole('menuitemcheckbox', { name: '空项目' });
  expect(item.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(item);
  expect(setHideEmptyProjects).toHaveBeenCalledWith(true);

  rerender(<Preview filter={{ ...filter, hideEmptyProjects: true }} />);
  expect(screen.getByRole('menuitem', { name: /^筛选/ }).textContent).toContain('无');
  expect(screen.getByRole('menuitem', { name: /^隐藏/ }).querySelector('[aria-label="空项目"]')).toBeTruthy();

  rerender(<Preview filter={{ ...filter, groupBy: 'flat', hideEmptyProjects: true }} />);
  expect(screen.getByRole('menuitem', { name: /^隐藏/ }).textContent).toContain('无');
  const flatHidden = await openSubmenu(/^隐藏/);
  expect(within(flatHidden).queryByRole('menuitemcheckbox', { name: '空项目' })).toBeNull();

  rerender(<Preview filter={{ ...filter, groupBy: 'flat', manualPinnedOrder: ['project:local:/demo'] }} />);
  const pinnedHidden = await openSubmenu(/^隐藏/);
  expect(within(pinnedHidden).getByRole('menuitemcheckbox', { name: '空项目' }).getAttribute('aria-checked')).toBe('false');

  rerender(<Preview filter={{ ...filter, groupBy: 'flat', hideEmptyProjects: true }} />);
  const root = screen.getAllByRole('menu')[0];
  fireEvent.click(within(root).getByRole('radio', { name: '收件箱' }));
  expect(screen.getByRole('menuitem', { name: /^筛选/ }).textContent).toContain('无');
  expect(screen.getByRole('menuitem', { name: /^隐藏/ }).querySelector('[aria-label="空项目"]')).toBeTruthy();
  const inboxHidden = await openSubmenu(/^隐藏/);
  const inboxItem = within(inboxHidden).getByRole('menuitemcheckbox', { name: '空项目' });
  expect(inboxItem.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(inboxItem);
  expect(setHideEmptyProjects).toHaveBeenLastCalledWith(false);
});

it('toggles Hide group chat tasks independently from Hide buddy tasks without marking filters active', async () => {
  const setHideGroupChat = vi.fn();
  const filter = makeFilter({ hideGroupChat: false, setHideGroupChat });
  const { rerender } = render(<Preview filter={filter} />);
  const hidden = await openSubmenu(/^隐藏/);
  const item = within(hidden).getByRole('menuitemcheckbox', { name: '群聊产生的任务' });
  expect(item.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(item);
  expect(setHideGroupChat).toHaveBeenCalledWith(true);

  rerender(<Preview filter={{ ...filter, hideGroupChat: true }} />);
  expect(screen.getByRole('menuitem', { name: /^筛选/ }).textContent).toContain('无');
  expect(screen.getByRole('menuitem', { name: /^隐藏/ }).querySelector('[aria-label="群聊产生的任务"]')).toBeTruthy();
  const updatedHidden = await openSubmenu(/^隐藏/);
  const checkedItem = within(updatedHidden).getByRole('menuitemcheckbox', { name: '群聊产生的任务' });
  expect(checkedItem.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(checkedItem);
  expect(setHideGroupChat).toHaveBeenLastCalledWith(false);
});
