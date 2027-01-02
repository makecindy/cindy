// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  getRemoteDesktopProbeHub,
  remoteDesktopAvailabilityError,
  RETRYABLE_PROBE_REASONS,
  type RemoteDesktopProbeApi,
} from '../remoteDesktopProbeCache';
import i18n from '@/i18n';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { toast } from '@/lib/toast';
import { ContentHeader } from '@/components/layout/ContentHeader';
import { TaskRemoteDesktopButton } from '../TaskRemoteDesktopButton';

it('allows retry after a secure transport refusal and keeps the old-version hint for unsupported channels', () => {
  const reason = remoteDesktopAvailabilityError(
    new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Encrypted transport required'),
  );
  expect(reason).toBe('remoteDesktop.encryptionRequired');
  expect(RETRYABLE_PROBE_REASONS.has(reason)).toBe(true);
  expect(remoteDesktopAvailabilityError(new Error('[CHANNEL_NOT_ALLOWED] unsupported'))).toBe('remoteDesktop.upgrade');
});

const fixture = vi.hoisted(() => ({
  devices: [] as DeviceLinkDeviceView[] | null,
  requestState: { status: 'ready', error: null } as {
    status: 'loading' | 'ready' | 'error';
    error: string | null;
  },
}));
vi.mock('@/features/feature-context', () => ({
  useFeatureContentHeader: () => 'Task title',
}));
vi.mock('@/hooks/useMacFullscreen', () => ({
  useMacFullscreen: () => ({ isMac: true, isFullscreen: false }),
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => fixture.devices,
  useDeviceLinkDeviceListRequestState: () => fixture.requestState,
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), info: vi.fn() } }));

const capabilities = {
  version: 1,
  enabled: true,
  canControl: true,
  platform: 'win32',
  displays: [{ id: 'screen', width: 1920, height: 1080 }],
};
const invoke = vi.fn();
const open = vi.fn();
const device = (): DeviceLinkDeviceView => ({
  deviceId: 'remote',
  name: 'Remote computer',
  platform: 'win32',
  appVersion: '1',
  lastSeenAt: null,
  online: true,
  busy: true,
  remoteControlEnabled: true,
  controlEnabled: true,
  isSelf: false,
});

beforeEach(async () => {
  vi.clearAllMocks();
  revokedDevicesStore.clearAll();
  unresponsiveDevicesStore.clearAll();
  fixture.devices = [device()];
  fixture.requestState = { status: 'ready', error: null };
  invoke.mockReset().mockResolvedValue(capabilities);
  open.mockReset().mockResolvedValue(undefined);
  Object.assign(window, { electronAPI: { deviceLink: { invoke }, openRemoteDesktop: open } });
  await i18n.changeLanguage('en');
});
afterEach(() => {
  cleanup();
  revokedDevicesStore.clearAll();
  unresponsiveDevicesStore.clearAll();
  vi.restoreAllMocks();
});

function unavailable() {
  const button = screen.getByRole('button', { name: /^Remote desktop unavailable:/ });
  expect(button.className).toContain('opacity-50');
  expect(button.querySelector('.lucide-monitor-off')).not.toBeNull();
  const opens = open.mock.calls.length;
  fireEvent.click(button);
  expect(open).toHaveBeenCalledTimes(opens);
  expect(toast.info).toHaveBeenCalledWith(button.getAttribute('aria-label'), { duration: 8000 });
  return button;
}

it.each(['win32', 'darwin'])('only prepares a reachable Windows viewer on intent from %s', async (platform) => {
  const prepare = vi.fn(async () => {});
  Object.assign(window.electronAPI, { platform, prepareRemoteDesktop: prepare });
  render(<TaskRemoteDesktopButton deviceId="remote" />);
  const button = screen.getByRole('button', { name: 'Checking remote desktop…' });
  fireEvent.mouseEnter(button);
  expect(prepare).not.toHaveBeenCalled();
  await act(async () => {});
  expect(prepare).not.toHaveBeenCalled();
  fireEvent.mouseEnter(button);
  expect(prepare).toHaveBeenCalledTimes(platform === 'win32' ? 1 : 0);
  expect(open).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledOnce();
});

it('checks the computer, then opens its remote desktop', async () => {
  render(<TaskRemoteDesktopButton deviceId="remote" />);
  const action = screen.getByRole('button', { name: 'Checking remote desktop…' });
  expect(action.getAttribute('aria-disabled')).toBe('true');
  await act(async () => {});
  expect(invoke).toHaveBeenCalledExactlyOnceWith('remote', REMOTE_DESKTOP_CHANNEL, [
    { op: 'capabilities' },
  ]);
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBe(action);
  expect(action.className).not.toContain('opacity-50');
  fireEvent.click(action);
  expect(open).toHaveBeenCalledExactlyOnceWith({ deviceId: 'remote', name: 'Remote computer' });
  await act(async () => {});
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBe(action);
});

it.each([
  [{ online: false }, 'This computer is offline.'],
  [
    { remoteControlEnabled: false },
    i18n.getResource('en', 'common', 'remoteDesktop.remoteDisabled'),
  ],
  [
    { controlEnabled: false },
    i18n.getResource('en', 'common', 'remoteDesktop.shortcut.controlDisabled'),
  ],
] satisfies [Partial<DeviceLinkDeviceView>, string][])(
  'greys out with the reason, without probing, when the computer cannot be remoted now: %j',
  async (patch, reason) => {
    fixture.devices = [{ ...device(), ...patch }];
    render(<TaskRemoteDesktopButton deviceId="remote" />);
    await act(async () => {});
    expect(unavailable().getAttribute('aria-label')).toContain(reason);
    expect(invoke).not.toHaveBeenCalled();
  },
);

it.each([[{ platform: 'ios' }], [{ isSelf: true }]] satisfies [Partial<DeviceLinkDeviceView>][])(
  'stays hidden for a device that is never a remote desktop target: %j',
  async (patch) => {
    fixture.devices = [{ ...device(), ...patch }];
    render(<TaskRemoteDesktopButton deviceId="remote" />);
    await act(async () => {});
    expect(screen.queryByRole('button')).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  },
);

it.each([
  [{ ...capabilities, enabled: false }, 'remoteDesktop.disabled'],
  [
    { ...capabilities, permissions: { screenRecording: 'missing', accessibility: 'granted' } },
    'remoteDesktop.shortcut.screenRecordingRequired',
  ],
])('explains why the computer refuses remote desktop: %j', async (value, reasonKey) => {
  invoke.mockResolvedValue(value);
  render(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(unavailable().getAttribute('aria-label')).toContain(i18n.t(reasonKey));
});

it('rechecks an interrupted check when the user looks at it again', async () => {
  invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] no invoke-result within 12000ms'));
  render(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  const action = screen.getByRole('button', { name: /^Remote desktop unavailable:/ });
  expect(invoke).toHaveBeenCalledOnce();
  fireEvent.mouseEnter(action);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBe(action);
  fireEvent.mouseEnter(action);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('does not recheck a definitive refusal on hover', async () => {
  invoke.mockResolvedValue({ ...capabilities, enabled: false });
  render(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  fireEvent.mouseEnter(screen.getByRole('button'));
  await act(async () => {});
  expect(invoke).toHaveBeenCalledOnce();
});

it('hides the task shortcut while the computer says it has no remote desktop and restores it after an upgrade', async () => {
  invoke.mockRejectedValue(
    new Error("Error invoking remote method 'device-link:invoke': Error: [NOT_SUPPORTED] requestRemoteDesktop is not available on this Host"),
  );
  const view = render(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(screen.queryByRole('button')).toBeNull();
  invoke.mockResolvedValue(capabilities);
  fixture.devices = [{ ...device(), appVersion: '2' }];
  view.rerender(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('coalesces repeated clicks and explains a failed open in StrictMode', async () => {
  let reject!: (error: Error) => void;
  open.mockReturnValue(
    new Promise((_resolve, fail) => {
      reject = fail;
    }),
  );
  render(
    <StrictMode>
      <TaskRemoteDesktopButton deviceId="remote" />
    </StrictMode>,
  );
  await act(async () => {});
  const action = screen.getByRole('button', { name: 'Open remote desktop' });
  fireEvent.click(action);
  expect(screen.getByRole('button', { name: 'Opening remote desktop…' })).toBe(action);
  fireEvent.click(action);
  expect(open).toHaveBeenCalledOnce();
  await act(async () => reject(new Error('ACCESS_REVOKED')));
  expect(toast.error).toHaveBeenCalledWith(i18n.t('remoteDesktop.connectionError'));
  expect(unavailable()).toBe(action);
  expect(action.getAttribute('aria-label')).toContain(i18n.t('remoteDesktop.accessRevoked'));
  fireEvent.mouseEnter(action);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledOnce();
});

it('rechecks after the connection drops while opening', async () => {
  open.mockRejectedValueOnce(new Error('PEER_OFFLINE'));
  render(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'Open remote desktop' }));
  await act(async () => {});
  const action = screen.getByRole('button', { name: /^Remote desktop unavailable:/ });
  expect(action.getAttribute('aria-label')).toContain(i18n.t('remoteDesktop.shortcut.offline'));
  fireEvent.mouseEnter(action);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: 'Open remote desktop' }));
  await act(async () => {});
  expect(open).toHaveBeenCalledTimes(2);
});

it('keeps the remote desktop action clickable in the mac titlebar trailing slot', async () => {
  render(
    <ContentHeader
      sidebarVisible
      showCollapsedActions={false}
      isSidebarRail={false}
      rightSidebarAvailable
      hidden={false}
      trailing={<TaskRemoteDesktopButton deviceId="remote" />}
    />,
  );
  await act(async () => {});
  const header = screen.getByRole('banner');
  const action = screen.getByRole('button', { name: 'Open remote desktop' });
  expect(header.textContent).toContain('Task title');
  expect(header.contains(action)).toBe(true);
  expect((action.style as CSSStyleDeclaration & { WebkitAppRegion?: string }).WebkitAppRegion).toBe(
    'no-drag',
  );
  fireEvent.click(action);
  expect(open).toHaveBeenCalledExactlyOnceWith({ deviceId: 'remote', name: 'Remote computer' });
  await act(async () => {});
});

it('preserves confirmed availability across routine directory expiry renewals without re-probing', async () => {
  invoke.mockResolvedValue({ ...capabilities, enabled: false });
  const view = render(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledOnce();
  expect(unavailable().getAttribute('aria-label')).toContain(i18n.t('remoteDesktop.disabled'));

  fixture.devices = null;
  fixture.requestState = { status: 'loading', error: null };
  view.rerender(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(unavailable().getAttribute('aria-label')).toContain(i18n.t('remoteDesktop.disabled'));

  fixture.devices = [device()];
  fixture.requestState = { status: 'ready', error: null };
  view.rerender(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledOnce();

  invoke.mockResolvedValueOnce(capabilities);
  fixture.devices = [{ ...device(), appVersion: '2' }];
  view.rerender(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();

  fixture.devices = [{ ...device(), appVersion: '2', online: false }];
  view.rerender(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  fixture.devices = [{ ...device(), appVersion: '2', online: true }];
  view.rerender(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(3);
});

it('short-circuits remoteDesktopEnabled=false with zero RPCs and re-probes when enabled or on link reset', async () => {
  let onStatusChanged!: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void;
  let onDirectoryInvalidated!: () => void;
  let onPresenceChanged!: (payload: DeviceLinkPresenceSnapshot) => void;
  Object.assign(window, {
    electronAPI: {
      deviceLink: {
        invoke,
        onStatusChanged: (cb: typeof onStatusChanged) => {
          onStatusChanged = cb;
          return () => {};
        },
        onDeviceDirectoryInvalidated: (cb: typeof onDirectoryInvalidated) => {
          onDirectoryInvalidated = cb;
          return () => {};
        },
        onPresenceChanged: (cb: typeof onPresenceChanged) => {
          onPresenceChanged = cb;
          return () => {};
        },
      },
      openRemoteDesktop: open,
    },
  });
  fixture.devices = [{ ...device(), remoteDesktopEnabled: false }];
  const view = render(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(unavailable().getAttribute('aria-label')).toContain(i18n.t('remoteDesktop.disabled'));
  expect(invoke).not.toHaveBeenCalled();

  fixture.devices = [{ ...device(), remoteDesktopEnabled: true }];
  view.rerender(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledOnce();
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();

  await act(async () => {
    onStatusChanged({ status: 'connecting' });
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(1);

  await act(async () => {
    onStatusChanged({ status: 'online' });
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(2);

  await act(async () => {
    onDirectoryInvalidated();
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(3);

  invoke.mockResolvedValueOnce({ ...capabilities, enabled: false });
  fixture.devices = [device()];
  view.rerender(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(4);
  expect(unavailable().getAttribute('aria-label')).toContain(i18n.t('remoteDesktop.disabled'));

  invoke.mockResolvedValueOnce(capabilities);
  await act(async () => {
    onPresenceChanged({
      deviceId: 'remote',
      deviceName: 'Remote computer',
      platform: 'win32',
      appVersion: '1',
      online: true,
      busy: false,
      remoteControlEnabled: true,
      remoteDesktopEnabled: true,
      lastSeenAt: 2_000,
    });
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(5);
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();

  await act(async () => {
    onPresenceChanged({
      deviceId: 'remote',
      deviceName: 'Remote computer',
      platform: 'win32',
      appVersion: '1',
      online: true,
      busy: true,
      remoteControlEnabled: true,
      remoteDesktopEnabled: true,
      lastSeenAt: 3_000,
    });
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(5);
});

it('shares a single capabilities probe across concurrent buttons and task-switch remounts', async () => {
  const first = render(
    <>
      <TaskRemoteDesktopButton deviceId="remote" />
      <TaskRemoteDesktopButton deviceId="remote" />
    </>,
  );
  await act(async () => {});
  expect(invoke).toHaveBeenCalledExactlyOnceWith('remote', REMOTE_DESKTOP_CHANNEL, [
    { op: 'capabilities' },
  ]);
  expect(screen.getAllByRole('button', { name: 'Open remote desktop' })).toHaveLength(2);
  first.unmount();

  render(<TaskRemoteDesktopButton deviceId="remote" />);
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(1);
});

it.each([
  { ...capabilities, permissions: { screenRecording: 'missing', accessibility: 'granted' } },
  { ...capabilities, displays: [] },
])('rechecks an unavailable desktop after the last subscriber leaves: %j', async (result) => {
  const stopListening = vi.fn();
  const onPeerLinkReset = vi.fn(() => stopListening);
  window.electronAPI.deviceLink.onPeerLinkReset = onPeerLinkReset;
  invoke.mockResolvedValueOnce(result);
  const first = render(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(screen.getByRole('button', { name: /^Remote desktop unavailable:/ })).toBeTruthy();

  first.unmount();
  await act(async () => {});
  expect(stopListening).toHaveBeenCalledOnce();
  render(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();
});

it('ignores a probe result from before the listeners were detached', async () => {
  let finishOldProbe!: (result: unknown) => void;
  invoke.mockReturnValueOnce(new Promise((resolve) => {
    finishOldProbe = resolve;
  }));
  const first = render(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledOnce();

  first.unmount();
  await act(async () => {});
  render(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();

  await act(async () => finishOldProbe({ ...capabilities, displays: [] }));
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();
});

it.each(['resolve', 'reject'])('ignores a superseded capability probe that settles via %s', async (outcome) => {
  const oldProbe = Promise.withResolvers<unknown>();
  invoke.mockReturnValueOnce(oldProbe.promise);
  const view = render(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledOnce();

  fixture.devices = [{ ...device(), appVersion: '2' }];
  view.rerender(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();

  await act(async () => {
    if (outcome === 'resolve') oldProbe.resolve({ ...capabilities, enabled: false });
    else oldProbe.reject(new Error('PEER_OFFLINE'));
  });
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('keeps the new capability result when an earlier open fails', async () => {
  const pendingOpen = Promise.withResolvers<unknown>();
  open.mockReturnValueOnce(pendingOpen.promise);
  const view = render(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'Open remote desktop' }));

  fixture.devices = [{ ...device(), appVersion: '2' }];
  view.rerender(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(2);

  await act(async () => pendingOpen.reject(new Error('PEER_OFFLINE')));
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();
});

it.each([
  {
    name: 'IPC_ERROR check failure',
    setup: () => invoke.mockRejectedValue(new Error('[IPC_ERROR] desktop probe failed')),
  },
  {
    name: 'DEVICE_LINK_TIMEOUT check interruption',
    setup: () =>
      invoke.mockRejectedValue(new Error('[DEVICE_LINK_TIMEOUT] no invoke-result within 12000ms')),
  },
  {
    name: 'missing screen recording permission',
    setup: () =>
      invoke.mockResolvedValue({
        ...capabilities,
        permissions: { screenRecording: 'missing', accessibility: 'granted' },
      }),
  },
  {
    name: 'no displays',
    setup: () => invoke.mockResolvedValue({ ...capabilities, displays: [] }),
  },
])('does not re-probe a failed peer on repeated busy presence updates when remoteDesktopEnabled stays true: $name', async ({ setup }) => {
  let onPresenceChanged!: (payload: DeviceLinkPresenceSnapshot) => void;
  Object.assign(window, {
    electronAPI: {
      deviceLink: {
        invoke,
        onPresenceChanged: (cb: typeof onPresenceChanged) => {
          onPresenceChanged = cb;
          return () => {};
        },
      },
      openRemoteDesktop: open,
    },
  });
  setup();
  fixture.devices = [{ ...device(), remoteDesktopEnabled: true }];
  render(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(1);

  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      onPresenceChanged({
        deviceId: 'remote',
        deviceName: 'Remote computer',
        platform: 'win32',
        appVersion: '1',
        online: true,
        busy: i % 2 === 0,
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        lastSeenAt: 2_000 + i * 1_000,
      });
    });
    await act(async () => {});
  }
  expect(invoke).toHaveBeenCalledTimes(1);

  invoke.mockResolvedValue(capabilities);
  await act(async () => {
    onPresenceChanged({
      deviceId: 'remote',
      deviceName: 'Remote computer',
      platform: 'win32',
      appVersion: '1',
      online: true,
      busy: false,
      remoteControlEnabled: true,
      remoteDesktopEnabled: false,
      lastSeenAt: 10_000,
    });
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(1);

  await act(async () => {
    onPresenceChanged({
      deviceId: 'remote',
      deviceName: 'Remote computer',
      platform: 'win32',
      appVersion: '1',
      online: true,
      busy: false,
      remoteControlEnabled: true,
      remoteDesktopEnabled: true,
      lastSeenAt: 11_000,
    });
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();
});

it('blocks off-network probes across multiple peers during connecting/stopped and re-probes once on online', async () => {
  let onStatusChanged!: (payload: {
    status: 'stopped' | 'connecting' | 'online';
    directDataDeviceIds?: string[];
    dataPathChangedDeviceId?: string;
  }) => void;
  let onDirectoryInvalidated!: () => void;
  Object.assign(window, {
    electronAPI: {
      deviceLink: {
        invoke,
        onStatusChanged: (cb: typeof onStatusChanged) => {
          onStatusChanged = cb;
          return () => {};
        },
        onDeviceDirectoryInvalidated: (cb: typeof onDirectoryInvalidated) => {
          onDirectoryInvalidated = cb;
          return () => {};
        },
      },
      openRemoteDesktop: open,
    },
  });
  fixture.devices = [
    { ...device(), deviceId: 'peer-1', name: 'Peer 1', remoteDesktopEnabled: true },
    { ...device(), deviceId: 'peer-2', name: 'Peer 2', remoteDesktopEnabled: true },
    { ...device(), deviceId: 'peer-3', name: 'Peer 3', remoteDesktopEnabled: true },
  ];
  render(
    <>
      <TaskRemoteDesktopButton deviceId="peer-1" />
      <TaskRemoteDesktopButton deviceId="peer-2" />
      <TaskRemoteDesktopButton deviceId="peer-3" />
    </>,
  );
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(3);

  await act(async () => {
    onStatusChanged({ status: 'online', directDataDeviceIds: ['peer-3'], dataPathChangedDeviceId: 'peer-3' });
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(3);

  await act(async () => {
    onStatusChanged({ status: 'connecting', directDataDeviceIds: ['peer-3'] });
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(screen.getAllByRole('button', { name: 'Open remote desktop' })).toHaveLength(1);
  expect(screen.getAllByRole('button', { name: 'Checking remote desktop…' })).toHaveLength(2);

  await act(async () => {
    onStatusChanged({ status: 'connecting', directDataDeviceIds: [] });
    onDirectoryInvalidated();
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(3);

  await act(async () => {
    onStatusChanged({ status: 'online', directDataDeviceIds: [] });
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(6);
  expect(screen.getAllByRole('button', { name: 'Open remote desktop' })).toHaveLength(3);

  await act(async () => {
    onStatusChanged({ status: 'stopped', directDataDeviceIds: [] });
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(6);
  for (const button of screen.getAllByRole('button', { name: /^Remote desktop unavailable:/ })) {
    fireEvent.mouseEnter(button);
  }
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(6);
});

it('gates startup probes on getState hydration and fails open if getState hangs', async () => {
  vi.useFakeTimers();
  try {
    let onStatusChanged!: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void;
    const initialState = Promise.withResolvers<{ linkStatus: 'stopped' | 'connecting' | 'online' }>();
    Object.assign(window, {
      electronAPI: {
        deviceLink: {
          invoke,
          getState: () => initialState.promise,
          onStatusChanged: (cb: typeof onStatusChanged) => {
            onStatusChanged = cb;
            return () => {};
          },
        },
        openRemoteDesktop: open,
      },
    });
    const first = render(<TaskRemoteDesktopButton deviceId="remote" />);
    await act(async () => {});
    expect(invoke).not.toHaveBeenCalled();

    await act(async () => {
      initialState.resolve({ linkStatus: 'connecting' });
    });
    await act(async () => {});
    expect(invoke).not.toHaveBeenCalled();

    await act(async () => {
      onStatusChanged({ status: 'online' });
    });
    await act(async () => {});
    expect(invoke).toHaveBeenCalledTimes(1);
    first.unmount();
    await act(async () => {});

    const hungState = new Promise<{ linkStatus: 'stopped' | 'connecting' | 'online' }>(() => {});
    Object.assign(window, {
      electronAPI: {
        deviceLink: {
          invoke,
          getState: () => hungState,
          onStatusChanged: (cb: typeof onStatusChanged) => {
            onStatusChanged = cb;
            return () => {};
          },
        },
        openRemoteDesktop: open,
      },
    });
    render(<TaskRemoteDesktopButton deviceId="remote" />);
    await act(async () => {});
    expect(invoke).toHaveBeenCalledTimes(1);

    await act(async () => void (await vi.advanceTimersByTimeAsync(1_500)));
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it('suspends automatic probes on peer link reset and presence offline, then recovers on reopen or online', async () => {
  let onPeerLinkReset!: (payload: { deviceId: string; offline?: boolean }) => void;
  let onPeerLinkReopened!: (payload: { deviceId: string }) => void;
  let onPresenceChanged!: (payload: DeviceLinkPresenceSnapshot) => void;
  Object.assign(window, {
    electronAPI: {
      deviceLink: {
        invoke,
        onPeerLinkReset: (cb: typeof onPeerLinkReset) => {
          onPeerLinkReset = cb;
          return () => {};
        },
        onPeerLinkReopened: (cb: typeof onPeerLinkReopened) => {
          onPeerLinkReopened = cb;
          return () => {};
        },
        onPresenceChanged: (cb: typeof onPresenceChanged) => {
          onPresenceChanged = cb;
          return () => {};
        },
      },
      openRemoteDesktop: open,
    },
  });
  fixture.devices = [{ ...device(), remoteDesktopEnabled: true }];
  render(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(1);

  await act(async () => {
    onPeerLinkReset({ deviceId: 'remote', offline: true });
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(1);
  const offlineBtn = unavailable();
  expect(offlineBtn.getAttribute('aria-label')).toContain('This computer is offline.');
  fireEvent.mouseEnter(offlineBtn);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(1);

  await act(async () => {
    onPresenceChanged({
      deviceId: 'remote',
      deviceName: 'Remote computer',
      platform: 'win32',
      appVersion: '1',
      online: true,
      busy: false,
      remoteControlEnabled: true,
      remoteDesktopEnabled: true,
      lastSeenAt: 2_000,
    });
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();

  await act(async () => {
    onPeerLinkReset({ deviceId: 'remote' });
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(unavailable().getAttribute('aria-label')).toContain(
    i18n.t('remoteDesktop.shortcut.checkInterrupted'),
  );

  await act(async () => {
    onPresenceChanged({
      deviceId: 'remote',
      deviceName: 'Remote computer',
      platform: 'win32',
      appVersion: '1',
      online: true,
      busy: true,
      remoteControlEnabled: true,
      remoteDesktopEnabled: true,
      lastSeenAt: 3_000,
    });
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(2);

  await act(async () => {
    onPeerLinkReopened({ deviceId: 'remote' });
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();

  await act(async () => {
    onPeerLinkReset({ deviceId: 'remote' });
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(3);
  fireEvent.mouseEnter(screen.getByRole('button', { name: /^Remote desktop unavailable:/ }));
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(4);
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();

  await act(async () => {
    onPresenceChanged({
      deviceId: 'remote',
      deviceName: 'Remote computer',
      platform: 'win32',
      appVersion: '1',
      online: false,
      busy: false,
      remoteControlEnabled: true,
      remoteDesktopEnabled: true,
      lastSeenAt: 4_000,
    });
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(4);
});

it('bounds nine failed probes across eleven relay reconnects without extending their TTL', async () => {
  vi.useFakeTimers();
  try {
    let status!: (event: { status: 'connecting' | 'online' | 'stopped' }) => void;
    const api: RemoteDesktopProbeApi = {
      invoke,
      getState: async () => ({ linkStatus: 'connecting' }),
      onStatusChanged: (cb) => { status = cb; return () => {}; },
    };
    Object.assign(window.electronAPI, { deviceLink: api });
    invoke.mockRejectedValue(new Error('[IPC_ERROR] desktop probe failed'));
    const peers = Array.from({ length: 9 }, (_, i) => ({ ...device(), deviceId: `peer-${i}` }));
    fixture.devices = peers;
    const buttons = () => peers.map(({ deviceId }) => (
      <TaskRemoteDesktopButton key={deviceId} deviceId={deviceId} />
    ));
    const view = render(<>{buttons()}</>);
    await act(async () => {});
    expect(invoke).not.toHaveBeenCalled();
    for (let i = 0; i < 11; i++) {
      await act(async () => status({ status: 'connecting' }));
      const count = invoke.mock.calls.length;
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(invoke).toHaveBeenCalledTimes(count);
      await act(async () => status({ status: 'online' }));
    }
    expect(invoke).toHaveBeenCalledTimes(9);
    expect(new Set(invoke.mock.calls.map(([id]) => id)).size).toBe(9);
    fixture.devices = null;
    await act(async () => status({ status: 'stopped' }));
    const hub = getRemoteDesktopProbeHub(api)!;
    expect(hub.getDeviceReachability('peer-0')).toBe('stopped');
    await hub.probeCapabilities('peer-0', 'other', { force: true });
    await expect(hub.readScreens('peer-0')).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
    await act(async () => vi.advanceTimersByTimeAsync(289_999));
    fixture.devices = peers;
    await act(async () => status({ status: 'online' }));
    expect(invoke).toHaveBeenCalledTimes(9);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    view.rerender(<>{buttons()}</>);
    await act(async () => {});
    expect(invoke).toHaveBeenCalledTimes(18);
  } finally {
    vi.useRealTimers();
  }
});

it('retains a refusal on peer reconnect but expires it on explicit recovery or identity changes', async () => {
  const owner = getDataOwnerGeneration();
  let reset!: (event: { deviceId: string }) => void;
  let reopen!: typeof reset;
  let invalidate!: () => void;
  let control!: (event: { deviceId: string; enabled: boolean }) => void;
  let presence!: (event: { deviceId: string; online: boolean; remoteControlEnabled: boolean }) => void;
  const api: RemoteDesktopProbeApi = {
    invoke,
    onPeerLinkReset: (cb) => { reset = cb; return () => {}; },
    onPeerLinkReopened: (cb) => { reopen = cb; return () => {}; },
    onControlTargetChanged: (cb) => { control = cb; return () => {}; },
    onPresenceChanged: (cb) => { presence = cb; return () => {}; },
    onDeviceDirectoryInvalidated: (cb) => { invalidate = cb; return () => {}; },
  };
  Object.assign(window.electronAPI, { deviceLink: api });
  invoke.mockRejectedValue(new Error('[CHANNEL_NOT_ALLOWED] unavailable'));
  const peer = { deviceId: 'remote' };
  const view = render(<TaskRemoteDesktopButton {...peer} />);
  try {
    await act(async () => {});
    const hub = getRemoteDesktopProbeHub(api)!;
    await act(async () => reset(peer));
    expect(hub.getDeviceReachability(peer.deviceId)).toBe('peer-reset');
    await act(async () => reopen(peer));
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => hub.invalidateDevice(peer.deviceId));
    expect(invoke).toHaveBeenCalledTimes(2);
    await act(async () => invalidate());
    expect(invoke).toHaveBeenCalledTimes(3);
    fixture.devices = [{ ...device(), appVersion: '2' }];
    view.rerender(<TaskRemoteDesktopButton {...peer} />);
    await act(async () => {});
    expect(invoke).toHaveBeenCalledTimes(4);
    await act(async () => control({ ...peer, enabled: true }));
    expect(invoke).toHaveBeenCalledTimes(5);
    await act(async () => presence({ ...peer, online: false, remoteControlEnabled: true }));
    expect(invoke).toHaveBeenCalledTimes(5);
    await act(async () => presence({ ...peer, online: true, remoteControlEnabled: true }));
    expect(invoke).toHaveBeenCalledTimes(6);
    await act(async () => setDataOwnerGeneration('another-account'));
    expect(hub.getCachedCapabilities(peer.deviceId)).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(7);
  } finally {
    view.unmount();
    setDataOwnerGeneration(owner.dataOwnerId, owner.generation);
  }
});
