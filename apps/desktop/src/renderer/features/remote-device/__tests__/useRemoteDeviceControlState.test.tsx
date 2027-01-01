// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { MACHINE_STATUS_CHANNEL } from '@cindy/device-link';
import { APP_NOT_RUNNING_CONFIRM_MS } from '@cindy/maker-shared/app-not-running-devices';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appNotRunningDevicesStore } from '@/features/device-link/appNotRunningDevicesStore';
import { clearAllPeerUpstreamDisconnected, clearPeerUpstreamDisconnected, noteAppPush } from '@/features/device-link/remoteChannelBackoff';
import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import type { DeviceLinkDeviceView } from '../../../../shared/deviceLinkIpc';
import { useRemoteDeviceControlState } from '../useRemoteDeviceControlState';

const CLOSED = '[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED';
const devices = [{
  deviceId: 'mac', name: 'Mac', platform: 'darwin', appVersion: '1', online: true, isSelf: false,
  remoteControlEnabled: true, controlEnabled: true, remoteDesktopEnabled: true,
}] as unknown as DeviceLinkDeviceView[];
const status = (runningTasks: number) => ({
  capturedAt: '2027-01-01T00:00:00Z', cpu: { logicalCores: 8 }, memory: { totalBytes: 16 }, runningTasks,
});
let failure: string | null;
let sessionsReply: () => Promise<unknown>;
let statusReply: (() => Promise<unknown>) | null;
const answer = async (_id: string, channel: string): Promise<unknown> => {
  if (channel === 'local-db:sessions:list') return [];
  if (channel !== MACHINE_STATUS_CHANNEL) return sessionsReply();
  if (statusReply) return statusReply();
  if (failure) throw new Error(failure);
  return status(2);
};
const invoke = vi.fn(answer);
const marked = () => [...appNotRunningDevicesStore.getSnapshot()];
const statusReads = () => invoke.mock.calls.filter(([, channel]) => channel === MACHINE_STATUS_CHANNEL).length;
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  failure = null;
  sessionsReply = async () => ({ sessions: [] });
  statusReply = null;
  invoke.mockClear();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { deviceLink: { invoke } } });
});
afterEach(() => {
  appNotRunningDevicesStore.clearAll();
  revokedDevicesStore.clearAll();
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

it('still checks again while the remote desktop answer is slow', async () => {
  failure = CLOSED;
  sessionsReply = () => new Promise((resolve) => setTimeout(() => resolve({ sessions: [] }), 6_000));
  renderHook(() => useRemoteDeviceControlState(devices));
  await advance(APP_NOT_RUNNING_CONFIRM_MS);
  expect(statusReads()).toBe(2);
  expect(marked()).toEqual(['mac']);
  expect(invoke).toHaveBeenCalledTimes(3);
});

it('asks nothing more when the app answered before the second check', async () => {
  failure = CLOSED;
  renderHook(() => useRemoteDeviceControlState(devices));
  await advance(1_500);
  failure = null;
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  const asked = invoke.mock.calls.length;
  await advance(60_000);
  expect(invoke).toHaveBeenCalledTimes(asked);
  expect(marked()).toEqual([]);
});

it.each([
  ['answer', () => status(1)],
  ['upgrade notice', () => { throw new Error('[IPC_ERROR] CINDY_APP_UPGRADING'); }],
])('keeps the mark when an %s from before the failures arrives late', async (_name, reply) => {
  let release: () => void = () => {};
  statusReply = () => new Promise<void>((resolve) => { release = resolve; }).then(reply);
  const earlier = renderHook(() => useRemoteDeviceControlState(devices));
  await advance(0);
  earlier.unmount();
  statusReply = null;
  failure = CLOSED;
  renderHook(() => useRemoteDeviceControlState(devices));
  await advance(APP_NOT_RUNNING_CONFIRM_MS);
  expect(marked()).toEqual(['mac']);
  await act(async () => { release(); });
  expect(marked()).toEqual(['mac']);
});

it('believes the later question when an earlier one fails just before it is answered', async () => {
  failure = CLOSED;
  const view = renderHook(() => useRemoteDeviceControlState(devices));
  await advance(APP_NOT_RUNNING_CONFIRM_MS - 100);
  statusReply = () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error(CLOSED)), 220));
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  statusReply = () => new Promise((resolve) => setTimeout(() => resolve(status(2)), 220));
  await advance(100);
  expect(statusReads()).toBe(3);
  await advance(120);
  expect(marked()).toEqual(['mac']);
  await advance(100);
  expect(marked()).toEqual([]);
  expect(view.result.current.activityById.mac?.runningTasks).toBe(2);
});

it('keeps the running tasks found by the second check while the remote desktop answer is slow', async () => {
  failure = CLOSED;
  sessionsReply = () => new Promise((resolve) => setTimeout(() => resolve({ sessions: [] }), 6_000));
  const view = renderHook(() => useRemoteDeviceControlState(devices));
  await advance(APP_NOT_RUNNING_CONFIRM_MS - 1);
  failure = null;
  await advance(1);
  expect(statusReads()).toBe(2);
  await advance(2_000);
  expect(view.result.current.activityById.mac?.runningTasks).toBe(2);
});

it('still checks again when a task list asked for before the failure arrives after it', async () => {
  invoke.mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve([]), 900)));
  const listed = refreshRemoteDeviceSessions('mac', 'Mac', { maxAttempts: 1 });
  failure = CLOSED;
  renderHook(() => useRemoteDeviceControlState(devices));
  await advance(900);
  await expect(listed).resolves.toBe('ok');
  await advance(APP_NOT_RUNNING_CONFIRM_MS - 900);
  expect(statusReads()).toBe(2);
  expect(marked()).toEqual(['mac']);
});

it.each([
  ['before', 200],
  ['after', 500],
])('keeps the newer task count when the earlier count arrives %s it', async (_name, delay) => {
  failure = CLOSED;
  const view = renderHook(() => useRemoteDeviceControlState(devices));
  await advance(APP_NOT_RUNNING_CONFIRM_MS - 100);
  sessionsReply = () => new Promise((resolve) => setTimeout(() => resolve({ sessions: [] }), 2_000));
  statusReply = () => new Promise((resolve) => setTimeout(() => resolve(status(0)), delay));
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  statusReply = () => new Promise((resolve) => setTimeout(() => resolve(status(2)), 200));
  await advance(100);
  expect(statusReads()).toBe(3);
  await advance(3_000);
  expect(view.result.current.activityById.mac?.runningTasks).toBe(2);
});

it('drops the last task count once the app is known to be closed, but keeps remote desktop sessions', async () => {
  const session = { peerDeviceId: 'phone', kind: 'desktop', controlling: true, displayIds: [1], startedAt: 1 };
  sessionsReply = async () => ({ sessions: [session] });
  const view = renderHook(() => useRemoteDeviceControlState(devices));
  await advance(0);
  const sessions = view.result.current.activityById.mac?.sessions;
  expect(sessions).toHaveLength(1);
  failure = CLOSED;
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(view.result.current.activityById.mac?.runningTasks).toBe(2);
  await advance(APP_NOT_RUNNING_CONFIRM_MS);
  expect(marked()).toEqual(['mac']);
  expect(view.result.current.activityById.mac).toMatchObject({ runningTasks: null, sessions });
});

it.each([
  ['a push', async () => noteAppPush('mac')],
  ['its task list', async () => { await refreshRemoteDeviceSessions('mac', 'Mac', { maxAttempts: 1 }); }],
])('reads the task count again as soon as %s shows the app is back', async (_name, comeBack) => {
  failure = CLOSED;
  const view = renderHook(() => useRemoteDeviceControlState(devices));
  await advance(APP_NOT_RUNNING_CONFIRM_MS);
  expect(marked()).toEqual(['mac']);
  failure = null;
  const asked = statusReads();
  await act(comeBack);
  await advance(0);
  expect(marked()).toEqual([]);
  expect(view.result.current.activityById.mac?.runningTasks).toBe(2);
  expect(statusReads()).toBe(asked + 1);
});

it('keeps asking for the task count until it is answered, then stops', async () => {
  failure = CLOSED;
  const view = renderHook(() => useRemoteDeviceControlState(devices));
  await advance(APP_NOT_RUNNING_CONFIRM_MS);
  failure = '[DEVICE_LINK_INVOKE_TIMEOUT] timeout';
  act(() => noteAppPush('mac'));
  await advance(30_000);
  failure = null;
  statusReply = async () => status(0);
  const asked = statusReads();
  act(() => view.result.current.refreshActive());
  await advance(30_000);
  expect(view.result.current.activityById.mac?.runningTasks).toBe(0);
  act(() => view.result.current.refreshActive());
  await advance(0);
  expect(statusReads()).toBe(asked + 1);
});

it.each([
  ['an old task count', async () => status(9)],
  ['an old refusal', async () => { throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] not allowed'); }],
])('ignores %s asked for before the app was known to be closed', async (_name, oldReply) => {
  const view = renderHook(() => useRemoteDeviceControlState(devices));
  await advance(10_000);
  failure = CLOSED;
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await advance(APP_NOT_RUNNING_CONFIRM_MS - 100);
  statusReply = () => new Promise((resolve) => setTimeout(resolve, 1_000)).then(oldReply);
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  statusReply = null;
  await advance(100);
  expect(marked()).toEqual(['mac']);
  failure = '[DEVICE_LINK_INVOKE_TIMEOUT] timeout';
  act(() => noteAppPush('mac'));
  await advance(30_000);
  expect(view.result.current.activityById.mac?.runningTasks).toBeNull();
  failure = null;
  act(() => view.result.current.refreshActive());
  await advance(0);
  expect(view.result.current.activityById.mac?.runningTasks).toBe(2);
});

it('asks again on a later push when an earlier push overtook the task count', async () => {
  failure = CLOSED;
  const view = renderHook(() => useRemoteDeviceControlState(devices));
  await advance(APP_NOT_RUNNING_CONFIRM_MS);
  failure = null;
  statusReply = () => new Promise((resolve) => setTimeout(() => resolve(status(0)), 1_000));
  const asked = statusReads();
  act(() => noteAppPush('mac'));
  await advance(500);
  act(() => noteAppPush('mac'));
  await advance(1_000);
  act(() => noteAppPush('mac'));
  await advance(0);
  expect(statusReads()).toBe(asked + 1);
  statusReply = null;
  await advance(15_000);
  act(() => noteAppPush('mac'));
  await advance(0);
  expect(view.result.current.activityById.mac?.runningTasks).toBe(2);
  await advance(15_000);
  act(() => noteAppPush('mac'));
  await advance(0);
  expect(statusReads()).toBe(asked + 2);
});

it.each([
  ['the computer goes offline or is removed', () => clearPeerUpstreamDisconnected('mac')],
  ['the account changes', () => clearAllPeerUpstreamDisconnected()],
])('sends nothing when the mark is cleared because %s', async (_name, clear) => {
  failure = CLOSED;
  renderHook(() => useRemoteDeviceControlState(devices));
  await advance(APP_NOT_RUNNING_CONFIRM_MS);
  expect(marked()).toEqual(['mac']);
  const asked = invoke.mock.calls.length;
  act(clear);
  await advance(60_000);
  expect(marked()).toEqual([]);
  expect(invoke).toHaveBeenCalledTimes(asked);
});

it('stops asking a computer that revoked access and asks again once access is back', async () => {
  failure = CLOSED;
  const view = renderHook(() => useRemoteDeviceControlState(devices));
  await advance(APP_NOT_RUNNING_CONFIRM_MS);
  act(() => {
    clearPeerUpstreamDisconnected('mac');
    revokedDevicesStore.markRevoked('mac');
  });
  const asked = invoke.mock.calls.length;
  await advance(30_000);
  act(() => view.result.current.refreshActive());
  await advance(0);
  expect(invoke).toHaveBeenCalledTimes(asked);
  failure = null;
  act(() => {
    revokedDevicesStore.clearRevoked('mac');
    view.result.current.refreshActive();
  });
  await advance(0);
  expect(view.result.current.activityById.mac?.runningTasks).toBe(2);
});

it('stops checking once the device page closes', async () => {
  failure = CLOSED;
  const view = renderHook(() => useRemoteDeviceControlState(devices));
  await advance(0);
  view.unmount();
  await advance(60_000);
  expect(statusReads()).toBe(1);
});
