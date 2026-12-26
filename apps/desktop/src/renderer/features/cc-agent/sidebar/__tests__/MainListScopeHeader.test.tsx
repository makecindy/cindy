// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { ChevronsUpDown } from 'lucide-react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceViewChoice } from '../DeviceViewChoice';
import { DeviceChipStrip } from '../DeviceChipStrip';
import { DeviceLampsContext } from '../deviceLampsContext';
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
  Tip: ({ text, controlledOpen, children }: import('@/components/ui/tooltip').TipProps) =>
    typeof text === 'string' && text ? (
      <span data-tip={controlledOpen === false ? undefined : text}>{children}</span>
    ) : children,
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
function renderScopeHeader(
  filter: Partial<UseSidebarFilterReturn> = {},
  route = '/cc-agent/new',
  onLocateSession?: () => void,
) {
  render(
    <MemoryRouter initialEntries={[route]}>
    <MainListScopeHeader
      filter={{
        status: 'active', projects: 'all', vendor: 'all', lastActivity: 'all', creators: 'all',
        hideAutomations: false, hideTaskCreated: false, ...filter,
      } as UseSidebarFilterReturn}
      allKnownProjects={[]}
      hasRemoteDevices={false}
      onLocateSession={onLocateSession}
      fold={{ label: 'fold', Icon: ChevronsUpDown, onClick: vi.fn(), disabled: false }}
    />
    <DeviceViewChoice>
      {({ view, change }) => (
        <div role="radiogroup" aria-label="device-bar">
          {(['list', 'devices'] as const).map((value) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={view === value}
              aria-label={value === 'list' ? 'bar-hidden' : 'bar-shown'}
              onClick={() => change(value)}
            />
          ))}
        </div>
      )}
    </DeviceViewChoice>
    </MemoryRouter>,
  );
}

describe('MainListScopeHeader actions visibility', () => {
  it.each<readonly [string, 'tasks' | 'inbox', Partial<UseSidebarFilterReturn>, boolean]>([
    ['the task list showing archived tasks', 'tasks', { status: 'archived' }, true],
    ['the inbox without a filter', 'inbox', {}, true],
    ['the inbox hiding automation tasks', 'inbox', { hideAutomations: true }, false],
    ['the inbox hiding empty projects after flat tasks', 'inbox', { groupBy: 'flat', hideEmptyProjects: true }, false],
    ['the inbox hiding teammates explicitly', 'inbox', { creators: 'none' }, false],
    ['the inbox showing all teammates by default', 'inbox', { creators: 'all' }, true],
    ['the inbox narrowed to a specific teammate', 'inbox', { creators: ['bot-a'] }, false],
  ])('in %s the settings button hides until hover: %s', (_name, mode, filter, hidden) => {
    const { settings, fold } = renderHeader(mode, filter);
    expect(hiddenUntilHover(settings)).toBe(hidden);
    expect(hiddenUntilHover(fold)).toBe(true);
  });
});

describe('MainListScopeHeader section toggle', () => {
  function renderWithSectionToggle(collapsed: boolean, onClick: () => void) {
    render(
      <MemoryRouter>
        <MainListScopeHeader
          filter={{
            status: 'active', projects: 'all', vendor: 'all', lastActivity: 'all', creators: 'all',
            hideAutomations: false, hideTaskCreated: false,
          } as UseSidebarFilterReturn}
          allKnownProjects={[]}
          hasRemoteDevices={false}
          sectionToggle={{ collapsed, label: 'section-toggle', onClick }}
        />
      </MemoryRouter>,
    );
  }

  it('shows a visible toggle with the expanded state and fires on click', () => {
    const onClick = vi.fn();
    renderWithSectionToggle(false, onClick);
    const toggle = screen.getByRole('button', { name: 'section-toggle' });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(hiddenUntilHover(toggle)).toBe(false);
    fireEvent.click(toggle);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('reports the collapsed state to assistive technology', () => {
    renderWithSectionToggle(true, vi.fn());
    expect(screen.getByRole('button', { name: 'section-toggle' }).getAttribute('aria-expanded')).toBe('false');
  });

  it('omits the toggle when the caller does not pass one', () => {
    renderScopeHeader();
    expect(screen.queryByRole('button', { name: 'section-toggle' })).toBeNull();
  });
});

describe('MainListScopeHeader locate action', () => {
  it('shows a keyboard reachable locate button and calls its handler', () => {
    const onLocateSession = vi.fn();
    renderScopeHeader({}, '/cc-agent/new', onLocateSession);
    const locate = screen.getByRole('button', { name: 'ccAgent.sidebar.locateCurrentSession' });
    expect(locate.tabIndex).toBe(0);
    expect(locate.closest('[data-tip]')?.getAttribute('data-tip')).toBe(
      'ccAgent.sidebar.locateCurrentSession',
    );
    fireEvent.click(locate);
    expect(onLocateSession).toHaveBeenCalledOnce();
  });

  it('does not show a locate button without a handler', () => {
    renderScopeHeader();
    expect(screen.queryByRole('button', { name: 'ccAgent.sidebar.locateCurrentSession' })).toBeNull();
  });
});
function device(deviceId: string, patch: Partial<SwitcherDevice> = {}): SwitcherDevice {
  return { deviceId, name: deviceId, status: 'connected', online: true, ...patch };
}
const viewSwitch = () => screen.queryByRole('radiogroup', { name: 'device-bar' });
const chipStrip = () => screen.queryByRole('group', { name: 'ccAgent.sidebar.deviceView.devices' });
const byDevice = () => screen.getByRole('radio', { name: 'bar-shown' });
const oneList = () => screen.getByRole('radio', { name: 'bar-hidden' });

describe('MainListScopeHeader device view', () => {
  it('describes the visible device lamp and keeps the device focused as results are read', async () => {
    mocks.devices = ['studio', 'waiting', 'idle', 'failed', 'offline', 'revoked'].map((id) =>
      device(id, { online: id !== 'offline', status: id === 'revoked' ? 'rejected' : 'connected' }),
    );
    const strip = (unread: boolean) => (
      <MemoryRouter>
        <DeviceLampsContext.Provider value={new Map([
          ['local', { running: true, dotTone: null }],
          ['studio', { running: false, dotTone: unread ? 'done' : null }],
          ['waiting', { running: true, dotTone: 'awaiting' }],
          ['failed', { running: false, dotTone: 'error' }],
          ['offline', { running: false, dotTone: 'done' }],
          ['revoked', { running: false, dotTone: 'done' }],
        ])}>
          <DeviceChipStrip />
        </DeviceLampsContext.Provider>
      </MemoryRouter>
    );
    const { rerender } = render(strip(true));
    const expectHint = (item: HTMLElement, label: string) => {
      expect(item.getAttribute('aria-description')).toBe(label);
      expect(item.closest('[data-tip]')?.getAttribute('data-tip')).toBe(label);
    };
    const studio = screen.getByRole('button', { name: 'studio' });
    expectHint(studio, 'agentIsland.native.summaryUnread');
    expectHint(screen.getByRole('button', { name: 'waiting' }), 'ccAgent.sidebar.status.needsAttention');
    expectHint(screen.getByRole('button', { name: 'ccAgent.sidebar.machineSwitcher.localMachine' }), 'ccAgent.sidebar.status.running');
    expect(screen.getByRole('button', { name: 'idle' }).getAttribute('aria-description')).toBeNull();
    studio.focus();
    rerender(strip(false));
    expect(document.activeElement).toBe(studio);
    expect(studio.getAttribute('aria-description')).toBeNull();
    expect(studio.closest('[data-tip]')).toBeNull();
    fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.deviceView.moreDevices' }), { key: 'Enter' });
    const menu = within(await screen.findByRole('menu'));
    const failed = menu.getByRole('menuitem', { name: 'failed' });
    expectHint(failed, 'agentIsland.native.error');
    expect(within(failed).getByText('failed').getAttribute('data-menu-label')).toBe('failed');
    expect(menu.getByRole('menuitem', { name: /offline/ }).closest('[data-tip]')).toBeNull();
    expect(menu.getByRole('menuitem', { name: 'revoked' }).getAttribute('aria-description')).toBeNull();
  });

  it('keeps the header unchanged with only this computer, even after choosing the device view', () => {
    mocks.storage.set(DEVICE_VIEW_KEY, 'devices');
    renderScopeHeader();
    expect(viewSwitch()).toBeNull();
    expect(chipStrip()).toBeNull();
  });

  it('offers the device bar for several devices and defaults to hidden', () => {
    mocks.devices = [device('mbp')];
    renderScopeHeader();
    expect(viewSwitch()).not.toBeNull();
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
