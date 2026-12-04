// @vitest-environment jsdom
/**
 * 依据：远程连接提示与设备管理双壳复用重设计（Modal + Settings 共用 DeviceManagementCards，
 * 新设备一次性提醒卡）。
 * 覆盖缺口：卡片网格在线/离线分组、点击卡片展开详情抽屉并即时切换授权胶囊、内联重命名，
 * 以及 NewDeviceArrivalNotice 点击「查看设备」后确认基线并打开定位弹窗。
 * 最小失败输入：1 台在线设备 + 1 台离线设备，点击卡片撤销入站访问权限。
 * tier: unit
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
}));

const mockSettingsRef = { current: null as DeviceLinkSettings | null };

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ mode: 'cloud', dataOwnerId: 'owner-1' }),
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
import type { MyDevicesCloudSlot } from '@/components/settings/MyDevicesPanel';
import type { DeviceLinkSettings } from '@/hooks/useDeviceLinkSettings';
import type { PeerLinksState } from '@/features/remote-connection-v2/usePeerLinks';
import { __resetControlledBannerForTests } from '../ControlledBanner';
import { DeviceConnectionIndicator } from '../DeviceConnectionIndicator';
import { DeviceManagementCards } from '../DeviceManagementCards';
import { DeviceStatusModal } from '../DeviceStatusModal';
import {
  __resetDeviceStatusModalStoreForTests,
  openDeviceStatusModal,
} from '../deviceStatusModalStore';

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
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        openRemoteDesktop: vi.fn(async () => undefined),
        deviceLink: {
          setPeerPathPreference: vi.fn(async () => undefined),
        },
      },
    });
  });

  afterEach(cleanup);

  it.each(['modal', 'settings'] as const)(
    'groups online/offline devices, opens detail drawer, and wires access pills in %s presentation',
    (presentation) => {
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
            presentation={presentation}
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

  it('lets Enter activate the rename control without opening the device drawer', async () => {
    const user = userEvent.setup();
    const s = makeSettings([makeDevice('mac-online', 'Studio Mac')]);
    render(
      <MemoryRouter>
        <DeviceManagementCards s={s} peerLinks={PEER_LINKS} relayName="Official" presentation="modal" />
      </MemoryRouter>,
    );
    screen.getByRole('button', { name: 'settings.devices.rename' }).focus();
    await user.keyboard('{Enter}');
    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('Studio Mac');
    expect(screen.queryByRole('button', { name: 'settings.devices.actions.settingsAria' })).toBeNull();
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

    rerender(cards({ ...s, devices: [cloudDevice], listError: null }));
    expect(screen.getByRole('button', { name: /Connected Cloud/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Stopped Cloud/ })).toBeNull();
  });
});

describe('DeviceStatusModal self-device settings navigation', () => {
  beforeEach(() => {
    __resetDeviceStatusModalStoreForTests();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        openRemoteDesktop: vi.fn(async () => undefined),
        deviceLink: {
          setPeerPathPreference: vi.fn(async () => undefined),
        },
      },
    });
  });

  afterEach(() => {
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
