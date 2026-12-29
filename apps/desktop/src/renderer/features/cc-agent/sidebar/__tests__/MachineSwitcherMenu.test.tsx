// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MachineSwitcherMenu } from '../MachineSwitcherMenu';
import type { SwitcherDevice } from '@/features/device-link/switcherDevices';
import type { MachineSelection } from '@/features/device-link/selectedMachineStore';
import {
  __resetDeviceIconStoreForTests,
  recordKnownCloudDeviceIds,
  setDeviceCustomIcon,
} from '@/features/remote-device/deviceIconStore';
import {
  __resetDeviceStatusModalStoreForTests,
  openDeviceStatusModal,
} from '@/features/remote-device/deviceStatusModalStore';

vi.mock('@/features/remote-device/deviceStatusModalStore', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/features/remote-device/deviceStatusModalStore')>();
  return {
    ...actual,
    openDeviceStatusModal: vi.fn(actual.openDeviceStatusModal),
  };
});

const mocks = vi.hoisted(() => ({
  devices: [] as SwitcherDevice[],
  directory: [] as Array<{
    deviceId: string;
    name: string;
    appVersion?: string;
    platform: string;
    online: boolean;
    isSelf: boolean;
    remoteControlEnabled: boolean;
    controlEnabled: boolean;
    remoteDesktopEnabled?: boolean;
  }>,
  selectedDeviceId: 'all' as MachineSelection,
  select: vi.fn(),
  toggle: vi.fn(),
  navigateToView: vi.fn(),
  openRemoteDesktop: vi.fn(async () => undefined),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => mocks.directory,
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

vi.mock('@/lib/toast', () => ({
  toast: {
    error: mocks.toastError,
    warning: mocks.toastWarning,
  },
}));

async function openMenu() {
  render(
    <MemoryRouter initialEntries={['/cc-agent/new']}>
      <Routes>
        <Route path="/cc-agent/new" element={<MachineSwitcherMenu />} />
      </Routes>
    </MemoryRouter>,
  );
  fireEvent.keyDown(screen.getByRole('button'), { key: 'Enter' });
  return screen.findByRole('menu');
}

describe('MachineSwitcherMenu — 左侧勾选与右侧悬停远程桌面', () => {
  beforeEach(() => {
    mocks.devices = [
      { deviceId: 'mac-studio', name: 'Dash的Mac Studio', status: 'connected', online: true },
      { deviceId: 'macbook-offline', name: 'Offline MacBook', status: 'connecting', online: false },
      { deviceId: 'headless-host', name: 'Silicon Valley Host', status: 'connected', online: true },
      { deviceId: 'iphone', name: 'Dash iPhone', status: 'connected', online: true },
      { deviceId: 'revoked-mac', name: 'Revoked Mac', status: 'rejected', online: true },
    ];
    mocks.directory = [
      {
        deviceId: 'mac-studio',
        name: 'Dash的Mac Studio',
        platform: 'darwin',
        online: true,
        isSelf: false,
        remoteControlEnabled: true,
        controlEnabled: true,
        remoteDesktopEnabled: true,
      },
      {
        deviceId: 'macbook-offline',
        name: 'Offline MacBook',
        platform: 'darwin',
        online: false,
        isSelf: false,
        remoteControlEnabled: true,
        controlEnabled: true,
        remoteDesktopEnabled: true,
      },
      {
        deviceId: 'headless-host',
        name: 'Silicon Valley Host',
        platform: 'linux',
        online: true,
        isSelf: false,
        remoteControlEnabled: true,
        controlEnabled: true,
        remoteDesktopEnabled: false,
      },
      {
        deviceId: 'iphone',
        name: 'Dash iPhone',
        platform: 'ios',
        online: true,
        isSelf: false,
        remoteControlEnabled: true,
        controlEnabled: true,
      },
      {
        deviceId: 'revoked-mac',
        name: 'Revoked Mac',
        platform: 'darwin',
        online: true,
        isSelf: false,
        remoteControlEnabled: true,
        controlEnabled: true,
        remoteDesktopEnabled: true,
      },
    ];
    mocks.selectedDeviceId = ['mac-studio'];
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { openRemoteDesktop: mocks.openRemoteDesktop },
    });
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    __resetDeviceIconStoreForTests();
    __resetDeviceStatusModalStoreForTests();
    delete (window as { electronAPI?: unknown }).electronAPI;
    vi.clearAllMocks();
  });

  it('identifies same-name instances and selects the development instance by its own ID', async () => {
    const release = { ...mocks.directory[0], name: 'Workstation', appVersion: '0.1.190' };
    const development = { ...release, deviceId: 'dev-workstation-654321', appVersion: '0.0.0' };
    mocks.directory = [release, development];
    mocks.devices = [
      { ...mocks.devices[0], name: release.name },
      { ...mocks.devices[0], deviceId: development.deviceId, name: development.name },
    ];

    const menu = await openMenu();
    expect(within(menu).getByRole('menuitemcheckbox', { name: /Workstation.*v0\.1\.190/ })).toBeTruthy();
    const devRow = within(menu).getByRole('menuitemcheckbox', { name: /Workstation.*v0\.0\.0.*DEV/ });
    fireEvent.click(devRow);
    expect(mocks.select).toHaveBeenCalledWith([development.deviceId]);
  });

  it('distinguishes same-name remote desktop shortcuts and opens each selected full ID from the keyboard', async () => {
    const user = userEvent.setup();
    const release = { ...mocks.directory[0], deviceId: 'release-workstation-123456', name: 'Workstation', appVersion: '0.1.190' };
    const development = { ...release, deviceId: 'dev-workstation-654321', appVersion: '0.0.0' };
    mocks.directory = [release, development];
    mocks.devices = mocks.directory.map(({ deviceId, name }) => ({
      deviceId, name, status: 'connected', online: true,
    }));

    const menu = await openMenu();
    const targets = [
      { deviceId: release.deviceId, label: 'Workstation · v0.1.190', rowName: /Workstation.*v0\.1\.190/ },
      { deviceId: development.deviceId, label: 'Workstation · v0.0.0 · DEV', rowName: /Workstation.*v0\.0\.0.*DEV/ },
    ];
    for (const [index, target] of targets.entries()) {
      const row = within(index === 0 ? menu : await screen.findByRole('menu')).getByRole('menuitemcheckbox', {
        name: target.rowName,
      });
      act(() => row.focus());
      await user.keyboard('{ArrowRight}');
      const button = within(row).getByRole('button', { name: `remoteDesktop.shortcut.open: ${target.label}` });
      expect(document.activeElement).toBe(button);
      await user.keyboard('{Enter}');
      expect(mocks.openRemoteDesktop).toHaveBeenNthCalledWith(index + 1, {
        deviceId: target.deviceId,
        name: target.label,
      });
      if (index === 0) fireEvent.keyDown(screen.getByRole('button'), { key: 'Enter' });
    }
    expect(mocks.openRemoteDesktop).toHaveBeenCalledTimes(2);
    expect(mocks.select).not.toHaveBeenCalled();
    expect(mocks.toggle).not.toHaveBeenCalled();
  });

  it('同名同版本双 Dev 实例经鼠标点击快捷按钮打开各自实例标识与完整 ID', async () => {
    const devA = {
      ...mocks.directory[0],
      deviceId: 'dev-instance-a-1111aaaaaa',
      name: 'Workstation',
      appVersion: '0.0.0',
    };
    const devB = { ...devA, deviceId: 'dev-instance-b-2222bbbbbb' };
    mocks.directory = [devA, devB];
    mocks.devices = mocks.directory.map(({ deviceId, name }) => ({
      deviceId, name, status: 'connected', online: true,
    }));

    const menu = await openMenu();
    const row = within(menu).getByRole('menuitemcheckbox', { name: /Workstation.*bbbbbb.*DEV/ });
    const button = row.querySelector<HTMLButtonElement>('[data-machine-remote-desktop="true"]');
    const label = 'Workstation · …bbbbbb · DEV';
    expect(button?.getAttribute('aria-label')).toBe(`remoteDesktop.shortcut.open: ${label}`);

    fireEvent.pointerDown(button!);
    fireEvent.pointerUp(button!);
    fireEvent.click(button!);

    expect(mocks.openRemoteDesktop).toHaveBeenCalledExactlyOnceWith({
      deviceId: devB.deviceId,
      name: label,
    });
    expect(mocks.select).not.toHaveBeenCalled();
    expect(mocks.toggle).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('底部不再渲染独立的「远程桌面」子菜单，点击底部入口直接打开设备弹窗面板，且勾选框位于左侧', async () => {
    const menu = await openMenu();

    expect(within(menu).queryByRole('menuitem', { name: 'remoteDesktop.title' })).toBeNull();
    const manageItem = within(menu).getByRole('menuitem', {
      name: 'ccAgent.sidebar.machineSwitcher.manageDevices',
    });
    expect(manageItem).toBeTruthy();

    const studioRow = within(menu).getByRole('menuitemcheckbox', { name: /Dash的Mac Studio/ });
    const checkSlot = studioRow.querySelector('[data-machine-check-slot="true"]');
    expect(checkSlot).not.toBeNull();
    expect(studioRow.firstElementChild).toBe(checkSlot);
    expect(checkSlot?.querySelector('.lucide-check')).not.toBeNull();
    expect(menu.querySelector('.lucide-monitor-smartphone')).toBeNull();
    expect(studioRow.querySelector('[data-machine-device-icon="true"] svg')).not.toBeNull();

    const allRow = within(menu).getByRole('menuitemcheckbox', {
      name: /ccAgent\.sidebar\.machineSwitcher\.allMachines/,
    });
    expect(allRow.querySelector('[data-machine-device-icon="true"]')).toBeNull();

    fireEvent.click(manageItem);
    expect(openDeviceStatusModal).toHaveBeenCalledTimes(1);
    expect(openDeviceStatusModal).toHaveBeenCalledWith({ tab: 'devices' });
  });

  it('官方云主机默认用 Cindy 图标，自定义预设图标会立即生效于下拉菜单', async () => {
    recordKnownCloudDeviceIds(['headless-host']);
    setDeviceCustomIcon('mac-studio', 'rocket');

    const menu = await openMenu();

    const cloudRow = within(menu).getByRole('menuitemcheckbox', { name: /Silicon Valley Host/ });
    const cloudIcon = cloudRow.querySelector('[data-machine-device-icon="true"]');
    expect(cloudIcon?.querySelectorAll('svg path').length).toBeGreaterThanOrEqual(2);

    const studioRow = within(menu).getByRole('menuitemcheckbox', { name: /Dash的Mac Studio/ });
    expect(
      studioRow.querySelector('[data-machine-device-icon="true"] .lucide-rocket'),
    ).not.toBeNull();
  });

  it('只在可用远程桌面电脑的右侧提供悬停出现的文字按钮，点击打开远程桌面且不切换勾选范围', async () => {
    const menu = await openMenu();

    const studioRow = within(menu).getByRole('menuitemcheckbox', { name: /Dash的Mac Studio/ });
    const rdBtn = studioRow.querySelector<HTMLButtonElement>(
      '[data-machine-remote-desktop="true"]',
    );
    expect(rdBtn).not.toBeNull();
    expect(rdBtn?.className).toContain('invisible');
    expect(rdBtn?.className).toContain('group-hover/machine-item:visible');
    expect(rdBtn?.textContent?.trim()).toBe('remoteDesktop.shortcut.label');
    expect(rdBtn?.getAttribute('aria-label')).toBe('remoteDesktop.shortcut.open: Dash的Mac Studio');
    expect(rdBtn?.querySelector('.lucide-monitor')).not.toBeNull();

    for (const label of [
      'ccAgent.sidebar.machineSwitcher.allMachines',
      'ccAgent.sidebar.machineSwitcher.localMachine',
      'Offline MacBook',
      'Silicon Valley Host',
      'Dash iPhone',
      'Revoked Mac',
    ]) {
      const row = within(menu).getByRole('menuitemcheckbox', { name: new RegExp(label) });
      expect(row.querySelector('[data-machine-remote-desktop="true"]')).toBeNull();
    }

    fireEvent.pointerDown(rdBtn!);
    fireEvent.pointerUp(rdBtn!);
    fireEvent.click(rdBtn!);

    expect(mocks.openRemoteDesktop).toHaveBeenCalledTimes(1);
    expect(mocks.openRemoteDesktop).toHaveBeenCalledWith({
      deviceId: 'mac-studio',
      name: 'Dash的Mac Studio',
    });
    expect(mocks.select).not.toHaveBeenCalled();
    expect(mocks.toggle).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('方向键可进入和退出「桌面」按钮，回车打开远程桌面且不切换设备', async () => {
    const user = userEvent.setup();
    const menu = await openMenu();
    const studioRow = within(menu).getByRole('menuitemcheckbox', { name: /Dash的Mac Studio/ });
    const desktopButton = studioRow.querySelector('[data-machine-remote-desktop="true"]');
    act(() => studioRow.focus());

    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(desktopButton);
    await user.keyboard('{ArrowLeft}');
    expect(document.activeElement).toBe(studioRow);
    await user.keyboard('{ArrowRight}{Enter}');

    expect(mocks.openRemoteDesktop).toHaveBeenCalledExactlyOnceWith({
      deviceId: 'mac-studio',
      name: 'Dash的Mac Studio',
    });
    expect(mocks.select).not.toHaveBeenCalled();
    expect(mocks.toggle).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('左侧勾选框点击仍可多选 / 取消勾选，且菜单保持打开', async () => {
    const menu = await openMenu();
    const studioRow = within(menu).getByRole('menuitemcheckbox', { name: /Dash的Mac Studio/ });
    const deselectTarget = studioRow.querySelector<HTMLElement>(
      '[title="ccAgent.sidebar.machineSwitcher.deselect"]',
    );
    expect(deselectTarget).not.toBeNull();

    fireEvent.pointerDown(deselectTarget!);
    fireEvent.pointerUp(deselectTarget!);
    fireEvent.click(deselectTarget!);

    expect(mocks.toggle).toHaveBeenCalledWith('mac-studio');
    expect(mocks.select).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toBeTruthy();
  });
});
