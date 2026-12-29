// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MachineSelection } from '@/features/device-link/selectedMachineStore';
import type { SwitcherDevice } from '@/features/device-link/switcherDevices';
import { RailDeviceMenu } from '../RailDeviceMenu';
import { railPanelStore } from '../railPanelStore';

const mocks = vi.hoisted(() => ({
  devices: [] as SwitcherDevice[],
  selectedDeviceId: 'all' as MachineSelection,
  select: vi.fn(),
  toggle: vi.fn(),
  navigateToView: vi.fn(),
  openRemoteDesktop: vi.fn(async () => undefined),
  openDeviceStatusModal: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () =>
    mocks.devices.map(({ deviceId, name, online }) => ({
      deviceId, name, online, platform: 'darwin', isSelf: false, remoteControlEnabled: true, controlEnabled: true,
    })),
}));
vi.mock('@/features/device-link/useMachineSwitcher', () => ({
  useMachineSwitcher: () => ({
    devices: mocks.devices,
    selectedDeviceId: mocks.selectedDeviceId,
    select: mocks.select,
    toggle: mocks.toggle,
  }),
  useRemoteSessionBootstrapLoading: () => false,
}));
vi.mock('@/hooks/useActiveMainView', () => ({
  useActiveMainView: () => ({ navigateToView: mocks.navigateToView }),
}));
vi.mock('@/features/remote-device/deviceStatusModalStore', async (original) => ({
  ...await original<typeof import('@/features/remote-device/deviceStatusModalStore')>(),
  openDeviceStatusModal: mocks.openDeviceStatusModal,
}));

const tree = (isCollapsed = true) => (
  <MemoryRouter initialEntries={['/bots/mate-1']}>
    <input aria-label="composer" />
    <RailDeviceMenu isCollapsed={isCollapsed} />
  </MemoryRouter>
);
const trigger = () => screen.getByRole('button', { name: /machineSwitcher\.menuTrigger/ });
function advance(ms: number) {
  act(() => { vi.advanceTimersByTime(ms); });
  act(() => { vi.advanceTimersByTime(0); });
}
function hoverOpen() {
  fireEvent.mouseEnter(trigger());
  advance(100);
  return screen.getByRole('menu');
}

describe('RailDeviceMenu', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.devices = [
      { deviceId: 'studio', name: 'Mac Studio', status: 'connected', online: true },
      { deviceId: 'laptop', name: 'Laptop', status: 'connecting', online: false },
    ];
    mocks.selectedDeviceId = ['local', 'studio'];
    window.electronAPI = { openRemoteDesktop: mocks.openRemoteDesktop } as unknown as typeof window.electronAPI;
  });
  afterEach(() => {
    cleanup();
    railPanelStore.closeAll();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('takes no space when there is no other device', () => {
    mocks.devices = [];
    render(tree());
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('lists every device on hover and closes after the pointer leaves', () => {
    render(tree());
    const menu = hoverOpen();
    expect(within(menu).getAllByRole('menuitemcheckbox').map((row) => [
      row.textContent?.replace('remoteDesktop.shortcut.label', ''),
      row.getAttribute('aria-checked'),
    ])).toEqual([
      ['ccAgent.sidebar.machineSwitcher.allMachines', 'false'],
      ['ccAgent.sidebar.machineSwitcher.localMachine', 'true'],
      ['Mac Studio', 'true'],
      ['Laptop', 'false'],
    ]);

    fireEvent.mouseLeave(trigger());
    fireEvent.mouseEnter(menu);
    advance(300);
    expect(screen.getByRole('menu')).toBe(menu);
    fireEvent.mouseLeave(menu);
    advance(300);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('gives focus back to the composer after the pointer crossed the menu rows', () => {
    render(tree());
    const composer = screen.getByLabelText('composer');
    act(() => composer.focus());
    const menu = hoverOpen();
    expect(document.activeElement).toBe(composer);

    act(() => within(menu).getByRole('menuitemcheckbox', { name: /Laptop/ }).focus());
    expect(document.activeElement).not.toBe(composer);
    fireEvent.mouseLeave(menu);
    advance(300);
    expect(document.activeElement).toBe(composer);
  });

  it('switches, multi-selects, opens the remote desktop and opens device management', () => {
    render(tree());
    let menu = hoverOpen();
    const check = within(menu).getByRole('menuitemcheckbox', { name: /Laptop/ })
      .querySelector('[data-machine-check-slot] > span')!;
    fireEvent.pointerDown(check, { button: 0 });
    fireEvent.pointerUp(check, { button: 0 });
    expect(mocks.toggle).toHaveBeenCalledWith('laptop');
    expect(mocks.select).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toBe(menu);

    const desktop = menu.querySelectorAll('[data-machine-remote-desktop]');
    expect(desktop).toHaveLength(1);
    fireEvent.click(desktop[0]);
    advance(300);
    expect(mocks.openRemoteDesktop).toHaveBeenCalledWith({ deviceId: 'studio', name: 'Mac Studio' });
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.mouseLeave(trigger());
    menu = hoverOpen();
    fireEvent.click(within(menu).getByRole('menuitemcheckbox', { name: /Mac Studio/ }));
    expect(mocks.select).toHaveBeenCalledWith(['studio']);
    expect(mocks.navigateToView).toHaveBeenCalledWith('cc-agent');
    advance(300);

    fireEvent.mouseLeave(trigger());
    menu = hoverOpen();
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'ccAgent.sidebar.machineSwitcher.manageDevices' }));
    expect(mocks.openDeviceStatusModal).toHaveBeenCalledWith({ tab: 'devices' });
  });

  it('never overlaps another rail panel', () => {
    render(tree());
    act(() => railPanelStore.openSection('teammates', { right: 0, top: 0 }, trigger()));
    hoverOpen();
    expect(railPanelStore.getSnapshot().openSection).toBeNull();

    act(() => railPanelStore.openSection('teammates', { right: 0, top: 0 }, trigger()));
    advance(0);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(railPanelStore.getSnapshot().openSection).toBe('teammates');
  });

  it('closes when the sidebar expands', () => {
    const view = render(tree());
    hoverOpen();
    view.rerender(tree(false));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens from the keyboard and returns focus to the icon on Escape', () => {
    render(tree());
    act(() => trigger().focus());
    fireEvent.keyDown(trigger(), { key: 'Enter' });
    const menu = screen.getByRole('menu');
    expect(menu.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(menu, { key: 'Escape' });
    advance(300);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });
});
