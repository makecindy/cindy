// @vitest-environment jsdom
// 测试价值：通过真实入口保护「远程任务的设备（模拟器）在电脑上由同一个插件自己的任务页显示」——只认
// 那台电脑绑定到当前任务、正在运行的设备；本机装着同一个插件时设备出现就自动打开它的任务页一次（之后
// 不反复弹出），入口可再次打开；本机没装、没开启或不支持远程查看时不打开任何页面，而是在输入框上方留一条
// 提示（2026-11-17 起不再用顶部几秒即逝的提示），点一下就在原地安装 / 开启 / 更新并打开设备，只装同一
// 来源的那一个市场条目；旧版电脑（不支持设备画面）不发列表请求、不出现入口。最小输入：一台在线可远控
// 的电脑、一份设备列表与本机已装插件；unit tier，单独约 3 秒。
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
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
/** The same plugin installed on this computer, by default able to show another computer's device. */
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

// #11227: the existing setup test covered only an available upgrade. Exercise the
// real entry and setup flow with a current installed release, or a newer release
// that still cannot show remote devices. Unit tier; no real network or timers.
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

// Review #11239: the update source matcher supports old physical-root installs,
// but the detail gate rejected their omitted namespace. Unit tier: a real task
// action must update that legacy copy, never a namespaced twin or another source.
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
  // Every read makes the other computer ask its plugins: a background window stays quiet.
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
    // The device appeared: the plugin's task page opens by itself, without claiming a user gesture.
    expect(openTab).toHaveBeenCalledExactlyOnceWith('task-1', instance, { userInitiated: false });
    expect(notice()).toBeNull();
    const buttons = screen.getAllByRole('button');
    expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual([
      'Device Simulator · iPhone Air',
    ]);
    // The same device on later reads does not open again (the user may have closed the tab).
    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    expect(openTab).toHaveBeenCalledTimes(1);
    fireEvent.click(buttons[0]);
    expect(openTab).toHaveBeenLastCalledWith('task-1', instance);
    // Shut down and started again: a new appearance.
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
  // Not installed here: nothing opens, and the ask stays with the task instead of passing by.
  expect(openTab).not.toHaveBeenCalled();
  expect(toasts.info).not.toHaveBeenCalled();
  expect(notice()?.textContent).toContain('Install the “Device Simulator” plugin on this computer');
  // One click installs the market release that was shown (Main asks for permission) and opens the device.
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

  // Installed but turned off: say so, and turn it on with the same click.
  installed.ghosts = [plugin({ enabled: false })];
  view.rerender(<Entries />);
  await settle();
  expect(notice()?.textContent).toContain('Enable the “Device Simulator” plugin');
  fireEvent.click(within(notice()!).getByRole('button', { name: 'Turn on' }));
  await settle();
  expect(setEnabled).toHaveBeenCalledExactlyOnceWith('_root__cindy-simulator', true, 'approved:r');

  // Missing support: check for a release that really supplies it, then update in place.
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
  // Closing the ask keeps it closed while the device stays.
  fireEvent.click(within(notice()!).getByRole('button', { name: 'Dismiss' }));
  expect(notice()).toBeNull();
  view.rerender(<Entries />);
  await settle();
  expect(notice()).toBeNull();
  // Once it can, the page opens without another request from the user.
  openTab.mockClear();
  installed.ghosts = [plugin()];
  view.rerender(<Entries />);
  await settle();
  expect(notice()).toBeNull();
  expect(openTab).toHaveBeenCalledExactlyOnceWith('task-1', '_root__cindy-simulator', {
    userInitiated: false,
  });
});

// Review #11030: the title-bar entries stay mounted when the user moves to another task.
// Unit: an install that finishes after the switch is reported, but must not open the
// first task's device page over the task now on screen.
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

// Multiple providers are independent: one working plugin must not hide another
// plugin's setup entry. Only same-source logical identity duplicates collapse.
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

// Review #4540881698: the old helper mock hid cross-source installation links.
// Unit: exercise the actual shared lookup through both the notice and the title-bar entry;
// one same-name listing from another source must never be installed.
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
