// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const translations = vi.hoisted(() => ({ interpolateNames: false }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { port?: number; name?: string }) => {
      if (options?.port !== undefined) return `${key}:${options.port}`;
      return translations.interpolateNames && options?.name ? `${key}:${options.name}` : key;
    },
  }),
  Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
}));

const mockAuthRef = {
  current: { mode: 'cloud' as 'cloud' | 'local', dataOwnerId: 'owner-1' as string | null },
};
const mockSettingsRef = { current: null as DeviceLinkSettings | null };

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => mockAuthRef.current,
}));
vi.mock('@/hooks/useDeviceLinkSettings', () => ({
  useDeviceLinkSettings: () => mockSettingsRef.current!,
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => mockSettingsRef.current?.devices ?? [],
}));
vi.mock('@/features/remote-connection-v2/usePeerLinks', () => ({
  usePeerLinks: () => PEER_LINKS,
}));
vi.mock('@/features/remote-connection-v2/useRecentPresence', () => ({
  useRecentPresence: () => [],
}));
const mockV2SetEnabled = vi.fn();
vi.mock('@/features/remote-connection-v2/useRemoteConnectionV2', () => ({
  useRemoteConnectionV2: () => ({
    enabled: true,
    removed: false,
    changedBy: null,
    setEnabled: mockV2SetEnabled,
  }),
}));
vi.mock('@/features/device-link/DeviceIdentityConflict', () => ({
  useDeviceIdentityConflict: () => null,
  DeviceIdentityConflictRow: () => null,
}));
vi.mock('@/components/settings/SshDeviceHostRow', () => ({
  useSshDeviceHosts: () => ({ hosts: new Map(), restore: vi.fn(async () => undefined) }),
  SshDeviceHostRow: () => null,
}));
vi.mock('@/components/settings/RemoteDesktopSetting', () => ({
  RemoteDesktopSetting: () => <div data-testid="mock-remote-desktop-setting" />,
}));
vi.mock('@/components/settings/SshAccessSetting', () => ({
  SshAccessSetting: () => <div data-testid="mock-ssh-access-setting" />,
}));
vi.mock('@/components/settings/RelayServicePanel', () => ({
  useSelfHostedRelayState: () => ({
    state: null,
    error: null,
    errorDetail: undefined,
    busy: false,
    run: vi.fn(async () => true),
    checkServer: vi.fn(async () => null),
    clearError: vi.fn(),
  }),
  RelayServicePanel: () => <div data-testid="mock-relay-service-panel" />,
}));
vi.mock('@/components/settings/AboutSection', () => ({
  AutoUpdateToggleRow: () => <div data-testid="mock-auto-update-toggle-row" />,
}));
vi.mock('@/features/cloud-computers/CloudComputerSlotProvider', () => ({
  CloudComputerSlotProvider: ({
    children,
  }: {
    children: (value: { slot: undefined; machinesCount: number }) => unknown;
  }) => children({ slot: undefined, machinesCount: 0 }),
  mergeCloudSlots: (a: unknown, b: unknown) => a ?? b,
}));
vi.mock('@/features/device-link/cloudComputerEntry', () => ({
  useCloudComputerEntry: () => null,
  openCloudComputerPage: vi.fn(async () => undefined),
}));
vi.mock('@/features/cloud-settings/CloudDeviceDirectory', () => ({
  CloudDeviceDirectory: ({ children }: { children: (cloud?: undefined) => unknown }) => children(undefined),
}));
vi.mock('@/components/sidebar/MobileDownloadDialog', () => ({
  MobileDownloadDialog: () => null,
}));
vi.mock('@/components/settings/LocalNetworkPermission', () => ({
  LocalNetworkPermission: () => null,
}));
vi.mock('../deviceSeenRegistry', () => ({
  acknowledgeNewDevices: vi.fn(),
  forgetSeenDevice: vi.fn(),
  useNewDeviceArrival: () => ({ pendingNewDevices: [], acknowledgeAll: vi.fn() }),
}));

import { sharedTaskGuestPeer } from '@cindy/device-link';
import { CINDY_MARK_EARRING_COLOR } from '@cindy/model-providers/branding';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import type { MyDevicesCloudSlot } from '@/components/settings/MyDevicesPanel';
import type { DeviceLinkSettings } from '@/hooks/useDeviceLinkSettings';
import { toast } from '@/lib/toast';
import type { PeerLinksState } from '@/features/remote-connection-v2/usePeerLinks';
import { __resetControlledBannerForTests } from '../ControlledBanner';
import { DeviceConnectionIndicator } from '../DeviceConnectionIndicator';
import type { SshDeviceHostView } from '../../../../shared/sshAccess';
import { DeviceManagementCards } from '../DeviceManagementCards';
import { DeviceStatusModal } from '../DeviceStatusModal';
import {
  __resetDeviceStatusModalStoreForTests,
  openDeviceStatusModal,
  useDeviceStatusModalState,
} from '../deviceStatusModalStore';

function ModalProbe() {
  const modal = useDeviceStatusModalState();
  return <output data-testid="modal-probe">{modal.open ? `open:${modal.focusDeviceId}` : 'closed'}</output>;
}

const cardOf = (deviceId: string) => {
  const card = document.querySelector<HTMLElement>(`[data-device-id="${deviceId}"]`);
  if (!card) throw new Error(`card ${deviceId} not rendered`);
  return card;
};
const menuItem = (key: string) =>
  screen.getByRole('menuitem', { name: (name) => name.startsWith(key) });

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
    enabled: true,
    linkStatus: 'online',
    connectionIssue: null,
    standby: false,
    devices,
    controlledBy: [{ deviceId: 'mac-online', name: 'Studio Mac' }],
    revokedControllers: [],
    disabledControlDeviceIds: [],
    listError: null,
    refreshing: false,
    refresh: noop,
    setEnabled: noop,
    rename: vi.fn(async () => undefined),
    remove: vi.fn(async () => true),
    disconnectAll: noop,
    revoke: vi.fn(async () => undefined),
    restore: vi.fn(async () => undefined),
    setDeviceControlEnabled: vi.fn(async () => undefined),
    rejoining: false,
    rejoin: noop,
  };
}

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

describe('DeviceManagementCards (shared modal & settings body)', () => {
  it.each(['settings', 'modal'] as const)('identifies each same-name instance in %s without mixing their control state', (presentation) => {
    const s = makeSettings([
      makeDevice('release-123456', 'Workstation', { appVersion: '0.1.190' }),
      makeDevice('dev-workstation-654321', 'Workstation', { appVersion: '0.0.0', remoteControlEnabled: false }),
    ]);
    render(
      <MemoryRouter>
        <DeviceManagementCards s={s} peerLinks={PEER_LINKS} relayName="Official" presentation={presentation} />
      </MemoryRouter>,
    );

    const release = within(cardOf('release-123456'));
    const development = within(cardOf('dev-workstation-654321'));
    expect(release.getByText('v0.1.190')).toBeTruthy();
    expect(release.queryByText('DEV')).toBeNull();
    expect(release.queryByText('remoteDevice.statusModal.card.remoteControlOff')).toBeNull();
    expect(development.getByText('v0.0.0')).toBeTruthy();
    expect(development.getByText('DEV')).toBeTruthy();
    expect(development.getByText('remoteDevice.statusModal.card.remoteControlOff')).toBeTruthy();
  });

  beforeEach(() => {
    __resetDeviceStatusModalStoreForTests();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        openRemoteDesktop: vi.fn(async () => undefined),
        openDeviceTerminal: vi.fn(async () => undefined),
        deviceLink: {
          setPeerPathPreference: vi.fn(async () => undefined),
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    translations.interpolateNames = false;
  });

  it(
    'groups online/offline devices, opens detail drawer, and wires access pills in the modal',
    () => {
      const s = makeSettings([
        makeDevice('self', 'This Mac', { isSelf: true }),
        makeDevice('mac-online', 'Studio Mac', { online: true, busy: true }),
        makeDevice('iphone-offline', 'iPhone', { online: false, platform: 'ios' }),
      ]);

      render(
        <MemoryRouter>
          <DeviceManagementCards
            s={s}
            peerLinks={PEER_LINKS}
            relayName="Official"
            presentation="modal"
          />
        </MemoryRouter>,
      );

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
    },
  );

  it('opens a dialog with only the clicked device from settings, not a panel below the list or the all-devices modal', () => {
    const s = makeSettings([
      makeDevice('mac-online', 'Studio Mac'),
      makeDevice('iphone-offline', 'iPhone', { online: false, platform: 'ios' }),
    ]);
    render(
      <MemoryRouter>
        <ModalProbe />
        <DeviceManagementCards s={s} peerLinks={PEER_LINKS} relayName="Official" presentation="settings" />
      </MemoryRouter>,
    );

    fireEvent.click(cardOf('iphone-offline'));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByLabelText('remoteDevice.statusModal.drawer.ariaLabel').textContent).toContain('iPhone');
    expect(document.activeElement).toBe(dialog);
    expect(within(dialog).queryByText('Studio Mac')).toBeNull();
    expect(screen.getByTestId('modal-probe').textContent).toBe('closed');

    fireEvent.click(within(dialog).getByRole('button', { name: 'remoteDevice.statusModal.drawer.close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('renames from the card menu without opening the device drawer', () => {
    const s = makeSettings([makeDevice('mac-online', 'Studio Mac')]);
    render(
      <MemoryRouter>
        <DeviceManagementCards s={s} peerLinks={PEER_LINKS} relayName="Official" presentation="modal" />
      </MemoryRouter>,
    );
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
    render(
      <MemoryRouter>
        <DeviceManagementCards s={s} peerLinks={PEER_LINKS} relayName="Official" presentation="modal" sshHosts={sshHosts} />
      </MemoryRouter>,
    );

    fireEvent.click(cardOf('mac-pending'));
    expect(screen.queryByRole('button', { name: 'deviceTerminal.title' })).toBeNull();
    fireEvent.contextMenu(cardOf('mac-offline'));
    expect(screen.queryByRole('menuitem', { name: 'deviceTerminal.title' })).toBeNull();
    fireEvent.keyDown(screen.getAllByRole('menuitem')[0], { key: 'Escape' });

    fireEvent.click(cardOf('mac-online'));
    expect(screen.getByRole('button', { name: 'remoteDesktop.title' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'deviceTerminal.title' }));
    expect(window.electronAPI.openDeviceTerminal).toHaveBeenCalledExactlyOnceWith({
      deviceId: 'mac-online',
      name: 'Studio Mac',
    });
    fireEvent.contextMenu(cardOf('mac-online'));
    expect(screen.getByRole('menuitem', { name: 'deviceTerminal.title' })).toBeTruthy();
  });

  it('offers delete from the right-click menu only while the device is offline', () => {
    const s = makeSettings([
      makeDevice('mac-online', 'Studio Mac'),
      makeDevice('mac-offline', 'Old Mac', { online: false }),
    ]);
    render(
      <MemoryRouter>
        <DeviceManagementCards s={s} peerLinks={PEER_LINKS} relayName="Official" presentation="settings" />
      </MemoryRouter>,
    );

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
    render(
      <MemoryRouter>
        <DeviceManagementCards s={s} peerLinks={PEER_LINKS} relayName="Official" presentation="settings" />
      </MemoryRouter>,
    );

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
    render(
      <MemoryRouter>
        <DeviceManagementCards s={s} peerLinks={PEER_LINKS} relayName="Official" presentation="modal" sshHosts={sshHosts} />
      </MemoryRouter>,
    );

    for (const { deviceId, name } of targets) {
      const card = cardOf(deviceId);
      expect(within(card).getByRole('button', { name: `settings.devices.actions.menuAria:${name}` })).toBeTruthy();
      fireEvent.click(card);
      const drawer = within(screen.getByLabelText(`remoteDevice.statusModal.drawer.ariaLabel:${name}`));
      expect(drawer.getByRole('button', { name: `settings.devices.actions.settingsAria:${name}` })).toBeTruthy();
      expect(drawer.getByRole('button', { name: `settings.devices.actions.updateAria:${name}` })).toBeTruthy();
      fireEvent.click(drawer.getByRole('button', { name: `settings.remoteControl.deviceControlToggleAria:${name}` }));
      fireEvent.click(drawer.getByRole('button', { name: `settings.remoteControl.myDevices.allowInboundAria:${name}` }));
      fireEvent.click(await drawer.findByRole('button', { name: `settings.devices.wol.sleepAria:${name}` }));
      const sleep = screen.getByRole('alertdialog', { name: `settings.devices.wol.sleepConfirmTitle:${name}` });
      await act(async () => {
        fireEvent.click(within(sleep).getByRole('button', { name: 'settings.devices.wol.sleepConfirmAction' }));
      });
      fireEvent.click(drawer.getByRole('button', { name: 'remoteDesktop.title' }));
      fireEvent.click(drawer.getByRole('button', { name: 'deviceTerminal.title' }));
      fireEvent.contextMenu(card);
      fireEvent.click(menuItem('remoteDesktop.title'));
      fireEvent.contextMenu(card);
      fireEvent.click(menuItem('deviceTerminal.title'));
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
    render(
      <MemoryRouter>
        <DeviceManagementCards s={s} peerLinks={PEER_LINKS} relayName="Official" presentation="modal" cloud={cloud} />
      </MemoryRouter>,
    );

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
    render(
      <MemoryRouter>
        <DeviceManagementCards s={makeSettings([])} peerLinks={PEER_LINKS} relayName="Official" presentation="settings" cloud={cloud} />
      </MemoryRouter>,
    );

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

    render(
      <MemoryRouter>
        <DeviceManagementCards
          s={s}
          peerLinks={PEER_LINKS}
          relayName="Official"
          presentation="modal"
          cloud={cloud}
        />
      </MemoryRouter>,
    );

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
    { presentation: 'modal', listError: 'Device directory unavailable' },
    { presentation: 'settings', listError: null },
  ] as const)('keeps cloud recovery available with an incomplete directory ($presentation)', ({ presentation, listError }) => {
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
    const cards = (settings: DeviceLinkSettings) => (
      <MemoryRouter>
        <DeviceManagementCards s={settings} peerLinks={PEER_LINKS} relayName="Official" presentation={presentation} cloud={cloud} />
      </MemoryRouter>
    );
    const { rerender } = render(cards(s));

    expect(screen.getByText(listError ?? 'ccAgent.common.loading')).toBeTruthy();
    expect(screen.queryByText('Connected Cloud')).toBeNull();
    expect(screen.queryByText('settings.devices.empty')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Stopped Cloud/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Start Cloud' }));
    expect(startCloud).toHaveBeenCalledOnce();
    if (presentation === 'settings') {
      fireEvent.click(screen.getByRole('button', { name: 'remoteDevice.statusModal.drawer.close' }));
    }

    rerender(cards({ ...s, devices: [cloudDevice], listError: null }));
    expect(screen.getByRole('button', { name: /Connected Cloud/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Stopped Cloud/ })).toBeNull();
  });
});

describe('DeviceStatusModal self-device settings navigation', () => {
  beforeEach(() => {
    mockAuthRef.current = { mode: 'cloud', dataOwnerId: 'owner-1' };
    __resetDeviceStatusModalStoreForTests();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        openRemoteDesktop: vi.fn(async () => undefined),
        deviceLink: {
          setPeerPathPreference: vi.fn(async () => undefined),
          invoke: vi.fn(async () => ({ ok: true, result: { version: 1, status: 'unavailable' } })),
        },
      },
    });
  });

  afterEach(() => {
    mockAuthRef.current = { mode: 'cloud', dataOwnerId: 'owner-1' };
    cleanup();
    __resetDeviceStatusModalStoreForTests();
  });

  it('jumps from the clickable self-device strip on Devices tab into the dedicated This Device tab', () => {
    mockSettingsRef.current = makeSettings([
      makeDevice('self', 'Dash Mac Studio', { isSelf: true }),
      makeDevice('mac-online', 'Studio Mac', { online: true, busy: true }),
    ]);
    openDeviceStatusModal({ tab: 'devices' });

    render(
      <MemoryRouter>
        <DeviceStatusModal />
      </MemoryRouter>,
    );

    const selfStrip = screen.getByTestId('device-status-self-strip');
    fireEvent.click(selfStrip);

    expect(screen.getByTestId('device-status-this-device-panel')).toBeTruthy();
    expect(screen.getByTestId('mock-remote-desktop-setting')).toBeTruthy();
    expect(screen.getByTestId('mock-ssh-access-setting')).toBeTruthy();
    expect(screen.getByTestId('mock-relay-service-panel')).toBeTruthy();
    expect(screen.getByTestId('mock-auto-update-toggle-row')).toBeTruthy();

    mockV2SetEnabled.mockClear();
    const agentNetOption = screen.getByRole('radio', {
      name: 'settings.remoteControl.v2.protocol.agentNet',
    });
    const deviceLinkOption = screen.getByRole('radio', {
      name: 'settings.remoteControl.v2.protocol.deviceLink',
    });
    expect(agentNetOption.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(deviceLinkOption);
    expect(mockV2SetEnabled).toHaveBeenCalledExactlyOnceWith(false);

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.remoteControl.v2.protocolInfo.title' }),
    );
    expect(screen.getByText('settings.remoteControl.v2.protocolInfo.agentNet')).toBeTruthy();
    expect(screen.getByText('settings.remoteControl.v2.protocolInfo.deviceLink')).toBeTruthy();
  });

  it('shows the conflicting relay port and falls back to translated errors without exposing raw messages', ({ onTestFinished }) => {
    mockSettingsRef.current = makeSettings([makeDevice('self', 'Studio Mac', { isSelf: true })]);
    openDeviceStatusModal({ tab: 'this-device' });
    render(<MemoryRouter><DeviceStatusModal /></MemoryRouter>);

    const error = vi.spyOn(toast, 'error').mockReturnValue('relay-error');
    onTestFinished(() => error.mockRestore());
    const report = (detail: { code: string; port?: number; message?: string }) =>
      fireEvent(window, new CustomEvent('agent-net-preference-error', { detail }));
    report({ code: 'PORT_IN_USE', port: 17443 });
    report({ code: 'PORT_IN_USE', message: 'raw bind error' });
    report({ code: 'unexpected relay error' });

    expect(error.mock.calls).toEqual([
      ['settings.remoteControl.relay.errors.PORT_IN_USE:17443'],
      ['settings.remoteControl.relay.errors.START_FAILED'],
      ['settings.remoteControl.relay.errors.FAILED'],
    ]);
  });

  it('shows only the device topology graph in modal Topology tab without provider sub-tab or duplicate recent-activity icon', () => {
    mockSettingsRef.current = makeSettings([
      makeDevice('self', 'Dash Mac Studio', { isSelf: true }),
      makeDevice('mac-online', 'Studio Mac', { online: true }),
    ]);
    openDeviceStatusModal({ tab: 'topology' });

    render(
      <MemoryRouter>
        <DeviceStatusModal />
      </MemoryRouter>,
    );

    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.remoteControl.v2.recent.title' })).toBeNull();
  });

  it('hides cached cloud devices and blocks monitor-wall remote desktop entry after switching to local mode', () => {
    const openRemoteDesktop = window.electronAPI.openRemoteDesktop as ReturnType<typeof vi.fn>;
    mockSettingsRef.current = makeSettings([
      makeDevice('self', 'Dash Mac Studio', { isSelf: true }),
      makeDevice('mac-online', 'Studio Mac', { online: true, platform: 'darwin' }),
    ]);
    openDeviceStatusModal({ tab: 'devices' });

    const view = render(
      <MemoryRouter>
        <DeviceStatusModal />
      </MemoryRouter>,
    );

    expect(screen.getByTestId('device-status-nav-devices').textContent).toContain('1/1');
    expect(screen.getByTestId('device-status-nav-monitor-wall').textContent).toContain('1');
    expect(screen.getByText('Studio Mac')).toBeTruthy();

    mockAuthRef.current = { mode: 'local', dataOwnerId: null };
    view.rerender(
      <MemoryRouter>
        <DeviceStatusModal />
      </MemoryRouter>,
    );

    expect(screen.getByTestId('device-status-nav-devices').textContent).toContain('0/0');
    expect(screen.getByTestId('device-status-nav-monitor-wall').textContent).toContain('0');

    fireEvent.click(screen.getByTestId('device-status-nav-monitor-wall'));
    expect(screen.getByTestId('monitor-wall-panel')).toBeTruthy();
    expect(screen.getByTestId('monitor-wall-empty')).toBeTruthy();
    expect(screen.queryByTestId('monitor-wall-card-mac-online')).toBeNull();
    expect(screen.queryByText('Studio Mac')).toBeNull();
    expect(openRemoteDesktop).not.toHaveBeenCalled();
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

    render(
      <MemoryRouter>
        <DeviceManagementCards s={s} peerLinks={PEER_LINKS} relayName="Official" presentation="modal" />
      </MemoryRouter>,
    );

    const viewerCard = document.querySelector<HTMLElement>('[data-device-id="mac-viewing"]')!;
    const runnerCard = document.querySelector<HTMLElement>('[data-device-id="mac-executing"]')!;
    expect(viewerCard.textContent).toContain('remoteDevice.statusModal.card.viewingThisMac');
    expect(viewerCard.querySelector('.session-status-breathing')).toBeNull();
    expect(runnerCard.textContent).toContain('remoteDevice.statusModal.card.executingThisMac');
    expect(runnerCard.querySelector('.session-status-breathing')).not.toBeNull();
  });

  it('uses static orange dot for viewing, breathing orange dot for executing, green dot for idle, no tinted pill background, and ignores scoped SharedTask guests', async () => {
    __resetControlledBannerForTests();
    const guestPeer = sharedTaskGuestPeer('task-1', 'member-1', 'guest-dev');
    let pushControlled!: (payload: {
      controllers: { deviceId: string; name: string; activity?: 'viewing' | 'executing' }[];
    }) => void;
    mockSettingsRef.current = makeSettings([
      makeDevice('self', 'This Mac', { isSelf: true }),
      makeDevice('mac-viewer', 'Viewer Mac', { online: true }),
    ]);
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        deviceLink: {
          getState: vi.fn(async () => ({
            remoteControlEnabled: true,
            keepAwake: false,
            linkStatus: 'online' as const,
            connectionIssue: null,
            standby: false,
            controlledBy: [
              { deviceId: guestPeer, name: 'Guest', activity: 'executing' as const },
              { deviceId: 'mac-viewer', name: 'Viewer Mac', activity: 'viewing' as const },
            ],
            revokedControllers: [],
            disabledControlDeviceIds: [],
            unresponsiveDeviceIds: [],
          })),
          onControlledState: vi.fn((cb: typeof pushControlled) => {
            pushControlled = cb;
            return vi.fn();
          }),
        },
      },
    });

    render(<DeviceConnectionIndicator variant="sidebar" />);
    const pill = await screen.findByTestId('device-connection-indicator-sidebar');
    await act(async () => {
      await Promise.resolve();
    });

    const dot = pill.querySelector<HTMLElement>('span[aria-hidden]')!;
    expect(pill.textContent).toBe('1');
    expect(pill.style.backgroundColor).toBe('');
    expect(dot.style.backgroundColor).toBe('var(--status-bar-accent)');
    expect(pill.getAttribute('aria-label')).toContain('remoteDevice.indicator.tooltipViewingOne');
    expect(pill.querySelector('.session-status-breathing')).toBeNull();

    act(() => {
      pushControlled({
        controllers: [
          { deviceId: guestPeer, name: 'Guest', activity: 'executing' },
          { deviceId: 'mac-viewer', name: 'Viewer Mac', activity: 'executing' },
        ],
      });
    });
    expect(pill.textContent).toBe('1');
    expect(pill.style.backgroundColor).toBe('');
    expect(dot.style.backgroundColor).toBe('var(--status-bar-accent)');
    expect(pill.getAttribute('aria-label')).toContain('remoteDevice.indicator.tooltipExecutingOne');
    expect(pill.querySelector('.session-status-breathing')).not.toBeNull();

    act(() => {
      pushControlled({
        controllers: [{ deviceId: guestPeer, name: 'Guest', activity: 'executing' }],
      });
    });
    expect(pill.textContent).toBe('1');
    expect(dot.style.backgroundColor).toBe('var(--remote-status-ready)');
    expect(pill.querySelector('.session-status-breathing')).toBeNull();
    __resetControlledBannerForTests();
  });
});
