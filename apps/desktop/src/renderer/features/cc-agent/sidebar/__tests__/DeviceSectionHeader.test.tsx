// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import i18n from '@/i18n';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { toast } from '@/lib/toast';
import { DeviceSectionHeader } from '../DeviceSectionHeader';

const fixture = vi.hoisted(() => ({ devices: [] as DeviceLinkDeviceView[] }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => fixture.devices,
  useDeviceLinkDeviceListRequestState: () => ({ status: 'ready', error: null }),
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
const toggle = vi.fn();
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
  vi.useFakeTimers();
  vi.clearAllMocks();
  revokedDevicesStore.clearAll();
  unresponsiveDevicesStore.clearAll();
  fixture.devices = [device()];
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
  vi.useRealTimers();
});

function header(deviceId: string | null = 'remote') {
  return (
    <DeviceSectionHeader deviceId={deviceId} name="Remote computer">
      <button type="button" onClick={toggle}>
        Machine
      </button>
    </DeviceSectionHeader>
  );
}
function row() {
  return screen.getByRole('button', { name: 'Machine' }).parentElement!;
}
async function hover() {
  fireEvent.mouseEnter(row());
  await act(async () => vi.advanceTimersByTimeAsync(151));
}
function unavailable() {
  const button = screen.getByRole('button', { name: /^Remote desktop unavailable:/ });
  expect(button.getAttribute('aria-disabled')).toBe('false');
  expect(button.querySelector('.lucide-monitor-off')).not.toBeNull();
  fireEvent.click(button);
  expect(open).not.toHaveBeenCalled();
  expect(toggle).not.toHaveBeenCalled();
  expect(toast.info).toHaveBeenCalledWith(button.getAttribute('aria-label'), { duration: 8000 });
  return button;
}

it('does not add a remote shortcut or probe to the local machine', async () => {
  render(header(null));
  await hover();
  expect(screen.getAllByRole('button')).toHaveLength(1);
  expect(invoke).not.toHaveBeenCalled();
});

it('keeps project creation unavailable until the device is online', () => {
  const create = vi.fn();
  const renderHeader = (offline: boolean) => (
    <DeviceSectionHeader deviceId={null} name="Computer" onCreateProject={create} createProjectDisabled={offline}>
      <button onClick={toggle}>Machine</button>
    </DeviceSectionHeader>
  );
  const view = render(renderHeader(true));
  const action = screen.getByRole('button', { name: 'New project' });
  expect(action.getAttribute('data-device-header-action')).toBe('true');
  fireEvent.click(action);
  expect(create).not.toHaveBeenCalled();
  view.rerender(renderHeader(false));
  fireEvent.click(action);
  expect(create).toHaveBeenCalledOnce();
  expect(toggle).not.toHaveBeenCalled();
});

it('checks automatically while revealing the shortcut only on hover or keyboard focus', async () => {
  render(header());
  expect(invoke).not.toHaveBeenCalled();
  const action = screen.getByRole('button', { name: 'Checking remote desktop…' });
  expect(action.getAttribute('data-device-header-action')).toBe('true');
  expect(action.parentElement!.className).toContain('opacity-0');
  expect(action.parentElement!.className).toContain('group-hover/device-header:opacity-100');
  expect(action.parentElement!.className).toContain('has-[:focus-visible]:opacity-100');
  await act(async () => {});
  expect(invoke).toHaveBeenCalledExactlyOnceWith('remote', REMOTE_DESKTOP_CHANNEL, [
    { op: 'capabilities' },
  ]);
  expect(open).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Machine' }).querySelector('button')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Open remote desktop' }));
  expect(open).toHaveBeenCalledExactlyOnceWith({ deviceId: 'remote', name: 'Remote computer' });
  expect(toggle).not.toHaveBeenCalled();
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'Machine' }));
  expect(toggle).toHaveBeenCalledOnce();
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
  [{ platform: 'ios' }, 'This device does not support remote desktop.'],
  [{ isSelf: true }, 'This device does not support remote desktop.'],
] satisfies [Partial<DeviceLinkDeviceView>, string][])(
  'does not probe a known unavailable device: %j',
  async (patch, reason) => {
    fixture.devices = [{ ...device(), ...patch }];
    render(header());
    await hover();
    expect(unavailable().getAttribute('aria-label')).toContain(reason);
    expect(invoke).not.toHaveBeenCalled();
  },
);

it('does not probe a revoked or missing device', async () => {
  revokedDevicesStore.markRevoked('remote');
  const view = render(header());
  await hover();
  expect(unavailable().getAttribute('aria-label')).toContain(i18n.t('remoteDesktop.accessRevoked'));
  act(() => revokedDevicesStore.clearAll());
  fixture.devices = [];
  view.rerender(header());
  await act(async () => vi.advanceTimersByTimeAsync(200));
  unavailable();
  expect(invoke).not.toHaveBeenCalled();
});

it.each([
  null,
  { ...capabilities, enabled: false },
  { ...capabilities, version: 0 },
  { ...capabilities, displays: [] },
  { ...capabilities, displays: [{ id: 'screen', width: '1920', height: 1080 }] },
  { ...capabilities, permissions: { screenRecording: 'missing', accessibility: 'granted' } },
])('shows an unavailable icon when desktop capabilities reject access: %j', async (value) => {
  invoke.mockResolvedValue(value);
  render(header());
  await hover();
  unavailable();
});

it('allows viewing when only input control or accessibility permission is unavailable', async () => {
  invoke.mockResolvedValue({
    ...capabilities,
    canControl: false,
    permissions: {
      screenRecording: 'granted',
      accessibility: 'missing',
    },
  });
  render(header());
  await hover();
  expect(
    screen.getByRole('button', { name: 'Open remote desktop' }).getAttribute('aria-disabled'),
  ).toBe('false');
});

it.each(['CHANNEL_NOT_ALLOWED', 'ACCESS_REVOKED', 'INVOKE_TIMEOUT'])(
  'marks a rejected probe unavailable without showing a hover-triggered toast: %s',
  async (code) => {
    invoke.mockRejectedValue(new Error(code));
    render(header());
    await hover();
    unavailable();
    expect(toast.error).not.toHaveBeenCalled();
  },
);

it.each([
  '[DEVICE_LINK_TIMEOUT] no invoke-result within 12000ms',
  '[DEVICE_LINK_NOT_CONNECTED] link not open',
  '[DEVICE_LINK_BUSY] backpressure',
  '[DEVICE_LINK_DEVICE_UNRESPONSIVE] target device remote is unresponsive (circuit open)',
])('checks again automatically when an interrupted probe is revealed: %s', async (message) => {
  invoke.mockRejectedValueOnce(new Error(message));
  render(header());
  await act(async () => {});
  const action = screen.getByRole('button', {
    name: i18n.t('remoteDesktop.shortcut.unavailable', {
      reason: i18n.t('remoteDesktop.shortcut.checkInterrupted'),
    }),
  });
  expect(invoke).toHaveBeenCalledOnce();
  await hover();
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBe(action);
  expect(toast.info).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it('rechecks an interrupted probe on keyboard focus and keeps retrying while it stays interrupted', async () => {
  invoke.mockRejectedValue(new Error('[DEVICE_LINK_TIMEOUT] no invoke-result within 12000ms'));
  render(header());
  await act(async () => {});
  act(() => screen.getByRole('button', { name: 'Machine' }).focus());
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(2);
  fireEvent.mouseLeave(row());
  await hover();
  expect(invoke).toHaveBeenCalledTimes(3);
  invoke.mockResolvedValue(capabilities);
  fireEvent.mouseLeave(row());
  await hover();
  expect(invoke).toHaveBeenCalledTimes(4);
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();
  fireEvent.mouseLeave(row());
  await hover();
  expect(invoke).toHaveBeenCalledTimes(4);
});

it('reports a relay offline reply as offline and checks again when revealed', async () => {
  invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_DEVICE_OFFLINE] target device is offline'));
  render(header());
  await act(async () => {});
  expect(
    screen.getByRole('button', { name: /^Remote desktop unavailable:/ }).getAttribute('aria-label'),
  ).toContain('This computer is offline.');
  await hover();
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();
});

it('does not recheck a definitive failure on hover', async () => {
  invoke.mockResolvedValue({ ...capabilities, enabled: false });
  render(header());
  await act(async () => {});
  await hover();
  fireEvent.mouseLeave(row());
  await hover();
  unavailable();
  expect(invoke).toHaveBeenCalledOnce();
});

it('waits for an unresponsive device to recover, then checks automatically', async () => {
  invoke.mockRejectedValueOnce(
    new Error('[DEVICE_LINK_DEVICE_UNRESPONSIVE] target device remote is unresponsive'),
  );
  render(header());
  await act(async () => {});
  expect(invoke).toHaveBeenCalledOnce();
  act(() => unresponsiveDevicesStore.apply('remote', true));
  await hover();
  expect(unavailable().getAttribute('aria-label')).toContain(
    i18n.t('remoteDesktop.shortcut.unresponsive'),
  );
  expect(invoke).toHaveBeenCalledOnce();
  act(() => unresponsiveDevicesStore.apply('remote', false));
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();
});

it('remembers the automatic check across pointer re-entry without polling', async () => {
  render(header());
  fireEvent.mouseEnter(row());
  fireEvent.mouseLeave(row());
  await act(async () => vi.advanceTimersByTimeAsync(200));
  expect(invoke).toHaveBeenCalledOnce();
  await hover();
  fireEvent.mouseLeave(row());
  invoke.mockResolvedValue({ ...capabilities, enabled: false });
  await hover();
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();
  await act(async () => vi.advanceTimersByTimeAsync(60000));
  expect(invoke).toHaveBeenCalledOnce();
});

it('ignores a late capability reply after the machine goes offline', async () => {
  let resolve!: (value: unknown) => void;
  invoke.mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const view = render(header());
  await hover();
  fixture.devices = [{ ...device(), online: false }];
  view.rerender(header());
  await act(async () => resolve(capabilities));
  expect(unavailable().getAttribute('aria-label')).toContain('This computer is offline.');
});

it('keeps keyboard focus on the same action while its availability changes', async () => {
  render(header());
  const action = screen.getByRole('button', { name: 'Checking remote desktop…' });
  const matches = action.matches.bind(action);
  vi.spyOn(action, 'matches').mockImplementation(
    (selector) => selector === ':focus-visible' || matches(selector),
  );
  act(() => action.focus());
  await act(async () => vi.advanceTimersByTimeAsync(151));
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBe(action);
  expect(document.activeElement).toBe(action);
});

it('turns a failed open into an unavailable icon and coalesces repeated clicks', async () => {
  let reject!: (error: Error) => void;
  open.mockReturnValue(
    new Promise((_resolve, fail) => {
      reject = fail;
    }),
  );
  render(header());
  await hover();
  const action = screen.getByRole('button', { name: 'Open remote desktop' });
  fireEvent.click(action);
  fireEvent.click(action);
  expect(open).toHaveBeenCalledOnce();
  await act(async () => reject(new Error('ACCESS_REVOKED')));
  expect(
    screen
      .getByRole('button', { name: /^Remote desktop unavailable:/ })
      .querySelector('.lucide-monitor-off'),
  ).not.toBeNull();
  expect(toast.error).toHaveBeenCalledWith(i18n.t('remoteDesktop.connectionError'));
});

it('retains an in-flight result after pointer leave and a routine directory refresh', async () => {
  let resolve!: (value: unknown) => void;
  invoke.mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const view = render(header());
  await hover();
  fireEvent.mouseLeave(row());
  fixture.devices = [{ ...device(), busy: false, name: 'Updated name' }];
  view.rerender(header());
  await act(async () => resolve(capabilities));
  await hover();
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();
  expect(invoke).toHaveBeenCalledOnce();
});

it('checks again after an offline/online transition, but not on repeated hover', async () => {
  const view = render(header());
  await hover();
  fixture.devices = [{ ...device(), online: false }];
  view.rerender(header());
  unavailable();
  fixture.devices = [device()];
  invoke.mockResolvedValue({ ...capabilities, enabled: false });
  view.rerender(header());
  await act(async () => vi.advanceTimersByTimeAsync(151));
  unavailable();
  fireEvent.mouseLeave(row());
  await hover();
  unavailable();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('waits until the device is online, then probes without a pointer interaction', async () => {
  fixture.devices = [{ ...device(), online: false }];
  const view = render(header());
  await act(async () => {});
  expect(invoke).not.toHaveBeenCalled();
  fixture.devices = [device()];
  view.rerender(header());
  await act(async () => {});
  expect(invoke).toHaveBeenCalledOnce();
  expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();
});

it('explains how to grant screen recording on the remote Mac when clicked', async () => {
  invoke.mockResolvedValue({ ...capabilities, permissions: { screenRecording: 'missing' } });
  render(header());
  await act(async () => {});
  const action = unavailable();
  expect(action.getAttribute('aria-label')).toContain('On the remote Mac, allow screen recording for the app named in the remote desktop guide');
  expect(action.getAttribute('aria-label')).not.toContain('accessibility');
});

const HOST_REFUSAL =
  "Error invoking remote method 'device-link:invoke': Error: [NOT_SUPPORTED] requestRemoteDesktop is not available on this Host";
const MINUTE_MS = 60_000;

async function rerenderEveryMinute(view: ReturnType<typeof render>, minutes: number) {
  const labels = new Set<string | null>();
  for (let minute = 0; minute < minutes; minute += 1) {
    await act(async () => vi.advanceTimersByTimeAsync(MINUTE_MS));
    view.rerender(header());
    labels.add(row().querySelector('[data-device-header-action]')!.getAttribute('aria-label'));
    await act(async () => {});
  }
  return labels;
}

it('keeps an explicit unsupported answer for an hour without asking again or showing a spinner', async () => {
  invoke.mockRejectedValue(new Error(HOST_REFUSAL));
  const view = render(header());
  await act(async () => {});
  const label = unavailable().getAttribute('aria-label');
  expect(label).toContain('This device does not support remote desktop.');
  expect(await rerenderEveryMinute(view, 59)).toEqual(new Set([label]));
  await hover();
  expect(invoke).toHaveBeenCalledOnce();
});

it.each([
  '[IPC_ERROR] desktop probe failed',
  "Error invoking remote method 'device-link:invoke': Error: requestRemoteDesktop is not a function",
  "Error invoking remote method 'device-link:invoke': Error: [NOT_SUPPORTED] another feature is not available on this Host",
  "Error invoking remote method 'device-link:invoke': Error: DESKTOP_UNAVAILABLE",
])('keeps checking every five minutes when the peer does not clearly say unsupported: %s', async (message) => {
  invoke.mockRejectedValue(new Error(message));
  const view = render(header());
  await act(async () => {});
  expect(unavailable().getAttribute('aria-label')).toContain(
    i18n.t('remoteDesktop.shortcut.checkFailed'),
  );
  expect(await rerenderEveryMinute(view, 59)).toContain('Checking remote desktop…');
  expect(invoke).toHaveBeenCalledTimes(12);
});

it.each(['version upgrade', 'declared support', 'back online', 'link reopened'])(
  'finds out that an unsupported computer became supported: %s',
  async (change) => {
    let presence!: (event: { deviceId: string; online: boolean; remoteControlEnabled: boolean }) => void;
    let reset!: (event: { deviceId: string }) => void;
    let reopen!: typeof reset;
    Object.assign(window.electronAPI, {
      deviceLink: {
        invoke,
        onPresenceChanged: (cb: typeof presence) => { presence = cb; return () => {}; },
        onPeerLinkReset: (cb: typeof reset) => { reset = cb; return () => {}; },
        onPeerLinkReopened: (cb: typeof reopen) => { reopen = cb; return () => {}; },
      },
    });
    invoke.mockRejectedValue(new Error(HOST_REFUSAL));
    const view = render(header());
    await act(async () => {});
    await rerenderEveryMinute(view, 10);
    expect(invoke).toHaveBeenCalledOnce();

    invoke.mockResolvedValue(capabilities);
    const peer = { deviceId: 'remote' };
    if (change === 'version upgrade') fixture.devices = [{ ...device(), appVersion: '2' }];
    if (change === 'declared support') fixture.devices = [{ ...device(), remoteDesktopEnabled: true }];
    if (change === 'back online') {
      await act(async () => presence({ ...peer, online: false, remoteControlEnabled: false }));
      await act(async () => presence({ ...peer, online: true, remoteControlEnabled: true }));
    }
    if (change === 'link reopened') {
      await act(async () => reset(peer));
      await act(async () => reopen(peer));
    }
    view.rerender(header());
    await act(async () => {});
    expect(screen.getByRole('button', { name: 'Open remote desktop' })).toBeTruthy();
    expect(invoke).toHaveBeenCalledTimes(2);
  },
);

it('does not ask an unsupported computer more than once in five minutes when its link flaps', async () => {
  let reset!: (event: { deviceId: string }) => void;
  let reopen!: typeof reset;
  Object.assign(window.electronAPI, {
    deviceLink: {
      invoke,
      onPeerLinkReset: (cb: typeof reset) => { reset = cb; return () => {}; },
      onPeerLinkReopened: (cb: typeof reopen) => { reopen = cb; return () => {}; },
    },
  });
  invoke.mockRejectedValue(new Error(HOST_REFUSAL));
  render(header());
  await act(async () => {});
  for (let minute = 0; minute < 59; minute += 1) {
    await act(async () => vi.advanceTimersByTimeAsync(MINUTE_MS));
    await act(async () => reset({ deviceId: 'remote' }));
    await act(async () => reopen({ deviceId: 'remote' }));
  }
  expect(invoke).toHaveBeenCalledTimes(12);
});
