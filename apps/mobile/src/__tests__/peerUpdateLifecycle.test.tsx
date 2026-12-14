// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DeviceLinkError, PEER_APP_UPDATE_CHANNEL, type DeviceView, type PeerAppUpdateRequest } from '@cindy/device-link';
import { useSingleDeviceLiveMonitoring } from '@/device-link/useDeviceLiveMonitoring';
import { peerAppUpdateStore } from '@/device-link/peerAppUpdateStore';

const fixture = vi.hoisted(() => ({
  link: {
    status: 'online',
    connectionEpoch: 1,
    peerEpoch: 1,
    peerOnline: true,
    invoke: vi.fn(),
    getPresenceAvailability: () => fixture.link.peerOnline,
    getDevicePresenceEpoch: () => fixture.link.peerEpoch,
  },
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => fixture.link }));

const device = {
  deviceId: 'qa-mac',
  online: true,
  remoteControlEnabled: true,
  isSelf: false,
  app: 'cindy',
  platform: 'darwin',
  appVersion: '2.3.1',
} as DeviceView;

let root: ReturnType<typeof createRoot>;
let result: ReturnType<typeof useSingleDeviceLiveMonitoring>;

function Probe({ focused }: { focused: boolean }) {
  result = useSingleDeviceLiveMonitoring(device, true, focused);
  return null;
}

async function render(focused = true) {
  await act(async () => root.render(createElement(Probe, { focused })));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  vi.setSystemTime(0);
  peerAppUpdateStore.resetForTests();
  Object.assign(fixture.link, { status: 'online', connectionEpoch: 1, peerEpoch: 1, peerOnline: true });
  fixture.link.invoke.mockReset();
  root = createRoot(document.createElement('div'));
});

afterEach(() => {
  act(() => root.unmount());
  peerAppUpdateStore.resetForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  { kind: 'target presence', fail: false },
  { kind: 'phone link', fail: false },
  { kind: 'phone link', fail: true },
])('rechecks after $kind reconnects (failed check: $fail)', async ({ kind, fail }) => {
  const trace: unknown[] = [];
  let restarted = false;
  let releaseInitialRefresh: ((reply: unknown) => void) | undefined;
  let deferTerminalStatus = false;
  const available = (currentVersion: string, targetVersion: string) => ({
    version: 1, state: 'available', channelChecked: true, currentVersion, targetVersion,
  });
  fixture.link.invoke.mockImplementation(async (_deviceId: string, channel: string, [request]: [PeerAppUpdateRequest]) => {
    if (channel !== PEER_APP_UPDATE_CHANNEL) return null;
    trace.push({ at: Date.now(), request });
    if (request.action === 'install') {
      return { version: 1, accepted: true, state: 'relaunching', targetVersion: '2.4.0' };
    }
    if (deferTerminalStatus && request.action === 'status' && !request.forceRefresh) {
      return new Promise((resolve) => { releaseInitialRefresh = resolve; });
    }
    if (restarted && fail) throw new DeviceLinkError('INVOKE_TIMEOUT', 'QA channel check failed');
    return restarted ? available('2.4.0', '2.5.0') : available('2.3.1', '2.4.0');
  });

  await render();
  expect(result.updateEntry).toMatchObject({ kind: 'available', targetVersion: '2.4.0' });
  await act(async () => {
    expect(await result.startUpdate('2.4.0', '2.3.1')).toMatchObject({ ok: true, state: 'relaunching' });
  });
  expect(result.updateEntry).toMatchObject({ kind: 'updating' });

  deferTerminalStatus = true;
  await act(async () => vi.advanceTimersByTimeAsync(4_000));
  expect(releaseInitialRefresh).toBeTypeOf('function');
  if (kind === 'target presence') {
    fixture.link.peerOnline = false;
    fixture.link.peerEpoch += 1;
  } else {
    fixture.link.status = 'reconnecting';
    fixture.link.connectionEpoch += 1;
  }
  trace.push({ at: Date.now(), offline: kind });
  await render();
  expect(result.updateEntry).toBeUndefined();
  await act(async () => {
    releaseInitialRefresh?.({ version: 1, state: 'up-to-date', currentVersion: '2.4.0', channelChecked: true });
    await vi.advanceTimersByTimeAsync(6_000);
  });
  expect(result.updateEntry).toBeUndefined();

  restarted = true;
  fixture.link.status = 'online';
  fixture.link.peerOnline = true;
  if (kind === 'target presence') fixture.link.peerEpoch += 1;
  else fixture.link.connectionEpoch += 1;
  trace.push({ at: Date.now(), online: kind });
  await render();

  expect(result.updateEntry).toMatchObject(fail
    ? { kind: 'unavailable', reason: 'INVOKE_TIMEOUT' }
    : { kind: 'available', currentVersion: '2.4.0', targetVersion: '2.5.0', verifiedAt: 10_000 });
  expect(trace).toEqual([
    { at: 0, request: { action: 'status', forceRefresh: true } },
    { at: 0, request: { action: 'install', expectedVersion: '2.4.0' } },
    { at: 4_000, request: { action: 'status' } },
    { at: 4_000, offline: kind },
    { at: 10_000, online: kind },
    { at: 10_000, request: { action: 'status', forceRefresh: true } },
  ]);
  if (process.env.CINDY_QA_LIFECYCLE_TRACE === '1') {
    console.info(JSON.stringify({ kind, trace, result: result.updateEntry }));
  }
});

it('keeps the result on an online return while manual checking shows feedback', async () => {
  const available = {
    version: 1, state: 'available', channelChecked: true, currentVersion: '2.3.1', targetVersion: '2.4.0',
  };
  let count = 0;
  let finish!: (reply: unknown) => void;
  fixture.link.invoke.mockImplementation(async (_deviceId: string, channel: string) => {
    if (channel !== PEER_APP_UPDATE_CHANNEL) return null;
    if (++count === 1) return available;
    return new Promise((resolve) => { finish = resolve; });
  });
  await render();
  await render(false);
  await render();
  expect(count).toBe(2);
  expect(result.updateEntry).toMatchObject({ kind: 'available', targetVersion: '2.4.0' });
  await act(async () => { finish({ ...available, targetVersion: '2.5.0' }); });
  expect(result.updateEntry).toMatchObject({ kind: 'available', targetVersion: '2.5.0' });

  await act(async () => { void result.checkUpdate(); });
  expect(result.updateEntry).toEqual({ kind: 'checking' });
  await act(async () => { finish(available); });
  expect(result.updateEntry).toMatchObject({ kind: 'available', targetVersion: '2.4.0' });
});
