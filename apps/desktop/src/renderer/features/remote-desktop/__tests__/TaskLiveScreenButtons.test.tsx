// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import i18n from '@/i18n';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import {
  resetAutoOpenedTaskLiveScreens,
  TaskLiveScreenButtons,
  TaskLiveScreenNotices,
  taskLiveScreenEntries,
  useAutoOpenTaskLiveScreens,
} from '../TaskLiveScreenButtons';
import { useTaskLiveScreens } from '../useTaskLiveScreens';
import { TaskRemoteDesktopButton } from '../TaskRemoteDesktopButton';
import { getRemoteDesktopProbeHub } from '../remoteDesktopProbeCache';
import { installedGhostStoragePart } from '../../../../shared/pluginIdentity';

const fixture = vi.hoisted(() => ({ devices: [] as DeviceLinkDeviceView[] }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => fixture.devices,
  useDeviceLinkDeviceListRequestState: () => ({ status: 'ready', error: null }),
}));
const openTab = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/features/right-sidebar/lib/openPluginTaskTab', () => ({ openPluginTaskTab: openTab }));
const installed = vi.hoisted(() => ({ ghosts: [] as unknown[] }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({ useInstalledGhosts: () => installed.ghosts }));
const lookup = vi.hoisted(() => vi.fn());
const detail = vi.hoisted(() => vi.fn());
const install = vi.hoisted(() => vi.fn());
const setEnabled = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
const navigate = vi.hoisted(() => vi.fn());
vi.mock('react-router-dom', () => ({ useNavigate: () => navigate }));
const toasts = vi.hoisted(() => ({ info: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: toasts }));

const invoke = vi.fn();
const listed = (id: string, name: string, taskIds: string[], state = 'running') => ({
  plugin: '_root__cindy-simulator',
  pluginIdentity: '_root__cindy-simulator',
  pluginName: 'Device Simulator',
  id,
  name,
  platform: 'ios',
  state,
  taskIds,
});
const plugin = (patch: { enabled?: boolean; remote?: boolean } = {}) => ({
  dir: '/plugins/_ns/_root/cindy-simulator',
  namespace: null,
  namespaceState: 'confirmed',
  enabled: patch.enabled !== false,
  approval: { state: 'approved', revision: 'r' },
  manifest: {
    id: 'cindy-simulator',
    name: 'Device Simulator',
    taskView: { html: 'task.html', ...(patch.remote === false ? {} : { remote: true }) },
  },
});
function Entries() {
  const screens = useTaskLiveScreens('remote', 'task-1');
  const entries = useAutoOpenTaskLiveScreens('task-1', screens);
  return (
    <>
      <TaskLiveScreenButtons sessionId="task-1" entries={entries} />
      <TaskLiveScreenNotices sessionId="task-1" />
    </>
  );
}
const notice = () => document.querySelector<HTMLElement>('[data-banner-kind="task-live-screen-plugin"]');
const settle = () => act(async () => void (await Promise.resolve()));

it.each(['installed', 'update-without-remote', 'other-source', 'lookup-unavailable'])(
  'does not promise or install a remote-view upgrade when none is available: %s',
  async (state) => {
    installed.ghosts = [plugin({ remote: false })];
    lookup.mockResolvedValue({ items: [{
      pluginId: 'cindy-simulator', ghostId: 'cindy-simulator',
      namespace: state === 'other-source' ? 'other' : null,
      installState: state === 'installed' ? 'installed' : 'update-available',
    }] });
    if (state === 'lookup-unavailable') lookup.mockResolvedValue({ items: [], unavailableReason: 'offline' });
    if (state === 'update-without-remote') detail.mockResolvedValue({
      pluginId: 'cindy-simulator', ghostId: 'cindy-simulator', namespace: null,
      installState: 'update-available', releaseId: 'newer-release',
      manifest: plugin({ remote: false }).manifest,
    });
    invoke.mockImplementation(async (_device: string, _channel: string, [request]: [{ op: string }]) =>
      request.op === 'capabilities'
        ? { version: 1, enabled: true, liveScreens: true }
        : { screens: [listed('sim-a', 'iPhone Air', ['task-1'])] });
    render(<Entries />);
    await settle();
    await settle();
    expect(notice()?.textContent).toContain('does not support remote viewing');
    expect(lookup).not.toHaveBeenCalled();
    fireEvent.click(within(notice()!).getByRole('button', { name: 'Check for compatible update' }));
    for (let i = 0; i < 4; i++) await settle();
    expect(install).not.toHaveBeenCalled();
    expect(setEnabled).not.toHaveBeenCalled();
    expect(openTab).not.toHaveBeenCalled();
    if (state === 'lookup-unavailable') {
      expect(navigate).toHaveBeenCalledExactlyOnceWith('/plugins?ghost=_root__cindy-simulator');
      expect(toasts.error).not.toHaveBeenCalled();
      expect(toasts.info).not.toHaveBeenCalled();
    } else {
      expect(navigate).not.toHaveBeenCalled();
      expect(toasts.info).toHaveBeenLastCalledWith(i18n.t('remoteDesktop.liveScreenPlugin.unsupported.unavailable'));
    }
    expect(notice()).not.toBeNull();
  },
);

it.each(['legacy-root', 'root-current-layout', 'different-detail-source', 'different-detail-id'])(
  'preserves installed-instance matching for compatible updates: %s',
  async (scenario) => {
    const old = {
      ...plugin({ remote: false }),
      dir: scenario === 'root-current-layout'
        ? '/plugins/_ns/_root/cindy-simulator'
        : '/plugins/cindy-simulator',
    };
    installed.ghosts = [old];
    lookup.mockResolvedValue({ items: [{
      pluginId: 'cindy-simulator', ghostId: 'cindy-simulator',
      ...(scenario === 'root-current-layout' ? { namespace: null } : {}),
      installState: 'update-available',
    }] });
    const release = {
      pluginId: 'cindy-simulator',
      ghostId: scenario === 'different-detail-id' ? 'other-plugin' : 'cindy-simulator',
      ...(scenario === 'different-detail-source' ? { namespace: 'acme' } : {}),
      installState: 'update-available', releaseId: 'legacy-compatible-release',
      manifest: plugin().manifest,
    };
    detail.mockResolvedValue(release);
    const upgraded = { ...old, manifest: plugin().manifest };
    install.mockImplementation(async () => {
      installed.ghosts = [upgraded];
      return { ghost: upgraded };
    });
    invoke.mockImplementation(async (_device: string, _channel: string, [request]: [{ op: string }]) =>
      request.op === 'capabilities'
        ? { version: 1, enabled: true, liveScreens: true }
        : { screens: [listed('sim-a', 'iPhone Air', ['task-1'])] });
    render(<Entries />);
    await settle();
    await settle();
    fireEvent.click(within(notice()!).getByRole('button', { name: 'Check for compatible update' }));
    for (let i = 0; i < 4; i++) await settle();
    if (scenario === 'legacy-root') {
      expect(install).toHaveBeenCalledExactlyOnceWith('cindy-simulator', {
        expectedReleaseId: release.releaseId,
        installSource: 'live_screen_guide',
        expectedManifest: release.manifest,
        expectedInstalledApproval: 'approved:r',
        allowSourceReplacement: false,
      });
      expect(openTab).toHaveBeenCalledWith('task-1', 'cindy-simulator');
      expect(toasts.info).not.toHaveBeenCalled();
    } else {
      expect(install).not.toHaveBeenCalled();
      expect(openTab).not.toHaveBeenCalled();
      expect(toasts.info).toHaveBeenLastCalledWith(i18n.t('remoteDesktop.liveScreenPlugin.unsupported.unavailable'));
    }
    expect(setEnabled).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  },
);

beforeEach(async () => {
  revokedDevicesStore.clearAll();
  unresponsiveDevicesStore.clearAll();
  fixture.devices = [
    {
      deviceId: 'remote',
      name: 'Remote computer',
      platform: 'darwin',
      appVersion: '1',
      lastSeenAt: null,
      online: true,
      busy: true,
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    },
  ];
  invoke.mockReset();
  openTab.mockClear();
  navigate.mockClear();
  for (const fn of Object.values(toasts)) fn.mockClear();
  lookup.mockReset();
  lookup.mockResolvedValue({ items: [{ pluginId: 'cindy-simulator', ghostId: 'cindy-simulator', namespace: null, installState: 'not-installed' }] });
  detail.mockReset();
  detail.mockImplementation(async (pluginId: string) => ({
    ...(await lookup.mock.results.at(-1)?.value)?.items.find((item: { pluginId: string }) => item.pluginId === pluginId),
    releaseId: `release-${pluginId}`,
    manifest: { id: 'cindy-simulator', taskView: { html: 'task.html', remote: true } },
  }));
  install.mockReset();
  install.mockResolvedValue({ ghost: plugin() });
  setEnabled.mockClear();
  installed.ghosts = [plugin()];
  resetAutoOpenedTaskLiveScreens();
  Object.assign(window, {
    electronAPI: {
      deviceLink: { invoke },
      pluginMarket: { lookup, detail, install },
      ghosts: { listSync: () => ({ ghosts: installed.ghosts }), setEnabled },
    },
  });
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  await i18n.changeLanguage('en');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('reads the list only while this window is in front, and again when the user returns', async () => {
  invoke.mockResolvedValue({ version: 1, enabled: true, liveScreens: true });
  const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  render(<Entries />);
  await settle();
  expect(invoke).not.toHaveBeenCalled();
  focused.mockReturnValue(true);
  vi.useFakeTimers();
  try {
    window.dispatchEvent(new Event('focus'));
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(invoke).toHaveBeenLastCalledWith('remote', REMOTE_DESKTOP_CHANNEL, [{ op: 'screens' }]);
  } finally {
    vi.useRealTimers();
  }
});

it('opens the plugin’s own task page when a device of this task appears, once, and again from its entry', async () => {
  let screens = [
    listed('sim-a', 'iPhone Air', ['task-1']),
    listed('sim-b', 'Other task', ['task-2']),
    listed('sim-c', 'Shut down', ['task-1'], 'off'),
    { plugin: 'bad plugin', id: 'x' },
  ];
  invoke.mockImplementation(
    async (_device: string, _channel: string, [request]: [{ op: string }]) =>
      request.op === 'capabilities'
        ? { version: 1, enabled: true, liveScreens: true }
        : { screens },
  );
  vi.useFakeTimers();
  try {
    render(<Entries />);
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(invoke).toHaveBeenCalledWith('remote', REMOTE_DESKTOP_CHANNEL, [{ op: 'screens' }]);
    const instance = installedGhostStoragePart(plugin() as never);
    expect(instance).toBe('_root__cindy-simulator');
    expect(openTab).toHaveBeenCalledExactlyOnceWith('task-1', instance, { userInitiated: false });
    expect(notice()).toBeNull();
    const buttons = screen.getAllByRole('button');
    expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual([
      'Device Simulator · iPhone Air',
    ]);
    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    expect(openTab).toHaveBeenCalledTimes(1);
    fireEvent.click(buttons[0]);
    expect(openTab).toHaveBeenLastCalledWith('task-1', instance);
    screens = [];
    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    expect(screen.queryByRole('button')).toBeNull();
    screens = [listed('sim-a', 'iPhone Air', ['task-1'])];
    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    expect(openTab).toHaveBeenCalledTimes(3);
    expect(openTab).toHaveBeenLastCalledWith('task-1', instance, { userInitiated: false });
  } finally {
    vi.useRealTimers();
  }
});

it('shows no entry and asks for no list on a computer without device screens', async () => {
  invoke.mockResolvedValue({ version: 1, enabled: true });
  render(<Entries />);
  await settle();
  await settle();
  expect(invoke).toHaveBeenCalledExactlyOnceWith('remote', REMOTE_DESKTOP_CHANNEL, [
    { op: 'capabilities' },
  ]);
  expect(screen.queryByRole('button')).toBeNull();
  expect(openTab).not.toHaveBeenCalled();
});

it('asks above the composer and sets the plugin up right here when this computer cannot show the device', async () => {
  invoke.mockImplementation(
    async (_device: string, _channel: string, [request]: [{ op: string }]) =>
      request.op === 'capabilities'
        ? { version: 1, enabled: true, liveScreens: true }
        : { screens: [listed('sim-a', 'iPhone Air', ['task-1'])] },
  );
  installed.ghosts = [];
  const view = render(<Entries />);
  await settle();
  await settle();
  expect(openTab).not.toHaveBeenCalled();
  expect(toasts.info).not.toHaveBeenCalled();
  expect(notice()?.textContent).toContain('Install the “Device Simulator” plugin on this computer');
  fireEvent.click(within(notice()!).getByRole('button', { name: 'Install' }));
  await settle();
  await settle();
  await settle();
  expect(install).toHaveBeenCalledExactlyOnceWith('cindy-simulator', {
    expectedReleaseId: 'release-cindy-simulator',
    installSource: 'live_screen_guide',
    expectedManifest: { id: 'cindy-simulator', taskView: { html: 'task.html', remote: true } },
    allowSourceReplacement: false,
  });
  expect(navigate).not.toHaveBeenCalled();
  expect(openTab).toHaveBeenLastCalledWith('task-1', '_root__cindy-simulator');
  openTab.mockClear();

  installed.ghosts = [plugin({ enabled: false })];
  view.rerender(<Entries />);
  await settle();
  expect(notice()?.textContent).toContain('Enable the “Device Simulator” plugin');
  fireEvent.click(within(notice()!).getByRole('button', { name: 'Turn on' }));
  await settle();
  expect(setEnabled).toHaveBeenCalledExactlyOnceWith('_root__cindy-simulator', true, 'approved:r');

  installed.ghosts = [plugin({ remote: false })];
  lookup.mockResolvedValue({ items: [{ pluginId: 'cindy-simulator', ghostId: 'cindy-simulator', namespace: null, installState: 'update-available' }] });
  view.rerender(<Entries />);
  await settle();
  expect(notice()?.textContent).toContain('does not support remote viewing');
  fireEvent.click(within(notice()!).getByRole('button', { name: 'Check for compatible update' }));
  await settle();
  await settle();
  await settle();
  expect(install).toHaveBeenLastCalledWith('cindy-simulator', expect.objectContaining({
    expectedInstalledApproval: 'approved:r',
    allowSourceReplacement: false,
  }));
  fireEvent.click(within(notice()!).getByRole('button', { name: 'Dismiss' }));
  expect(notice()).toBeNull();
  view.rerender(<Entries />);
  await settle();
  expect(notice()).toBeNull();
  openTab.mockClear();
  installed.ghosts = [plugin()];
  view.rerender(<Entries />);
  await settle();
  expect(notice()).toBeNull();
  expect(openTab).toHaveBeenCalledExactlyOnceWith('task-1', '_root__cindy-simulator', {
    userInitiated: false,
  });
});

it('does not open the earlier task’s device when an install finishes after switching tasks', async () => {
  installed.ghosts = [];
  let finish!: (value: { ghost: unknown }) => void;
  install.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
  const entries = taskLiveScreenEntries([listed('sim-a', 'iPhone Air', ['task-1'])] as never, []);
  const view = render(<TaskLiveScreenButtons sessionId="task-1" entries={entries} />);
  fireEvent.click(screen.getByRole('button', { name: 'Install the “Device Simulator” plugin' }));
  for (let i = 0; i < 4; i++) await settle();
  expect(install).toHaveBeenCalledOnce();
  view.rerender(<TaskLiveScreenButtons sessionId="task-2" entries={entries} />);
  await act(async () => finish({ ghost: plugin() }));
  await settle();
  expect(toasts.success).toHaveBeenCalledOnce();
  expect(openTab).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
});

it('keeps every plugin entry and setup need while merging duplicate install keys', () => {
  const own = plugin();
  const a = listed('a', 'Phone', ['task-1']);
  const b = {
    ...listed('b', 'Other phone', ['task-1']),
    plugin: '_root__second',
    pluginIdentity: '_root__second',
    pluginName: 'Second',
  };
  const entries = taskLiveScreenEntries(
    [a, b, { ...a, plugin: 'cindy-simulator' }] as never,
    [own] as never,
  );
  expect(entries).toHaveLength(2);
  expect(entries[0].screens).toHaveLength(1);
  expect(entries[0].need).toBeNull();
  expect(entries[1]).toMatchObject({
    plugin: '_root__second',
    pluginIdentity: '_root__second',
    need: 'install',
  });
  expect(taskLiveScreenEntries([a, b] as never, []).map((entry) => entry.need)).toEqual([
    'install',
    'install',
  ]);
});

it('matches stamped logical source instead of the physical install name', () => {
  const stamped = { ...plugin(), namespace: 'acme', instanceKey: 'cindy-simulator' };
  const remote = [
    {
      ...listed('same', 'Org phone', ['task-1']),
      plugin: 'cindy-simulator',
      pluginIdentity: '_ns__acme__cindy-simulator',
    },
    {
      ...listed('other', 'Root phone', ['task-1']),
      plugin: '_root__cindy-simulator',
      pluginIdentity: 'cindy-simulator',
    },
  ];
  const entries = taskLiveScreenEntries(remote as never, [stamped] as never);
  expect(entries).toHaveLength(2);
  expect(entries[0]).toMatchObject({ need: null, ghost: stamped });
  expect(entries[1]).toMatchObject({ need: 'install', ghost: null });
  expect(
    taskLiveScreenEntries(
      [{ ...remote[0], pluginIdentity: undefined }] as never,
      [stamped] as never,
    ),
  ).toEqual([]);
});

it.each([
  { name: 'organization alongside root', identity: '_ns__acme__cindy-simulator', sources: [null, 'acme'], installs: 'item-1' },
  { name: 'local with only root available', identity: '_ns__local__cindy-simulator', sources: [null], installs: null },
  { name: 'root with unknown legacy source', identity: 'cindy-simulator', sources: [undefined], installs: null },
  { name: 'root with explicit verified source', identity: 'cindy-simulator', sources: [null], installs: 'item-0' },
  { name: 'ambiguous same-source listings', identity: '_ns__acme__cindy-simulator', sources: ['acme', 'acme'], installs: null },
  { name: 'no listing', identity: '_ns__acme__cindy-simulator', sources: [], installs: null },
])('installs only the listing from the verified source: $name', async ({ identity, sources, installs }) => {
  installed.ghosts = [];
  lookup.mockResolvedValue({ items: sources.map((namespace, i) => ({
    pluginId: `item-${i}`, ghostId: 'cindy-simulator', installState: 'not-installed',
    ...(namespace === undefined ? {} : { namespace }),
  })) });
  invoke.mockImplementation(async (_device: string, _channel: string, [request]: [{ op: string }]) =>
    request.op === 'capabilities'
      ? { version: 1, enabled: true, liveScreens: true }
      : { screens: [{ ...listed('sim-a', 'iPhone Air', ['task-1']), pluginIdentity: identity }] });
  render(<Entries />);
  await settle();
  await settle();
  const check = () => {
    if (installs) expect(install).toHaveBeenLastCalledWith(installs, expect.objectContaining({ allowSourceReplacement: false }));
    else {
      expect(install).not.toHaveBeenCalled();
      expect(toasts.info).toHaveBeenLastCalledWith(i18n.t('newChat.pluginSuggestions.unavailable'));
    }
    expect(navigate).not.toHaveBeenCalled();
    install.mockClear();
    toasts.info.mockClear();
  };
  fireEvent.click(within(notice()!).getByRole('button', { name: 'Install' }));
  for (let i = 0; i < 4; i++) await settle();
  check();
  fireEvent.click(screen.getByRole('button', { name: 'Install the “Device Simulator” plugin' }));
  for (let i = 0; i < 4; i++) await settle();
  check();
});

it('reuses cached capabilities and fresh screens when switching tasks on the same remote device', async () => {
  invoke.mockImplementation(
    async (_device: string, _channel: string, [request]: [{ op: string }]) =>
      request.op === 'capabilities'
        ? { version: 1, enabled: true, liveScreens: true }
        : {
            screens: [
              listed('sim-a', 'iPhone Air', ['task-1']),
              listed('sim-b', 'iPad Pro', ['task-2']),
            ],
          },
  );
  function SwitchableEntries({ sessionId }: { sessionId: string }) {
    const screens = useTaskLiveScreens('remote', sessionId);
    const entries = useAutoOpenTaskLiveScreens(sessionId, screens);
    return <TaskLiveScreenButtons sessionId={sessionId} entries={entries} />;
  }

  vi.useFakeTimers();
  try {
    const view = render(<SwitchableEntries sessionId="task-1" />);
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(screen.getByRole('button', { name: 'Device Simulator · iPhone Air' })).toBeTruthy();
    expect(invoke).toHaveBeenCalledTimes(2);

    view.rerender(<SwitchableEntries sessionId="task-2" />);
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(screen.getByRole('button', { name: 'Device Simulator · iPad Pro' })).toBeTruthy();
    expect(invoke).toHaveBeenCalledTimes(2);

    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    expect(
      invoke.mock.calls.filter(([, , [req]]) => (req as { op?: string })?.op === 'capabilities'),
    ).toHaveLength(1);
    expect(
      invoke.mock.calls.filter(([, , [req]]) => (req as { op?: string })?.op === 'screens'),
    ).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it('keeps a new screen list when a read from before the device reset fails', async () => {
  const oldRead = Promise.withResolvers<unknown>();
  const readScreens = vi.fn().mockResolvedValue({
    screens: [listed('sim', 'iPhone Air', ['old-task', 'new-task', 'next-task'])],
  }).mockReturnValueOnce(oldRead.promise);
  invoke.mockImplementation((_device, _channel, [request]) =>
    request.op === 'screens' ? readScreens() : Promise.resolve({ version: 1, enabled: true, liveScreens: true }),
  );
  const first = renderHook(() => useTaskLiveScreens('remote', 'old-task'));
  await settle();
  expect(readScreens).toHaveBeenCalledOnce();

  act(() => getRemoteDesktopProbeHub(window.electronAPI.deviceLink)?.invalidateDevice('remote'));
  const second = renderHook(() => useTaskLiveScreens('remote', 'new-task'));
  await settle();
  expect(second.result.current.screens).toHaveLength(1);
  expect(readScreens).toHaveBeenCalledTimes(2);
  first.unmount();

  await act(async () => oldRead.reject(new Error('PEER_OFFLINE')));
  const third = renderHook(() => useTaskLiveScreens('remote', 'next-task'));
  await settle();
  expect(third.result.current.screens).toHaveLength(1);
  expect(readScreens).toHaveBeenCalledTimes(2);
});

it('applies bounded exponential backoff on repeated capability timeouts and resets on refocus or success', async () => {
  invoke.mockRejectedValue(new Error('[DEVICE_LINK_TIMEOUT] no invoke-result within 12000ms'));
  vi.useFakeTimers();
  try {
    render(<Entries />);
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(invoke).toHaveBeenCalledTimes(1);

    await act(async () => void (await vi.advanceTimersByTimeAsync(14_999)));
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
    expect(invoke).toHaveBeenCalledTimes(2);

    await act(async () => void (await vi.advanceTimersByTimeAsync(29_999)));
    expect(invoke).toHaveBeenCalledTimes(2);
    await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
    expect(invoke).toHaveBeenCalledTimes(3);

    await act(async () => void (await vi.advanceTimersByTimeAsync(59_999)));
    expect(invoke).toHaveBeenCalledTimes(3);
    await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
    expect(invoke).toHaveBeenCalledTimes(4);

    await act(async () => void (await vi.advanceTimersByTimeAsync(119_999)));
    expect(invoke).toHaveBeenCalledTimes(4);
    await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
    expect(invoke).toHaveBeenCalledTimes(5);

    await act(async () => void (await vi.advanceTimersByTimeAsync(120_000)));
    expect(invoke).toHaveBeenCalledTimes(6);

    invoke.mockImplementation(
      async (_device: string, _channel: string, [request]: [{ op: string }]) =>
        request.op === 'capabilities'
          ? { version: 1, enabled: true, liveScreens: true }
          : { screens: [listed('sim-a', 'iPhone Air', ['task-1'])] },
    );
    await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)));
    window.dispatchEvent(new Event('focus'));
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(invoke).toHaveBeenCalledTimes(8);
    expect(screen.getByRole('button', { name: 'Device Simulator · iPhone Air' })).toBeTruthy();

    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    expect(invoke).toHaveBeenCalledTimes(9);
  } finally {
    vi.useRealTimers();
  }
});

it('applies bounded exponential backoff on repeated readScreens errors while keeping cached capabilities', async () => {
  let screenCalls = 0;
  let capsCalls = 0;
  invoke.mockImplementation(
    async (_device: string, _channel: string, [request]: [{ op: string }]) => {
      if (request.op === 'capabilities') {
        capsCalls += 1;
        return { version: 1, enabled: true, liveScreens: true };
      }
      screenCalls += 1;
      throw new Error('[DEVICE_LINK_TIMEOUT] screens timed out');
    },
  );
  vi.useFakeTimers();
  try {
    render(<Entries />);
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(capsCalls).toBe(1);
    expect(screenCalls).toBe(1);

    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    expect(screenCalls).toBe(2);
    await act(async () => void (await vi.advanceTimersByTimeAsync(29_999)));
    expect(screenCalls).toBe(2);
    await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
    expect(screenCalls).toBe(3);
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(screenCalls).toBe(4);
    await act(async () => void (await vi.advanceTimersByTimeAsync(120_000)));
    expect(screenCalls).toBe(5);
    expect(capsCalls).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

it('pauses live-screen polling while offline, peer-reset, or natively hidden and resumes on recovery', async () => {
  let onStatusChanged!: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void;
  let onPeerLinkReset!: (payload: { deviceId: string; offline?: boolean }) => void;
  let onPeerLinkReopened!: (payload: { deviceId: string }) => void;
  let onWindowHiddenChange!: (hidden: boolean) => void;
  Object.assign(window, {
    electronAPI: {
      deviceLink: {
        invoke,
        onStatusChanged: (cb: typeof onStatusChanged) => {
          onStatusChanged = cb;
          return () => {};
        },
        onPeerLinkReset: (cb: typeof onPeerLinkReset) => {
          onPeerLinkReset = cb;
          return () => {};
        },
        onPeerLinkReopened: (cb: typeof onPeerLinkReopened) => {
          onPeerLinkReopened = cb;
          return () => {};
        },
      },
      onWindowHiddenChange: (cb: typeof onWindowHiddenChange) => {
        onWindowHiddenChange = cb;
        cb(false);
        return () => {};
      },
      pluginMarket: { lookup, detail, install },
      ghosts: { listSync: () => ({ ghosts: installed.ghosts }), setEnabled },
    },
  });
  invoke.mockImplementation(
    async (_device: string, _channel: string, [request]: [{ op: string }]) =>
      request.op === 'capabilities'
        ? { version: 1, enabled: true, liveScreens: true }
        : { screens: [listed('sim-a', 'iPhone Air', ['task-1'])] },
  );
  vi.useFakeTimers();
  try {
    render(<Entries />);
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    const initialCalls = invoke.mock.calls.length;
    expect(initialCalls).toBe(2);

    await act(async () => {
      onStatusChanged({ status: 'connecting' });
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(invoke).toHaveBeenCalledTimes(initialCalls);

    await act(async () => {
      onStatusChanged({ status: 'online' });
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(invoke).toHaveBeenCalledTimes(initialCalls + 2);

    await act(async () => {
      onPeerLinkReset({ deviceId: 'remote' });
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(invoke).toHaveBeenCalledTimes(initialCalls + 2);

    await act(async () => {
      onPeerLinkReopened({ deviceId: 'remote' });
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(invoke).toHaveBeenCalledTimes(initialCalls + 4);

    await act(async () => {
      onWindowHiddenChange(true);
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(invoke).toHaveBeenCalledTimes(initialCalls + 4);

    await act(async () => {
      onWindowHiddenChange(false);
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(invoke).toHaveBeenCalledTimes(initialCalls + 5);
  } finally {
    vi.useRealTimers();
  }
});

it('stops polling on permanent CONTROL_DISABLED refusal and recovers when control is re-enabled without availability subscribers', async () => {
  let remoteRefuse = true;
  invoke.mockImplementation(
    async (deviceId: string, _channel: string, [request]: [{ op: string }]) => {
      if (deviceId === 'remote' && remoteRefuse) {
        throw new Error('[CONTROL_DISABLED] disabled');
      }
      return request.op === 'capabilities'
        ? { version: 1, enabled: true, liveScreens: true }
        : { screens: [listed('sim-a', 'iPhone Air', ['task-1'])] };
    },
  );
  vi.useFakeTimers();
  try {
    fixture.devices = [
      ...fixture.devices,
      {
        deviceId: 'other',
        name: 'Other computer',
        platform: 'darwin',
        appVersion: '1',
        lastSeenAt: null,
        online: true,
        busy: false,
        remoteControlEnabled: true,
        controlEnabled: true,
        isSelf: false,
      },
    ];
    const keeper = renderHook(() => useTaskLiveScreens('other', 'task-other'));
    const view = renderHook(() => useTaskLiveScreens('remote', 'task-1'));
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    const callsForRemote = () =>
      invoke.mock.calls.filter(([deviceId]) => deviceId === 'remote').length;
    expect(callsForRemote()).toBe(1);

    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(callsForRemote()).toBe(1);

    remoteRefuse = false;
    fixture.devices = fixture.devices.map((entry) =>
      entry.deviceId === 'remote' ? { ...entry, controlEnabled: false } : entry,
    );
    view.rerender();
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(callsForRemote()).toBe(1);

    fixture.devices = fixture.devices.map((entry) =>
      entry.deviceId === 'remote' ? { ...entry, controlEnabled: true } : entry,
    );
    view.rerender();
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(callsForRemote()).toBe(3);
    expect(view.result.current.screens).toHaveLength(1);
    keeper.unmount();
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it('runs a queued reopen refresh even when the superseded capability probe rejects', async () => {
  let onPeerLinkReopened!: (payload: { deviceId: string }) => void;
  Object.assign(window, {
    electronAPI: {
      deviceLink: {
        invoke,
        onPeerLinkReopened: (cb: typeof onPeerLinkReopened) => {
          onPeerLinkReopened = cb;
          return () => {};
        },
      },
      pluginMarket: { lookup, detail, install },
      ghosts: { listSync: () => ({ ghosts: installed.ghosts }), setEnabled },
    },
  });
  const firstProbe = Promise.withResolvers<unknown>();
  invoke.mockImplementationOnce(() => firstProbe.promise);
  invoke.mockImplementation(
    async (_device: string, _channel: string, [request]: [{ op: string }]) =>
      request.op === 'capabilities'
        ? { version: 1, enabled: true, liveScreens: true }
        : { screens: [listed('sim-a', 'iPhone Air', ['task-1'])] },
  );
  vi.useFakeTimers();
  try {
    const view = renderHook(() => useTaskLiveScreens('remote', 'task-1'));
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(invoke).toHaveBeenCalledTimes(1);

    act(() => {
      onPeerLinkReopened({ deviceId: 'remote' });
    });
    await act(async () => {
      firstProbe.reject(new Error('[DEVICE_LINK_TIMEOUT] timed out'));
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));

    expect(invoke).toHaveBeenCalledTimes(3);
    expect(view.result.current.screens).toHaveLength(1);
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it('preserves a queued reopen reset across window hide when a superseded probe returns disabled', async () => {
  let onPeerLinkReopened!: (payload: { deviceId: string }) => void;
  let onWindowHiddenChange!: (hidden: boolean) => void;
  Object.assign(window, {
    electronAPI: {
      deviceLink: {
        invoke,
        onPeerLinkReopened: (cb: typeof onPeerLinkReopened) => {
          onPeerLinkReopened = cb;
          return () => {};
        },
      },
      onWindowHiddenChange: (cb: typeof onWindowHiddenChange) => {
        onWindowHiddenChange = cb;
        cb(false);
        return () => {};
      },
      pluginMarket: { lookup, detail, install },
      ghosts: { listSync: () => ({ ghosts: installed.ghosts }), setEnabled },
    },
  });
  const firstProbe = Promise.withResolvers<unknown>();
  invoke.mockImplementationOnce(() => firstProbe.promise);
  invoke.mockImplementation(
    async (_device: string, _channel: string, [request]: [{ op: string }]) =>
      request.op === 'capabilities'
        ? { version: 1, enabled: true, liveScreens: true }
        : { screens: [listed('sim-a', 'iPhone Air', ['task-1'])] },
  );
  vi.useFakeTimers();
  try {
    const view = renderHook(() => useTaskLiveScreens('remote', 'task-1'));
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(invoke).toHaveBeenCalledTimes(1);

    act(() => {
      onPeerLinkReopened({ deviceId: 'remote' });
      onWindowHiddenChange(true);
    });
    await act(async () => {
      firstProbe.resolve({ version: 1, enabled: false, liveScreens: false });
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(invoke).toHaveBeenCalledTimes(1);

    act(() => {
      onWindowHiddenChange(false);
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));

    expect(invoke).toHaveBeenCalledTimes(3);
    expect(view.result.current.screens).toHaveLength(1);
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it('recovers peer-reset without onPeerLinkReopened on task switch, window focus, or direct path while keeping mounted pause and peer-offline intact', async () => {
  let onStatusChanged!: (payload: {
    status: 'stopped' | 'connecting' | 'online';
    directDataDeviceIds?: string[];
    dataPathChangedDeviceId?: string;
  }) => void;
  let onPeerLinkReset!: (payload: { deviceId: string; offline?: boolean }) => void;
  let onWindowHiddenChange!: (hidden: boolean) => void;
  Object.assign(window, {
    electronAPI: {
      deviceLink: {
        invoke,
        onStatusChanged: (cb: typeof onStatusChanged) => {
          onStatusChanged = cb;
          return () => {};
        },
        onPeerLinkReset: (cb: typeof onPeerLinkReset) => {
          onPeerLinkReset = cb;
          return () => {};
        },
      },
      openRemoteDesktop: vi.fn(async () => {}),
      onWindowHiddenChange: (cb: typeof onWindowHiddenChange) => {
        onWindowHiddenChange = cb;
        cb(false);
        return () => {};
      },
      pluginMarket: { lookup, detail, install },
      ghosts: { listSync: () => ({ ghosts: installed.ghosts }), setEnabled },
    },
  });
  invoke.mockImplementation(
    async (_device: string, _channel: string, [request]: [{ op: string }]) =>
      request.op === 'capabilities'
        ? {
            version: 1,
            enabled: true,
            canControl: true,
            platform: 'darwin',
            displays: [{ id: 'screen', width: 1920, height: 1080 }],
            liveScreens: true,
          }
        : { screens: [listed('sim-a', 'iPhone Air', ['task-1', 'task-2'])] },
  );
  vi.useFakeTimers();
  try {
    const sidebarButton = render(<TaskRemoteDesktopButton deviceId="remote" />);
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();

    act(() => {
      onPeerLinkReset({ deviceId: 'remote' });
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(invoke).toHaveBeenCalledTimes(1);

    const taskView = renderHook(
      ({ sessionId }: { sessionId: string }) => useTaskLiveScreens('remote', sessionId),
      { initialProps: { sessionId: 'task-1' } },
    );
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(taskView.result.current.screens).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();

    act(() => {
      onPeerLinkReset({ deviceId: 'remote' });
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(taskView.result.current.screens).toHaveLength(0);

    taskView.rerender({ sessionId: 'task-2' });
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(invoke).toHaveBeenCalledTimes(5);
    expect(taskView.result.current.screens).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();

    act(() => {
      onPeerLinkReset({ deviceId: 'remote' });
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(invoke).toHaveBeenCalledTimes(5);
    expect(taskView.result.current.screens).toHaveLength(0);

    act(() => {
      onWindowHiddenChange(true);
      window.dispatchEvent(new Event('focus'));
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(invoke).toHaveBeenCalledTimes(5);

    act(() => {
      onWindowHiddenChange(false);
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(invoke).toHaveBeenCalledTimes(7);
    expect(taskView.result.current.screens).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();

    act(() => {
      onPeerLinkReset({ deviceId: 'remote' });
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(invoke).toHaveBeenCalledTimes(7);

    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(invoke).toHaveBeenCalledTimes(9);
    expect(taskView.result.current.screens).toHaveLength(1);

    act(() => {
      onPeerLinkReset({ deviceId: 'remote' });
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(invoke).toHaveBeenCalledTimes(9);

    act(() => {
      onStatusChanged({
        status: 'online',
        directDataDeviceIds: ['remote'],
        dataPathChangedDeviceId: 'remote',
      });
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(invoke).toHaveBeenCalledTimes(11);
    expect(taskView.result.current.screens).toHaveLength(1);

    act(() => {
      onPeerLinkReset({ deviceId: 'remote', offline: true });
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(invoke).toHaveBeenCalledTimes(11);

    taskView.rerender({ sessionId: 'task-1' });
    act(() => {
      window.dispatchEvent(new Event('focus'));
      onWindowHiddenChange(true);
      onWindowHiddenChange(false);
      onStatusChanged({
        status: 'online',
        directDataDeviceIds: ['remote'],
        dataPathChangedDeviceId: 'remote',
      });
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(invoke).toHaveBeenCalledTimes(11);
    expect(taskView.result.current.screens).toHaveLength(0);

    taskView.unmount();
    sidebarButton.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it('skips second-stage readScreens RPC when window hides while probeCapabilities is in flight and reads after show', async () => {
  let onWindowHiddenChange!: (hidden: boolean) => void;
  Object.assign(window, {
    electronAPI: {
      deviceLink: { invoke },
      onWindowHiddenChange: (cb: typeof onWindowHiddenChange) => {
        onWindowHiddenChange = cb;
        cb(false);
        return () => {};
      },
      pluginMarket: { lookup, detail, install },
      ghosts: { listSync: () => ({ ghosts: installed.ghosts }), setEnabled },
    },
  });
  const pendingCaps = Promise.withResolvers<unknown>();
  const screenReads = vi.fn(async () => ({
    screens: [listed('sim-a', 'iPhone Air', ['task-1'])],
  }));
  invoke.mockImplementation((_device: string, _channel: string, [request]: [{ op: string }]) =>
    request.op === 'capabilities' ? pendingCaps.promise : screenReads(),
  );
  vi.useFakeTimers();
  try {
    const view = renderHook(() => useTaskLiveScreens('remote', 'task-1'));
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(screenReads).not.toHaveBeenCalled();

    act(() => {
      onWindowHiddenChange(true);
    });
    await act(async () => {
      pendingCaps.resolve({ version: 1, enabled: true, liveScreens: true });
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(screenReads).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(1);

    act(() => {
      onWindowHiddenChange(false);
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(screenReads).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(view.result.current.screens).toHaveLength(1);
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ['DESKTOP_SCREEN_UNAVAILABLE', null],
  ['[NOT_SUPPORTED] requestRemoteDesktop is unavailable', 'remoteDesktop.shortcut.unsupported'],
  ['[IPC_ERROR] DESKTOP_UNAVAILABLE', 'remoteDesktop.shortcut.checkFailed'],
  ['DESKTOP_DELEGATED_TO_DAEMON', 'remoteDesktop.shortcut.checkFailed'],
] as const)('stops screen reads for ten minutes after %s', async (message, reason) => {
  vi.useFakeTimers();
  try {
    const caps = {
      version: 1, enabled: true, liveScreens: true,
      displays: [{ id: 'screen', width: 1920, height: 1080 }],
    };
    const screens = vi.fn().mockRejectedValue(
      new Error(`Error invoking remote method 'device-link:invoke': Error: ${message}`),
    );
    invoke.mockImplementation(async (_device, _channel, [request]) =>
      request.op === 'capabilities' ? caps : screens(),
    );
    renderHook(() => useTaskLiveScreens('remote', 'task-1'));
    await settle();
    const hub = getRemoteDesktopProbeHub(window.electronAPI.deviceLink)!;
    const entry = hub.getCachedCapabilities('remote');
    await act(async () => vi.advanceTimersByTimeAsync(600_000));
    expect(screens).toHaveBeenCalledTimes(1);
    expect(entry?.capabilities).toBe(reason === null ? caps : null);
    expect(entry?.reason).toBe(reason);
    expect(invoke).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it('ignores a refusal of a screen read sent before the computer was upgraded', async () => {
  const caps = {
    version: 1, enabled: true, liveScreens: true,
    displays: [{ id: 'screen', width: 1920, height: 1080 }],
  };
  const oldRead = Promise.withResolvers<unknown>();
  const screens = vi.fn().mockReturnValueOnce(oldRead.promise).mockResolvedValue({ screens: [] });
  invoke.mockImplementation(async (_device, _channel, [request]) =>
    request.op === 'capabilities' ? caps : screens(),
  );
  const view = renderHook(() => useTaskLiveScreens('remote', 'task-1'));
  await settle();
  expect(screens).toHaveBeenCalledTimes(1);
  fixture.devices = fixture.devices!.map((entry) => ({ ...entry, appVersion: '2' }));
  view.rerender();
  await settle();
  await act(async () => oldRead.reject(
    new Error("Error invoking remote method 'device-link:invoke': Error: [NOT_SUPPORTED] requestRemoteDesktop is not available on this Host"),
  ));
  await settle();
  const hub = getRemoteDesktopProbeHub(window.electronAPI.deviceLink)!;
  expect(hub.getCachedCapabilities('remote')).toMatchObject({ capabilities: caps, reason: null });
  expect(screens).toHaveBeenCalledTimes(2);
  view.unmount();
});

it('keeps retrying a similar but non-terminal screen error', async () => {
  vi.useFakeTimers();
  try {
    invoke.mockResolvedValueOnce({ version: 1, enabled: true, liveScreens: true })
      .mockRejectedValue(new Error('[IPC_ERROR] DESKTOP_UNAVAILABLE_TEMPORARILY'));
    renderHook(() => useTaskLiveScreens('remote', 'task-1'));
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(invoke).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});
