// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const translations = vi.hoisted(() => ({ interpolateNames: false }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { name?: string }) =>
      translations.interpolateNames && options?.name ? `${key}:${options.name}` : key,
  }),
}));
vi.mock('@/components/settings/SshDeviceHostRow', () => ({ SshDeviceHostRow: () => null }));

import { CINDY_MARK_EARRING_COLOR } from '@cindy/model-providers/branding';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import type { MyDevicesCloudSlot } from '@/components/settings/MyDevicesPanel';
import type { PeerLinksState } from '@/features/remote-connection-v2/usePeerLinks';
import { APP_NOT_RUNNING_CONFIRM_MS } from '@cindy/maker-shared/app-not-running-devices';
import { appNotRunningDevicesStore } from '@/features/device-link/appNotRunningDevicesStore';
import type { DeviceLinkSettings } from '@/hooks/useDeviceLinkSettings';
import { toast } from '@/lib/toast';
import type { SshDeviceHostView } from '../../../../shared/sshAccess';
import { DeviceManagementCards } from '../DeviceManagementCards';
import { isDeviceStatusModalOpen } from '../deviceStatusModalStore';

const PEER_LINKS: PeerLinksState = {
  links: [
    {
      deviceId: 'mac-online',
      encrypted: true,
      path: 'direct',
      rttMs: 12,
      open: true,
      sentAgoMs: null,
      receivedAgoMs: null,
    },
  ],
  relayProtocol: 'agent-net',
  relayTransport: 'udp',
  relayRttMs: 14,
  takenAt: 1,
};
const WAKEABLE_PC = {
  deviceId: 'pc-offline',
  canWake: true,
  proxyDeviceIds: ['self'],
  proxyUpdateRequired: false,
};

const wolStatus = (overrides: Record<string, unknown> = {}) => ({
  offlineTargets: {},
  remotePowerEnabledDeviceIds: [],
  remotePowerDisabledDeviceIds: [],
  remotePowerActionsByDeviceId: {},
  outdatedProxyDeviceIds: [],
  trustedProxyDeviceIds: [],
  ...overrides,
});

function stubDeviceApi(deviceLink: Record<string, unknown>, desktop: Record<string, unknown> = {}): void {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      openRemoteDesktop: vi.fn(async () => undefined),
      openDeviceTerminal: vi.fn(async () => undefined),
      ...desktop,
      deviceLink: { setPeerPathPreference: vi.fn(async () => undefined), ...deviceLink },
    },
  });
}

function makeDevice(
  deviceId: string,
  name: string,
  overrides: Partial<DeviceLinkDeviceView> = {},
): DeviceLinkDeviceView {
  return {
    deviceId,
    name,
    platform: 'darwin',
    appVersion: '0.1.155',
    lastSeenAt: '2026-12-02T00:00:00.000Z',
    online: true,
    busy: false,
    remoteControlEnabled: true,
    controlEnabled: true,
    isSelf: false,
    ...overrides,
  };
}

function makeSettings(devices: DeviceLinkDeviceView[]): DeviceLinkSettings {
  const noop = vi.fn(async () => undefined);
  return {
    stateKnown: true,
    enabled: true,
    linkStatus: 'online',
    connectionIssue: null,
    standby: false,
    devices,
    controlledBy: [{ deviceId: 'mac-online', name: 'Studio Mac' }],
    revokedControllers: [],
    disabledControlDeviceIds: [],
    listError: null,
    listDenied: false,
    refreshing: false,
    refresh: noop,
    setEnabled: noop,
    rename: vi.fn(async () => undefined),
    remove: vi.fn(async () => true),
    disconnect: noop,
    disconnectAll: noop,
    revoke: vi.fn(async () => undefined),
    restore: vi.fn(async () => undefined),
    setDeviceControlEnabled: vi.fn(async () => undefined),
    rejoining: false,
    rejoin: noop,
  };
}

const cards = (
  s: DeviceLinkSettings,
  extra: Partial<ComponentProps<typeof DeviceManagementCards>> = {},
) => (
  <MemoryRouter>
    <DeviceManagementCards s={s} peerLinks={PEER_LINKS} relayName="Official" {...extra} />
  </MemoryRouter>
);

const cardOf = (deviceId: string) => {
  const card = document.querySelector<HTMLElement>(`[data-device-id="${deviceId}"]`);
  if (!card) throw new Error(`card ${deviceId} not rendered`);
  return card;
};
const menuItem = (key: string) =>
  screen.getByRole('menuitem', { name: (name) => name.startsWith(key) });
const clickAndSettle = (element: HTMLElement) => act(async () => {
  fireEvent.click(element);
});
const closeDetails = () =>
  fireEvent.click(screen.getByRole('button', { name: 'remoteDevice.statusModal.drawer.close' }));

describe('device cards in settings', () => {
  beforeEach(() => stubDeviceApi({}));

  afterEach(() => {
    cleanup();
    translations.interpolateNames = false;
  });

  it('identifies each same-name instance without mixing their control state', () => {
    const s = makeSettings([
      makeDevice('release-123456', 'Workstation', { appVersion: '0.1.190' }),
      makeDevice('dev-workstation-654321', 'Workstation', { appVersion: '0.0.0', remoteControlEnabled: false }),
    ]);
    render(cards(s));

    const release = within(cardOf('release-123456'));
    const development = within(cardOf('dev-workstation-654321'));
    expect(release.getByText('v0.1.190')).toBeTruthy();
    expect(release.queryByText('DEV')).toBeNull();
    expect(release.queryByText('remoteDevice.statusModal.card.remoteControlOff')).toBeNull();
    expect(development.getByText('v0.0.0')).toBeTruthy();
    expect(development.getByText('DEV')).toBeTruthy();
    expect(development.getByText('remoteDevice.statusModal.card.remoteControlOff')).toBeTruthy();
  });

  it('says that an online computer is not running the app until it answers again', () => {
    vi.useFakeTimers();
    try {
      const label = 'settings.devices.status.appNotRunning';
      render(cards(makeSettings([makeDevice('studio', 'Studio'), makeDevice('away', 'Away', { online: false })])));
      act(() => {
        for (const id of ['studio', 'away']) {
          appNotRunningDevicesStore.noteNotRunning(id);
          vi.advanceTimersByTime(APP_NOT_RUNNING_CONFIRM_MS);
          appNotRunningDevicesStore.noteNotRunning(id);
        }
      });
      expect(within(cardOf('studio')).getByText(label)).toBeTruthy();
      expect(screen.getAllByText(label)).toHaveLength(1);
      act(() => appNotRunningDevicesStore.clear('studio'));
      expect(screen.queryByText(label)).toBeNull();
    } finally {
      appNotRunningDevicesStore.clearAll();
      vi.useRealTimers();
    }
  });

  it('lists online and offline devices and changes access from the details', () => {
    const s = makeSettings([
      makeDevice('self', 'This Mac', { isSelf: true }),
      makeDevice('mac-online', 'Studio Mac', { online: true, busy: true }),
      makeDevice('iphone-offline', 'iPhone', { online: false, platform: 'ios' }),
    ]);

    render(cards(s));

    expect(screen.getByText('Studio Mac')).toBeTruthy();
    expect(screen.getByText('iPhone')).toBeTruthy();

    const card = document.querySelector<HTMLElement>('[data-device-id="mac-online"]');
    expect(card).toBeTruthy();
    fireEvent.click(card!);

    expect(screen.getByRole('button', { name: 'settings.devices.actions.settingsAria' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'settings.devices.actions.updateAria' })).toBeTruthy();

    const outbound = screen.getByRole('button', {
      name: 'settings.remoteControl.deviceControlToggleAria',
    });
    const inbound = screen.getByRole('button', {
      name: 'settings.remoteControl.myDevices.allowInboundAria',
    });
    fireEvent.click(outbound);
    expect(s.setDeviceControlEnabled).toHaveBeenCalledExactlyOnceWith('mac-online', false);
    fireEvent.click(inbound);
    expect(s.revoke).toHaveBeenCalledExactlyOnceWith('mac-online');
  });

  it('opens a dialog with only the clicked device from settings, not a panel below the list or the status dialog', () => {
    const s = makeSettings([
      makeDevice('mac-online', 'Studio Mac'),
      makeDevice('iphone-offline', 'iPhone', { online: false, platform: 'ios' }),
    ]);
    render(cards(s));

    fireEvent.click(cardOf('iphone-offline'));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByLabelText('remoteDevice.statusModal.drawer.ariaLabel').textContent).toContain('iPhone');
    expect(document.activeElement).toBe(dialog);
    expect(within(dialog).queryByText('Studio Mac')).toBeNull();
    expect(isDeviceStatusModalOpen()).toBe(false);

    closeDetails();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps details closed when the device list refreshes before a deep link finishes scrolling', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    try {
      const device = makeDevice('mac-online', 'Studio Mac');
      const onDismissDeviceFocus = vi.fn();
      const focus = { focusDeviceId: device.deviceId, focusRequestKey: 'first', onDismissDeviceFocus };
      const { rerender } = render(cards(makeSettings([]), focus));
      expect(screen.queryByRole('dialog')).toBeNull();
      rerender(cards(makeSettings([device]), focus));
      expect(screen.getByRole('dialog')).toBeTruthy();
      const scroll = vi.fn();
      cardOf(device.deviceId).scrollIntoView = scroll;
      closeDetails();
      expect(onDismissDeviceFocus).toHaveBeenCalledExactlyOnceWith('first');
      rerender(cards(makeSettings([{ ...device }]), focus));
      act(() => { vi.advanceTimersByTime(32); });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(scroll).not.toHaveBeenCalled();

      const next = { ...focus, focusRequestKey: 'second' };
      rerender(cards(makeSettings([device]), next));
      expect(screen.getByRole('dialog')).toBeTruthy();
      act(() => { vi.advanceTimersToNextFrame(); });
      rerender(cards(makeSettings([{ ...device }]), next));
      act(() => { vi.advanceTimersByTime(32); });
      expect(scroll).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ block: 'center' }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves a manual selection when a deep link expands the offline list', () => {
    const offline = Array.from({ length: 12 }, (_, index) =>
      makeDevice(`pc-${index}`, `Offline ${String(index).padStart(2, '0')}`, { online: false }),
    );
    const devices = [makeDevice('mac-online', 'Studio Mac'), ...offline];
    const focus = { focusDeviceId: 'pc-11', focusRequestKey: 'offline' };
    const { rerender } = render(cards(makeSettings(devices), focus));
    expect(cardOf('pc-11')).toBeTruthy();
    expect(screen.getByRole('dialog').textContent).toContain('Offline 11');
    closeDetails();
    fireEvent.click(cardOf('mac-online'));
    rerender(cards(makeSettings([...devices]), focus));
    expect(screen.getByRole('dialog').textContent).toContain('Studio Mac');
  });

  it('renames from the card menu without opening the device drawer', () => {
    const s = makeSettings([makeDevice('mac-online', 'Studio Mac')]);
    render(cards(s));
    fireEvent.keyDown(within(cardOf('mac-online')).getByRole('button', { name: 'settings.devices.actions.menuAria' }), {
      key: 'Enter',
    });
    fireEvent.click(menuItem('settings.devices.rename'));
    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('Studio Mac');
    expect(screen.queryByRole('button', { name: 'settings.devices.actions.settingsAria' })).toBeNull();
  });

  it('offers 终端 beside remote desktop only for an online device whose ssh alias is ready', () => {
    const s = makeSettings([
      makeDevice('mac-online', 'Studio Mac'),
      makeDevice('mac-pending', 'Pending Mac'),
      makeDevice('mac-offline', 'Old Mac', { online: false }),
    ]);
    const host = (deviceId: string, state: SshDeviceHostView['state']): [string, SshDeviceHostView] => [
      deviceId,
      { deviceId, alias: `cindy-${deviceId}`, hostId: state === 'ready' ? `cindy-${deviceId}` : null, state, reason: null, blocked: null },
    ];
    const sshHosts = {
      hosts: new Map([host('mac-online', 'ready'), host('mac-pending', 'pending'), host('mac-offline', 'ready')]),
      restore: vi.fn(async () => undefined),
    };
    render(cards(s, { sshHosts }));

    fireEvent.contextMenu(cardOf('mac-offline'));
    expect(screen.queryByRole('menuitem', { name: 'deviceTerminal.title' })).toBeNull();
    fireEvent.keyDown(screen.getAllByRole('menuitem')[0], { key: 'Escape' });
    fireEvent.contextMenu(cardOf('mac-online'));
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'deviceTerminal.title' }), { key: 'Escape' });

    fireEvent.click(cardOf('mac-pending'));
    expect(screen.queryByRole('button', { name: 'deviceTerminal.title' })).toBeNull();
    fireEvent.click(cardOf('mac-online'));
    expect(screen.getByRole('button', { name: 'remoteDesktop.title' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'deviceTerminal.title' }));
    expect(window.electronAPI.openDeviceTerminal).toHaveBeenCalledExactlyOnceWith({
      deviceId: 'mac-online',
      name: 'Studio Mac',
    });
  });

  it('offers delete from the right-click menu only while the device is offline', () => {
    const s = makeSettings([
      makeDevice('mac-online', 'Studio Mac'),
      makeDevice('mac-offline', 'Old Mac', { online: false }),
    ]);
    render(cards(s));

    fireEvent.contextMenu(cardOf('mac-online'));
    const blocked = menuItem('settings.devices.delete');
    expect([blocked.getAttribute('aria-disabled'), blocked.textContent]).toEqual([
      'true',
      'settings.devices.deletesettings.devices.actions.deleteOnlineReason',
    ]);
    fireEvent.keyDown(blocked, { key: 'Escape' });
    fireEvent.contextMenu(cardOf('mac-offline'));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'settings.devices.rename',
      'settings.devices.delete',
    ]);
    fireEvent.click(menuItem('settings.devices.delete'));
    expect(screen.getByText('settings.devices.deleteTitle')).toBeTruthy();
    expect(s.remove).not.toHaveBeenCalled();
  });

  it('distinguishes two same-name offline delete confirmations and removes the selected full IDs', async () => {
    translations.interpolateNames = true;
    const release = makeDevice('release-workstation-123456', 'Workstation', { online: false });
    const development = makeDevice('dev-workstation-654321', 'Workstation', { online: false });
    const s = makeSettings([release, development]);
    render(cards(s));

    const targets = [
      [release.deviceId, 'Workstation · …123456'],
      [development.deviceId, 'Workstation · …654321 · DEV'],
    ];
    for (const [deviceId, name] of targets) {
      fireEvent.contextMenu(cardOf(deviceId));
      fireEvent.click(menuItem('settings.devices.delete'));
      const confirm = screen.getByRole('alertdialog', { name: `settings.devices.deleteTitle:${name}` });
      await act(async () => {
        fireEvent.click(within(confirm).getByRole('button', { name: 'settings.devices.delete' }));
      });
    }
    expect(vi.mocked(s.remove).mock.calls).toEqual([[release.deviceId], [development.deviceId]]);
  });

  it('carries the instance name and full ID through controls, sleep, desktop and terminal actions', async () => {
    translations.interpolateNames = true;
    const release = makeDevice('release-workstation-123456', 'Workstation', { appVersion: '0.1.190' });
    const development = makeDevice('dev-workstation-654321', 'Workstation', { appVersion: '0.0.0' });
    const s = makeSettings([release, development]);
    const targets = [
      { deviceId: release.deviceId, name: 'Workstation · v0.1.190' },
      { deviceId: development.deviceId, name: 'Workstation · v0.0.0 · DEV' },
    ];
    const remotePowerDevice = vi.fn(async () => ({ ok: true }));
    Object.assign(window.electronAPI.deviceLink, {
      getWolStatus: vi.fn(async () => ({ remotePowerEnabledDeviceIds: targets.map(({ deviceId }) => deviceId) })),
      remotePowerDevice,
    });
    const sshHosts = {
      hosts: new Map<string, SshDeviceHostView>(targets.map(({ deviceId }) => [
        deviceId, { deviceId, alias: `cindy-${deviceId}`, hostId: deviceId, state: 'ready', reason: null, blocked: null },
      ])),
      restore: vi.fn(async () => undefined),
    };
    render(cards(s, { sshHosts }));

    for (const { deviceId, name } of targets) {
      const card = cardOf(deviceId);
      expect(within(card).getByRole('button', { name: `settings.devices.actions.menuAria:${name}` })).toBeTruthy();
      fireEvent.click(card);
      const drawer = within(screen.getByLabelText(`remoteDevice.statusModal.drawer.ariaLabel:${name}`));
      expect(drawer.getByRole('button', { name: `settings.devices.actions.settingsAria:${name}` })).toBeTruthy();
      expect(drawer.getByRole('button', { name: `settings.devices.actions.updateAria:${name}` })).toBeTruthy();
      await clickAndSettle(drawer.getByRole('button', { name: `settings.remoteControl.deviceControlToggleAria:${name}` }));
      await clickAndSettle(drawer.getByRole('button', { name: `settings.remoteControl.myDevices.allowInboundAria:${name}` }));
      fireEvent.keyDown(await drawer.findByRole('button', { name: `settings.devices.actions.powerAria:${name}` }), {
        key: 'Enter',
      });
      fireEvent.click(await screen.findByTestId(`device-drawer-wol-sleep-${deviceId}`));
      const sleep = screen.getByRole('alertdialog', { name: `settings.devices.wol.sleepConfirmTitle:${name}` });
      await clickAndSettle(within(sleep).getByRole('button', { name: 'settings.devices.wol.sleepConfirmAction' }));
      await clickAndSettle(drawer.getByRole('button', { name: 'remoteDesktop.title' }));
      await clickAndSettle(drawer.getByRole('button', { name: 'deviceTerminal.title' }));
      closeDetails();
      fireEvent.contextMenu(card);
      await clickAndSettle(menuItem('remoteDesktop.title'));
      fireEvent.contextMenu(card);
      await clickAndSettle(menuItem('deviceTerminal.title'));
    }
    expect(vi.mocked(s.setDeviceControlEnabled).mock.calls).toEqual(targets.map(({ deviceId }) => [deviceId, false]));
    expect(vi.mocked(s.revoke).mock.calls).toEqual(targets.map(({ deviceId }) => [deviceId]));
    expect(remotePowerDevice.mock.calls).toEqual(targets.map(({ deviceId }) => [deviceId, 'sleep']));
    for (const open of [window.electronAPI.openRemoteDesktop, window.electronAPI.openDeviceTerminal]) {
      expect(vi.mocked(open).mock.calls).toEqual(targets.flatMap((target) => [[target], [target]]));
    }
  });

  it("puts a cloud computer's own actions in its card menu and never offers directory delete for it", () => {
    const startCloud = vi.fn();
    const s = makeSettings([
      makeDevice('cloud-off', 'SG Cloud', { online: false, platform: 'linux', app: 'cindy-host' }),
    ]);
    const cloud: MyDevicesCloudSlot = {
      isManaged: (id) => id === 'cloud-off',
      remoteDesktopReady: () => false,
      status: () => null,
      extras: () => null,
      headerActions: () => <button type="button">cloud-menu</button>,
      menuItems: (_device, place) => (
        <>
          <DropdownMenuItem onSelect={startCloud}>cloud-start</DropdownMenuItem>
          {place === 'details' && <DropdownMenuItem>cloud-details-only</DropdownMenuItem>}
        </>
      ),
      extraRows: [],
      notice: null,
    };
    render(cards(s, { cloud }));

    fireEvent.contextMenu(cardOf('cloud-off'));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'cloud-start',
      'settings.devices.rename',
    ]);
    fireEvent.click(menuItem('cloud-start'));
    expect(startCloud).toHaveBeenCalledOnce();

    fireEvent.click(cardOf('cloud-off'));
    const drawer = screen.getByLabelText('remoteDevice.statusModal.drawer.ariaLabel');
    expect(screen.queryByRole('button', { name: 'cloud-menu' })).toBeNull();
    fireEvent.keyDown(within(drawer).getByRole('button', { name: 'settings.devices.actions.menuAria' }), {
      key: 'Enter',
    });
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'cloud-start',
      'cloud-details-only',
      'settings.devices.rename',
    ]);
  });

  it('leaves out the card menu of a standalone cloud computer that has nothing to offer there', () => {
    const cloud: MyDevicesCloudSlot = {
      isManaged: () => false,
      remoteDesktopReady: () => false,
      status: () => null,
      extras: () => null,
      extraRows: [],
      notice: null,
      standaloneCards: [
        {
          deviceId: 'cloud-starting',
          name: 'Starting Cloud',
          live: true,
          progress: true,
          statusLabel: 'Starting',
          menuItems: (place) => (place === 'details' ? <DropdownMenuItem>details-only</DropdownMenuItem> : null),
        },
        {
          deviceId: 'cloud-stopped',
          name: 'Stopped Cloud',
          live: false,
          statusLabel: 'Stopped',
          menuItems: () => <DropdownMenuItem>cloud-start</DropdownMenuItem>,
        },
      ],
    };
    render(cards(makeSettings([]), { cloud }));

    expect(within(cardOf('cloud-starting')).queryByRole('button', { name: 'settings.devices.actions.menuAria' })).toBeNull();
    fireEvent.contextMenu(cardOf('cloud-starting'));
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.contextMenu(cardOf('cloud-stopped'));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['cloud-start']);
  });

  it('renders official cloud hosts inside the same equal-size grid with CindyMark and gives regular computers uniform System/Specs detail rows', () => {
    const s = makeSettings([
      makeDevice('self', 'This Mac', { isSelf: true }),
      makeDevice('mac-online', 'Studio Mac', {
        online: true,
        deviceInfo: {
          os: 'darwin',
          modelLabel: 'Apple M2 Ultra',
          memoryGb: 128,
        } as DeviceLinkDeviceInfo,
      }),
      makeDevice('cloud-online', 'SG Cloud', {
        online: true,
        platform: 'linux',
        app: 'cindy-host',
      }),
    ]);

    const cloud: MyDevicesCloudSlot = {
      isManaged: (id) => id === 'cloud-online',
      remoteDesktopReady: () => true,
      remoteActionsReady: () => true,
      status: (id) => (id === 'cloud-online' ? { label: '运行中', live: true } : null),
      subtitleMeta: (id) => (id === 'cloud-online' ? '4 vCPU · 8 GB · 新加坡' : null),
      extras: () => null,
      headerActions: (d) =>
        d.deviceId === 'cloud-online' ? <button type="button">cloud-menu</button> : null,
      footer: (d) =>
        d.deviceId === 'cloud-online' ? <div data-testid="cloud-footer">billing</div> : null,
      extraRows: [],
      standaloneCards: [
        {
          deviceId: 'cloud-stopped',
          name: 'Stopped Cloud',
          live: false,
          statusLabel: '已关机',
          specsMeta: '2 vCPU · 4 GB · 新加坡',
          systemLabel: 'Ubuntu',
          extras: <div data-testid="standalone-power-banner">start-now</div>,
        },
      ],
      notice: null,
    };

    render(cards(s, { cloud }));

    const macCard = document.querySelector<HTMLElement>('[data-device-id="mac-online"]');
    const cloudCard = document.querySelector<HTMLElement>('[data-device-id="cloud-online"]');
    const stoppedCloudCard = document.querySelector<HTMLElement>('[data-device-id="cloud-stopped"]');
    expect(macCard).toBeTruthy();
    expect(cloudCard).toBeTruthy();
    expect(stoppedCloudCard).toBeTruthy();
    expect(macCard!.parentElement).toBe(cloudCard!.parentElement);

    expect(cloudCard!.innerHTML).toContain(CINDY_MARK_EARRING_COLOR);
    expect(stoppedCloudCard!.innerHTML).toContain(CINDY_MARK_EARRING_COLOR);
    expect(macCard!.innerHTML).not.toContain(CINDY_MARK_EARRING_COLOR);

    fireEvent.click(macCard!);
    expect(screen.getByText('cloudComputer.details.systemLabel')).toBeTruthy();
    expect(screen.getByText('cloudComputer.details.specsLabel')).toBeTruthy();
    expect(screen.getByText(/Apple M2 Ultra/)).toBeTruthy();
    expect(screen.getByText(/128 GB/)).toBeTruthy();

    fireEvent.click(cloudCard!);
    expect(screen.getByRole('button', { name: 'cloud-menu' })).toBeTruthy();
    expect(screen.getByTestId('cloud-footer')).toBeTruthy();

    fireEvent.click(stoppedCloudCard!);
    expect(screen.getByTestId('standalone-power-banner')).toBeTruthy();
  });

  it.each([
    ['failed to load', 'Device directory unavailable'],
    ['is still loading', null],
  ])('keeps cloud recovery available while the directory %s', (_state, listError) => {
    const cloudDevice = makeDevice('cloud-stopped', 'Connected Cloud');
    const s = {
      ...makeSettings([cloudDevice]),
      devices: listError ? [cloudDevice] : null,
      listError,
    };
    const startCloud = vi.fn();
    const cloud: MyDevicesCloudSlot = {
      isManaged: () => true,
      remoteDesktopReady: () => false,
      status: () => null,
      extras: () => null,
      extraRows: [],
      notice: null,
      standaloneCards: [{
        deviceId: cloudDevice.deviceId,
        name: 'Stopped Cloud',
        live: false,
        statusLabel: 'Stopped',
        extras: <button type="button" onClick={startCloud}>Start Cloud</button>,
      }],
    };
    const { rerender } = render(cards(s, { cloud }));

    expect(screen.getByText(listError ?? 'ccAgent.common.loading')).toBeTruthy();
    expect(screen.queryByText('Connected Cloud')).toBeNull();
    expect(screen.queryByText('settings.devices.empty')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Stopped Cloud/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Start Cloud' }));
    expect(startCloud).toHaveBeenCalledOnce();
    closeDetails();

    rerender(cards({ ...s, devices: [cloudDevice], listError: null }, { cloud }));
    expect(screen.getByRole('button', { name: /Connected Cloud/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Stopped Cloud/ })).toBeNull();
  });

  it('uses calm viewing cues when a peer is only viewing and breathing cues only when it is executing here', () => {
    const s = makeSettings([
      makeDevice('self', 'This Mac', { isSelf: true }),
      makeDevice('mac-viewing', 'Viewer Mac', { online: true, busy: false }),
      makeDevice('mac-executing', 'Runner Mac', { online: true, busy: false }),
    ]);
    s.controlledBy = [
      { deviceId: 'mac-viewing', name: 'Viewer Mac', activity: 'viewing' },
      { deviceId: 'mac-executing', name: 'Runner Mac', activity: 'executing' },
    ];

    render(cards(s));

    const viewerCard = document.querySelector<HTMLElement>('[data-device-id="mac-viewing"]')!;
    const runnerCard = document.querySelector<HTMLElement>('[data-device-id="mac-executing"]')!;
    expect(viewerCard.textContent).toContain('remoteDevice.statusModal.card.viewingThisMac');
    expect(viewerCard.querySelector('.session-status-breathing')).toBeNull();
    expect(runnerCard.textContent).toContain('remoteDevice.statusModal.card.executingThisMac');
    expect(runnerCard.querySelector('.session-status-breathing')).not.toBeNull();
  });

  it('surfaces remote controlled sessions, Agent tasks, show-window focus, force-disconnect, lock/power controls, and wake-and-connect', async () => {
    const openRemoteDesktop = vi.fn(async () => undefined);
    const wakeDevice = vi.fn(async () => ({ ok: true, alreadyOnline: false, proxyDeviceId: 'self', packetsSent: 1 }));
    const remotePowerDevice = vi.fn(async () => ({ ok: true, action: 'shutdown' as const }));
    const invoke = vi.fn(async (_deviceId: string, channel: string, args?: unknown[]) => {
      if (channel === 'device-link:remote-desktop:v1') {
        const op = (args?.[0] as { op?: string } | undefined)?.op;
        if (op === 'sessions') {
          return {
            sessions: [
              { peerDeviceId: 'phone-1', displayIds: ['1'], controlling: true, kind: 'desktop' },
            ],
          };
        }
        if (op === 'forceStop') return { stopped: 1, locked: Boolean((args?.[0] as { lockScreen?: boolean })?.lockScreen) };
        if (op === 'lockScreen') return { locked: true };
      }
      if (channel === 'maker:machine:status') {
        return {
          capturedAt: '2026-12-23T05:00:00.000Z',
          cpu: { logicalCores: 8, busyPercent: 30, loadAverage1m: 1.2 },
          memory: { totalBytes: 16_000_000_000, availableBytes: 8_000_000_000 },
          disk: null,
          idleSeconds: 5,
          onBattery: false,
          runningTasks: 2,
        };
      }
      return null;
    });
    const getWolStatus = vi.fn(async () => wolStatus({
      offlineTargets: { 'pc-offline': WAKEABLE_PC },
      remotePowerEnabledDeviceIds: ['mac-mini'],
      remotePowerActionsByDeviceId: { 'mac-mini': ['sleep', 'restart', 'shutdown'] },
    }));
    stubDeviceApi({ invoke, getWolStatus, wakeDevice, remotePowerDevice }, {
      openRemoteDesktop,
      getActiveRemoteDesktopTargets: vi.fn(async () => ['mac-mini']),
      onActiveRemoteDesktopTargetsChanged: vi.fn(() => () => undefined),
    });

    const onlineMini = makeDevice('mac-mini', 'Mac Mini', { online: true });
    const phone = makeDevice('phone-1', 'iPhone', { online: true, platform: 'ios' });
    const offlinePc = makeDevice('pc-offline', 'Home PC', { online: false, platform: 'win32' });
    const self = makeDevice('self', 'MacBook Air', { isSelf: true });

    const { rerender } = render(cards(makeSettings([self, onlineMini, phone, offlinePc])));

    const badge = await screen.findByTestId('device-card-controlled-badge-mac-mini');
    expect(badge.textContent).toContain('1');

    fireEvent.click(document.querySelector<HTMLElement>('[data-device-id="mac-mini"]')!);

    expect(await screen.findByTestId('device-drawer-control-banner-mac-mini')).toBeTruthy();
    expect(await screen.findByTestId('device-drawer-running-tasks-mac-mini')).toBeTruthy();
    expect(screen.getByTestId('device-drawer-show-remote-desktop-mac-mini')).toBeTruthy();
    expect(screen.queryByTestId('device-drawer-banner-show-window-mac-mini')).toBeNull();
    expect(screen.queryByTestId('device-drawer-force-disconnect-lock-mac-mini')).toBeNull();

    fireEvent.keyDown(screen.getByTestId('device-drawer-power-menu-mac-mini'), { key: 'Enter' });
    await act(async () => {
      fireEvent.click(screen.getByTestId('device-drawer-remote-lock-mac-mini'));
      await Promise.resolve();
    });
    expect(invoke).toHaveBeenCalledWith('mac-mini', 'device-link:remote-desktop:v1', [{ op: 'lockScreen' }]);

    fireEvent.click(screen.getByTestId('device-drawer-force-disconnect-mac-mini'));
    expect(
      screen.getByRole('button', { name: 'settings.devices.control.disconnectAllConfirmAction' }),
    ).toBeTruthy();
    fireEvent.click(screen.getByLabelText('settings.devices.control.lockAfterDisconnectOption'));
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: 'settings.devices.control.disconnectAndLockConfirmAction' }),
      );
      await Promise.resolve();
    });
    expect(invoke).toHaveBeenCalledWith('mac-mini', 'device-link:remote-desktop:v1', [
      { op: 'forceStop', lockScreen: true },
    ]);

    fireEvent.keyDown(screen.getByTestId('device-drawer-power-menu-mac-mini'), { key: 'Enter' });
    expect(screen.getByTestId('device-drawer-wol-sleep-mac-mini')).toBeTruthy();
    expect(screen.getByTestId('device-drawer-wol-restart-mac-mini')).toBeTruthy();
    fireEvent.click(screen.getByTestId('device-drawer-wol-shutdown-mac-mini'));
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: 'settings.devices.wol.shutdownConfirmAction' }),
      );
      await Promise.resolve();
    });
    expect(remotePowerDevice).toHaveBeenCalledWith('mac-mini', 'shutdown');

    await act(async () => {
      fireEvent.click(document.querySelector<HTMLElement>('[data-device-id="pc-offline"]')!);
      await Promise.resolve();
    });
    expect(screen.queryByTestId('device-drawer-power-menu-pc-offline')).toBeNull();
    const wakeBtn = await screen.findByTestId('device-drawer-wol-wake-pc-offline');
    await act(async () => {
      fireEvent.click(wakeBtn);
      await Promise.resolve();
    });
    expect(wakeDevice).toHaveBeenCalledWith('pc-offline');
    expect(openRemoteDesktop).not.toHaveBeenCalledWith({ deviceId: 'pc-offline', name: 'Home PC' });

    await act(async () => {
      rerender(cards(makeSettings([self, onlineMini, phone, { ...offlinePc, online: true }])));
      await Promise.resolve();
    });
    expect(openRemoteDesktop).not.toHaveBeenCalledWith({ deviceId: 'pc-offline', name: 'Home PC' });
    expect(await screen.findByTestId('device-drawer-open-remote-desktop-pc-offline')).toBeTruthy();
  });

  it('says in the power menu when remote power is off or the peer needs an update', async () => {
    const powerOffPc = makeDevice('asus-pc', 'ASUS Desktop', { platform: 'win32' });
    const oldMac = makeDevice('old-mac', 'Old Mac');
    stubDeviceApi({
      invoke: vi.fn(async () => ({ sessions: [] })),
      getWolStatus: vi.fn(async () => wolStatus({
        remotePowerDisabledDeviceIds: ['asus-pc'],
        outdatedProxyDeviceIds: ['old-mac'],
      })),
    });
    render(cards(makeSettings([powerOffPc, oldMac])));

    fireEvent.click(cardOf('asus-pc'));
    fireEvent.keyDown(await screen.findByTestId('device-drawer-power-menu-asus-pc'), { key: 'Enter' });
    const disabledHint = await screen.findByTestId('device-drawer-power-hint-asus-pc');
    expect(disabledHint.textContent).toContain('settings.devices.wol.powerOffMenuTitle');
    expect(disabledHint.textContent).toContain('settings.devices.wol.powerOffMenuHint');
    fireEvent.keyDown(screen.getByTestId('device-drawer-remote-lock-asus-pc'), { key: 'Escape' });

    fireEvent.click(cardOf('old-mac'));
    fireEvent.keyDown(await screen.findByTestId('device-drawer-power-menu-old-mac'), { key: 'Enter' });
    const updateHint = await screen.findByTestId('device-drawer-power-hint-old-mac');
    expect(updateHint.textContent).toContain('settings.devices.wol.powerUpdateMenuTitle');
    expect(updateHint.textContent).toContain('settings.devices.wol.powerUpdateMenuHint');
  });

  it('keeps locking unavailable for a peer whose version cannot be asked to lock', async () => {
    stubDeviceApi({
      invoke: vi.fn(async (_deviceId: string, channel: string) => {
        if (channel === 'device-link:remote-desktop:v1') {
          throw new Error('Error invoking remote method: Error: INVALID_LEASE');
        }
        return { runningTasks: 0 };
      }),
      getWolStatus: vi.fn(async () => wolStatus({ remotePowerDisabledDeviceIds: ['asus-pc'] })),
    });
    render(cards(makeSettings([makeDevice('asus-pc', 'ASUS Desktop', { platform: 'win32' })])));

    fireEvent.click(cardOf('asus-pc'));
    fireEvent.keyDown(await screen.findByTestId('device-drawer-power-menu-asus-pc'), { key: 'Enter' });
    const lock = await screen.findByTestId('device-drawer-remote-lock-asus-pc');
    expect(lock.getAttribute('aria-disabled')).toBe('true');
    expect(lock.textContent).toContain('settings.devices.wol.powerUpdateMenuHint');
  });

  it('warns and resets the wake button when an offline device does not come online within 60 seconds', async () => {
    vi.useFakeTimers();
    const self = makeDevice('self', 'This Mac', { isSelf: true });
    const offlinePc = makeDevice('pc-offline', 'Home PC', { online: false, platform: 'win32' });
    const wakeDevice = vi.fn(async () => ({ ok: true as const, alreadyOnline: false, proxyDeviceId: 'self', packetsSent: 1 }));
    const warning = vi.spyOn(toast, 'warning').mockReturnValue('wake-timeout');

    stubDeviceApi({
      invoke: vi.fn(async () => ({ sessions: [] })),
      getWolStatus: vi.fn(async () => wolStatus({ offlineTargets: { 'pc-offline': WAKEABLE_PC } })),
      wakeDevice,
    });

    try {
      render(cards(makeSettings([self, offlinePc])));

      await act(async () => {
        await Promise.resolve();
      });

      fireEvent.click(cardOf('pc-offline'));
      const wakeBtn = screen.getByTestId('device-drawer-wol-wake-pc-offline') as HTMLButtonElement;
      expect(wakeBtn.disabled).toBe(false);

      await act(async () => {
        fireEvent.click(wakeBtn);
        await Promise.resolve();
      });
      expect(wakeDevice).toHaveBeenCalledWith('pc-offline');
      expect((screen.getByTestId('device-drawer-wol-wake-pc-offline') as HTMLButtonElement).disabled).toBe(true);
      expect(warning).not.toHaveBeenCalled();

      await act(async () => {
        vi.advanceTimersByTime(60_000);
        await Promise.resolve();
      });
      expect(warning).toHaveBeenCalledWith('settings.devices.wol.timeout');
      expect((screen.getByTestId('device-drawer-wol-wake-pc-offline') as HTMLButtonElement).disabled).toBe(false);
    } finally {
      warning.mockRestore();
      vi.useRealTimers();
    }
  });

  it('omits duplicated primary/wake actions from drawer more menu, preserves cooldown across unrelated list updates, and cancels wake timeout if device comes online during waking', async () => {
    vi.useFakeTimers();
    const self = makeDevice('self', 'This Mac', { isSelf: true });
    const onlineMini = makeDevice('mac-mini', 'Mac Mini', { online: true, platform: 'darwin', appVersion: '1.0.0' });
    const otherMac = makeDevice('other-mac', 'Other Mac', { online: true, platform: 'darwin', appVersion: '1.0.0' });
    const offlinePc = makeDevice('pc-offline', 'Home PC', { online: false, platform: 'win32' });
    let releaseWake!: (value: { ok: true; alreadyOnline: false; proxyDeviceId: string; packetsSent: number }) => void;
    const wakeDevice = vi.fn(
      () =>
        new Promise<{ ok: true; alreadyOnline: false; proxyDeviceId: string; packetsSent: number }>((resolve) => {
          releaseWake = resolve;
        }),
    );
    const invoke = vi.fn(async (_deviceId: string, channel: string, args?: unknown[]) => {
      if (channel === 'device-link:remote-desktop:v1' && (args?.[0] as { op?: string })?.op === 'sessions') {
        return { sessions: [] };
      }
      return { runningTasks: 0 };
    });
    const warning = vi.spyOn(toast, 'warning').mockReturnValue('wake-timeout');

    stubDeviceApi({
      invoke,
      getWolStatus: vi.fn(async () => wolStatus({
        offlineTargets: { 'pc-offline': WAKEABLE_PC },
        remotePowerEnabledDeviceIds: ['mac-mini'],
        remotePowerActionsByDeviceId: { 'mac-mini': ['sleep', 'restart', 'shutdown'] },
      })),
      wakeDevice,
    });

    try {
      const { rerender } = render(cards(makeSettings([self, onlineMini, otherMac, offlinePc])));

      await act(async () => {
        await Promise.resolve();
      });

      fireEvent.click(cardOf('mac-mini'));
      await act(async () => {
        await Promise.resolve();
      });
      const drawer = screen.getByRole('complementary');
      fireEvent.keyDown(within(drawer).getByRole('button', { name: 'settings.devices.actions.menuAria' }), { key: 'Enter' });
      expect(screen.queryByRole('menuitem', { name: 'settings.devices.wol.sleepButton' })).toBeNull();
      expect(screen.queryByRole('menuitem', { name: 'remoteDesktop.title' })).toBeNull();
      expect(screen.getByRole('menuitem', { name: 'settings.devices.rename' })).toBeTruthy();
      fireEvent.keyDown(screen.getByRole('menuitem', { name: 'settings.devices.rename' }), { key: 'Escape' });

      const sessionsCallsBefore = invoke.mock.calls.filter(
        ([id, ch]) => id === 'mac-mini' && ch === 'device-link:remote-desktop:v1',
      ).length;
      rerender(cards(makeSettings([self, { ...onlineMini }, { ...otherMac, name: 'Other Mac Renamed' }, offlinePc])));
      await act(async () => {
        await Promise.resolve();
      });
      const sessionsCallsAfter = invoke.mock.calls.filter(
        ([id, ch]) => id === 'mac-mini' && ch === 'device-link:remote-desktop:v1',
      ).length;
      expect(sessionsCallsAfter).toBe(sessionsCallsBefore);

      fireEvent.click(cardOf('pc-offline'));
      await act(async () => {
        await Promise.resolve();
      });
      const offlineDrawer = screen.getByRole('complementary');
      fireEvent.keyDown(within(offlineDrawer).getByRole('button', { name: 'settings.devices.actions.menuAria' }), { key: 'Enter' });
      expect(screen.queryByRole('menuitem', { name: 'settings.devices.wol.wakeButton' })).toBeNull();
      expect(screen.getByRole('menuitem', { name: 'settings.devices.rename' })).toBeTruthy();
      fireEvent.keyDown(screen.getByRole('menuitem', { name: 'settings.devices.rename' }), { key: 'Escape' });

      fireEvent.click(screen.getByTestId('device-drawer-wol-wake-pc-offline'));
      rerender(cards(makeSettings([self, onlineMini, otherMac, { ...offlinePc, online: true }])));
      releaseWake({ ok: true, alreadyOnline: false, proxyDeviceId: 'self', packetsSent: 1 });
      await act(async () => {
        await Promise.resolve();
        vi.advanceTimersByTime(60_000);
        await Promise.resolve();
      });
      expect(warning).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
      vi.useRealTimers();
    }
  });
});
