// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSharedTasks } from '../device-link/useSharedTasks';
import { noteSharedTaskHostSessionReady } from '../device-link/sharedTaskHostSession';
import { notifySharedTaskMembershipChanged, refreshSharedTaskList } from '../device-link/sharedTaskMembershipSignal';
import { setMobileAgentNetPreferences } from '../device-link/agentNetPreferences';
import { setActiveSelfHostedRelay } from '../device-link/selfHostedRelayRouting';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { sharedTaskHostPeer, type SharedTaskListItem } from '@cindy/device-link';
import { presignMobileAttachmentUpload } from '@/session/mobileAttachmentUpload';
import type { RemoteSession } from '@/session/types';

const state = vi.hoisted(() => ({
  auth: { isAuthenticated: true, accountGeneration: 1 },
  link: { status: 'online', sharedTaskAvailable: false as boolean | undefined,
    openLink: vi.fn(), closeLink: vi.fn(), invoke: vi.fn(),
    readDeviceList: vi.fn<() => Promise<{ devices: { deviceId: string }[]; stale?: boolean; partial?: boolean }>>(async () => ({ devices: [{ deviceId: 'desktop' }] })) },
  api: { list: vi.fn<() => Promise<SharedTaskListItem[]>>(async () => []), leave: vi.fn(), retryHost: vi.fn() },
  revoked: vi.fn(),
  sessions: new Set<string>(),
  store: { getSessions: vi.fn<() => RemoteSession[]>(() => []), removeDevice: vi.fn(), setDeviceSessions: vi.fn() },
  appState: 'active', appStateListener: undefined as undefined | (() => void),
}));
vi.mock('react-native', () => ({ AppState: {
  get currentState() { return state.appState; },
  addEventListener: (_: string, listener: () => void) => {
    state.appStateListener = listener;
    return { remove: () => { state.appStateListener = undefined; } };
  },
} }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => state.auth }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => state.link }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null, setItem: async () => undefined } }));
vi.mock('@/device-link/agentNetSharing', async () => {
  const { getMobileAgentNetPreferences } = await import('@/device-link/agentNetPreferences');
  return { mobileAgentNetSharingEnabled: () => getMobileAgentNetPreferences().enabled };
});
vi.mock('@/device-link/agentNetRuntime', () => ({ mobileAgentNetSession: (peer: string) => state.sessions.has(peer) ? {} : null }));
vi.mock('@/device-link/useSharedTaskApi', () => ({ useSharedTaskApi: () => state.api }));
vi.mock('@/session/remoteSessionStore', () => ({ remoteSessionStore: state.store }));
vi.mock('@/device-link/accessRevoked', () => ({ markDeviceAccessRevoked: state.revoked }));
let root: Root;
let ownedTasks: readonly SharedTaskListItem[];
function Probe() { ownedTasks = useSharedTasks(); return null; }
async function render() { await act(async () => root.render(createElement(Probe))); }
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers(); vi.resetAllMocks();
  setActiveSelfHostedRelay(null);
  await setMobileAgentNetPreferences({ enabled: true });
  state.api.list.mockResolvedValue([]);
  state.store.getSessions.mockReturnValue([{ id: 'owned-task', deviceLinkDeviceId: 'desktop', source: 'desktop' } as RemoteSession]);
  state.auth.isAuthenticated = true; state.auth.accountGeneration = 1;
  setMobileAuthOwner('owner');
  state.link.status = 'online'; state.link.sharedTaskAvailable = false;
  state.link.readDeviceList.mockResolvedValue({ devices: [{ deviceId: 'desktop' }] });
  state.appState = 'active'; state.sessions.clear();
  root = createRoot(document.createElement('div'));
});
const owned = { sharedTaskId: 'owned', sessionId: 'owned-task', ownerAccountId: 'owner', hostDeviceId: 'desktop', title: 'My share', revision: 1 };
const confirmedOwned = { ...owned, source: 'desktop' };
it('preserves only the pending guest host already on the phone until the list confirms removal', async () => {
  const peer = sharedTaskHostPeer('joined', 'desktop');
  const other = sharedTaskHostPeer('joined', 'old-desktop');
  const task = { id: 'session', deviceLinkDeviceId: peer, source: 'desktop' } as RemoteSession;
  state.link.sharedTaskAvailable = true;
  state.store.getSessions.mockReturnValue([task, { ...task, deviceLinkDeviceId: other }]);
  state.api.list.mockResolvedValueOnce(Object.assign([], { authorityIncomplete: true, pendingGuestPeers: new Set([peer]) }));
  await render();
  expect(state.store.removeDevice).toHaveBeenCalledExactlyOnceWith(other);
  expect(state.link.closeLink).toHaveBeenCalledExactlyOnceWith(other);
  expect(state.link.openLink).not.toHaveBeenCalled();
  expect(state.store.setDeviceSessions).not.toHaveBeenCalled();
  state.store.getSessions.mockReturnValue([task]);
  await act(async () => { notifySharedTaskMembershipChanged(); });
  expect(state.store.removeDevice).toHaveBeenLastCalledWith(peer);
  expect(state.link.closeLink).toHaveBeenLastCalledWith(peer);
});

it.each([
  ['the list itself', 'list'],
  ['the computer directory read after it', 'directory'],
] as const)('keeps a task joined while an earlier poll still waits for %s', async (_name, waitsFor) => {
  const joined = { sharedTaskId: 'joined', sessionId: 'session', ownerAccountId: 'other', hostDeviceId: 'desktop', title: 'Share', revision: 1 };
  const peer = sharedTaskHostPeer('joined', 'desktop');
  state.link.sharedTaskAvailable = true;
  state.store.getSessions.mockReturnValue([]);
  state.link.invoke.mockResolvedValue({ id: 'session', source: 'desktop' });
  let finish!: () => void;
  if (waitsFor === 'list') state.api.list.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve([]); }));
  else state.link.readDeviceList.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ devices: [] }); }));
  await render();
  const apiFetch = vi.fn(async () => { throw new Error('NETWORK_UNAVAILABLE'); });
  const upload = presignMobileAttachmentUpload({ name: 'a.txt', size: 1, mimeType: 'text/plain' }, {
    token: 'synthetic', sharedTaskId: 'joined', deps: { apiFetch: apiFetch as never },
  }).catch(error => error);
  state.api.list.mockResolvedValue([joined]);
  await act(async () => { notifySharedTaskMembershipChanged(); });
  state.store.getSessions.mockReturnValue([{ id: 'session', deviceLinkDeviceId: peer, source: 'desktop' } as RemoteSession]);
  await act(async () => { finish(); });
  expect(state.link.closeLink).not.toHaveBeenCalled();
  expect(state.store.removeDevice).not.toHaveBeenCalled();
  expect(state.api.list).toHaveBeenCalledTimes(2);
  expect(state.store.setDeviceSessions).toHaveBeenCalledExactlyOnceWith(peer, 'Share', [{ id: 'session', source: 'desktop' }]);
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(apiFetch).toHaveBeenCalledTimes(2);
  expect(await upload).toBeInstanceOf(Error);
});

const movedShare = { sharedTaskId: 'joined', sessionId: 'session', ownerAccountId: 'other', hostDeviceId: 'desktop', title: 'Share', revision: 2 };
it.each([
  ['a complete list no longer has the share', [], 1],
  ['the share moved to another computer', [movedShare], 2],
  ['the list is incomplete', Object.assign([], { authorityIncomplete: true }), 2],
  ['the list could not read this share', Object.assign([], { unavailableSharedTaskIds: ['joined'] }), 2],
] as const)('decides whether a pending upload for a removed host may ask again when %s', async (_name, listed, attempts) => {
  const peer = sharedTaskHostPeer('joined', 'old-desktop');
  state.link.sharedTaskAvailable = true;
  state.store.getSessions.mockReturnValue([{ id: 'session', deviceLinkDeviceId: peer, source: 'desktop' } as RemoteSession]);
  state.api.list.mockResolvedValue(listed as unknown as SharedTaskListItem[]);
  const apiFetch = vi.fn(async () => { throw new Error('NETWORK_UNAVAILABLE'); });
  const upload = presignMobileAttachmentUpload({ name: 'a.txt', size: 1, mimeType: 'text/plain' }, {
    token: 'synthetic', sharedTaskId: 'joined', deps: { apiFetch: apiFetch as never },
  }).catch(error => error);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(apiFetch).toHaveBeenCalledTimes(1);
  await render();
  expect(state.link.closeLink).toHaveBeenCalledWith(peer);
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(apiFetch).toHaveBeenCalledTimes(attempts);
  expect(await upload).toBeInstanceOf(Error);
});

it.each([
  ['an incomplete list only suggested', Object.assign([], { authorityIncomplete: true })],
  ['followed a move to a computer that could not be opened', [movedShare]],
] as const)('stops a pending upload once a complete list confirms a removal that %s', async (_name, firstList) => {
  const peer = sharedTaskHostPeer('joined', 'old-desktop');
  state.link.sharedTaskAvailable = true;
  state.store.getSessions.mockReturnValue([{ id: 'session', deviceLinkDeviceId: peer, source: 'desktop' } as RemoteSession]);
  state.store.removeDevice.mockImplementation(() => { state.store.getSessions.mockReturnValue([]); });
  state.link.openLink.mockRejectedValue(new Error('synthetic open failure'));
  state.api.list.mockResolvedValueOnce(firstList as unknown as SharedTaskListItem[]);
  let fail!: (error: Error) => void;
  const apiFetch = vi.fn(() => new Promise((_resolve, reject) => { fail = reject; }));
  const upload = presignMobileAttachmentUpload({ name: 'a.txt', size: 1, mimeType: 'text/plain' }, {
    token: 'synthetic', sharedTaskId: 'joined', deps: { apiFetch: apiFetch as never },
  }).catch(error => error);
  await render();
  expect(state.store.getSessions()).toEqual([]);
  state.link.status = 'connecting'; await render();
  state.link.status = 'online'; await render();
  expect(state.api.list).toHaveBeenCalledTimes(2);
  await act(async () => { fail(new Error('NETWORK_UNAVAILABLE')); await vi.advanceTimersByTimeAsync(2_000); });
  expect(apiFetch).toHaveBeenCalledTimes(1);
  expect(await upload).toBeInstanceOf(Error);
});

it('discovers owner shares without opening guest links or requiring remote control, and drops the snapshot once it cannot refresh', async () => {
  state.link.sharedTaskAvailable = true;
  state.api.list.mockResolvedValue([owned]);
  await render();
  expect(ownedTasks).toEqual([confirmedOwned]);
  expect(state.link.openLink).not.toHaveBeenCalled();
  expect(state.link.invoke).not.toHaveBeenCalled();
  state.link.status = 'connecting'; await render();
  expect(ownedTasks).toEqual([]);
  state.link.status = 'online'; state.api.list.mockRejectedValue(new Error('offline')); await render();
  expect(ownedTasks).toEqual([]);
  state.api.list.mockResolvedValue([]);
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(ownedTasks).toEqual([]);
  expect(state.store.removeDevice).not.toHaveBeenCalled();
  expect(state.link.closeLink).not.toHaveBeenCalled();
});
it('drops owned shares whose host device left the account directory, unless the directory is partial or stale', async () => {
  state.link.sharedTaskAvailable = true;
  const removed = { ...owned, sharedTaskId: 'removed', sessionId: 'removed-task', hostDeviceId: 'removed-desktop' };
  state.api.list.mockResolvedValue([owned, removed]);
  state.link.invoke.mockImplementation(async (_peer, _channel, [sessionId]: [string]) => ({ id: sessionId, source: 'desktop' }));
  await render();
  expect(ownedTasks).toEqual([confirmedOwned]);
  state.link.readDeviceList.mockResolvedValueOnce({ devices: [{ deviceId: 'desktop' }], partial: true });
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(ownedTasks).toEqual([confirmedOwned, { ...removed, source: 'desktop' }]);
  state.link.readDeviceList.mockResolvedValueOnce({ devices: [{ deviceId: 'desktop' }], stale: true });
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(ownedTasks).toEqual([confirmedOwned, { ...removed, source: 'desktop' }]);
  state.link.readDeviceList.mockRejectedValueOnce(new Error('offline'));
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(ownedTasks).toEqual([confirmedOwned, { ...removed, source: 'desktop' }]);
  state.link.readDeviceList.mockResolvedValue({ devices: [{ deviceId: 'desktop' }] });
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(ownedTasks).toEqual([confirmedOwned]);
});
it('keeps guest admission separate while listing shares owned by the same account', async () => {
  state.link.sharedTaskAvailable = true;
  const guest = { ...owned, sharedTaskId: 'joined', sessionId: 'guest-task', ownerAccountId: 'other' };
  state.api.list.mockResolvedValue([owned, guest]);
  state.link.invoke.mockResolvedValue({ id: 'guest-task' });
  await render();
  expect(ownedTasks).toEqual([confirmedOwned]);
  expect(state.link.openLink).toHaveBeenCalledExactlyOnceWith(sharedTaskHostPeer('joined', 'desktop'));
  expect(state.store.setDeviceSessions).toHaveBeenCalledExactlyOnceWith(sharedTaskHostPeer('joined', 'desktop'), guest.title, [{ id: 'guest-task' }]);
  expect(state.api.leave).not.toHaveBeenCalled();
});
it.each(['cindy-make', 'cindy-make-merge'])('revokes a restored %s membership without publishing its session', async source => {
  state.link.sharedTaskAvailable = true;
  const guest = { ...owned, sharedTaskId: 'joined', sessionId: 'guest-task', ownerAccountId: 'other' };
  state.api.list.mockResolvedValue([guest]);
  state.link.invoke.mockResolvedValue({ id: 'guest-task', source });
  await render();
  const peer = sharedTaskHostPeer('joined', 'desktop');
  expect(state.api.leave).toHaveBeenCalledExactlyOnceWith('joined');
  expect(state.revoked).toHaveBeenCalledExactlyOnceWith(peer);
  expect(state.link.closeLink).toHaveBeenCalledExactlyOnceWith(peer);
  expect(state.store.removeDevice).toHaveBeenCalledExactlyOnceWith(peer);
  expect(state.store.setDeviceSessions).not.toHaveBeenCalled();
});
it('retries membership cleanup on the next restore poll after a leave failure', async () => {
  state.link.sharedTaskAvailable = true;
  const guest = { ...owned, sharedTaskId: 'joined', sessionId: 'guest-task', ownerAccountId: 'other' };
  state.api.list.mockResolvedValue([guest]); state.link.invoke.mockResolvedValue({ id: 'guest-task', source: 'cindy-make' });
  state.api.leave.mockRejectedValueOnce(new Error('offline'));
  await render();
  expect(state.api.leave).toHaveBeenCalledTimes(1);
  expect(state.store.setDeviceSessions).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(state.api.leave).toHaveBeenCalledTimes(2);
  expect(state.link.closeLink).toHaveBeenCalledWith(sharedTaskHostPeer('joined', 'desktop'));
});
it('leaves a cached hidden guest membership without contacting the offline host', async () => {
  state.link.sharedTaskAvailable = true;
  const guest = { ...owned, sharedTaskId: 'joined', sessionId: 'guest-task', ownerAccountId: 'other' };
  const peer = sharedTaskHostPeer('joined', 'desktop');
  state.api.list.mockResolvedValue([guest]);
  state.store.getSessions.mockReturnValue([{ id: 'guest-task', deviceLinkDeviceId: peer, source: 'cindy-make' } as RemoteSession]);
  state.link.invoke.mockRejectedValue(new Error('offline'));
  await render();
  expect(state.api.leave).toHaveBeenCalledExactlyOnceWith('joined');
  expect(state.link.closeLink).toHaveBeenCalledExactlyOnceWith(peer);
  expect(state.link.openLink).not.toHaveBeenCalled();
  expect(state.link.invoke).not.toHaveBeenCalled();
});
it('keeps an ordinary shared peer on the same host unaffected by Make withdrawal', async () => {
  state.link.sharedTaskAvailable = true;
  const hidden = { ...owned, sharedTaskId: 'hidden-share', sessionId: 'hidden-task', ownerAccountId: 'other' };
  const ordinary = { ...hidden, sharedTaskId: 'ordinary-share', sessionId: 'ordinary-task' };
  state.api.list.mockResolvedValue([hidden, ordinary]);
  state.link.invoke.mockImplementation(async (_peer, _channel, [sessionId]) => ({ id: sessionId, source: sessionId === hidden.sessionId ? 'cindy-make' : 'desktop' }));
  await render();
  const peer = sharedTaskHostPeer(hidden.sharedTaskId, hidden.hostDeviceId);
  expect(state.api.leave).toHaveBeenCalledExactlyOnceWith(hidden.sharedTaskId);
  expect(state.link.closeLink).toHaveBeenCalledExactlyOnceWith(peer);
  expect(state.store.removeDevice).toHaveBeenCalledExactlyOnceWith(peer);
  expect(state.store.setDeviceSessions).toHaveBeenCalledExactlyOnceWith(sharedTaskHostPeer(ordinary.sharedTaskId, ordinary.hostDeviceId), ordinary.title, [{ id: ordinary.sessionId, source: 'desktop' }]);
});
it('hides the previous account shares and ignores its late list response', async () => {
  state.link.sharedTaskAvailable = true; state.api.list.mockResolvedValue([owned]);
  await render(); expect(ownedTasks).toEqual([confirmedOwned]);
  let finish!: (value: SharedTaskListItem[]) => void;
  state.api.list.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  setMobileAuthOwner('other'); state.auth.accountGeneration++;
  state.api.list.mockResolvedValue([]); await render();
  expect(ownedTasks).toEqual([]);
  await act(async () => finish([owned]));
  expect(ownedTasks).toEqual([]);
});
afterEach(async () => { await act(async () => root.unmount()); vi.useRealTimers(); });
it.each(['cindy-make', 'cindy-make-merge'])('hides an account-owned legacy %s share without a visible mirror', async source => {
  state.link.sharedTaskAvailable = true; state.api.list.mockResolvedValue([owned]);
  state.store.getSessions.mockReturnValue([{ id: owned.sessionId, deviceLinkDeviceId: 'unrelated-host', source: 'desktop' } as RemoteSession]);
  state.link.invoke.mockResolvedValue({ id: owned.sessionId, source });
  await render();
  expect(ownedTasks).toEqual([]);
  expect(state.link.invoke).toHaveBeenCalledExactlyOnceWith(owned.hostDeviceId, 'local-db:sessions:get', [owned.sessionId]);
  expect(state.link.openLink).not.toHaveBeenCalled();
});
it('uses raw hidden metadata without contacting the offline owner host', async () => {
  state.link.sharedTaskAvailable = true; state.api.list.mockResolvedValue([owned]);
  state.store.getSessions.mockReturnValue([{ id: owned.sessionId, deviceLinkDeviceId: owned.hostDeviceId, source: 'cindy-make' } as RemoteSession]);
  await render();
  expect(ownedTasks).toEqual([]);
  expect(state.link.invoke).not.toHaveBeenCalled();
  expect(state.link.openLink).not.toHaveBeenCalled();
});
it('keeps an offline unknown share hidden and resumes ordinary discovery after source recovery', async () => {
  state.link.sharedTaskAvailable = true; state.api.list.mockResolvedValue([owned]); state.store.getSessions.mockReturnValue([]);
  state.link.invoke.mockRejectedValueOnce(new Error('offline'));
  await render(); expect(ownedTasks).toEqual([]);
  state.link.invoke.mockResolvedValue({ id: owned.sessionId });
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(ownedTasks).toEqual([{ ...owned, source: null }]);
  expect(state.link.openLink).not.toHaveBeenCalled();
});
it('ignores metadata confirmed after switching accounts', async () => {
  state.link.sharedTaskAvailable = true; state.api.list.mockResolvedValue([owned]); state.store.getSessions.mockReturnValue([]);
  let finish!: (session: { id: string; source: string }) => void;
  state.link.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render(); expect(ownedTasks).toEqual([]);
  setMobileAuthOwner('other'); state.auth.accountGeneration++; state.api.list.mockResolvedValue([]);
  await render(); await act(async () => finish({ id: owned.sessionId, source: 'desktop' }));
  expect(ownedTasks).toEqual([]);
});
it('does not poll an old relay, resumes after upgrade, and pauses without deleting history on disconnect', async () => {
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(state.api.list).not.toHaveBeenCalled();
  state.link.sharedTaskAvailable = true; await render();
  expect(state.api.list).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(state.api.list).toHaveBeenCalledTimes(2);
  state.link.status = 'connecting'; state.link.sharedTaskAvailable = undefined; await render();
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(state.api.list).toHaveBeenCalledTimes(2);
  expect(state.store.removeDevice).not.toHaveBeenCalled();
  expect(state.link.closeLink).not.toHaveBeenCalled();
});
it('pauses in the background and rereads on return or after joining, not every 5 s', async () => {
  state.link.sharedTaskAvailable = true;
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(59_999));
  expect(state.api.list).toHaveBeenCalledTimes(1);
  await act(async () => { notifySharedTaskMembershipChanged(); });
  expect(state.api.list).toHaveBeenCalledTimes(2);
  state.appState = 'background'; state.appStateListener?.();
  await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000));
  expect(state.api.list).toHaveBeenCalledTimes(2);
  state.appState = 'active';
  await act(async () => { state.appStateListener?.(); });
  expect(state.api.list).toHaveBeenCalledTimes(3);
});

it('cools down REMOTE_DISABLED peers across 30s polls and retries immediately on explicit refresh', async () => {
  state.link.sharedTaskAvailable = true;
  state.store.getSessions.mockReturnValue([]);
  state.api.list.mockResolvedValue([owned]);
  let disabled = true;
  state.link.invoke.mockImplementation(async () => {
    if (disabled) throw Object.assign(new Error('[REMOTE_DISABLED] remote control is disabled by the target'), { code: 'REMOTE_DISABLED' });
    return { id: owned.sessionId, source: 'desktop' };
  });

  await render();
  expect(state.link.invoke).toHaveBeenCalledTimes(1);
  expect(ownedTasks).toEqual([]);

  await act(async () => vi.advanceTimersByTimeAsync(90_000));
  expect(state.link.invoke).toHaveBeenCalledTimes(1);
  expect(ownedTasks).toEqual([]);

  disabled = false;
  await act(async () => { notifySharedTaskMembershipChanged(); });
  expect(state.link.invoke).toHaveBeenCalledTimes(2);
  expect(ownedTasks).toEqual([confirmedOwned]);
});

it('skips uncontrollable owned peers, caches confirmed sources, and honors sessionSource fast-path', async () => {
  let available: boolean | null = false;
  Object.assign(state.link, { getPresenceAvailability: (deviceId: string) => deviceId === owned.hostDeviceId ? available : null });
  state.link.sharedTaskAvailable = true;
  state.store.getSessions.mockReturnValue([]);
  const serverTaggedOwned = { ...owned, sharedTaskId: 'owned-tagged', sessionId: 'tagged-session', sessionSource: 'desktop' };
  const hiddenJoined = { ...owned, sharedTaskId: 'joined-hidden', sessionId: 'hidden-session', ownerAccountId: 'other', sessionSource: 'cindy-make' };
  state.api.list.mockResolvedValue([owned, serverTaggedOwned, hiddenJoined]);
  state.link.invoke.mockResolvedValue({ id: owned.sessionId, source: 'desktop' });

  await render();
  expect(state.link.invoke).not.toHaveBeenCalled();
  expect(state.link.openLink).not.toHaveBeenCalled();
  expect(state.api.leave).toHaveBeenCalledExactlyOnceWith(hiddenJoined.sharedTaskId);
  expect(ownedTasks).toEqual([{ ...serverTaggedOwned, source: 'desktop' }]);

  available = true;
  state.api.list.mockResolvedValue([owned, serverTaggedOwned]);
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(state.link.invoke).toHaveBeenCalledTimes(1);
  expect(ownedTasks).toEqual([confirmedOwned, { ...serverTaggedOwned, source: 'desktop' }]);

  available = false;
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(state.link.invoke).toHaveBeenCalledTimes(1);
  expect(ownedTasks).toEqual([confirmedOwned, { ...serverTaggedOwned, source: 'desktop' }]);
});

describe('a joined task whose host computer is offline', () => {
  const HOUR = 60 * 60_000;
  const share = (id: string) => ({ sharedTaskId: id, sessionId: `${id}-task`, ownerAccountId: 'other', hostDeviceId: `${id}-desktop`, title: id, revision: 1 });
  const peerOf = (id: string) => sharedTaskHostPeer(id, `${id}-desktop`);
  const failure = (code: string) => Object.assign(new Error(`[${code}] synthetic`), { code });
  const opened = (id: string) => state.link.openLink.mock.calls.filter(([peer]) => peer === peerOf(id)).length;
  const read = (id: string) => state.link.invoke.mock.calls.filter(([peer]) => peer === peerOf(id)).length;
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const connect = (id: string) => { state.sessions.add(peerOf(id)); noteSharedTaskHostSessionReady(peerOf(id)); };
  const disconnect = (id: string) => { state.sessions.delete(peerOf(id)); };
  let offline: Map<string, string>;
  let failsAt: 'openLink' | 'invoke';

  beforeEach(() => {
    offline = new Map(); failsAt = 'openLink';
    state.link.sharedTaskAvailable = true;
    state.store.getSessions.mockReturnValue([]);
    const refuse = (peer: string, step: typeof failsAt) => {
      const code = [...offline].find(([id]) => peerOf(id) === peer)?.[1];
      if (code && step === failsAt) throw failure(code);
    };
    state.link.openLink.mockImplementation(async (peer: string) => { refuse(peer, 'openLink'); });
    state.link.invoke.mockImplementation(async (peer: string, _channel: string, [id]: [string]) => {
      refuse(peer, 'invoke');
      return { id, source: 'desktop' };
    });
  });

  async function goOffline(id: string, code = 'DEVICE_OFFLINE') {
    connect(id);
    state.api.list.mockResolvedValue([share(id), share('online')]);
    await render();
    expect([opened(id), read(id)]).toEqual([1, 1]);
    disconnect(id);
    offline.set(id, code);
    state.link.openLink.mockClear(); state.link.invoke.mockClear();
  }

  it.each([
    ['openLink', 'DEVICE_OFFLINE', [14, 0]],
    ['openLink', 'NOT_CONNECTED', [14, 0]],
    ['invoke', 'DEVICE_OFFLINE', [14, 14]],
    ['invoke', 'LINK_NOT_OPEN', [14, 14]],
  ] as const)('slows down for an hour when %s fails with %s, without slowing an online host', async (step, code, expected) => {
    failsAt = step;
    await goOffline('away', code);
    await advance(HOUR);
    expect([opened('online'), read('online')]).toEqual([120, 120]);
    expect([opened('away'), read('away')]).toEqual(expected);
  });

  it('keeps reading every round when the host never connected here or still has a session', async () => {
    offline.set('never', 'DEVICE_OFFLINE');
    connect('live'); offline.set('live', 'DEVICE_OFFLINE');
    state.api.list.mockResolvedValue([share('never'), share('live')]);
    await render();
    await advance(10 * 60_000);
    expect([opened('never'), opened('live')]).toEqual([21, 21]);
  });

  it('reads again as soon as the host returns, without retrying other offline hosts', async () => {
    await goOffline('away');
    state.api.list.mockResolvedValue([share('away'), share('other')]);
    connect('other'); disconnect('other'); offline.set('other', 'DEVICE_OFFLINE');
    await advance(12 * 60_000);
    const before = opened('other');
    state.link.openLink.mockClear(); state.link.invoke.mockClear();
    offline.delete('away');
    await act(async () => { connect('away'); });
    expect([opened('away'), read('away'), opened('other')]).toEqual([1, 1, 0]);
    expect(before).toBeGreaterThan(0);
    await advance(60_000);
    expect(read('away')).toBe(3);
  });

  it.each([
    ['refreshes the list by hand', refreshSharedTaskList],
    ['joins or leaves a task', notifySharedTaskMembershipChanged],
  ] as const)('reads again at once when the user %s', async (_name, action) => {
    await goOffline('away');
    await advance(12 * 60_000);
    offline.delete('away');
    state.link.openLink.mockClear(); state.link.invoke.mockClear();
    await act(async () => { action(); });
    expect([opened('away'), read('away')]).toEqual([1, 1]);
  });

  it('still retries every offline host when one returns while a manual refresh is queued', async () => {
    await goOffline('away');
    state.api.list.mockResolvedValue([share('away'), share('other')]);
    connect('other'); disconnect('other'); offline.set('other', 'DEVICE_OFFLINE');
    await advance(12 * 60_000);
    let finish!: () => void;
    state.api.list.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve([]); }));
    await advance(30_000);
    state.link.openLink.mockClear();
    offline.clear();
    await act(async () => { refreshSharedTaskList(); connect('away'); finish(); });
    expect([opened('away'), opened('other')]).toEqual([1, 1]);
  });

  it('never reads more often than every round when each attempt connects and then drops', async () => {
    await goOffline('away');
    state.link.openLink.mockImplementation(async (peer: string) => {
      if (peer !== peerOf('away')) return;
      connect('away'); disconnect('away');
      throw failure('DEVICE_OFFLINE');
    });
    await advance(HOUR);
    expect(opened('away')).toBeLessThanOrEqual(60);
  });

  it('does not slow down after a late failure once the host is back', async () => {
    await goOffline('away');
    let fail!: () => void;
    state.link.openLink.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = () => reject(failure('DEVICE_OFFLINE')); }));
    await advance(30_000);
    offline.delete('away');
    await act(async () => { connect('away'); fail(); });
    await advance(30_000);
    expect(read('away')).toBe(1);
  });

  async function failRecoveries(count: number) {
    await goOffline('away', 'NOT_CONNECTED');
    await advance(30_000);
    state.link.openLink.mockClear(); state.link.invoke.mockClear();
    for (let index = 0; index < count; index += 1) {
      disconnect('away');
      await advance(1_000);
      await act(async () => { connect('away'); disconnect('away'); });
    }
  }

  it.each([
    [2, 'fails', 122], [5, 'fails', 122], [10, 'fails', 122], [30, 'fails', 120], [5, 'succeeds', 140], [30, 'succeeds', 120],
  ] as const)('bounds reads for an hour when the host reconnects every %s seconds and the read %s', async (seconds, outcome, expected) => {
    connect('away');
    state.api.list.mockResolvedValue([share('away')]);
    await render();
    state.link.invoke.mockImplementation(async (peer: string, _channel: string, [id]: [string]) => {
      await new Promise(resolve => { setTimeout(resolve, 500); });
      if (outcome === 'succeeds' && state.sessions.has(peer)) return { id, source: 'desktop' };
      disconnect('away');
      throw failure('NOT_CONNECTED');
    });
    state.link.invoke.mockClear(); state.api.list.mockClear();
    for (let elapsed = 0; elapsed < HOUR; elapsed += seconds * 1_000) {
      disconnect('away');
      await advance(seconds * 500);
      await act(async () => { connect('away'); });
      await advance(seconds * 500);
    }
    expect([read('away'), state.api.list.mock.calls.length]).toEqual([expected, expected]);
  });

  it('reads at once for the first three recoveries, catches up on a postponed one and starts over after a success', async () => {
    await failRecoveries(3);
    expect(opened('away')).toBe(3);
    offline.delete('away');
    await advance(1_000);
    await act(async () => { connect('away'); });
    expect(opened('away')).toBe(3);
    await advance(29_000);
    expect([opened('away'), read('away')]).toEqual([4, 1]);

    offline.set('away', 'NOT_CONNECTED');
    disconnect('away');
    await advance(30_000);
    state.link.openLink.mockClear();
    for (let index = 0; index < 3; index += 1) {
      await advance(1_000);
      await act(async () => { connect('away'); disconnect('away'); });
    }
    expect(opened('away')).toBe(3);
  });

  it('drops a postponed read while the host is lost and reads at once when it returns later', async () => {
    await failRecoveries(4);
    await advance(40_000);
    expect(opened('away')).toBe(3);
    offline.delete('away');
    await act(async () => { connect('away'); });
    expect([opened('away'), read('away')]).toEqual([4, 1]);
  });

  it.each([2_000, 5 * 60_000])('does not read during %s ms in the background and catches up once in the foreground', async duration => {
    await failRecoveries(3);
    offline.delete('away');
    await advance(1_000);
    await act(async () => { connect('away'); });
    state.appState = 'background';
    await act(async () => { state.appStateListener?.(); });
    await advance(duration);
    expect(opened('away')).toBe(3);
    state.appState = 'active';
    await act(async () => { state.appStateListener?.(); });
    expect([opened('away'), read('away')]).toEqual([4, 1]);
  });

  it('does not limit a user refresh or the recovery that follows it', async () => {
    await failRecoveries(4);
    expect(opened('away')).toBe(3);
    await act(async () => { refreshSharedTaskList(); });
    expect(opened('away')).toBe(4);
    offline.delete('away');
    await act(async () => { connect('away'); });
    expect([opened('away'), read('away')]).toEqual([5, 1]);
  });

  it('still catches up on a postponed read when a user refresh cannot load the list', async () => {
    await failRecoveries(3);
    offline.delete('away');
    await act(async () => { connect('away'); });
    state.api.list.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { refreshSharedTaskList(); });
    expect(opened('away')).toBe(3);
    await advance(30_000);
    expect([opened('away'), read('away')]).toEqual([4, 1]);
  });

  it('does not delay another host while one keeps reconnecting', async () => {
    await failRecoveries(4);
    state.api.list.mockResolvedValue([share('away'), share('other')]);
    connect('other'); disconnect('other'); offline.set('other', 'NOT_CONNECTED');
    await act(async () => { refreshSharedTaskList(); });
    for (let index = 0; index < 4; index += 1) await act(async () => { connect('away'); disconnect('away'); });
    offline.delete('other');
    state.link.openLink.mockClear();
    await act(async () => { connect('other'); });
    expect([opened('other'), opened('away')]).toEqual([1, 0]);
  });

  it('stops a postponed read after leaving the page', async () => {
    await failRecoveries(3);
    await act(async () => { connect('away'); });
    await act(async () => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
    root = createRoot(document.createElement('div'));
    state.api.list.mockClear();
    await advance(60_000);
    expect(state.api.list).not.toHaveBeenCalled();
  });

  it('waits for the refusal cooldown when the returning host has turned off remote control', async () => {
    await goOffline('away');
    offline.set('away', 'REMOTE_DISABLED');
    await advance(30_000);
    expect(opened('away')).toBe(1);
    await act(async () => { connect('away'); });
    await advance(4 * 60_000);
    expect(opened('away')).toBe(1);
  });

  const otherRelay = { relayId: 'relay', name: 'Relay', baseUrl: 'https://self-hosted.example.test', credential: null, signing: null };
  describe.each([
    ['encrypted connections are turned off', () => setMobileAgentNetPreferences({ enabled: false })],
    ['the phone moves to another relay', async () => { setActiveSelfHostedRelay(otherRelay); }],
  ] as const)('when %s', (_name, change) => {
    it('reads a slowed host again within one round, without a session signal', async () => {
      await goOffline('away');
      await advance(13 * 60_000);
      offline.delete('away');
      state.link.openLink.mockClear(); state.link.invoke.mockClear();
      await act(async () => { await change(); });
      await advance(30_000);
      expect([opened('away'), read('away')]).toEqual([1, 1]);
    });

    it('does not slow down a host that goes offline afterwards', async () => {
      connect('away');
      state.api.list.mockResolvedValue([share('away')]);
      await render();
      await act(async () => { await change(); });
      disconnect('away'); offline.set('away', 'DEVICE_OFFLINE');
      state.link.openLink.mockClear();
      await advance(10 * 60_000);
      expect(opened('away')).toBe(20);
      offline.delete('away');
      await advance(30_000);
      expect(read('away')).toBe(2);
    });
  });

  it('slows down again on the new relay once the host has connected there', async () => {
    await goOffline('away');
    await act(async () => { setActiveSelfHostedRelay(otherRelay); });
    offline.delete('away');
    await act(async () => { connect('away'); });
    await advance(30_000);
    disconnect('away'); offline.set('away', 'DEVICE_OFFLINE');
    state.link.openLink.mockClear();
    await advance(HOUR);
    expect(opened('away')).toBe(14);
  });

  it('does not carry connected hosts over to another account', async () => {
    await goOffline('away');
    setMobileAuthOwner('next-owner'); state.auth.accountGeneration++;
    await render();
    state.link.openLink.mockClear();
    await advance(10 * 60_000);
    expect(opened('away')).toBe(20);
  });

  it.each([
    ['forgets a host once a complete list no longer has its task', [], 20],
    ['remembers a host while the list is incomplete', Object.assign([], { authorityIncomplete: true }), 3],
    ['remembers a host while its task could not be read', Object.assign([], { unavailableSharedTaskIds: ['away'] }), 3],
  ] as const)('%s', async (_name, listed, expected) => {
    connect('away');
    state.api.list.mockResolvedValue([share('away')]);
    await render();
    state.api.list.mockResolvedValueOnce(listed as unknown as SharedTaskListItem[]);
    await advance(30_000);
    disconnect('away'); offline.set('away', 'DEVICE_OFFLINE');
    await act(async () => { notifySharedTaskMembershipChanged(); });
    state.link.openLink.mockClear();
    await advance(10 * 60_000);
    expect(opened('away')).toBe(expected);
  });
});

describe('a round that is overtaken while it runs', () => {
  const share = (id: string) => ({ sharedTaskId: id, sessionId: id + '-task', ownerAccountId: 'other', hostDeviceId: 'desktop', title: id, revision: 1 });
  const peerOf = (id: string) => sharedTaskHostPeer(id, 'desktop');
  const targets = (mock: { mock: { calls: unknown[][] } }) => mock.mock.calls.map(([peer]) => peer);
  beforeEach(() => {
    state.link.sharedTaskAvailable = true;
    state.store.getSessions.mockReturnValue([]);
    state.link.invoke.mockImplementation(async (_peer: string, _channel: string, [id]: [string]) => ({ id, source: 'desktop' }));
  });
  function hold<T>() {
    let release!: (value: T) => void;
    let fail!: (error: Error) => void;
    return {
      promise: new Promise<T>((resolve, reject) => { release = resolve; fail = reject; }),
      release: (value: T) => release(value),
      fail: (error: Error) => fail(error),
    };
  }
  async function leave(remaining: SharedTaskListItem[]) {
    state.api.list.mockResolvedValue(remaining);
    await act(async () => { notifySharedTaskMembershipChanged(); });
  }

  it('drops an outdated list before confirming tasks or reading the computer directory', async () => {
    const list = hold<SharedTaskListItem[]>();
    state.api.list.mockReturnValueOnce(list.promise);
    await render();
    await leave([]);
    await act(async () => { list.release([owned]); });
    expect(state.api.list).toHaveBeenCalledTimes(2);
    expect(state.link.invoke).not.toHaveBeenCalled();
    expect(state.link.readDeviceList).toHaveBeenCalledTimes(1);
  });

  it('keeps owned shares when an overtaken poll fails, and clears them if the replacement poll fails', async () => {
    const updated = { ...owned, sharedTaskId: 'owned-next', sessionId: 'owned-next-task', title: 'Updated share' };
    const stale1 = hold<SharedTaskListItem[]>();
    const replacement1 = hold<SharedTaskListItem[]>();
    const stale2 = hold<SharedTaskListItem[]>();
    const replacement2 = hold<SharedTaskListItem[]>();
    state.store.getSessions.mockReturnValue([{ id: 'owned-task', deviceLinkDeviceId: 'desktop', source: 'desktop' } as RemoteSession]);
    state.api.list
      .mockResolvedValueOnce([owned])
      .mockReturnValueOnce(stale1.promise)
      .mockReturnValueOnce(replacement1.promise)
      .mockReturnValueOnce(stale2.promise)
      .mockReturnValueOnce(replacement2.promise);
    await render();
    expect(ownedTasks).toEqual([confirmedOwned]);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await act(async () => { notifySharedTaskMembershipChanged(); });
    await act(async () => { stale1.fail(new Error('stale timeout')); });
    expect(ownedTasks).toEqual([confirmedOwned]);
    expect(state.api.list).toHaveBeenCalledTimes(3);
    await act(async () => { replacement1.release([updated]); });
    expect(ownedTasks).toEqual([{ ...updated, source: 'desktop' }]);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await act(async () => { notifySharedTaskMembershipChanged(); });
    await act(async () => { stale2.fail(new Error('second stale timeout')); });
    expect(ownedTasks).toEqual([{ ...updated, source: 'desktop' }]);
    await act(async () => { replacement2.fail(new Error('replacement offline')); });
    expect(ownedTasks).toEqual([]);
  });

  it('keeps owned shares when an overtaken poll fails after moving to the background', async () => {
    const updated = { ...owned, sharedTaskId: 'owned-bg', sessionId: 'owned-bg-task', title: 'After resume' };
    const stale = hold<SharedTaskListItem[]>();
    state.store.getSessions.mockReturnValue([{ id: 'owned-task', deviceLinkDeviceId: 'desktop', source: 'desktop' } as RemoteSession]);
    state.api.list
      .mockResolvedValueOnce([owned])
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce([updated]);
    await render();
    expect(ownedTasks).toEqual([confirmedOwned]);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await act(async () => { notifySharedTaskMembershipChanged(); });
    state.appState = 'background';
    await act(async () => { state.appStateListener?.(); });
    await act(async () => { stale.fail(new Error('stale timeout in background')); });
    expect(state.api.list).toHaveBeenCalledTimes(2);
    expect(ownedTasks).toEqual([confirmedOwned]);
    state.appState = 'active';
    await act(async () => { state.appStateListener?.(); });
    expect(state.api.list).toHaveBeenCalledTimes(3);
    expect(ownedTasks).toEqual([{ ...updated, source: 'desktop' }]);
  });

  it('does not connect to a later task that was left while an earlier one was still connecting', async () => {
    const open = hold<void>();
    state.link.openLink.mockReturnValueOnce(open.promise);
    state.api.list.mockResolvedValue([share('first'), share('left')]);
    await render();
    await leave([share('first')]);
    await act(async () => { open.release(); });
    expect(targets(state.link.openLink)).toEqual([peerOf('first'), peerOf('first')]);
    expect(targets(state.store.setDeviceSessions)).toEqual([peerOf('first')]);
  });

  it('does not put back a task that was left while it was being read', async () => {
    const reading = hold<unknown>();
    state.link.invoke.mockReturnValueOnce(reading.promise);
    state.api.list.mockResolvedValue([share('left')]);
    await render();
    await leave([]);
    await act(async () => { reading.release({ id: 'left-task', source: 'desktop' }); });
    expect(state.store.setDeviceSessions).not.toHaveBeenCalled();
    expect(state.api.list).toHaveBeenCalledTimes(2);
  });

  it('finishes every round while the user keeps refreshing by hand', async () => {
    let pulls = 0;
    const pull = () => { if (pulls < 5) { pulls += 1; refreshSharedTaskList(); refreshSharedTaskList(); } };
    state.link.readDeviceList.mockImplementation(async () => { pull(); return { devices: [{ deviceId: 'desktop' }] }; });
    state.api.list.mockResolvedValue([share('first'), share('second')]);
    await render();
    expect(pulls).toBe(5);
    expect(state.api.list).toHaveBeenCalledTimes(6);
    expect(targets(state.store.setDeviceSessions)).toEqual(Array.from({ length: 6 }, () => [peerOf('first'), peerOf('second')]).flat());
  });
});

it('retries offline shared hosts when the user pulls to refresh, never on its own reads, even while the public relay is down', async () => {
  state.link.sharedTaskAvailable = true;
  await render();
  await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000); state.appStateListener?.(); notifySharedTaskMembershipChanged(); });
  expect(state.api.list.mock.calls.length).toBeGreaterThan(5);
  expect(state.api.retryHost).not.toHaveBeenCalled();
  await act(async () => { refreshSharedTaskList(); });
  expect(state.api.retryHost).toHaveBeenCalledExactlyOnceWith();
  state.link.status = 'connecting';
  await render();
  await act(async () => { refreshSharedTaskList(); });
  expect(state.api.retryHost).toHaveBeenCalledTimes(2);
});
