// @vitest-environment jsdom
// 测试价值：通过真实按钮入口保护远程任务的一键打开、不可用原因与失败恢复；
// 原标题栏放错位置且不可用时隐藏导致用户找不到入口，相邻侧栏用例不覆盖此按钮。
// 最小输入为一台在线且开放远控的电脑（及离线/拒绝/失败变体）；unit tier，单独约 4 秒。
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import i18n from '@/i18n';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { toast } from '@/lib/toast';
import { ContentHeader } from '@/components/layout/ContentHeader';
import { TaskRemoteDesktopButton } from '../TaskRemoteDesktopButton';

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

// 测试价值：经真实 TaskRemoteDesktopButton/useRemoteDesktopAvailability 入口保护
// (1) 目录 30 分钟续期 (list -> null/loading -> same list) 不触发全员并发重探；
// (2) remoteDesktopEnabled=false 直接短路为零 Wire RPC，翻为 true 或旧端 undefined 时按需探测；
// (3) 真实离线/版本变更/断连/目录失效仍正确失效并重探。tier: unit (jsdom)。
it('preserves confirmed availability across routine directory expiry renewals without re-probing', async () => {
  invoke.mockResolvedValue({ ...capabilities, enabled: false });
  const view = render(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledOnce();
  expect(unavailable().getAttribute('aria-label')).toContain(i18n.t('remoteDesktop.disabled'));

  // Routine 30-minute display-budget renewal: directory briefly enters null/loading then restores the same peer.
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

  // Genuine version bump invalidates the cached probe and re-checks.
  invoke.mockResolvedValueOnce(capabilities);
  fixture.devices = [{ ...device(), appVersion: '2' }];
  view.rerender(<TaskRemoteDesktopButton deviceId="remote" />);
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();

  // Genuine offline/online edge invalidates and re-checks.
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

  // Real relay disconnect invalidates even if directory rows stay unchanged.
  await act(async () => {
    onStatusChanged({ status: 'connecting' });
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(2);

  // Authoritative directory invalidation also invalidates.
  await act(async () => {
    onDirectoryInvalidated();
  });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(3);

  // Legacy relay directory omits remoteDesktopEnabled while direct peer presence
  // sends false then true: re-enabling must recover out of cached disabled state,
  // and repeated true presence while already available must not re-probe.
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
