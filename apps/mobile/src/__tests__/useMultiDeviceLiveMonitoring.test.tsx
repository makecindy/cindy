// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  DeviceLinkError,
  MACHINE_STATUS_CHANNEL,
  PEER_APP_UPDATE_CHANNEL,
  WOL_WAKE_CHANNEL,
  type DeviceView,
} from '@cindy/device-link';
import { __testing as authOwnerTesting } from '@/auth/authOwnerGeneration';
import { machineStatusStore } from '@/device-link/machineStatusStore';
import { peerAppUpdateStore } from '@/device-link/peerAppUpdateStore';
import { useMultiDeviceLiveMonitoring } from '@/device-link/useDeviceLiveMonitoring';
import { mobileWolStore } from '@/device-link/wolStore';
import {
  noteUserForegroundInteraction,
  resetAppForegroundStateForTests,
  subscribeAppForegroundState,
} from '@/platform/appForegroundState';

const app = vi.hoisted(() => ({
  state: 'active',
  listeners: new Set<(state: string) => void>(),
}));
const link = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('react-native', () => ({
  AppState: {
    get currentState() { return app.state; },
    addEventListener: (_event: string, change: (state: string) => void) => {
      app.listeners.add(change);
      return { remove: () => app.listeners.delete(change) };
    },
  },
  Platform: { OS: 'ios' },
}));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ status: 'online', connectionEpoch: 1, invoke: link.invoke }),
}));

interface Reading {
  idleSeconds: number;
  runningTasks: number;
}
const NOW: Reading = { idleSeconds: 0, runningTasks: 2 };
const IDLE: Reading = { idleSeconds: 900, runningTasks: 0 };
const START = 1_700_000_000_000;

function machineStatus(reading: Reading) {
  return {
    capturedAt: new Date().toISOString(),
    cpu: { logicalCores: 4, busyPercent: 12, loadAverage1m: null },
    memory: { totalBytes: 4096, availableBytes: 2048 },
    disk: null,
    idleSeconds: reading.idleSeconds,
    onBattery: false,
    runningTasks: reading.runningTasks,
  };
}

const studio: DeviceView = {
  deviceId: 'studio',
  name: 'Studio',
  platform: 'darwin',
  app: 'cindy',
  appVersion: '0.1.157',
  lastSeenAt: null,
  online: true,
  busy: false,
  remoteControlEnabled: true,
  isSelf: false,
};
const office: DeviceView = { ...studio, deviceId: 'office', name: 'Office', platform: 'win32', online: false };
const listed: readonly DeviceView[] = [studio, office];
const desks: readonly DeviceView[] = Array.from({ length: 6 }, (_, index): DeviceView => ({
  ...studio,
  deviceId: `desk-${index}`,
  name: `Desk ${index}`,
}));
const fleet: readonly DeviceView[] = Array.from({ length: 8 }, (_, index): DeviceView => ({
  ...studio,
  deviceId: `desk-${index}`,
  name: `Desk ${index}`,
}));

let root: Root | undefined;
let live: ReturnType<typeof useMultiDeviceLiveMonitoring>;
let devices: readonly DeviceView[] = listed;
let readings: readonly Reading[] = [NOW, IDLE];
let readingIndex = 0;
let reply: (deviceId: string, channel: string) => unknown;

function Probe({ focused = true }: { focused?: boolean }) {
  live = useMultiDeviceLiveMonitoring(
    devices.map((device) => ({
      device,
      canOpen: device.online,
      state: device.online ? 'ready' as const : 'offline' as const,
      statusDetail: '',
      statusLabel: '',
    })),
    focused,
    true,
  );
  return null;
}

const probesOn = (channel: string, deviceId?: string) => link.invoke.mock.calls.filter(
  ([calledDevice, called]) => called === channel && (deviceId === undefined || calledDevice === deviceId),
).length;

function setAppState(state: string) {
  app.state = state;
  act(() => {
    for (const change of [...app.listeners]) change(state);
  });
}

async function settle() {
  for (let round = 0; round < 4; round += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }
}

async function render(focused: boolean) {
  await act(async () => {
    root?.render(createElement(Probe, { focused }));
  });
  await settle();
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await settle();
}

function unmount() {
  const current = root;
  root = undefined;
  act(() => current?.unmount());
}

async function releasePending(resolvers: ((value: unknown) => void)[]) {
  for (let round = 0; round < 4; round += 1) {
    const waiting = resolvers.splice(0);
    if (waiting.length === 0) break;
    await act(async () => {
      for (const resolve of waiting) resolve(machineStatus(NOW));
    });
    await settle();
  }
}

function holdStatusReads() {
  const supported = reply;
  const resolvers: ((value: unknown) => void)[] = [];
  let pending = 0;
  let peak = 0;
  reply = (deviceId, channel) => (channel === MACHINE_STATUS_CHANNEL
    ? new Promise((resolve) => {
      pending += 1;
      peak = Math.max(peak, pending);
      resolvers.push((value) => {
        pending -= 1;
        resolve(value);
      });
    })
    : supported(deviceId, channel));
  return {
    resolvers,
    pending: () => pending,
    peak: () => peak,
  };
}

async function releaseInFlight(held: ReturnType<typeof holdStatusReads>) {
  const waiting = held.resolvers.splice(0);
  await act(async () => {
    for (const resolve of waiting) resolve(machineStatus(NOW));
  });
  await settle();
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  vi.setSystemTime(START);
  resetAppForegroundStateForTests();
  app.state = 'active';
  authOwnerTesting.reset();
  machineStatusStore.resetForTests();
  peerAppUpdateStore.resetForTests();
  mobileWolStore.resetForTests();
  devices = listed;
  readings = [NOW, IDLE];
  readingIndex = 0;
  reply = (_deviceId, channel) => {
    if (channel === MACHINE_STATUS_CHANNEL) return machineStatus(readings[Math.min(readingIndex++, readings.length - 1)]);
    if (channel === PEER_APP_UPDATE_CHANNEL) {
      return { version: 1, state: 'up-to-date', currentVersion: '0.1.157', channelChecked: true };
    }
    return null;
  };
  link.invoke.mockReset();
  link.invoke.mockImplementation((deviceId: string, channel: string) => Promise.resolve(reply(deviceId, channel)));
  root = createRoot(document.createElement('div'));
});

afterEach(() => {
  unmount();
  resetAppForegroundStateForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  expect(app.listeners.size).toBe(0);
});

it('re-probes machine status every 15 s while the screen stays focused and the app is active', async () => {
  await render(true);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(1);
  expect(live.statuses.get('studio')).toMatchObject({ kind: 'ready', status: NOW, fetchedAt: START });

  await advance(14_999);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(1);
  await advance(1);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(2);
  expect(live.statuses.get('studio')).toMatchObject({ kind: 'ready', status: IDLE, fetchedAt: START + 15_000 });

  await advance(15_000);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(3);
  expect(live.statuses.get('studio')).toMatchObject({ kind: 'ready', status: IDLE, fetchedAt: START + 30_000 });
});

it('repeats only the machine status probe and leaves peer update and wake proxy probes one-shot', async () => {
  await render(true);
  expect(probesOn(PEER_APP_UPDATE_CHANNEL)).toBe(1);
  expect(probesOn(WOL_WAKE_CHANNEL)).toBe(1);

  await advance(45_000);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(4);
  expect(probesOn(PEER_APP_UPDATE_CHANNEL)).toBe(1);
  expect(probesOn(WOL_WAKE_CHANNEL)).toBe(1);
});

it('does not repeat the machine status probe for a desktop whose build does not support the channel', async () => {
  devices = [studio, { ...studio, deviceId: 'legacy', name: 'Legacy', appVersion: '0.1.100' }];
  const supported = reply;
  reply = (deviceId, channel) => (deviceId === 'legacy' && channel === MACHINE_STATUS_CHANNEL
    ? Promise.reject(new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'channel not allowed'))
    : supported(deviceId, channel));
  await render(true);
  expect(live.statuses.get('legacy')).toMatchObject({ kind: 'update-required', fetchedAt: START });
  expect(live.statuses.get('studio')).toMatchObject({ kind: 'ready', fetchedAt: START });

  await advance(45_000);
  expect(probesOn(MACHINE_STATUS_CHANNEL, 'legacy')).toBe(1);
  expect(live.statuses.get('legacy')).toMatchObject({ kind: 'update-required', fetchedAt: START });
  expect(probesOn(MACHINE_STATUS_CHANNEL, 'studio')).toBe(4);
  expect(live.statuses.get('studio')).toMatchObject({ kind: 'ready', status: IDLE, fetchedAt: START + 45_000 });
});

it('does not re-probe while the screen is unfocused and probes once when it is focused again', async () => {
  await render(true);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(1);

  await render(false);
  await advance(60_000);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(1);

  await render(true);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(2);
  await advance(14_999);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(2);
  await advance(1);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(3);
});

it('does not re-probe while the app is in the background and probes once when it returns to active', async () => {
  await render(true);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(1);

  setAppState('background');
  await advance(60_000);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(1);

  setAppState('active');
  await settle();
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(2);
  await advance(14_999);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(2);
  await advance(1);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(3);
});

it.each([
  { from: 5_000, back: 6_000, onReturn: 1 },
  { from: 14_000, back: 16_000, onReturn: 2 },
])('keeps re-probing after a transient background reading from $from ms to $back ms', async ({ from, back, onReturn }) => {
  await render(true);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(1);

  await advance(from);
  setAppState('background');
  await advance(back - from);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(1);
  setAppState('active');
  await settle();
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(onReturn);

  await advance(15_000);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(onReturn + 1);
  await advance(15_000);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(onReturn + 2);
  expect(live.statuses.get('studio')).toMatchObject({ kind: 'ready', status: IDLE });
});

it('does not start another machine status probe while the previous one is still running', async () => {
  const resolvers: ((value: unknown) => void)[] = [];
  reply = (_deviceId, channel) => (channel === MACHINE_STATUS_CHANNEL
    ? new Promise((resolve) => { resolvers.push(resolve); })
    : null);
  await render(true);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(1);
  expect(live.statuses.get('studio')).toEqual({ kind: 'loading' });

  await advance(45_000);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(1);
  expect(live.statuses.get('studio')).toEqual({ kind: 'loading' });

  await releasePending(resolvers);
  expect(live.statuses.get('studio')).toMatchObject({ kind: 'ready', status: NOW });

  await advance(15_000);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(2);
});

it('keeps at most four machine status requests in flight when the entry sweep outlasts the 15 s tick', async () => {
  devices = fleet;
  const held = holdStatusReads();
  await render(true);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(4);
  expect(held.peak()).toBe(4);

  await advance(10_000);
  await releaseInFlight(held);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(8);
  expect(held.peak()).toBe(4);

  await advance(5_000);
  expect(held.peak()).toBe(4);
  expect(held.pending()).toBe(4);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(8);
});

it('keeps at most four machine status requests in flight when a tick sweep outlasts the next tick', async () => {
  devices = fleet;
  await render(true);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(8);
  const held = holdStatusReads();

  await advance(15_000);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(12);
  expect(held.peak()).toBe(4);
  await advance(10_000);
  await releaseInFlight(held);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(16);
  expect(held.peak()).toBe(4);

  await advance(5_000);
  expect(held.peak()).toBe(4);
  expect(held.pending()).toBe(4);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(16);
});

it('probes again on the next tick after a skipped sweep has finished', async () => {
  devices = fleet;
  const held = holdStatusReads();
  await render(true);
  await advance(10_000);
  await releaseInFlight(held);
  await advance(5_000);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(8);
  expect(held.pending()).toBe(4);

  await advance(5_000);
  await releaseInFlight(held);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(8);
  expect(held.pending()).toBe(0);

  await advance(10_000);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(12);
  expect(held.peak()).toBe(4);
  await advance(10_000);
  await releaseInFlight(held);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(16);
  await advance(5_000);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(16);
  expect(held.peak()).toBe(4);
  await advance(5_000);
  await releaseInFlight(held);
  expect(held.pending()).toBe(0);
  await advance(10_000);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(20);
  expect(held.peak()).toBe(4);
});

it('does not start a re-probe tick while a pull-to-refresh sweep is still running', async () => {
  devices = fleet;
  await render(true);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(8);
  const held = holdStatusReads();
  let refreshing: Promise<void> | undefined;
  act(() => {
    refreshing = live.refreshLive();
  });
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(12);
  expect(held.peak()).toBe(4);

  await advance(10_000);
  await releaseInFlight(held);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(16);
  expect(held.peak()).toBe(4);

  await advance(5_000);
  expect(held.peak()).toBe(4);
  expect(held.pending()).toBe(4);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(16);
  await releaseInFlight(held);
  await expect(refreshing).resolves.toBeUndefined();
});

it('does not start a re-probe tick while the sweep started on re-focusing is still running', async () => {
  devices = fleet;
  const held = holdStatusReads();
  await render(true);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(4);

  await render(false);
  await render(true);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(4);
  await releaseInFlight(held);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(8);
  expect(held.peak()).toBe(4);

  await advance(15_000);
  expect(held.peak()).toBe(4);
  expect(held.pending()).toBe(4);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(8);
});

it('stops a re-probe batch that is still running when the screen unmounts', async () => {
  devices = desks;
  const resolvers: ((value: unknown) => void)[] = [];
  reply = (_deviceId, channel) => (channel === MACHINE_STATUS_CHANNEL
    ? new Promise((resolve) => { resolvers.push(resolve); })
    : null);
  await render(true);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(4);
  await releasePending(resolvers);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(6);
  await releasePending(resolvers);

  await advance(15_000);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(10);
  unmount();
  await releasePending(resolvers);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(10);

  await advance(60_000);
  expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(10);
  expect(app.listeners.size).toBe(0);
});

it('resumes probing when the platform layer promotes the app back to active without a raw app state event', async () => {
  const session = subscribeAppForegroundState(() => {});
  try {
    await render(true);
    expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(1);

    setAppState('background');
    await advance(20_000);
    expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(1);

    act(() => {
      expect(noteUserForegroundInteraction('touch')).toBe(true);
    });
    await settle();
    expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(2);

    await advance(15_000);
    expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(3);

    setAppState('active');
    await settle();
    expect(probesOn(MACHINE_STATUS_CHANNEL)).toBe(3);
  } finally {
    session.remove();
  }
});
