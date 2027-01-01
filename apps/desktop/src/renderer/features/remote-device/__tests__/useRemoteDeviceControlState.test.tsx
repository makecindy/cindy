// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { MACHINE_STATUS_CHANNEL } from '@cindy/device-link';
import { APP_NOT_RUNNING_CONFIRM_MS } from '@cindy/maker-shared/app-not-running-devices';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appNotRunningDevicesStore } from '@/features/device-link/appNotRunningDevicesStore';
import type { DeviceLinkDeviceView } from '../../../../shared/deviceLinkIpc';
import { useRemoteDeviceControlState } from '../useRemoteDeviceControlState';

const CLOSED = '[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED';
const devices = [{
  deviceId: 'mac', name: 'Mac', platform: 'darwin', appVersion: '1', online: true, isSelf: false,
  remoteControlEnabled: true, controlEnabled: true, remoteDesktopEnabled: true,
}] as unknown as DeviceLinkDeviceView[];
let failure: string | null;
const invoke = vi.fn(async (_id: string, channel: string) => {
  if (channel !== MACHINE_STATUS_CHANNEL) return { sessions: [] };
  if (failure) throw new Error(failure);
  return { runningTasks: 2 };
});
const marked = () => [...appNotRunningDevicesStore.getSnapshot()];
const statusReads = () => invoke.mock.calls.filter(([, channel]) => channel === MACHINE_STATUS_CHANNEL).length;
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  failure = null;
  invoke.mockClear();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { deviceLink: { invoke } } });
});
afterEach(() => {
  appNotRunningDevicesStore.clearAll();
  vi.useRealTimers();
});

it('checks a closed app once more before marking it, then clears the mark when it answers', async () => {
  failure = CLOSED;
  const view = renderHook(() => useRemoteDeviceControlState(devices));
  await advance(0);
  expect(statusReads()).toBe(1);
  expect(marked()).toEqual([]);
  await advance(APP_NOT_RUNNING_CONFIRM_MS);
  expect(statusReads()).toBe(2);
  expect(marked()).toEqual(['mac']);
  await advance(60_000);
  expect(statusReads()).toBe(2);
  failure = null;
  act(() => view.result.current.refreshActive());
  await advance(0);
  expect(statusReads()).toBe(3);
  expect(marked()).toEqual([]);
});

it.each([
  ['the app is upgrading', '[IPC_ERROR] CINDY_APP_UPGRADING'],
  ['another computer behind it has its app closed', '[IPC_ERROR] [REMOTE_AGENT_UNAVAILABLE] CINDY_UPSTREAM_DISCONNECTED'],
  ['the request timed out', '[DEVICE_LINK_INVOKE_TIMEOUT] timeout'],
])('neither marks nor checks again when %s', async (_name, message) => {
  failure = message;
  renderHook(() => useRemoteDeviceControlState(devices));
  await advance(60_000);
  expect(statusReads()).toBe(1);
  expect(marked()).toEqual([]);
});

it('stops checking once the device page closes', async () => {
  failure = CLOSED;
  const view = renderHook(() => useRemoteDeviceControlState(devices));
  await advance(0);
  view.unmount();
  await advance(60_000);
  expect(statusReads()).toBe(1);
});
