// @vitest-environment jsdom

import type { PeerAppUpdateRequest, PeerAppUpdateStatus } from '@cindy/device-link';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stubs = vi.hoisted(() => ({
  auth: { mode: 'cloud', dataOwnerId: 'owner-1', isAuthenticated: true, ownerBoundaryPending: false },
  settings: null as unknown,
  links: null as unknown,
  relay: { state: { mode: 'official', pendingRequests: [] }, busy: false },
  setAgentNet: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock('react-i18next', () => {
  const t = (key: string, values?: Record<string, unknown>) =>
    values && Object.keys(values).length > 0 ? `${key}(${Object.values(values).join(',')})` : key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('@/lib/toast', () => ({ toast: stubs.toast }));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ ...stubs.auth, logout: vi.fn(), exitLocalMode: vi.fn(async () => undefined) }),
  useOptionalAuthUser: () => null,
  useOptionalDataOwnerGeneration: () => null,
}));
vi.mock('@/lib/accountLeaveNotice', () => ({
  checkAccountLeave: async () => 'none',
  countSchedulesPausedOnLeave: async () => 0,
}));
vi.mock('@/hooks/useDeviceLinkSettings', () => ({ useDeviceLinkSettings: () => stubs.settings }));
vi.mock('@/features/remote-connection-v2/usePeerLinks', () => ({ usePeerLinks: () => stubs.links }));
vi.mock('@/features/remote-connection-v2/useRecentPresence', () => {
  const events: never[] = [];
  return { useRecentPresence: () => events };
});
vi.mock('@/features/remote-connection-v2/useRemoteConnectionV2', () => ({
  useRemoteConnectionV2: () => ({ enabled: true, removed: false, changedBy: null, setEnabled: stubs.setAgentNet }),
}));
vi.mock('@/components/settings/RelayServicePanel', async () => {
  const { createContext } = await import('react');
  return {
    useSelfHostedRelayState: () => stubs.relay,
    RelayServicePanel: () => <div data-testid="relay-panel" />,
    PendingRequests: () => null,
    RelayUnreachable: createContext(false),
  };
});
vi.mock('@/features/device-link/cloudComputerEntry', () => ({
  useCloudComputerEntry: () => null,
  openCloudComputerPage: vi.fn(async () => undefined),
}));
vi.mock('@/features/cloud-settings/CloudDeviceDirectory', () => ({
  CloudDeviceDirectory: ({ children }: { children: (cloud?: undefined) => unknown }) => children(undefined),
}));
vi.mock('@/components/sidebar/MobileDownloadDialog', () => ({
  MobileDownloadDialog: ({ open }: { open: boolean }) => (open ? <div data-testid="pair-dialog" /> : null),
  resolveMobileDownloadUrl: () => null,
}));

import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { appNotRunningDevicesStore } from '@/features/device-link/appNotRunningDevicesStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { SELF_UPDATE_TARGET_ID, peerUpdateStore } from '@/features/remote-connection-v2/peerAppUpdate';
import { failQueueItem, updateQueueTargetNow } from '@/features/remote-connection-v2/updateAll/updateQueueState';
import { changeUpdateQueue, readUpdateQueue } from '@/features/remote-connection-v2/updateAll/updateQueueStore';
import type { PeerLinksState } from '@/features/remote-connection-v2/usePeerLinks';
import type { DeviceLinkSettings } from '@/hooks/useDeviceLinkSettings';
import type { SelfHostedRelayCommand } from '../../../../shared/selfHostedRelay';
import { DeviceStatusModal } from '../DeviceStatusModal';
import { __resetControlledBannerForTests } from '../ControlledBanner';
import { __resetDeviceSeenRegistryForTests } from '../deviceSeenRegistry';
import {
  __resetDeviceStatusModalStoreForTests,
  closeDeviceStatusModal,
  isDeviceStatusModalOpen,
  openDeviceStatusModal,
} from '../deviceStatusModalStore';

const LATEST = '0.1.193';
const OLD = '0.1.186';
const DESKTOP = 'device-link:remote-desktop:v1';

const device = (deviceId: string, name: string, overrides: Partial<DeviceLinkDeviceView> = {}): DeviceLinkDeviceView => ({
  deviceId,
  name,
  platform: 'darwin',
  appVersion: LATEST,
  lastSeenAt: '2026-12-25T06:00:00.000Z',
  online: true,
  busy: false,
  remoteControlEnabled: true,
  controlEnabled: true,
  isSelf: false,
  ...overrides,
});
const SELF = device('self', 'MacBook Air', { isSelf: true });
const MINI = device('mini', 'Mac mini');
const PC = device('pc', 'Home PC', { platform: 'win32', online: false });

function deviceLinkSettings(devices: DeviceLinkDeviceView[], overrides: Partial<DeviceLinkSettings> = {}): DeviceLinkSettings {
  const done = vi.fn(async () => undefined);
  return {
    stateKnown: true, enabled: true, linkStatus: 'online', connectionIssue: null, standby: false, devices,
    controlledBy: [], revokedControllers: [], disabledControlDeviceIds: [], listError: null, listDenied: false,
    refreshing: false, refresh: done, setEnabled: done, rename: vi.fn(async () => undefined),
    remove: vi.fn(async () => true), disconnect: vi.fn(async () => undefined), disconnectAll: vi.fn(async () => undefined),
    revoke: vi.fn(async () => undefined), restore: vi.fn(async () => undefined),
    setDeviceControlEnabled: vi.fn(async () => undefined), rejoining: false, rejoin: done, ...overrides,
  };
}

const LINKS: PeerLinksState = {
  links: [{
    deviceId: 'mini', encrypted: true, path: 'direct', rttMs: 12, open: true, sentAgoMs: null, receivedAgoMs: null,
  }],
  relayProtocol: 'agent-net', relayTransport: 'udp', relayRttMs: 14, takenAt: 1,
};

function Where() {
  const { pathname, search, state } = useLocation();
  return <output data-testid="where">{`${pathname}${search} ${JSON.stringify(state)}`}</output>;
}

describe('status and devices dialog', () => {
  let generation = 900;
  let sessions: unknown[];
  let runningTasks: number;
  let wol: Record<string, unknown>;
  let updates: Map<string, PeerAppUpdateStatus>;
  let controllers: { deviceId: string; name: string }[];
  const asked: string[] = [];
  const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[] = []) => {
    if (channel === 'maker:machine:status') {
      return {
        capturedAt: '2026-12-25T08:00:00.000Z', cpu: { logicalCores: 8, busyPercent: 3, loadAverage1m: 1 },
        memory: { totalBytes: 2, availableBytes: 1 }, disk: null, idleSeconds: 3_600, onBattery: false, runningTasks,
      };
    }
    const request = args[0] as { op: string; lockScreen?: boolean };
    if (request.op === 'sessions') return { sessions };
    if (request.op === 'forceStop') return { stopped: 1, locked: request.lockScreen === true };
    return { locked: true };
  });
  const deviceLink = {
    invoke,
    getWolStatus: vi.fn(async () => wol),
    wakeDevice: vi.fn(async () => ({ ok: true, alreadyOnline: false, packetsSent: 3 })),
    remotePowerDevice: vi.fn(async (_id: string, action: string) => ({ ok: true, action })),
    getState: vi.fn(async () => ({ remotePowerControlEnabled: false, controlledBy: controllers })),
    onControlledState: () => () => undefined,
    setRemotePowerControlEnabled: vi.fn(async (enabled: boolean) => ({ remotePowerControlEnabled: enabled })),
  };

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-12-25T08:00:00Z') });
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    window.localStorage.clear();
    asked.length = 0;
    sessions = [];
    runningTasks = 0;
    updates = new Map();
    wol = {
      offlineTargets: { pc: { deviceId: 'pc', canWake: true, proxyDeviceIds: ['mini'], proxyUpdateRequired: false } },
      remotePowerEnabledDeviceIds: ['mini'], remotePowerActionsByDeviceId: { mini: ['sleep', 'restart', 'shutdown'] },
      outdatedProxyDeviceIds: [], trustedProxyDeviceIds: [],
    };
    controllers = [];
    stubs.auth.mode = 'cloud';
    stubs.auth.dataOwnerId = 'owner-1';
    stubs.links = LINKS;
    setDataOwnerGeneration('owner-1', (generation += 1));
    vi.stubGlobal('electronAPI', {
      platform: 'darwin',
      appVersion: LATEST,
      clientEndpoints: { websiteUrl: 'https://cindy.example.test' },
      deviceLink,
      selfHostedRelay: {
        command: async (command: SelfHostedRelayCommand) => {
          if (command.type !== 'peer-app-update' && command.type !== 'self-app-update') return { state: null };
          const id = command.type === 'self-app-update' ? SELF_UPDATE_TARGET_ID : command.deviceId;
          const request: PeerAppUpdateRequest = command.request;
          asked.push(`${id} ${request.action}`);
          return {
            peerUpdate: {
              ok: true,
              result: updates.get(id) ?? { version: 1, state: 'up-to-date', currentVersion: LATEST },
            },
          };
        },
      },
      getAutoUpdateSettings: async () => ({ autoRelaunchOnIdle: true, autoUpdateWindow: null }),
      openRemoteDesktop: vi.fn(async () => undefined),
    });
  });

  afterEach(() => {
    cleanup();
    __resetDeviceStatusModalStoreForTests();
    __resetControlledBannerForTests();
    __resetDeviceSeenRegistryForTests();
    changeUpdateQueue(() => null);
    peerUpdateStore.resetForTest();
    unresponsiveDevicesStore.clearAll();
    appNotRunningDevicesStore.clearAll();
    setDataOwnerGeneration(null, (generation += 1));
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const releaseNotes = vi.fn();
  const tree = () => (
    <MemoryRouter initialEntries={['/cc-agent/new?draft=1']}>
      <ConfirmDialogProvider>
        <DeviceStatusModal onOpenReleaseNotes={releaseNotes} />
        <Where />
      </ConfirmDialogProvider>
    </MemoryRouter>
  );
  const open = async (settings: DeviceLinkSettings, options?: Parameters<typeof openDeviceStatusModal>[0]) => {
    stubs.settings = settings;
    openDeviceStatusModal(options);
    const view = render(tree());
    await settle();
    return {
      show: async (next: DeviceLinkSettings) => {
        stubs.settings = next;
        view.rerender(tree());
        await settle();
      },
    };
  };
  const page = (tab: string) => within(screen.getByTestId(`device-status-page-${tab}`));
  const row = (id: string) => document.querySelector<HTMLElement>(`[data-status-row="${id}"]`)!;
  const groupOf = (id: string) => row(id).closest('[data-status-group]')?.getAttribute('data-status-group');
  const click = async (element: HTMLElement) => {
    fireEvent.click(element);
    await settle();
  };
  const pickFrom = async (menu: HTMLElement, item: string) => {
    fireEvent.keyDown(menu, { key: 'Enter' });
    await settle();
    await click(screen.getByRole('menuitem', { name: item }));
  };
  const answer = async (name: string) => {
    await click(within(screen.getByRole('alertdialog')).getByRole('button', { name }));
  };

  it('starts on the computer that needs attention, otherwise on this one', async () => {
    unresponsiveDevicesStore.replaceAll(['mini']);
    await open(deviceLinkSettings([SELF, MINI, PC]));
    expect(page('devices').getByRole('heading', { name: 'Mac mini' })).toBeTruthy();
    expect([groupOf('mini'), groupOf('pc')]).toEqual(['attention', 'offline']);

    cleanup();
    __resetDeviceStatusModalStoreForTests();
    unresponsiveDevicesStore.clearAll();
    await open(deviceLinkSettings([SELF, MINI, PC]));
    expect(page('this-device').getByRole('heading', { name: 'MacBook Air' })).toBeTruthy();
    expect(row('this-device').getAttribute('aria-current')).toBe('true');
  });

  it('hides running tasks while the app is not running there and brings them back without asking again', async () => {
    runningTasks = 2;
    await open(deviceLinkSettings([SELF, device('mini', 'Mac mini', { busy: true })]), { focusDeviceId: 'mini' });
    const work = () => page('devices').queryAllByText(/statusDevices\.device\.tasksRunning|settings\.devices\.status\.busy/);
    expect([groupOf('mini'), work().length]).toEqual(['active', 1]);
    const requests = invoke.mock.calls.length;
    act(() => appNotRunningDevicesStore.apply('mini', true));
    expect([groupOf('mini'), work().length]).toEqual(['online', 0]);
    expect(within(row('mini')).getByText('settings.devices.status.appNotRunning')).toBeTruthy();
    act(() => appNotRunningDevicesStore.clearAll());
    expect([groupOf('mini'), work().length]).toEqual(['active', 1]);
    expect(invoke).toHaveBeenCalledTimes(requests);
  });

  it('opens the device it was asked for and leaves it when the device is gone', async () => {
    const { show } = await open(deviceLinkSettings([SELF, MINI, PC]), { focusDeviceId: 'pc' });
    expect(page('devices').getByRole('heading', { name: 'Home PC' })).toBeTruthy();
    await show(deviceLinkSettings([SELF, MINI]));
    expect(page('this-device').getByRole('heading', { name: 'MacBook Air' })).toBeTruthy();
  });

  it('starts without a focus ring after a click and leaves the ring to the browser after a key press', async () => {
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    const start = async (input: () => void) => {
      render(<Tooltip.Provider><span /></Tooltip.Provider>);
      input();
      await open(deviceLinkSettings([SELF, MINI, PC]));
      const options = focus.mock.calls[focus.mock.contexts.indexOf(screen.getByRole('dialog'))];
      cleanup();
      __resetDeviceStatusModalStoreForTests();
      focus.mockClear();
      return options;
    };
    expect(await start(() => fireEvent.pointerDown(document.body))).toEqual([{ focusVisible: false }]);
    expect(await start(() => fireEvent.keyDown(document.body, { key: 'Enter' }))).toEqual([undefined]);
  });

  it.each([
    ['is closed and opened again', async () => {
      await act(async () => closeDeviceStatusModal());
      await act(async () => openDeviceStatusModal());
    }],
    ['belongs to another account', async () => {
      stubs.auth.dataOwnerId = 'owner-2';
    }],
  ])('calls a computer new only until the dialog %s', async (_name, change) => {
    controllers = [{ deviceId: 'mini', name: 'Mac mini' }];
    window.localStorage.setItem(
      'cindy.remoteDevices.seen.v1:owner-1',
      JSON.stringify({ initialized: true, seenIds: [] }),
    );
    const settings = deviceLinkSettings([SELF, MINI]);
    const newBadge = () => within(row('mini')).queryByText('remoteDevice.statusModal.card.newBadge');
    const { show } = await open(settings);
    expect(newBadge()).toBeTruthy();
    await change();
    await show(settings);
    expect(newBadge()).toBeNull();
  });

  it('does not call anything off or connected while the state of this computer is unread', async () => {
    const unread = deviceLinkSettings([SELF, MINI], { stateKnown: false, enabled: false, linkStatus: 'stopped' });
    const { show } = await open(unread, { tab: 'this-device' });
    const allow = () => page('this-device').queryByRole('switch', { name: 'statusDevices.self.control.allow' });
    expect(allow()).toBeNull();
    expect(page('this-device').getByText('statusDevices.self.issue.connecting.state')).toBeTruthy();
    expect(within(row('this-device')).getByText('statusDevices.self.issue.connecting.line()')).toBeTruthy();
    await click(row('network'));
    expect(page('network').getByText('statusDevices.self.issue.connecting.line()')).toBeTruthy();
    await click(row('mini'));
    expect(page('devices').queryByText('statusDevices.device.access.selfOff')).toBeNull();
    expect(page('devices').queryByRole('switch', { name: 'statusDevices.device.access.in' })).toBeNull();
    expect(page('devices').queryByRole('switch', { name: 'statusDevices.device.access.wake' })).toBeNull();

    await click(row('this-device'));
    await show(deviceLinkSettings([SELF, MINI]));
    expect(allow()?.getAttribute('aria-checked')).toBe('true');
    expect(page('this-device').getByText('statusDevices.self.connected')).toBeTruthy();
  });

  it('walks through the list with the arrow keys and opens a page only when it is chosen', async () => {
    await open(deviceLinkSettings([SELF, MINI, PC]));
    row('this-device').focus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(row('mini'));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(row('pc'));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(row('mini'));
    expect(screen.queryByTestId('device-status-page-devices')).toBeNull();
    await click(row('mini'));
    expect(page('devices').getByRole('heading', { name: 'Mac mini' })).toBeTruthy();
  });

  it('changes who may control whom', async () => {
    const settings = deviceLinkSettings([SELF, MINI]);
    const { show } = await open(settings, { focusDeviceId: 'mini' });
    await click(page('devices').getByRole('switch', { name: 'statusDevices.device.access.out' }));
    expect(settings.setDeviceControlEnabled).toHaveBeenCalledExactlyOnceWith('mini', false);
    await click(page('devices').getByRole('switch', { name: 'statusDevices.device.access.in' }));
    expect(settings.revoke).toHaveBeenCalledExactlyOnceWith('mini');

    const refused = deviceLinkSettings([SELF, MINI], { revokedControllers: ['mini'] });
    await show(refused);
    await click(page('devices').getByRole('switch', { name: 'statusDevices.device.access.in' }));
    expect(refused.restore).toHaveBeenCalledExactlyOnceWith('mini');
  });

  it('ends someone else’s session there and can lock the screen with it', async () => {
    sessions = [{ peerDeviceId: 'pc', displayIds: ['1'], controlling: true, kind: 'desktop' }];
    await open(deviceLinkSettings([SELF, MINI, PC]), { focusDeviceId: 'mini' });
    expect(groupOf('mini')).toBe('active');
    await click(page('devices').getByRole('button', { name: 'settings.devices.control.disconnectOne' }));
    fireEvent.click(screen.getByLabelText('settings.devices.control.lockAfterDisconnectOption(Mac mini,Home PC)'));
    await answer('settings.devices.control.disconnectAndLockConfirmAction(Mac mini,Home PC)');
    expect(invoke).toHaveBeenCalledWith('mini', DESKTOP, [{ op: 'forceStop', peerDeviceId: 'pc', lockScreen: true }]);
    expect(stubs.toast.success).toHaveBeenCalledWith('settings.devices.control.disconnectedAndLocked(Mac mini)');
  });

  it('asks before shutting a computer down', async () => {
    await open(deviceLinkSettings([SELF, MINI]), { focusDeviceId: 'mini' });
    const power = () => page('devices').getByRole('button', { name: 'settings.devices.actions.powerAria(Mac mini)' });
    await pickFrom(power(), 'settings.devices.wol.shutdownButton');
    expect(deviceLink.remotePowerDevice).not.toHaveBeenCalled();
    await answer('settings.devices.wol.shutdownConfirmAction(Mac mini)');
    expect(deviceLink.remotePowerDevice).toHaveBeenCalledExactlyOnceWith('mini', 'shutdown');
  });

  it.each([
    ['is switched off there', { remotePowerDisabledDeviceIds: ['mini'] }, 'settings.devices.wol.powerOffMenuHint'],
    ['needs a newer version there', { outdatedProxyDeviceIds: ['mini'] }, 'settings.devices.wol.powerUpdateMenuHint'],
  ])('explains in the power menu when remote power %s', async (_name, state, hint) => {
    wol = { ...wol, remotePowerEnabledDeviceIds: [], remotePowerActionsByDeviceId: {}, ...state };
    await open(deviceLinkSettings([SELF, MINI]), { focusDeviceId: 'mini' });
    fireEvent.keyDown(
      page('devices').getByRole('button', { name: 'settings.devices.actions.powerAria(Mac mini)' }),
      { key: 'Enter' },
    );
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['settings.devices.control.lockButton']);
    expect(screen.getByText(hint)).toBeTruthy();
  });

  it('wakes a computer from the list and says when it does not come back', async () => {
    await open(deviceLinkSettings([SELF, MINI, PC]));
    await click(screen.getByRole('button', { name: 'statusDevices.device.action.wake Home PC' }));
    expect(deviceLink.wakeDevice).toHaveBeenCalledExactlyOnceWith('pc');
    expect(within(row('pc')).getByText('settings.devices.wol.waitingOnline')).toBeTruthy();
    await settle(60_000);
    expect(within(row('pc')).getByText('statusDevices.device.hint.wakeFailed')).toBeTruthy();
    await click(row('pc'));
    await click(page('devices').getByRole('button', { name: 'statusDevices.action.tryAgain' }));
    expect(deviceLink.wakeDevice).toHaveBeenCalledTimes(2);
  });

  it('removes an offline device after asking and returns to this computer', async () => {
    const settings = deviceLinkSettings([SELF, MINI, PC]);
    await open(settings, { focusDeviceId: 'pc' });
    await pickFrom(
      page('devices').getByRole('button', { name: 'settings.devices.actions.menuAria(Home PC)' }),
      'settings.devices.delete',
    );
    expect(settings.remove).not.toHaveBeenCalled();
    await answer('settings.devices.delete');
    expect(settings.remove).toHaveBeenCalledExactlyOnceWith('pc');
    expect(row('this-device').getAttribute('aria-current')).toBe('true');
  });

  it('opens the settings of a device and remembers the way back', async () => {
    await open(deviceLinkSettings([SELF, MINI]), { focusDeviceId: 'mini' });
    await click(page('devices').getByRole('button', { name: 'settings.devices.actions.settings' }));
    expect(screen.getByTestId('where').textContent).toMatch(/mini.*"returnTo":"\/cc-agent\/new\?draft=1"/);
    expect(isDeviceStatusModalOpen()).toBe(false);
  });

  it('updates one computer after saying what the restart interrupts', async () => {
    updates.set('mini', {
      version: 1, state: 'available', currentVersion: OLD, targetVersion: LATEST, busy: true, activeTaskCount: 2,
    });
    await open(deviceLinkSettings([SELF, { ...MINI, appVersion: OLD }]), { focusDeviceId: 'mini' });
    await click(page('devices').getByRole('button', { name: `statusDevices.version.updateTo(${LATEST})` }));
    expect(readUpdateQueue()).toBeNull();
    await answer('statusDevices.update.action.now');
    expect(readUpdateQueue()).toMatchObject({ on: false, items: [{ id: 'mini', now: Date.now(), to: LATEST }] });
  });

  it('checks a computer again and asks first when its failed update is tried once more', async () => {
    updates.set('mini', { version: 1, state: 'available', currentVersion: OLD, targetVersion: LATEST, busy: true, activeTaskCount: 2 });
    changeUpdateQueue(() => failQueueItem(
      updateQueueTargetNow(null, { id: 'mini', from: OLD, to: LATEST }, {}, Date.now()), 'mini', 'download', Date.now(),
    ));
    await open(deviceLinkSettings([SELF, { ...MINI, appVersion: OLD }]), { tab: 'updates' });
    const checks = asked.filter((entry) => entry === 'mini status').length;
    await click(page('updates').getByRole('button', { name: 'commonUi.retry' }));
    expect(asked.filter((entry) => entry === 'mini status')).toHaveLength(checks + 1);
    expect(screen.getByRole('alertdialog').textContent).toContain('settings.devices.updateDialog.activityTasksOnly(2)');
    expect(readUpdateQueue()?.items[0]).toMatchObject({ step: 'failed' });
    await answer('statusDevices.update.action.now');
    expect(readUpdateQueue()).toMatchObject({ on: false, items: [{ id: 'mini', step: 'queued', now: Date.now() }] });
  });

  it('follows a failed update that turns out to be running there after all', async () => {
    updates.set('mini', { version: 1, state: 'relaunching', currentVersion: OLD, targetVersion: LATEST });
    changeUpdateQueue(() => failQueueItem(
      updateQueueTargetNow(null, { id: 'mini', from: OLD, to: LATEST }, {}, Date.now()), 'mini', 'download', Date.now(),
    ));
    await open(deviceLinkSettings([SELF, { ...MINI, appVersion: OLD }]), { focusDeviceId: 'mini' });
    await click(page('devices').getByRole('button', { name: 'commonUi.retry' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(readUpdateQueue()?.items).toEqual([{ id: 'mini', from: OLD, to: LATEST, step: 'queued', since: Date.now() }]);
  });

  it('updates every computer from the list and can be stopped from the page', async () => {
    updates.set('mini', { version: 1, state: 'available', currentVersion: OLD, targetVersion: LATEST });
    updates.set('mbp', { version: 1, state: 'available', currentVersion: OLD, targetVersion: LATEST });
    await open(deviceLinkSettings([
      SELF, { ...MINI, appVersion: OLD }, device('mbp', 'MacBook Pro', { appVersion: OLD }),
    ]));
    await click(screen.getByRole('button', { name: 'statusDevices.update.action.all' }));
    expect(readUpdateQueue()).toMatchObject({ on: true, items: [{ id: 'mini' }, { id: 'mbp' }] });
    expect(screen.getByRole('progressbar').getAttribute('aria-valuemax')).toBe('2');
    await click(row('updates'));
    await click(page('updates').getByRole('button', { name: 'statusDevices.update.action.stop' }));
    expect(readUpdateQueue()).toBeNull();
    expect(asked.filter((entry) => entry.endsWith('install'))).toEqual([]);
  });

  it('says who scheduled the update of this computer and takes it back', async () => {
    updates.set(SELF_UPDATE_TARGET_ID, {
      version: 1, state: 'available', currentVersion: OLD, targetVersion: LATEST,
      idleInstall: { targetVersion: LATEST, waitingFor: 'person', requestedBy: 'Mac mini' },
    });
    await open(deviceLinkSettings([{ ...SELF, appVersion: OLD }, MINI]));
    expect(page('this-device').getByText(`statusDevices.version.scheduledBy(Mac mini,${LATEST})`)).toBeTruthy();
    await click(page('this-device').getByRole('button', { name: 'statusDevices.update.action.cancel' }));
    expect(asked.filter((entry) => !entry.endsWith('status'))).toEqual([`${SELF_UPDATE_TARGET_ID} cancel-idle-install`]);
  });

  it('switches the connection protocol and explains it', async () => {
    await open(deviceLinkSettings([SELF, MINI]), { tab: 'network' });
    const choice = (name: string) => page('network').getByRole('radio', { name: `settings.remoteControl.v2.protocol.${name}` });
    expect(choice('agentNet').getAttribute('aria-checked')).toBe('true');
    await click(choice('deviceLink'));
    expect(stubs.setAgentNet).toHaveBeenCalledExactlyOnceWith(false);
    await click(page('network').getByRole('button', { name: 'settings.remoteControl.v2.protocolInfo.title' }));
    expect(screen.getByText('settings.remoteControl.v2.protocolInfo.agentNet')).toBeTruthy();
    expect(page('network').getByTestId('relay-panel')).toBeTruthy();
  });

  it('reports connection results without showing raw error messages', async () => {
    await open(deviceLinkSettings([SELF]));
    const report = (type: string, detail: unknown) => act(() => {
      window.dispatchEvent(new CustomEvent(type, { detail }));
    });
    report('agent-net-preference-error', { code: 'PORT_IN_USE', port: 17443 });
    report('agent-net-preference-error', { code: 'PORT_IN_USE', message: 'raw bind error' });
    report('agent-net-preference-error', { code: 'unexpected relay error' });
    report('agent-net-rejoin-result', { result: 'failed' });
    report('agent-net-rejoin-result', { result: 'rejoined' });
    expect(stubs.toast.error.mock.calls).toEqual([
      ['settings.remoteControl.relay.errors.PORT_IN_USE(17443)'],
      ['settings.remoteControl.relay.errors.START_FAILED'],
      ['settings.remoteControl.relay.errors.FAILED'],
      ['settings.devices.rejoin.failed'],
    ]);
    expect(stubs.toast.success.mock.calls).toEqual([['settings.devices.rejoin.done']]);
  });

  it('describes Windows standby on this device before enabling desktop access', async () => {
    const state = vi.fn().mockResolvedValueOnce({ enabled: false })
      .mockResolvedValue({ enabled: true, backgroundService: true, windowsSupport: 'missing' });
    const enable = vi.fn(async () => undefined);
    Object.assign(window.electronAPI, { platform: 'win32', remoteDesktop: { state, enable } });
    await open(deviceLinkSettings([{ ...SELF, platform: 'win32' }, MINI]), { tab: 'this-device' });
    const self = page('this-device');
    const toggle = self.getByRole('switch', { name: 'remoteDesktop.title' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(self.getByText('remoteDesktop.windowsStandbyHint')).toBeTruthy();
    expect(enable).not.toHaveBeenCalled();
    await click(toggle);
    expect(enable).toHaveBeenCalledExactlyOnceWith(true);
    expect(self.queryByText('remoteDesktop.windowsStandbyHint')).toBeNull();
    expect(self.getByText('remoteDesktop.backgroundService')).toBeTruthy();
  });

  it.each([
    ['ready', true, 'remoteDesktop.windowsPersistentReady'],
    ['ready', false, 'statusDevices.self.lock.ready'],
    ['ready', undefined, 'statusDevices.self.lock.ready'],
    ['mismatch', true, 'remoteDesktop.windowsmismatch'],
    ['stopped', true, 'statusDevices.self.lock.stopped'],
  ] as const)('describes lock screen control for %s with persistent approval %s', async (windowsSupport, windowsPersistentApproval, hint) => {
    const state = vi.fn().mockResolvedValue({ enabled: true, windowsSupport, windowsPersistentApproval });
    Object.assign(window.electronAPI, { platform: 'win32', remoteDesktop: { state } });
    await open(deviceLinkSettings([{ ...SELF, platform: 'win32' }, MINI]), { tab: 'this-device' });
    const self = page('this-device');
    expect(self.getByText(hint)).toBeTruthy();
    if (windowsPersistentApproval) expect(self.queryByText('statusDevices.self.lock.ready')).toBeNull();
  });

  it('lets others switch this computer off only when that is allowed here', async () => {
    const { show } = await open(deviceLinkSettings([SELF, MINI]), { tab: 'this-device' });
    await click(page('this-device').getByRole('switch', { name: 'statusDevices.self.power' }));
    expect(deviceLink.setRemotePowerControlEnabled).toHaveBeenCalledExactlyOnceWith(true);
    await show(deviceLinkSettings([SELF, MINI], { enabled: false }));
    expect(page('this-device').queryByRole('switch', { name: 'statusDevices.self.power' })).toBeNull();
  });

  it('ends a rename with Escape before it closes the dialog', async () => {
    const settings = deviceLinkSettings([SELF, MINI]);
    await open(settings, { focusDeviceId: 'mini' });
    await pickFrom(
      page('devices').getByRole('button', { name: 'settings.devices.actions.menuAria(Mac mini)' }),
      'settings.devices.rename',
    );
    const name = () => page('devices').getByRole('textbox', { name: 'statusDevices.nameLabel' });
    fireEvent.change(name(), { target: { value: 'Studio' } });
    fireEvent.keyDown(name(), { key: 'Escape' });
    expect(page('devices').queryByRole('textbox')).toBeNull();
    expect(isDeviceStatusModalOpen()).toBe(true);
    expect(settings.rename).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(isDeviceStatusModalOpen()).toBe(false);
  });

  it('offers signing in instead of a device list and asks no other computer', async () => {
    stubs.auth.mode = 'local';
    await open(deviceLinkSettings([SELF, MINI]));
    expect(row('mini')).toBeNull();
    expect(row('network')).toBeNull();
    await click(page('this-device').getByRole('button', { name: 'statusDevices.list.signIn' }));
    expect(screen.getByTestId('where').textContent).toMatch(/^\/login/);
    expect(isDeviceStatusModalOpen()).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
    expect(asked.filter((entry) => !entry.startsWith(SELF_UPDATE_TARGET_ID))).toEqual([]);
  });

  it('opens pairing from the plus menu', async () => {
    await open(deviceLinkSettings([SELF, MINI]));
    fireEvent.keyDown(document.querySelector('[data-status-add]')!, { key: 'Enter' });
    await settle();
    await click(screen.getByRole('menuitem', { name: (name) => name.startsWith('statusDevices.add.device') }));
    expect(screen.getByTestId('pair-dialog')).toBeTruthy();
  });
});
