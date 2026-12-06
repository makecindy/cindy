// @vitest-environment jsdom
/**
 * 依据：远程连接提示与设备管理双壳复用重设计（Modal + Settings 共用 DeviceManagementCards，
 * 新设备一次性提醒卡）；设备卡片「⋯」/右键操作菜单与设置页点卡片弹出单台设备详情（用户反馈：离线设备
 * 要先选中才看得到删除，设置页详情接在整个列表下方，也不该弹出包含全部设备的管理弹窗）。
 * 覆盖缺口：卡片网格在线/离线分组、点击卡片展开详情抽屉并即时切换授权胶囊、从菜单重命名、
 * 右键菜单里删除只对离线设备可用、云电脑操作并入同一菜单且不给目录删除、设置页点卡片弹出只含
 * 这台设备的详情弹窗（不在列表下方展开、不打开全部设备的管理弹窗），以及 NewDeviceArrivalNotice 点击「查看设备」后确认基线并打开定位弹窗；
 * 「终端」入口只在这台设备的 ssh 别名可用且在线时出现，打开时只交出设备 ID 与名字（别名由 main 查）。
 * 最小失败输入：1 台在线设备 + 1 台离线设备，右键离线卡片选择删除；设置页点击任一卡片。
 * tier: unit
 */

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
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

/** 读真实的弹窗状态仓：设置页点卡片不应唤起挂在 MainLayout、列出全部设备的管理弹窗。 */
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

  afterEach(cleanup);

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

      // Clicking the card opens its detail drawer with both access direction pills and universal actions.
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
    // Focus starts on the dialog itself, not on the header 「⋯」 (whose tooltip would pop up on open).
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
    // An offline device has nothing to control remotely: the menu is rename + delete.
    fireEvent.keyDown(blocked, { key: 'Escape' });
    fireEvent.contextMenu(cardOf('mac-offline'));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'settings.devices.rename',
      'settings.devices.delete',
    ]);
    fireEvent.click(menuItem('settings.devices.delete'));
    expect(screen.getByText('settings.devices.deleteTitle')).toBeTruthy();
    // Choosing delete only asks for confirmation; nothing is removed yet.
    expect(s.remove).not.toHaveBeenCalled();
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
      // Rows for the open details only (展开 / 收起详情) come with place 'details'.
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

    // In the drawer the same shared menu replaces the cloud computer's separate header button,
    // and offers the rows that act on the open details.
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
          // While it starts, only the open details have something to offer.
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

    // Official cloud host and regular Mac live as sibling cards inside the exact same online grid.
    const macCard = document.querySelector<HTMLElement>('[data-device-id="mac-online"]');
    const cloudCard = document.querySelector<HTMLElement>('[data-device-id="cloud-online"]');
    const stoppedCloudCard = document.querySelector<HTMLElement>('[data-device-id="cloud-stopped"]');
    expect(macCard).toBeTruthy();
    expect(cloudCard).toBeTruthy();
    expect(stoppedCloudCard).toBeTruthy();
    expect(macCard!.parentElement).toBe(cloudCard!.parentElement);

    // Subtle easter egg: official cloud host cards render CindyMark (with its signature earring); Mac keeps PlatformGlyph.
    expect(cloudCard!.innerHTML).toContain(CINDY_MARK_EARRING_COLOR);
    expect(stoppedCloudCard!.innerHTML).toContain(CINDY_MARK_EARRING_COLOR);
    expect(macCard!.innerHTML).not.toContain(CINDY_MARK_EARRING_COLOR);

    // Regular computer detail drawer exposes uniform System and Specs rows alongside Settings & Update.
    fireEvent.click(macCard!);
    expect(screen.getByText('cloudComputer.details.systemLabel')).toBeTruthy();
    expect(screen.getByText('cloudComputer.details.specsLabel')).toBeTruthy();
    expect(screen.getByText(/Apple M2 Ultra/)).toBeTruthy();
    expect(screen.getByText(/128 GB/)).toBeTruthy();

    // Clicking the official cloud host shows cloud menu & billing footer inside the same drawer.
    fireEvent.click(cloudCard!);
    expect(screen.getByRole('button', { name: 'cloud-menu' })).toBeTruthy();
    expect(screen.getByTestId('cloud-footer')).toBeTruthy();

    // Clicking the stopped standalone cloud host opens its detail drawer with lifecycle banner.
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
    // Settings shows those details in a dialog; closing it returns to the grid.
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

    // Network protocol segmented switcher & (i) comparison popover live in This Device tab.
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

    // Cloud mode caches the online desktop and reflects it in both nav badges.
    expect(screen.getByTestId('device-status-nav-devices').textContent).toContain('1/1');
    expect(screen.getByTestId('device-status-nav-monitor-wall').textContent).toContain('1');
    expect(screen.getByText('Studio Mac')).toBeTruthy();

    // Switch to local mode while useDeviceLinkSettings(false) retains the cached cloud list.
    mockAuthRef.current = { mode: 'local', dataOwnerId: null };
    view.rerender(
      <MemoryRouter>
        <DeviceStatusModal />
      </MemoryRouter>,
    );

    expect(screen.getByTestId('device-status-nav-devices').textContent).toContain('0/0');
    expect(screen.getByTestId('device-status-nav-monitor-wall').textContent).toContain('0');

    // Open Monitor Wall in local mode: cached cloud desktop must not appear or allow remote desktop entry.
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

    // Scoped guest is excluded (count stays 1); viewing peer uses static orange dot without background tint or breathing.
    const dot = pill.querySelector<HTMLElement>('span[aria-hidden]')!;
    expect(pill.textContent).toBe('1');
    expect(pill.style.backgroundColor).toBe('');
    expect(dot.style.backgroundColor).toBe('var(--status-bar-accent)');
    expect(pill.getAttribute('aria-label')).toContain('remoteDevice.indicator.tooltipViewingOne');
    expect(pill.querySelector('.session-status-breathing')).toBeNull();

    // Once the same-account peer executes a task here, the orange dot breathes (still no tinted background).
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

    // When nobody is viewing or executing (only scoped guest), dot returns to calm green.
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
