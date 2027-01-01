// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const directory = vi.hoisted(() => ({ devices: [] as Partial<DeviceLinkDeviceView>[] }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => directory.devices,
}));

import { APP_NOT_RUNNING_CONFIRM_MS } from '@cindy/maker-shared/app-not-running-devices';
import { appNotRunningDevicesStore } from '@/features/device-link/appNotRunningDevicesStore';
import { DeviceSwitcherPill } from '../DeviceSwitcherPill';
import type { SelectableDevice } from '@/hooks/useControllableDevices';

afterEach(() => {
  cleanup();
  directory.devices = [];
  appNotRunningDevicesStore.clearAll();
  vi.useRealTimers();
});

const PEERS: SelectableDevice[] = [
  { deviceId: 'peer-1', name: 'cindy-dash-us-desktop-99be44', platform: 'linux', online: false },
  { deviceId: 'peer-2', name: 'dashflow', platform: 'darwin', online: false },
  { deviceId: 'peer-3', name: 'Dash Macbook Pro', platform: 'darwin', online: false },
  { deviceId: 'peer-4', name: 'Mac mini', platform: 'darwin', online: true },
  { deviceId: 'peer-5', name: 'Studio', platform: 'darwin', online: true },
];

describe('DeviceSwitcherPill', () => {
  it('keeps guest devices separate from ordinary remote control and denies missing policies', () => {
    const share = {
      shareId: 'guest', hostDeviceId: 'untrusted-host', deviceName: 'Shared Mac', online: true,
      policy: { directories: ['/project'], worktree: 'optional', maxPermissionMode: 'ask' },
    } as const;
    const onChange = vi.fn();
    const onSelectShare = vi.fn();
    render(<DeviceSwitcherPill devices={[]} shared={[
      { ...share, policy: { ...share.policy, directories: ['/project'] } },
      { ...share, shareId: 'unavailable', deviceName: 'Pending', policy: undefined },
    ]} value={null} onChange={onChange} onSelectShare={onSelectShare} open onOpenChange={vi.fn()} />);
    expect(screen.getByText('deviceShare.received')).toBeTruthy();
    const disabled = screen.getByRole('button', { name: /Pending/ }) as HTMLButtonElement;
    expect(disabled.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /Shared Mac/ }));
    expect(onSelectShare).toHaveBeenCalledWith(share);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('labels a computer whose app is not running without disabling it', () => {
    vi.useFakeTimers();
    for (const id of ['peer-1', 'peer-4']) {
      appNotRunningDevicesStore.noteNotRunning(id);
      vi.advanceTimersByTime(APP_NOT_RUNNING_CONFIRM_MS);
      appNotRunningDevicesStore.noteNotRunning(id);
    }
    const onChange = vi.fn();
    render(<DeviceSwitcherPill devices={PEERS} value={null} onChange={onChange} open onOpenChange={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /Mac mini.*settings\.devices\.status\.appNotRunning/ }));
    expect(onChange).toHaveBeenCalledWith('peer-4', 'Mac mini');
    expect(screen.getByRole('button', { name: /cindy-dash-us-desktop.*offlineHint/ })).toBeTruthy();
  });

  it('shows the selected development instance and sends its original ID and name', () => {
    const release = { ...PEERS[3], deviceId: 'release-fixture', name: 'Workstation' };
    const development = { ...release, deviceId: 'dev-fixture' };
    directory.devices = [
      { ...release, appVersion: '0.1.190' },
      { ...development, appVersion: '0.0.0' },
    ];
    const onChange = vi.fn();
    render(<DeviceSwitcherPill devices={[release, development]} value={development.deviceId}
      onChange={onChange} open onOpenChange={vi.fn()} />);

    expect(screen.getByTestId('create-agent-device-pill').getAttribute('aria-label')).toContain('v0.0.0 · DEV');
    fireEvent.click(screen.getByRole('button', { name: /Workstation.*v0\.0\.0.*DEV.*onlineHint/ }));
    expect(onChange).toHaveBeenCalledWith(development.deviceId, development.name);
  });

  it('renders local machine first, then online peers by recency/name, then offline peers disabled', () => {
    render(
      <DeviceSwitcherPill
        devices={PEERS}
        lastUsedAtByDeviceId={{
          'peer-3': 9000,
          'peer-5': 5000,
          'peer-4': 2000,
        }}
        value={null}
        onChange={vi.fn()}
        open
        onOpenChange={vi.fn()}
      />,
    );

    const options = screen.getAllByTestId('create-agent-device-option');
    expect(options.map((el) => el.textContent)).toEqual([
      'ccAgent.sidebar.machineSwitcher.localMachinenewChat.deviceSwitcher.localHint',
      'StudionewChat.deviceSwitcher.onlineHint',
      'Mac mininewChat.deviceSwitcher.onlineHint',
      'Dash Macbook PronewChat.deviceSwitcher.offlineHint',
      'cindy-dash-us-desktop-99be44newChat.deviceSwitcher.offlineHint',
      'dashflownewChat.deviceSwitcher.offlineHint',
    ]);
    expect((options[0] as HTMLButtonElement).disabled).toBe(false);
    expect((options[1] as HTMLButtonElement).disabled).toBe(false);
    expect((options[2] as HTMLButtonElement).disabled).toBe(false);
    expect((options[3] as HTMLButtonElement).disabled).toBe(true);
    expect((options[4] as HTMLButtonElement).disabled).toBe(true);
    expect((options[5] as HTMLButtonElement).disabled).toBe(true);
  });

  it('places newly online device ahead of offline peers without explicit recency data', () => {
    render(
      <DeviceSwitcherPill
        devices={PEERS}
        value={null}
        onChange={vi.fn()}
        open
        onOpenChange={vi.fn()}
      />,
    );

    const options = screen.getAllByTestId('create-agent-device-option');
    expect(options.map((el) => el.textContent)).toEqual([
      'ccAgent.sidebar.machineSwitcher.localMachinenewChat.deviceSwitcher.localHint',
      'Mac mininewChat.deviceSwitcher.onlineHint',
      'StudionewChat.deviceSwitcher.onlineHint',
      'cindy-dash-us-desktop-99be44newChat.deviceSwitcher.offlineHint',
      'Dash Macbook PronewChat.deviceSwitcher.offlineHint',
      'dashflownewChat.deviceSwitcher.offlineHint',
    ]);
  });

  it('selects an online peer and closes the popover on click', () => {
    const onChange = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <DeviceSwitcherPill
        devices={PEERS}
        lastUsedAtByDeviceId={{ 'peer-4': 5000 }}
        value={null}
        onChange={onChange}
        open
        onOpenChange={onOpenChange}
      />,
    );

    const options = screen.getAllByTestId('create-agent-device-option');
    fireEvent.click(options[1]);
    expect(onChange).toHaveBeenCalledWith('peer-4', 'Mac mini');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('renders nothing when no peer devices are available', () => {
    const { container } = render(
      <DeviceSwitcherPill
        devices={[]}
        value={null}
        onChange={vi.fn()}
        open={false}
        onOpenChange={vi.fn()}
      />,
    );
    expect(container.innerHTML).toBe('');
  });
});
