// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { mockSharingVaultState } from './sharedTaskRelay';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { applySecondaryWindowAssignment } from '@/lib/secondaryWindow';
import { clearSharedTaskHostRemoteDisabled } from '../sharedTaskVisibility';
import { _resetRemoteConnectionV2ForTests } from '@/features/remote-connection-v2/useRemoteConnectionV2';
import { OwnedSharedTasksProvider } from '../OwnedSharedTasksProvider';
import { notifySharedTaskMembershipChanged, useSharedTaskTasks } from '../useSharedTaskTasks';
import { acknowledgeSharedTaskCompletion, applyRemoteSessionActivity, clearRemoteSessionActivity, getRemoteSessionActivity } from '../remoteSessionActivityStore';

const state = vi.hoisted(() => ({
  account: vi.fn(), openLink: vi.fn(), closeLink: vi.fn(), invoke: vi.fn(),
  subscribe: vi.fn(), unsubscribe: vi.fn(), setSessions: vi.fn(), removeDevice: vi.fn(),
  disconnected: vi.fn(), bind: vi.fn(), reset: vi.fn(),
  deviceIds: vi.fn<() => string[]>(), rawSessions: vi.fn(), status: undefined as undefined | ((state: { status: string }) => void),
  peerReset: undefined as undefined | ((event: { deviceId: string; offline?: boolean }) => void),
  peerReopened: undefined as undefined | ((event: { deviceId: string }) => void),
  hostSession: undefined as undefined | ((event: { deviceId: string; connected: boolean }) => void),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ isAuthenticated: true, dataOwnerId: 'guest', dataOwnerRecoveryEpoch: 0 }) }));
vi.mock('@/lib/sessionsStore', () => ({ sessionsStore: { findById: vi.fn() } }));
vi.mock('@/lib/sessionService', () => ({ get: vi.fn() }));
vi.mock('../remoteProjectsStore', () => ({ remoteProjectsStore: {
  getAllDeviceIds: () => state.deviceIds() ?? [], getDeviceSessions: state.rawSessions, setDeviceSessions: state.setSessions,
  removeDevice: state.removeDevice, markDeviceDisconnected: state.disconnected,
} }));
vi.mock('@/lib/remoteDataOwnerPushFence', () => ({ bindSharedTaskPushOwner: state.bind, resetRemoteDataOwnerPushFence: state.reset }));

const task = { sharedTaskId: 'share', sessionId: 'task', ownerAccountId: 'host', hostDeviceId: 'desktop', title: 'Shared task', revision: 1 };
const peer = sharedTaskHostPeer(task.sharedTaskId, task.hostDeviceId);
let root: Root;
function Probe() { useSharedTaskTasks(); return null; }
async function render() { await act(async () => root.render(createElement(Probe))); }
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  _resetRemoteConnectionV2ForTests();
  vi.useFakeTimers(); vi.resetAllMocks(); setDataOwnerGeneration('guest');
  clearRemoteSessionActivity();
  state.account.mockImplementation(async command => command.action === 'list' ? [task] : {});
  state.openLink.mockResolvedValue(undefined); state.closeLink.mockResolvedValue(undefined);
  state.subscribe.mockResolvedValue(undefined); state.unsubscribe.mockResolvedValue(undefined);
  state.rawSessions.mockReturnValue([]);
  Object.assign(window, { electronAPI: { sharedTask: { account: state.account }, deviceLink: {
    openLink: state.openLink, closeLink: state.closeLink, invoke: state.invoke,
    subscribe: state.subscribe, unsubscribe: state.unsubscribe,
    onStatusChanged: (listener: typeof state.status) => { state.status = listener; return () => { state.status = undefined; }; },
    onPeerLinkReset: (listener: typeof state.peerReset) => { state.peerReset = listener; return () => { state.peerReset = undefined; }; },
    onPeerLinkReopened: (listener: typeof state.peerReopened) => { state.peerReopened = listener; return () => { state.peerReopened = undefined; }; },
    onSharedTaskHostSession: (listener: typeof state.hostSession) => { state.hostSession = listener; return () => { state.hostSession = undefined; }; },
  } } });
  root = createRoot(document.createElement('div'));
});
afterEach(async () => { await act(async () => root.unmount()); _resetRemoteConnectionV2ForTests(); vi.useRealTimers(); });

it.each(['cindy-make', 'cindy-make-merge'])('leaves a restored %s membership before publishing its session', async source => {
  state.invoke.mockResolvedValue({ id: task.sessionId, source });
  await render();
  expect(state.account).toHaveBeenCalledWith({ action: 'leave', sharedTaskId: task.sharedTaskId });
  expect(state.closeLink).toHaveBeenCalledExactlyOnceWith(peer);
  expect(state.removeDevice).toHaveBeenCalledExactlyOnceWith(peer);
  expect(state.reset).toHaveBeenCalledExactlyOnceWith(peer);
  expect(state.setSessions).not.toHaveBeenCalled();
});

it('keeps ordinary shared task restoration unchanged', async () => {
  const session = { id: task.sessionId, source: 'desktop' };
  state.invoke.mockResolvedValue(session);
  await render();
  expect(state.setSessions).toHaveBeenCalledExactlyOnceWith(peer, task.title, [session]);
  expect(state.account).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'leave' }));
  expect(state.closeLink).not.toHaveBeenCalled();
});

it.each(['offline', 'reset', 'reopened'])('forgets only legacy read completions on peer %s', async event => {
  state.invoke.mockResolvedValue({ id: task.sessionId, source: 'desktop' });
  await render();
  const other = sharedTaskHostPeer('other-share', 'other-host');
  const legacy = { sessionId: task.sessionId, phase: 'completed', compactDetail: '', attention: true };
  const tokened = { ...legacy, sessionId: 'tokened', completionToken: 'turn-1' };
  const running = { ...legacy, sessionId: 'running', phase: 'running', attention: false };
  for (const [device, activity] of [[peer, legacy], [other, legacy], [peer, tokened], [peer, running]] as const) {
    applyRemoteSessionActivity(device, activity);
    acknowledgeSharedTaskCompletion(activity.sessionId, device);
  }
  applyRemoteSessionActivity(peer, legacy);
  expect(getRemoteSessionActivity(task.sessionId, peer)).toBeUndefined();
  await act(async () => {
    if (event === 'reopened') state.peerReopened?.({ deviceId: peer });
    else state.peerReset?.({ deviceId: peer, offline: event === 'offline' });
  });
  applyRemoteSessionActivity(peer, legacy);
  applyRemoteSessionActivity(other, legacy);
  applyRemoteSessionActivity(peer, tokened);
  expect(getRemoteSessionActivity(task.sessionId, peer)?.attention).toBe(true);
  expect(getRemoteSessionActivity(task.sessionId, other)).toBeUndefined();
  expect(getRemoteSessionActivity('tokened', peer)).toBeUndefined();
  expect(getRemoteSessionActivity('running', peer)?.phase).toBe('running');
  acknowledgeSharedTaskCompletion(task.sessionId, peer);
  applyRemoteSessionActivity(peer, legacy);
  expect(getRemoteSessionActivity(task.sessionId, peer)).toBeUndefined();
});

it('keeps only an already joined pending host, then removes it on confirmed absence', async () => {
  const other = sharedTaskHostPeer(task.sharedTaskId, 'old-desktop');
  state.deviceIds.mockReturnValue([peer, other]);
  state.account.mockResolvedValueOnce({ sharedTasks: [], pendingGuestPeers: [peer] });
  await render();
  expect(state.account).toHaveBeenCalledExactlyOnceWith({ action: 'list', includePendingGuests: true });
  expect(state.removeDevice).toHaveBeenCalledExactlyOnceWith(other);
  expect(state.closeLink).toHaveBeenCalledExactlyOnceWith(other);
  expect(state.reset).not.toHaveBeenCalledWith(peer);
  expect(state.openLink).not.toHaveBeenCalled();
  expect(state.subscribe).not.toHaveBeenCalled();
  expect(state.setSessions).not.toHaveBeenCalled();
  state.deviceIds.mockReturnValue([peer]);
  state.account.mockResolvedValueOnce({ sharedTasks: [], pendingGuestPeers: [] });
  await act(async () => { notifySharedTaskMembershipChanged(); });
  expect(state.removeDevice).toHaveBeenLastCalledWith(peer);
  expect(state.closeLink).toHaveBeenLastCalledWith(peer);
  expect(state.reset).toHaveBeenCalledWith(peer);
});

it('does not recreate an already removed task from a pending guest marker', async () => {
  state.account.mockResolvedValueOnce({ sharedTasks: [], pendingGuestPeers: [peer] });
  await render();
  expect(state.openLink).not.toHaveBeenCalled();
  expect(state.invoke).not.toHaveBeenCalled();
  expect(state.setSessions).not.toHaveBeenCalled();
});

it('leaves a known hidden membership without waiting for its offline host', async () => {
  state.rawSessions.mockReturnValue([{ id: task.sessionId, source: 'cindy-make' }]);
  state.invoke.mockRejectedValue(new Error('offline'));
  await render();
  expect(state.account).toHaveBeenCalledWith({ action: 'leave', sharedTaskId: task.sharedTaskId });
  expect(state.closeLink).toHaveBeenCalledExactlyOnceWith(peer);
  expect(state.openLink).not.toHaveBeenCalled();
  expect(state.invoke).not.toHaveBeenCalled();
});

it('does not revoke a membership using mismatched task metadata', async () => {
  state.invoke.mockResolvedValue({ id: 'another-task', source: 'cindy-make' });
  await render();
  expect(state.account).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'leave' }));
  expect(state.setSessions).not.toHaveBeenCalled();
  expect(state.disconnected).toHaveBeenCalledWith(peer);
});

it('keeps another shared task on the same host connected while leaving Make', async () => {
  const ordinary = { ...task, sharedTaskId: 'ordinary-share', sessionId: 'ordinary-task' };
  state.account.mockImplementation(async command => command.action === 'list' ? [task, ordinary] : {});
  state.invoke.mockImplementation(async (_peer, _channel, [sessionId]) => ({ id: sessionId, source: sessionId === task.sessionId ? 'cindy-make' : 'desktop' }));
  await render();
  expect(state.closeLink).toHaveBeenCalledExactlyOnceWith(peer);
  expect(state.removeDevice).toHaveBeenCalledExactlyOnceWith(peer);
  expect(state.setSessions).toHaveBeenCalledExactlyOnceWith(sharedTaskHostPeer(ordinary.sharedTaskId, ordinary.hostDeviceId), ordinary.title, [{ id: ordinary.sessionId, source: 'desktop' }]);
  expect(state.account.mock.calls.filter(([command]) => command.action === 'leave')).toEqual([[{ action: 'leave', sharedTaskId: task.sharedTaskId }]]);
});

it('retries a failed disabled membership leave on the next authority poll', async () => {
  const account = state.account.getMockImplementation()!;
  let failed = false;
  state.account.mockImplementation(async command => {
    if (command.action === 'leave' && !failed) { failed = true; throw new Error('offline'); }
    return account(command);
  });
  state.invoke.mockResolvedValue({ id: task.sessionId, source: 'cindy-make' });
  await render();
  expect(state.closeLink).not.toHaveBeenCalled();
  expect(state.setSessions).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(state.account.mock.calls.filter(([command]) => command.action === 'leave')).toHaveLength(2);
  expect(state.closeLink).toHaveBeenCalledExactlyOnceWith(peer);
  expect(state.setSessions).not.toHaveBeenCalled();
});

it('does not revoke a membership using an old account metadata response', async () => {
  let finish!: (session: unknown) => void;
  state.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render();
  await act(async () => { setDataOwnerGeneration('other'); finish({ id: task.sessionId, source: 'cindy-make' }); });
  expect(state.account).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'leave' }));
  expect(state.closeLink).not.toHaveBeenCalled();
  expect(state.setSessions).not.toHaveBeenCalled();
});

it('does not clean up a new account after a late disabled membership leave response', async () => {
  const account = state.account.getMockImplementation()!;
  let finish!: (value: unknown) => void;
  state.account.mockImplementation(command => command.action === 'leave' ? new Promise(resolve => { finish = resolve; }) : account(command));
  state.invoke.mockResolvedValue({ id: task.sessionId, source: 'cindy-make' });
  await render();
  await act(async () => { setDataOwnerGeneration('other'); finish({}); });
  expect(state.closeLink).not.toHaveBeenCalled();
  expect(state.removeDevice).not.toHaveBeenCalled();
  expect(state.setSessions).not.toHaveBeenCalled();
});

it('rereads the guest directory on join, reconnect and return instead of a fixed 5 s poll', async () => {
  state.invoke.mockResolvedValue({ id: task.sessionId, source: 'desktop' });
  const lists = () => state.account.mock.calls.filter(([command]) => command.action === 'list').length;
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(29_999));
  expect(lists()).toBe(1);
  await act(async () => { notifySharedTaskMembershipChanged(); });
  expect(lists()).toBe(2);
  await act(async () => { state.status?.({ status: 'online' }); });
  expect(lists()).toBe(3);
  expect(state.account.mock.calls.filter(([command]) => command.action === 'list').map(([command]) => command.fresh))
    .toEqual([undefined, true, true]);
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000));
  expect(lists()).toBe(3);
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(lists()).toBe(4);
});

it('cools down REMOTE_DISABLED joined peers across 30s polls and recovers on presence re-enable', async () => {
  let presenceListener: ((snap: { deviceId: string; online: boolean; remoteControlEnabled: boolean }) => void) | undefined;
  Object.assign(window.electronAPI.deviceLink, {
    onPresenceChanged: (listener: typeof presenceListener) => {
      presenceListener = listener;
      return () => { presenceListener = undefined; };
    },
  });
  const healthy = { ...task, sharedTaskId: 'healthy-share', sessionId: 'healthy-task', hostDeviceId: 'healthy-host', title: 'Healthy shared task' };
  const healthyPeer = sharedTaskHostPeer(healthy.sharedTaskId, healthy.hostDeviceId);
  state.account.mockImplementation(async command => command.action === 'list' ? [task, healthy] : {});
  let disabled = true;
  state.invoke.mockImplementation(async (targetPeer: string, _channel: string, [sessionId]: [string]) => {
    if (targetPeer === peer && disabled) {
      throw new Error('[DEVICE_LINK_REMOTE_DISABLED] remote control is disabled by the target');
    }
    return { id: sessionId, source: 'desktop' };
  });

  await render();
  const disabledCalls = () => state.invoke.mock.calls.filter(([targetPeer]) => targetPeer === peer).length;
  const healthyCalls = () => state.invoke.mock.calls.filter(([targetPeer]) => targetPeer === healthyPeer).length;
  expect(disabledCalls()).toBe(1);
  expect(healthyCalls()).toBe(1);
  expect(state.disconnected).toHaveBeenCalledWith(peer);
  expect(state.setSessions).toHaveBeenCalledWith(healthyPeer, healthy.title, [{ id: healthy.sessionId, source: 'desktop' }]);

  await act(async () => vi.advanceTimersByTimeAsync(90_000));
  expect(disabledCalls()).toBe(1);
  expect(healthyCalls()).toBeGreaterThan(1);

  disabled = false;
  await act(async () => {
    presenceListener?.({ deviceId: task.hostDeviceId, online: true, remoteControlEnabled: true });
    await Promise.resolve();
  });
  expect(disabledCalls()).toBe(2);
  expect(state.setSessions).toHaveBeenCalledWith(peer, task.title, [{ id: task.sessionId, source: 'desktop' }]);
});

it('isolates per-host recovery without bypassing other disabled hosts and uses sessionSource fast-path', async () => {
  let presenceListener: ((snap: { deviceId: string; online: boolean; remoteControlEnabled: boolean }) => void) | undefined;
  Object.assign(window.electronAPI.deviceLink, {
    onPresenceChanged: (listener: typeof presenceListener) => {
      presenceListener = listener;
      return () => { presenceListener = undefined; };
    },
  });
  const taskB = { ...task, sharedTaskId: 'share-b', sessionId: 'task-b', hostDeviceId: 'desktop-b', title: 'Host B share' };
  const hiddenByServer = { ...task, sharedTaskId: 'share-hidden', sessionId: 'task-hidden', hostDeviceId: 'desktop-c', title: 'Hidden', sessionSource: 'cindy-make' };
  const peerB = sharedTaskHostPeer(taskB.sharedTaskId, taskB.hostDeviceId);
  const peerHidden = sharedTaskHostPeer(hiddenByServer.sharedTaskId, hiddenByServer.hostDeviceId);
  state.account.mockImplementation(async command => command.action === 'list' ? [task, taskB, hiddenByServer] : {});
  let hostADisabled = true;
  state.invoke.mockImplementation(async (targetPeer: string, _channel: string, [sessionId]: [string]) => {
    if (targetPeer === peer && hostADisabled) {
      throw new Error('[DEVICE_LINK_REMOTE_DISABLED] remote control is disabled');
    }
    if (targetPeer === peerB) {
      throw new Error('[DEVICE_LINK_ACCESS_REVOKED] access revoked');
    }
    return { id: sessionId, source: 'desktop' };
  });

  await render();
  const callsFor = (target: string) => state.invoke.mock.calls.filter(([p]) => p === target).length;
  expect(callsFor(peer)).toBe(1);
  expect(callsFor(peerB)).toBe(1);
  expect(state.account).toHaveBeenCalledWith({ action: 'leave', sharedTaskId: hiddenByServer.sharedTaskId });
  expect(state.openLink).not.toHaveBeenCalledWith(peerHidden);
  expect(callsFor(peerHidden)).toBe(0);

  hostADisabled = false;
  await act(async () => {
    presenceListener?.({ deviceId: task.hostDeviceId, online: true, remoteControlEnabled: true });
    await Promise.resolve();
  });
  expect(callsFor(peer)).toBe(2);
  expect(callsFor(peerB)).toBe(1);
  expect(state.setSessions).toHaveBeenCalledWith(peer, task.title, [{ id: task.sessionId, source: 'desktop' }]);

  state.invoke.mockImplementation(async (_targetPeer: string, _channel: string, [sessionId]: [string]) => ({
    id: sessionId,
    source: 'desktop',
  }));
  await act(async () => {
    expect(clearSharedTaskHostRemoteDisabled(taskB.hostDeviceId)).toBe(true);
    await Promise.resolve();
  });
  expect(callsFor(peerB)).toBe(2);
  expect(state.setSessions).toHaveBeenCalledWith(peerB, taskB.title, [{ id: taskB.sessionId, source: 'desktop' }]);
});

const routedLinkNotConnected = "Error invoking remote method 'device-link:open-link': Error: [DEVICE_LINK_NOT_CONNECTED] not online within 1500ms";

it.each([
  { online: false, remoteControlEnabled: true },
  { online: true, remoteControlEnabled: false },
])('keeps a joined peer in backoff on busy broadcasts and retries after host recovery from %j', async unavailable => {
  let presenceListener: ((snap: { deviceId: string; online: boolean; remoteControlEnabled: boolean; busy: boolean }) => void) | undefined;
  Object.assign(window.electronAPI.deviceLink, {
    onPresenceChanged: (listener: typeof presenceListener) => {
      presenceListener = listener;
      return () => { presenceListener = undefined; };
    },
  });
  const online = { deviceId: task.hostDeviceId, online: true, remoteControlEnabled: true, busy: false };
  state.openLink.mockRejectedValue(new Error(routedLinkNotConnected));
  state.invoke.mockResolvedValue({ id: task.sessionId, source: 'desktop' });

  await render();
  expect(state.openLink).toHaveBeenCalledExactlyOnceWith(peer);
  await act(async () => { presenceListener?.(online); });
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  await act(async () => { presenceListener?.({ ...online, busy: true }); });
  expect(state.openLink).toHaveBeenCalledTimes(1);

  state.openLink.mockResolvedValue(undefined);
  await act(async () => { presenceListener?.({ ...online, ...unavailable }); });
  expect(state.openLink).toHaveBeenCalledTimes(1);
  await act(async () => { presenceListener?.(online); });
  expect(state.openLink).toHaveBeenCalledTimes(2);
  expect(state.setSessions).toHaveBeenCalledExactlyOnceWith(peer, task.title, [{ id: task.sessionId, source: 'desktop' }]);
});

it('backs off openLink for a joined peer that stays NOT_CONNECTED and resumes on relay online and peer reopen', async () => {
  const healthy = { ...task, sharedTaskId: 'healthy-share', sessionId: 'healthy-task', hostDeviceId: 'healthy-host', title: 'Healthy shared task' };
  const healthyPeer = sharedTaskHostPeer(healthy.sharedTaskId, healthy.hostDeviceId);
  state.account.mockImplementation(async command => command.action === 'list' ? [task, healthy] : {});
  let unreachable = true;
  state.openLink.mockImplementation(async (target: string) => {
    if (target === peer && unreachable) throw new Error(routedLinkNotConnected);
  });
  state.invoke.mockImplementation(async (_target: string, _channel: string, [sessionId]: [string]) => ({ id: sessionId, source: 'desktop' }));
  const opens = () => state.openLink.mock.calls.filter(([target]) => target === peer).length;
  const healthyReads = () => state.invoke.mock.calls.filter(([target]) => target === healthyPeer).length;

  await render();
  expect(opens()).toBe(1);
  expect(state.disconnected).toHaveBeenCalledWith(peer);
  await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000));
  expect(opens()).toBe(4);
  expect(healthyReads()).toBe(21);

  await act(async () => { state.status?.({ status: 'online' }); });
  expect(opens()).toBe(5);
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(opens()).toBe(5);

  unreachable = false;
  await act(async () => { state.peerReopened?.({ deviceId: peer }); });
  expect(opens()).toBe(6);
  expect(state.setSessions).toHaveBeenCalledWith(peer, task.title, [{ id: task.sessionId, source: 'desktop' }]);
});

const hostOffline = "Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_DEVICE_OFFLINE] DEVICE_OFFLINE";

it('backs off session reads for hosts whose session was lost and reads at once when each session is back', async () => {
  const second = { ...task, sharedTaskId: 'second-share', sessionId: 'second-task', hostDeviceId: 'second-host', title: 'Second shared task' };
  const healthy = { ...task, sharedTaskId: 'healthy-share', sessionId: 'healthy-task', hostDeviceId: 'healthy-host', title: 'Healthy shared task' };
  const secondPeer = sharedTaskHostPeer(second.sharedTaskId, second.hostDeviceId);
  const healthyPeer = sharedTaskHostPeer(healthy.sharedTaskId, healthy.hostDeviceId);
  state.account.mockImplementation(async command => command.action === 'list' ? [task, second, healthy] : {});
  const offline = new Set<string>();
  state.invoke.mockImplementation(async (target: string, _channel: string, [sessionId]: [string]) => {
    if (offline.has(target)) throw new Error(hostOffline);
    return { id: sessionId, source: 'desktop' };
  });
  const reads = (target: string) => state.invoke.mock.calls.filter(([called]) => called === target).length;

  await render();
  expect([peer, secondPeer, healthyPeer].map(reads)).toEqual([1, 1, 1]);
  offline.add(peer); offline.add(secondPeer);
  await act(async () => { for (const target of [peer, secondPeer]) state.hostSession?.({ deviceId: target, connected: false }); });
  await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000));
  expect([peer, secondPeer, healthyPeer].map(reads)).toEqual([5, 5, 21]);
  expect(state.disconnected).toHaveBeenCalledWith(peer);

  offline.delete(peer);
  state.setSessions.mockClear();
  await act(async () => { state.hostSession?.({ deviceId: peer, connected: true }); });
  expect([peer, secondPeer].map(reads)).toEqual([6, 5]);
  expect(state.setSessions).toHaveBeenCalledWith(peer, task.title, [{ id: task.sessionId, source: 'desktop' }]);
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(reads(peer)).toBe(7);
});

it.each(['session', 'link'])('ignores an offline failure that settles after the host %s came back', async signal => {
  let mode: 'online' | 'offline' | 'pending' = 'online';
  let failPending!: (error: Error) => void;
  state.invoke.mockImplementation((_target: string, _channel: string, [sessionId]: [string]) => {
    if (mode === 'pending') return new Promise((_resolve, reject) => { failPending = reject; });
    return mode === 'offline' ? Promise.reject(new Error(hostOffline)) : Promise.resolve({ id: sessionId, source: 'desktop' });
  });
  await render();
  mode = 'offline';
  await act(async () => { state.hostSession?.({ deviceId: peer, connected: false }); });
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  mode = 'pending';
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(state.invoke).toHaveBeenCalledTimes(3);
  state.setSessions.mockClear();
  mode = 'online';
  await act(async () => {
    if (signal === 'session') state.hostSession?.({ deviceId: peer, connected: true });
    else state.peerReopened?.({ deviceId: peer });
  });
  await act(async () => { failPending(new Error(hostOffline)); });
  expect(state.invoke).toHaveBeenCalledTimes(4);
  expect(state.setSessions).toHaveBeenCalledWith(peer, task.title, [{ id: task.sessionId, source: 'desktop' }]);
});

it.each(['never linked', 'joined without a session signal'])('keeps the 30 second probe for an offline host that is %s', async kind => {
  const online = async () => ({ id: task.sessionId, source: 'desktop' });
  const failing = kind === 'never linked' ? state.openLink : state.invoke;
  state.invoke.mockImplementation(online);
  if (kind === 'never linked') failing.mockRejectedValue(new Error(hostOffline));
  await render();
  failing.mockRejectedValue(new Error(hostOffline));
  await act(async () => vi.advanceTimersByTimeAsync(5 * 60_000));
  expect(failing).toHaveBeenCalledTimes(11);
  state.setSessions.mockClear();
  state.openLink.mockResolvedValue(undefined);
  state.invoke.mockImplementation(online);
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(state.setSessions).toHaveBeenCalledExactlyOnceWith(peer, task.title, [{ id: task.sessionId, source: 'desktop' }]);
});

it('reads a host that was unreachable from the start as soon as its session is ready', async () => {
  state.openLink.mockRejectedValue(new Error('[DEVICE_LINK_NOT_CONNECTED] peer unreachable'));
  state.invoke.mockResolvedValue({ id: task.sessionId, source: 'desktop' });
  await render();
  state.openLink.mockClear();
  state.openLink.mockResolvedValue(undefined);
  await act(async () => { state.hostSession?.({ deviceId: peer, connected: true }); });
  expect(state.openLink).toHaveBeenCalledExactlyOnceWith(peer);
  expect(state.setSessions).toHaveBeenCalledExactlyOnceWith(peer, task.title, [{ id: task.sessionId, source: 'desktop' }]);
});

it('keeps backing off a lost host after this computer reports online again', async () => {
  state.invoke.mockResolvedValue({ id: task.sessionId, source: 'desktop' });
  await render();
  state.invoke.mockRejectedValue(new Error(hostOffline));
  await act(async () => { state.hostSession?.({ deviceId: peer, connected: false }); });
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  state.invoke.mockClear();
  await act(async () => { state.status?.({ status: 'online' }); });
  expect(state.invoke).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000));
  expect(state.invoke).toHaveBeenCalledTimes(4);
});

it('does not carry an offline backoff into a remounted task list', async () => {
  state.invoke.mockResolvedValue({ id: task.sessionId, source: 'desktop' });
  await render();
  state.invoke.mockRejectedValue(new Error(hostOffline));
  await act(async () => { state.hostSession?.({ deviceId: peer, connected: false }); });
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  await act(async () => root.unmount());
  state.openLink.mockClear();
  root = createRoot(document.createElement('div'));
  await render();
  expect(state.openLink).toHaveBeenCalledExactlyOnceWith(peer);
});

it.each(['DEVICE_LINK_NOT_CONNECTED', 'DEVICE_LINK_LINK_NOT_OPEN'])('keeps an existing %s backoff in a remounted task list', async code => {
  state.invoke.mockResolvedValue({ id: task.sessionId, source: 'desktop' });
  await render();
  state.invoke.mockRejectedValue(new Error(hostOffline));
  await act(async () => { state.hostSession?.({ deviceId: peer, connected: false }); });
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  state.invoke.mockRejectedValue(new Error(`[${code}] peer unreachable`));
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(state.invoke).toHaveBeenCalledTimes(3);
  await act(async () => root.unmount());
  state.openLink.mockClear();
  root = createRoot(document.createElement('div'));
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(90_000));
  expect(state.openLink).not.toHaveBeenCalled();
});

it('does not carry an offline backoff into a remounted task list for a host that never linked', async () => {
  state.openLink.mockRejectedValue(new Error(hostOffline));
  state.invoke.mockResolvedValue({ id: task.sessionId, source: 'desktop' });
  await render();
  await act(async () => { state.hostSession?.({ deviceId: peer, connected: false }); });
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(state.openLink).toHaveBeenCalledTimes(2);
  await act(async () => root.unmount());
  state.openLink.mockReset().mockResolvedValue(undefined);
  root = createRoot(document.createElement('div'));
  await render();
  expect(state.openLink).toHaveBeenCalledExactlyOnceWith(peer);
  expect(state.setSessions).toHaveBeenCalledExactlyOnceWith(peer, task.title, [{ id: task.sessionId, source: 'desktop' }]);
});

it.each([
  ['DEVICE_LINK_NOT_CONNECTED', 'session'], ['DEVICE_LINK_LINK_NOT_OPEN', 'session'],
  ['DEVICE_LINK_NOT_CONNECTED', 'link'], ['DEVICE_LINK_LINK_NOT_OPEN', 'link'],
])('does not back off on a %s failure that settles after the host %s came back', async (code, signal) => {
  let failPending!: (error: Error) => void;
  state.openLink.mockImplementationOnce(() => new Promise((_resolve, reject) => { failPending = reject; }));
  state.invoke.mockResolvedValue({ id: task.sessionId, source: 'desktop' });
  await render();
  await act(async () => {
    if (signal === 'session') state.hostSession?.({ deviceId: peer, connected: true });
    else state.peerReopened?.({ deviceId: peer });
  });
  await act(async () => { failPending(new Error(`[${code}] peer unreachable`)); });
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(state.openLink).toHaveBeenCalledTimes(2);
  expect(state.setSessions).toHaveBeenCalledExactlyOnceWith(peer, task.title, [{ id: task.sessionId, source: 'desktop' }]);
});

const peerNotConnected = "Error invoking remote method 'device-link:subscribe': Error: [DEVICE_LINK_NOT_CONNECTED] peer unreachable";

it.each([
  ['the link opens but subscribing fails', ['link'], 'subscribe', [61, 61, 0]],
  ['the session and link open but subscribing fails', ['session', 'link'], 'subscribe', [61, 61, 0]],
  ['the session drops after each failed subscribe', ['session', 'link', 'lost'], 'subscribe', [61, 61, 0]],
  ['the session drops after each failed open', ['session', 'lost'], 'open', [15, 0, 0]],
  ['a linked read reopens the link and fails', ['link'], 'invoke', [1, 1, 62]],
  ['a linked read loses the session after each failure', ['session', 'link', 'lost'], 'invoke', [1, 1, 62]],
] as const)('does not treat its own connection as a recovery every round when %s', async (_name, signals, failing, expected) => {
  const connectThenFail = async () => {
    for (const signal of signals) {
      if (signal === 'session') state.hostSession?.({ deviceId: peer, connected: true });
      if (signal === 'link') state.peerReopened?.({ deviceId: peer });
    }
    if (failing !== 'subscribe') throw new Error(peerNotConnected);
  };
  state.account.mockImplementation(async () => {
    if (signals.some(signal => signal === 'lost')) state.hostSession?.({ deviceId: peer, connected: false });
    return [task];
  });
  state.invoke.mockResolvedValue({ id: task.sessionId, source: 'desktop' });
  if (failing === 'invoke') {
    await render();
    state.invoke.mockImplementation(connectThenFail);
  } else {
    state.openLink.mockImplementation(connectThenFail);
    if (failing === 'subscribe') state.subscribe.mockRejectedValue(new Error(peerNotConnected));
    await render();
  }
  await act(async () => vi.advanceTimersByTimeAsync(60 * 60_000));
  expect([state.openLink, state.subscribe, state.invoke].map(call => call.mock.calls.length)).toEqual(expected);
});

const recoverThenFail = async () => {
  state.hostSession?.({ deviceId: peer, connected: true });
  throw new Error(peerNotConnected);
};

it('retries early for a recovery during a read only once until a read succeeds', async () => {
  state.invoke.mockResolvedValue({ id: task.sessionId, source: 'desktop' });
  state.openLink.mockImplementation(recoverThenFail);
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(state.openLink).toHaveBeenCalledTimes(2);
  state.openLink.mockResolvedValue(undefined);
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(state.setSessions).toHaveBeenCalledTimes(1);

  state.invoke.mockClear();
  state.invoke.mockImplementation(recoverThenFail);
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(state.invoke).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(state.invoke).toHaveBeenCalledTimes(2);
});

const readTimedOut = '[DEVICE_LINK_TIMEOUT] request timed out';

it('keeps the early retry when a recovered read fails with an ordinary error', async () => {
  state.openLink.mockImplementationOnce(async () => {
    state.hostSession?.({ deviceId: peer, connected: true });
    throw new Error(readTimedOut);
  });
  state.openLink.mockImplementation(recoverThenFail);
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(state.openLink).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(state.openLink).toHaveBeenCalledTimes(3);
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(state.openLink).toHaveBeenCalledTimes(3);
});

const remoteDisabled = '[DEVICE_LINK_REMOTE_DISABLED] remote control is disabled';

it('keeps the remote control cooldown when a recovered read fails with an ordinary error', async () => {
  state.openLink.mockRejectedValueOnce(new Error(remoteDisabled));
  state.openLink.mockImplementation(async () => {
    state.hostSession?.({ deviceId: peer, connected: true });
    throw new Error(readTimedOut);
  });
  await render();
  await act(async () => { notifySharedTaskMembershipChanged(); });
  expect(state.openLink).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTimeAsync(4 * 60_000));
  expect(state.openLink).toHaveBeenCalledTimes(2);
});

const hostSignal = (connected: boolean) => act(async () => { state.hostSession?.({ deviceId: peer, connected }); });
const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

async function failRecoveries(count: number) {
  state.invoke.mockResolvedValue({ id: task.sessionId, source: 'desktop' });
  await render();
  state.invoke.mockRejectedValue(new Error(peerNotConnected));
  await advance(30_000);
  state.invoke.mockClear();
  for (let index = 0; index < count; index += 1) {
    await hostSignal(false);
    await advance(1_000);
    await hostSignal(true);
  }
}

it.each([
  [5, 'fails', 122], [30, 'fails', 120], [5, 'succeeds', 139], [30, 'succeeds', 120],
] as const)('bounds reads for an hour when the host reconnects every %s seconds and the read %s', async (seconds, outcome, expected) => {
  let connected = true;
  state.invoke.mockImplementation(async () => {
    await new Promise(resolve => { setTimeout(resolve, 500); });
    if (!connected || outcome === 'fails') throw new Error(peerNotConnected);
    return { id: task.sessionId, source: 'desktop' };
  });
  await render();
  await advance(1_000);
  state.account.mockClear();
  state.invoke.mockClear();
  for (let elapsed = 0; elapsed < 60 * 60; elapsed += seconds) {
    connected = false;
    await hostSignal(false);
    await advance(seconds * 500);
    connected = true;
    await hostSignal(true);
    await advance(seconds * 500);
  }
  expect([state.invoke, state.account].map(call => call.mock.calls.length)).toEqual([expected, expected]);
});

it('bounds reads for an hour next to the owned task list when every reconnect also reopens the link', async () => {
  const reopened = new Set<(event: { deviceId: string }) => void>();
  Object.assign(window.electronAPI.deviceLink, {
    onPeerLinkReopened: (listener: (event: { deviceId: string }) => void) => {
      reopened.add(listener);
      return () => { reopened.delete(listener); };
    },
  });
  state.account.mockImplementation(async command => command.action === 'list' ? [task] : []);
  state.invoke.mockRejectedValue(new Error(peerNotConnected));
  await act(async () => root.render(createElement(OwnedSharedTasksProvider, null, createElement(Probe))));
  expect(reopened.size).toBe(2);
  state.invoke.mockClear();
  for (let elapsed = 0; elapsed < 60 * 60; elapsed += 5) {
    await hostSignal(false);
    await advance(2_500);
    await act(async () => {
      state.hostSession?.({ deviceId: peer, connected: true });
      for (const listener of reopened) listener({ deviceId: peer });
    });
    await advance(2_500);
  }
  expect(state.invoke).toHaveBeenCalledTimes(122);
});

it('reads at once for the first three recoveries and catches up on a postponed one', async () => {
  await failRecoveries(3);
  expect(state.invoke).toHaveBeenCalledTimes(3);
  await hostSignal(false);
  await advance(1_000);
  state.invoke.mockResolvedValue({ id: task.sessionId, source: 'desktop' });
  state.setSessions.mockClear();
  await hostSignal(true);
  expect(state.invoke).toHaveBeenCalledTimes(3);
  await advance(29_000);
  expect(state.invoke).toHaveBeenCalledTimes(4);
  expect(state.setSessions).toHaveBeenCalledTimes(1);

  state.invoke.mockRejectedValue(new Error(peerNotConnected));
  await advance(30_000);
  state.invoke.mockClear();
  for (let index = 0; index < 3; index += 1) {
    await hostSignal(false);
    await advance(1_000);
    await hostSignal(true);
  }
  expect(state.invoke).toHaveBeenCalledTimes(3);
});

it('drops a postponed recovery read when the host is lost again', async () => {
  await failRecoveries(4);
  expect(state.invoke).toHaveBeenCalledTimes(3);
  await hostSignal(false);
  await advance(30_000);
  expect(state.invoke).toHaveBeenCalledTimes(3);
});

it('keeps a postponed recovery read when the link resets without another signal', async () => {
  await failRecoveries(4);
  await act(async () => { state.peerReset?.({ deviceId: peer }); });
  await advance(30_000);
  expect(state.invoke).toHaveBeenCalledTimes(4);
});

it.each([
  ['refused', remoteDisabled, 4 * 60_000],
  ['unreachable', peerNotConnected, 45_000],
])('reads once when one recovery sends two signals and the read is %s', async (_outcome, message, quietMs) => {
  await failRecoveries(2);
  await hostSignal(false);
  await advance(1_000);
  state.invoke.mockRejectedValue(new Error(message));
  await act(async () => {
    state.hostSession?.({ deviceId: peer, connected: true });
    state.peerReopened?.({ deviceId: peer });
  });
  expect(state.invoke).toHaveBeenCalledTimes(3);
  await advance(quietMs);
  expect(state.invoke).toHaveBeenCalledTimes(3);
});

it.each(['membership change', 'reconnect'])('keeps the remote control cooldown when a %s reads before a postponed recovery read', async trigger => {
  await failRecoveries(4);
  state.invoke.mockRejectedValue(new Error(remoteDisabled));
  await act(async () => {
    if (trigger === 'reconnect') state.status?.({ status: 'online' });
    else notifySharedTaskMembershipChanged();
  });
  expect(state.invoke).toHaveBeenCalledTimes(4);
  await advance(4 * 60_000);
  expect(state.invoke).toHaveBeenCalledTimes(4);
});

it('still catches up on a postponed recovery read when an earlier read fails with an ordinary error', async () => {
  await failRecoveries(4);
  state.invoke.mockRejectedValueOnce(new Error(readTimedOut));
  await act(async () => { notifySharedTaskMembershipChanged(); });
  expect(state.invoke).toHaveBeenCalledTimes(4);
  state.invoke.mockResolvedValue({ id: task.sessionId, source: 'desktop' });
  await advance(30_000);
  expect(state.invoke).toHaveBeenCalledTimes(5);
});

it('keeps the remote control cooldown across a remount after a postponed recovery read', async () => {
  await failRecoveries(4);
  state.invoke.mockRejectedValue(new Error(remoteDisabled));
  await act(async () => { notifySharedTaskMembershipChanged(); });
  expect(state.invoke).toHaveBeenCalledTimes(4);
  await act(async () => root.unmount());
  root = createRoot(document.createElement('div'));
  await render();
  expect(state.invoke).toHaveBeenCalledTimes(4);
});

it('reads at once after a remount while a recovery read is postponed', async () => {
  await failRecoveries(4);
  await act(async () => root.unmount());
  state.invoke.mockClear();
  state.invoke.mockResolvedValue({ id: task.sessionId, source: 'desktop' });
  root = createRoot(document.createElement('div'));
  await render();
  expect(state.invoke).toHaveBeenCalledTimes(1);
  await advance(29_000);
  expect(state.invoke).toHaveBeenCalledTimes(1);
});

it('reads at once when the host returns after a long absence', async () => {
  await failRecoveries(4);
  await hostSignal(false);
  await advance(10 * 60_000);
  state.invoke.mockClear();
  state.invoke.mockResolvedValue({ id: task.sessionId, source: 'desktop' });
  await hostSignal(true);
  expect(state.invoke).toHaveBeenCalledTimes(1);
});

it('does not delay another host while one keeps reconnecting', async () => {
  const other = { ...task, sharedTaskId: 'second-share', sessionId: 'second-task', hostDeviceId: 'second-desktop' };
  const otherPeer = sharedTaskHostPeer(other.sharedTaskId, other.hostDeviceId);
  state.account.mockResolvedValue([task, other]);
  await failRecoveries(4);
  const reads = () => state.invoke.mock.calls.filter(([target]) => target === otherPeer).length;
  const before = reads();
  await act(async () => { state.hostSession?.({ deviceId: otherPeer, connected: true }); });
  expect(reads()).toBe(before + 1);
});

it('forgets a used early retry when the shared task is removed', async () => {
  state.openLink.mockImplementation(recoverThenFail);
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(state.openLink).toHaveBeenCalledTimes(2);
  state.account.mockResolvedValueOnce([]);
  await act(async () => { notifySharedTaskMembershipChanged(); });
  state.openLink.mockClear();
  await act(async () => { notifySharedTaskMembershipChanged(); });
  expect(state.openLink).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(state.openLink).toHaveBeenCalledTimes(2);
});

it('backs off when the reopened link is reset before the failed read settles', async () => {
  let failPending!: (error: Error) => void;
  state.openLink.mockImplementationOnce(() => new Promise((_resolve, reject) => { failPending = reject; }));
  await render();
  await act(async () => {
    state.peerReopened?.({ deviceId: peer });
    state.peerReset?.({ deviceId: peer });
  });
  await act(async () => { failPending(new Error(peerNotConnected)); });
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(state.openLink).toHaveBeenCalledTimes(1);
});

it('keeps the backoff when only unrelated devices reconnect during the read', async () => {
  let failPending!: (error: Error) => void;
  state.openLink.mockImplementationOnce(() => new Promise((_resolve, reject) => { failPending = reject; }));
  await render();
  await act(async () => {
    for (const deviceId of ['unrelated-device', sharedTaskHostPeer('other-share', 'other-host')]) state.peerReopened?.({ deviceId });
  });
  await act(async () => { failPending(new Error(peerNotConnected)); });
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(state.openLink).toHaveBeenCalledTimes(1);
});

it('backs off when the host is lost again before the failed read settles', async () => {
  let failPending!: (error: Error) => void;
  state.openLink.mockImplementationOnce(() => new Promise((_resolve, reject) => { failPending = reject; }));
  await render();
  await act(async () => {
    state.hostSession?.({ deviceId: peer, connected: true });
    state.hostSession?.({ deviceId: peer, connected: false });
  });
  await act(async () => { failPending(new Error(hostOffline)); });
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(state.openLink).toHaveBeenCalledTimes(1);
});

it('reads an offline host at once on an explicit membership change', async () => {
  let offline = false;
  state.invoke.mockImplementation(async (_target: string, _channel: string, [sessionId]: [string]) => {
    if (offline) throw new Error(hostOffline);
    return { id: sessionId, source: 'desktop' };
  });
  await render();
  offline = true;
  await act(async () => { state.hostSession?.({ deviceId: peer, connected: false }); });
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(state.invoke).toHaveBeenCalledTimes(2);
  offline = false;
  await act(async () => { notifySharedTaskMembershipChanged(); });
  expect(state.invoke).toHaveBeenCalledTimes(3);
});

it('probes a backed-off peer immediately on an explicit membership change', async () => {
  let unreachable = true;
  state.openLink.mockImplementation(async () => {
    if (unreachable) throw new Error(routedLinkNotConnected);
  });
  state.invoke.mockResolvedValue({ id: task.sessionId, source: 'desktop' });
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(state.openLink).toHaveBeenCalledTimes(1);
  unreachable = false;
  await act(async () => { notifySharedTaskMembershipChanged(); });
  expect(state.openLink).toHaveBeenCalledTimes(2);
  expect(state.setSessions).toHaveBeenCalledExactlyOnceWith(peer, task.title, [{ id: task.sessionId, source: 'desktop' }]);
});

it('does not poll shared tasks from a prewarmed window until it is assigned', async () => {
  const original = window.location.href;
  window.history.replaceState(null, '', '/?secondaryWindow=1&spare=1');
  try {
    state.invoke.mockResolvedValue({ id: task.sessionId, source: 'desktop' });
    await render();
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(state.account).not.toHaveBeenCalled();
    expect(state.openLink).not.toHaveBeenCalled();
    await act(async () => applySecondaryWindowAssignment({ assignmentId: 1, sessionId: 'assigned-task' }));
    expect(state.account).toHaveBeenCalledExactlyOnceWith({ action: 'list', includePendingGuests: true });
    expect(state.openLink).toHaveBeenCalledExactlyOnceWith(peer);
  } finally {
    window.history.replaceState(null, '', original);
  }
});


it('stops polling shared-task:account while the sharing vault is unreadable and retries after the cooldown', async () => {
  const emitVault = mockSharingVaultState();
  state.account.mockRejectedValue(new Error("Error invoking remote method 'shared-task:account': Error: AGENT_NET_SHARING_VAULT_UNREADABLE"));
  await render();
  await act(async () => {});
  await act(async () => { emitVault(true); });
  const lists = () => state.account.mock.calls.filter(([command]) => command.action === 'list').length;
  expect(lists()).toBe(1);
  await act(async () => { notifySharedTaskMembershipChanged(); });
  await act(async () => { state.status?.({ status: 'online' }); });
  await act(async () => vi.advanceTimersByTimeAsync(4 * 60_000));
  expect(lists()).toBe(1);
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(lists()).toBe(2);
});

it('resumes shared-task polling immediately when the sharing vault unreadable state clears', async () => {
  const emitVault = mockSharingVaultState();
  state.account
    .mockRejectedValueOnce(new Error("Error invoking remote method 'shared-task:account': Error: AGENT_NET_SHARING_VAULT_UNREADABLE"))
    .mockResolvedValue([]);
  await render();
  await act(async () => {});
  const lists = () => state.account.mock.calls.filter(([command]) => command.action === 'list').length;
  expect(lists()).toBe(1);
  await act(async () => { emitVault(true); });
  await act(async () => { emitVault(false); });
  expect(lists()).toBe(2);
});

it('ignores a stale account vault failure after switching accounts', async () => {
  const pending: Array<{ resolve: (value: unknown) => void; reject: (error: unknown) => void }> = [];
  state.account.mockImplementation(command => command.action === 'list'
    ? new Promise((resolve, reject) => { pending.push({ resolve, reject }); })
    : Promise.resolve({}));
  await render();
  await act(async () => { await Promise.resolve(); });
  expect(pending).toHaveLength(1);
  setDataOwnerGeneration('other');
  await act(async () => { root.render(createElement(Probe)); });
  await act(async () => { await Promise.resolve(); });
  expect(pending).toHaveLength(2);
  await act(async () => { pending[1].resolve([]); await Promise.resolve(); await Promise.resolve(); });
  await act(async () => {
    pending[0].reject(new Error("Error invoking remote method 'shared-task:account': Error: AGENT_NET_SHARING_VAULT_UNREADABLE"));
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => { notifySharedTaskMembershipChanged(); await Promise.resolve(); });
  expect(pending).toHaveLength(3);
});

it('ignores a stale account success after the new account entered vault cooldown', async () => {
  const emitVault = mockSharingVaultState();
  const pending: Array<{ resolve: (value: unknown) => void; reject: (error: unknown) => void }> = [];
  state.account.mockImplementation(command => command.action === 'list'
    ? new Promise((resolve, reject) => { pending.push({ resolve, reject }); })
    : Promise.resolve({}));
  await render();
  await act(async () => { await Promise.resolve(); });
  expect(pending).toHaveLength(1);
  setDataOwnerGeneration('other');
  await act(async () => { root.render(createElement(Probe)); });
  await act(async () => { await Promise.resolve(); });
  expect(pending).toHaveLength(2);
  await act(async () => { emitVault(true); });
  await act(async () => {
    pending[1].reject(new Error("Error invoking remote method 'shared-task:account': Error: AGENT_NET_SHARING_VAULT_UNREADABLE"));
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => { pending[0].resolve([]); await Promise.resolve(); await Promise.resolve(); });
  await act(async () => { notifySharedTaskMembershipChanged(); await Promise.resolve(); });
  expect(pending).toHaveLength(2);
});

it('retries on reconnect and on schedule after an unflagged vault error', async () => {
  state.account.mockRejectedValueOnce(new Error('AGENT_NET_SHARING_VAULT_UNREADABLE')).mockResolvedValue([]);
  await render();
  await act(async () => {});
  const attempts = () => state.account.mock.calls.filter(([command]) => command.action === 'list').length;
  expect(attempts()).toBe(1);
  await act(async () => { state.status?.({ status: 'online' }); });
  expect(attempts()).toBe(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
  expect(attempts()).toBe(4);
});

it.each([
  'cindy:shared-task-membership-changed',
  'cindy:shared-task-access-ended',
])('preserves %s bypass across sharing vault cooldown and consumes it once after recovery', async eventName => {
  const emitVault = mockSharingVaultState();
  state.account.mockImplementation(async command => command.action === 'list' ? [task] : {});
  state.invoke.mockRejectedValue(new Error('[DEVICE_LINK_REMOTE_DISABLED] remote control is disabled'));
  await render();
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const lists = () => state.account.mock.calls.filter(([command]) => command.action === 'list').length;
  const invokes = () => state.invoke.mock.calls.filter(([targetPeer]) => targetPeer === peer).length;
  expect(lists()).toBe(1);
  expect(invokes()).toBe(1);

  await act(async () => { emitVault(true); });
  await act(async () => { window.dispatchEvent(new Event(eventName)); await Promise.resolve(); });
  expect(lists()).toBe(1);
  expect(invokes()).toBe(1);

  await act(async () => { emitVault(false); await Promise.resolve(); await Promise.resolve(); });
  expect(lists()).toBe(2);
  expect(invokes()).toBe(2);

  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(lists()).toBe(3);
  expect(invokes()).toBe(2);
});

it('preserves membership-change bypass until sharing vault cooldown expires and consumes it once', async () => {
  const emitVault = mockSharingVaultState();
  state.account.mockImplementation(async command => command.action === 'list' ? [task] : {});
  state.invoke.mockRejectedValue(new Error('[DEVICE_LINK_REMOTE_DISABLED] remote control is disabled'));
  await render();
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  await act(async () => { notifySharedTaskMembershipChanged(); await Promise.resolve(); await Promise.resolve(); });
  const lists = () => state.account.mock.calls.filter(([command]) => command.action === 'list').length;
  const invokes = () => state.invoke.mock.calls.filter(([targetPeer]) => targetPeer === peer).length;
  expect(lists()).toBe(2);
  expect(invokes()).toBe(2);

  await act(async () => { emitVault(true); });
  await act(async () => { notifySharedTaskMembershipChanged(); await Promise.resolve(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(4 * 60_000); });
  expect(lists()).toBe(2);
  expect(invokes()).toBe(2);

  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(lists()).toBe(3);
  expect(invokes()).toBe(3);

  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(lists()).toBe(4);
  expect(invokes()).toBe(3);
});
