// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  DeviceLinkError,
  readWolPeerLinkIdentity,
  WOL_WAKE_CHANNEL,
  type DeviceView,
} from '@cindy/device-link';
import { toDeviceListItems } from '@/device-link/devices';
import { useDeviceManagement } from '@/device-link/useDeviceManagement';
import { useMultiDeviceLiveMonitoring } from '@/device-link/useDeviceLiveMonitoring';
import { mobileWolStore } from '@/device-link/wolStore';
import { __testing as authOwnerTesting } from '@/auth/authOwnerGeneration';

const link = vi.hoisted(() => ({
  wolProbes: 0,
  invoke: null as unknown as (deviceId: string, channel: string) => Promise<unknown>,
}));
const stores = vi.hoisted(() => ({
  identity: [] as unknown[],
  getDeviceIdentity() { return stores.identity; },
  setDeviceIdentity(items: unknown[]) { stores.identity = items; },
  clearRevoked() {},
}));
vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: () => ({ remove() {} }),
  },
}));
vi.mock('@/auth/secureStorage', () => ({ getSecureItem: vi.fn(), setSecureItem: vi.fn() }));
vi.mock('@/device-link/revokedDevicesStore', () => ({ revokedDevicesStore: stores }));
vi.mock('@/config/env', () => ({
  DEVICE_LINK_API_BASE_URL: 'https://relay.example.invalid',
  MOBILE_VISUAL_MOCK_ENABLED: false,
}));
vi.mock('@/device-link/remoteStatus', () => ({ formatRemoteError: (error: Error) => error.message }));
vi.mock('@/session/remoteSessionStore', () => ({ remoteSessionStore: stores }));
vi.mock('@/device-link/agentNetPreferences', () => ({
  getMobileAgentNetPreferences: () => ({ generation: 0 }),
  mobileAgentNetRequiresEncryption: () => false,
}));
const connection = { getConnectionEpoch: () => 4, getPeerLinkGeneration: () => 1 };
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({
    status: 'online',
    connectionEpoch: 4,
    invoke: link.invoke,
    getPeerLinkIdentity: (deviceId: string) => readWolPeerLinkIdentity({ connectionFor: () => connection }, deviceId),
  }),
}));

const legacyMac: DeviceView = {
  deviceId: 'legacy-mac',
  name: 'Studio',
  platform: 'darwin',
  appVersion: '0.1.157',
  lastSeenAt: null,
  online: true,
  busy: false,
  remoteControlEnabled: true,
  isSelf: false,
};
const sleepingPc: DeviceView = { ...legacyMac, deviceId: 'sleeping-pc', name: 'Office', platform: 'win32', online: false };
const apiFetch = vi.fn();
let root: Root;

function DeviceScreen() {
  const manager = useDeviceManagement(apiFetch, true, 'management');
  const rows = toDeviceListItems(manager.devices, Date.now());
  useMultiDeviceLiveMonitoring(rows, true, manager.loaded);
  return null;
}

async function openDeviceScreen(key: string) {
  await act(async () => {
    root.render(createElement(DeviceScreen, { key }));
    await vi.advanceTimersByTimeAsync(0);
  });
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  vi.setSystemTime(1_700_000_000_000);
  authOwnerTesting.reset();
  stores.identity = [];
  mobileWolStore.resetForTests();
  link.wolProbes = 0;
  link.invoke = vi.fn(async (_deviceId: string, channel: string) => {
    if (channel === WOL_WAKE_CHANNEL) {
      link.wolProbes += 1;
      throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', `channel '${WOL_WAKE_CHANNEL}' not allowed remotely`);
    }
    throw new Error('unavailable');
  });
  apiFetch.mockReset().mockResolvedValue({ devices: [legacyMac, sleepingPc] });
  root = createRoot(document.createElement('div'));
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

it('keeps the update-required verdict when the device screen opens again and first shows an empty list', async () => {
  await openDeviceScreen('first-visit');
  expect(apiFetch).toHaveBeenCalledTimes(1);
  expect(link.wolProbes).toBe(1);

  act(() => root.render(null));
  vi.advanceTimersByTime(60_000);
  await openDeviceScreen('second-visit');
  expect(apiFetch).toHaveBeenCalledTimes(2);
  expect(link.wolProbes).toBe(1);

  apiFetch.mockResolvedValue({ devices: [{ ...legacyMac, online: false }, sleepingPc] });
  act(() => root.render(null));
  vi.advanceTimersByTime(60_000);
  await openDeviceScreen('offline-visit');
  apiFetch.mockResolvedValue({ devices: [legacyMac, sleepingPc] });
  act(() => root.render(null));
  vi.advanceTimersByTime(60_000);
  await openDeviceScreen('back-online-visit');
  expect(link.wolProbes).toBe(2);
});
