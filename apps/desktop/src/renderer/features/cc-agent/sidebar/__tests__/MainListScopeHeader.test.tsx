// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { ChevronsUpDown } from 'lucide-react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MainListScopeHeader } from '../MainListScopeHeader';
import { resetSidebarDeviceViewForTest } from '../deviceViewPrefs';
import type { UseSidebarFilterReturn } from '../../hooks/useSidebarFilter';
import type { MachineSelection } from '@/features/device-link/selectedMachineStore';
import type { SwitcherDevice } from '@/features/device-link/switcherDevices';
import { useTaskListMode, type TaskListMode } from '@/hooks/useTaskListMode';

const mocks = vi.hoisted(() => ({
  devices: [] as SwitcherDevice[],
  selectedDeviceId: 'all' as MachineSelection,
  select: vi.fn(),
  toggle: vi.fn(),
  navigateToView: vi.fn(),
  toastWarning: vi.fn(),
  storage: new Map<string, string>(),
  taskDevices: new Map<string, string>(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'owner-1' }) }));
vi.mock('@/lib/sidebarOwnerStorage', () => ({
  readSidebarOwnerStorage: (key: string, ownerId: string | null) =>
    mocks.storage.get(`${key}:${ownerId}`) ?? null,
  writeSidebarOwnerStorage: (key: string, ownerId: string | null, value: string) => {
    mocks.storage.set(`${key}:${ownerId}`, value);
    return true;
  },
  sidebarOwnerStorageKey: (key: string, ownerId: string) => `${key}:${ownerId}`,
}));
vi.mock('@/features/device-link/useMachineSwitcher', () => ({
  useMachineSwitcher: () => ({
    devices: mocks.devices,
    selectedDeviceId: mocks.selectedDeviceId,
    select: mocks.select,
    toggle: mocks.toggle,
  }),
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: (id: string) => mocks.taskDevices.get(id),
}));
vi.mock('@/hooks/useActiveMainView', () => ({
  useActiveMainView: () => ({ navigateToView: mocks.navigateToView }),
}));
vi.mock('@/lib/toast', () => ({ toast: { warning: mocks.toastWarning } }));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ text, children }: { text?: React.ReactNode; children: React.ReactNode }) =>
    typeof text === 'string' ? <span data-tip={text}>{children}</span> : <>{children}</>,
}));
vi.mock('../MachineSwitcherMenu', () => ({ MachineSwitcherMenu: () => null }));
vi.mock('../SidebarFilterPopover', () => ({
  SidebarFilterPopover: () => <button type="button">display-settings</button>,
}));

const DEVICE_VIEW_KEY = 'sidebar.deviceView.v1:owner-1';

beforeEach(() => {
  mocks.devices = [];
  mocks.selectedDeviceId = 'all';
  mocks.storage.clear();
  mocks.taskDevices.clear();
  resetSidebarDeviceViewForTest();
  vi.clearAllMocks();
});
afterEach(cleanup);

// 段头操作默认只在 hover/focus 时出现(用 opacity-0 + pointer-events-none 隐藏)。
// 设置按钮在收件箱里有筛选或隐藏生效时常驻，但不带提醒点。查看「已归档」不再常驻
// (2026-11-28 用户决定,取代 2026-10-20 的归档提醒);折叠按钮不受影响。
function hiddenUntilHover(element: HTMLElement): boolean {
  return element.closest('.opacity-0') !== null;
}
function renderHeader(mode: TaskListMode, filter: Partial<UseSidebarFilterReturn>) {
  const listMode = renderHook(useTaskListMode);
  act(() => listMode.result.current.setMode(mode));
  renderScopeHeader(filter);
  return {
    settings: screen.getByRole('button', { name: 'display-settings' }),
    fold: screen.getByRole('button', { name: 'fold' }),
  };
}
function renderScopeHeader(filter: Partial<UseSidebarFilterReturn> = {}, route = '/cc-agent/new') {
  render(
    <MemoryRouter initialEntries={[route]}>
    <MainListScopeHeader
      filter={{
        status: 'active', projects: 'all', vendor: 'all', lastActivity: 'all', creators: 'all',
        hideAutomations: false, hideTaskCreated: false, ...filter,
      } as UseSidebarFilterReturn}
      allKnownProjects={[]}
      hasRemoteDevices={false}
      fold={{ label: 'fold', Icon: ChevronsUpDown, onClick: vi.fn(), disabled: false }}
    />
    </MemoryRouter>,
  );
}

describe('MainListScopeHeader actions visibility', () => {
  it.each([
    ['the task list showing archived tasks', 'tasks', { status: 'archived' }, true],
    ['the inbox without a filter', 'inbox', {}, true],
    ['the inbox hiding automation tasks', 'inbox', { hideAutomations: true }, false],
    ['the inbox hiding teammates', 'inbox', { creators: 'none' }, false],
  ] as const)('in %s the settings button hides until hover: %s', (_name, mode, filter, hidden) => {
    const { settings, fold } = renderHeader(mode, filter);
    expect(hiddenUntilHover(settings)).toBe(hidden);
    expect(hiddenUntilHover(fold)).toBe(true);
  });
});

// 依据:2026-12-06 用户定稿——默认仍是一个垂直列表;连着多台设备时段头才出现展示方式
// 开关,手动切到「按设备查看」后段头下出现设备标签。覆盖缺口:开关何时出现、切换时
// 设备范围停在哪、标签点击与多选、被拒/离线设备此前都没有回归。tier: unit。
function device(deviceId: string, patch: Partial<SwitcherDevice> = {}): SwitcherDevice {
  return { deviceId, name: deviceId, status: 'connected', online: true, ...patch };
}
const viewSwitch = () => screen.queryByRole('radiogroup', { name: 'ccAgent.sidebar.deviceView.label' });
const chipStrip = () => screen.queryByRole('group', { name: 'ccAgent.sidebar.deviceView.devices' });
const byDevice = () => screen.getByRole('radio', { name: 'ccAgent.sidebar.deviceView.devices' });
const oneList = () => screen.getByRole('radio', { name: 'ccAgent.sidebar.deviceView.list' });

describe('MainListScopeHeader device view', () => {
  it('keeps the header unchanged with only this computer, even after choosing the device view', () => {
    mocks.storage.set(DEVICE_VIEW_KEY, 'devices');
    renderScopeHeader();
    expect(viewSwitch()).toBeNull();
    expect(chipStrip()).toBeNull();
  });

  it('shows the switch without hover for several devices and defaults to one list', () => {
    mocks.devices = [device('mbp')];
    renderScopeHeader();
    expect(hiddenUntilHover(viewSwitch()!)).toBe(false);
    expect(oneList().getAttribute('aria-checked')).toBe('true');
    expect(chipStrip()).toBeNull();
  });

  it('switching to the device view lands on the open task device and remembers the choice', () => {
    mocks.devices = [device('mbp'), device('studio')];
    mocks.taskDevices.set('task-1', 'studio');
    renderScopeHeader({}, '/cc-agent/task-1');
    fireEvent.click(byDevice());
    expect(mocks.select).toHaveBeenCalledWith(['studio']);
    expect(mocks.storage.get(DEVICE_VIEW_KEY)).toBe('devices');
    expect(within(chipStrip()!).getAllByRole('button').map((chip) => chip.textContent)).toEqual([
      'ccAgent.sidebar.machineSwitcher.localMachine', 'mbp', 'studio',
    ]);
  });

  it('lands on this computer when the open task device cannot be selected', () => {
    mocks.devices = [device('mbp'), device('gone', { status: 'rejected' })];
    mocks.taskDevices.set('task-1', 'gone');
    renderScopeHeader({}, '/cc-agent/task-1');
    fireEvent.click(byDevice());
    expect(mocks.select).toHaveBeenCalledWith(['local']);
  });

  it('switching back to one list returns to all devices and hides the labels', () => {
    mocks.devices = [device('mbp')];
    mocks.storage.set(DEVICE_VIEW_KEY, 'devices');
    mocks.selectedDeviceId = ['mbp'];
    renderScopeHeader();
    expect(screen.getByRole('button', { name: 'mbp' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(oneList());
    expect(mocks.select).toHaveBeenCalledWith('all');
    expect(mocks.storage.get(DEVICE_VIEW_KEY)).toBe('list');
    expect(chipStrip()).toBeNull();
  });

  it('a label click shows only that device; a modifier click adds or removes it', () => {
    mocks.devices = [device('mbp'), device('studio')];
    mocks.storage.set(DEVICE_VIEW_KEY, 'devices');
    renderScopeHeader();
    fireEvent.click(screen.getByRole('button', { name: 'studio' }));
    expect(mocks.select).toHaveBeenCalledWith(['studio']);
    expect(mocks.navigateToView).toHaveBeenCalledWith('cc-agent');
    fireEvent.click(screen.getByRole('button', { name: 'mbp' }), { metaKey: true });
    expect(mocks.toggle).toHaveBeenCalledWith('mbp');
    expect(mocks.select).toHaveBeenCalledTimes(1);
  });

  it('a revoked device only warns, and an offline device says so', () => {
    mocks.devices = [device('revoked', { status: 'rejected' }), device('nas', { online: false })];
    mocks.storage.set(DEVICE_VIEW_KEY, 'devices');
    renderScopeHeader();
    fireEvent.click(screen.getByRole('button', { name: 'revoked' }));
    expect(mocks.toastWarning).toHaveBeenCalledWith('settings.remoteControl.accessRevokedByPeer');
    expect(mocks.select).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'nas' }).closest('[data-tip]')?.getAttribute('data-tip')).toBe(
      'ccAgent.sidebar.deviceGroup.offline',
    );
  });

  it('keeps every selected device among the labels when the rest collapse into +N', () => {
    mocks.devices = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => device(id));
    mocks.storage.set(DEVICE_VIEW_KEY, 'devices');
    mocks.selectedDeviceId = ['c', 'f'];
    renderScopeHeader();
    const labels = within(chipStrip()!).getAllByRole('button').map((chip) => chip.textContent);
    expect(labels).toEqual(['ccAgent.sidebar.machineSwitcher.localMachine', 'a', 'c', 'f', '+3']);
  });

  it('shows all selected devices even when they outnumber the usual labels', () => {
    mocks.devices = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => device(id));
    mocks.storage.set(DEVICE_VIEW_KEY, 'devices');
    mocks.selectedDeviceId = ['b', 'c', 'd', 'e', 'f'];
    renderScopeHeader();
    const labels = within(chipStrip()!).getAllByRole('button').map((chip) => chip.textContent);
    expect(labels).toEqual(['b', 'c', 'd', 'e', 'f', '+2']);
  });

  it('a modifier pick in the +N menu adds the device and keeps the menu open', async () => {
    mocks.devices = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => device(id));
    mocks.storage.set(DEVICE_VIEW_KEY, 'devices');
    mocks.selectedDeviceId = ['a'];
    renderScopeHeader();
    fireEvent.keyDown(
      screen.getByRole('button', { name: 'ccAgent.sidebar.deviceView.moreDevices' }),
      { key: 'Enter' },
    );
    const item = within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'e' });
    fireEvent.keyDown(item, { key: 'Enter', metaKey: true });
    expect(mocks.toggle).toHaveBeenCalledWith('e');
    expect(mocks.select).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).not.toBeNull();
    fireEvent.keyDown(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'f' }), {
      key: 'Enter',
    });
    expect(mocks.select).toHaveBeenCalledWith(['f']);
  });
});
