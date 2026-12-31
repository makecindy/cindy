// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  owner: 'owner-a',
  authenticated: true,
  devices: [] as any[] | null,
  invoke: vi.fn(),
  cloudEnabled: false,
  actors: [] as Array<{ externalId: string; homeDeviceId: string | null }>,
  copies: vi.fn(),
  status: null as any,
  push: null as any,
  reopen: null as any,
  reset: null as any,
  presence: null as any,
  accessRevoked: null as any,
  controlTarget: null as any,
  ownership: null as any,
  responsiveness: null as any,
}));
vi.mock('../companionCloudStore', () => ({
  useCompanionCloud: () => ({ enabled: h.cloudEnabled, actors: h.actors }),
  companionCloudApi: () => ({ listCindyCopies: h.copies }),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: h.owner, isAuthenticated: h.authenticated }),
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => h.devices,
}));
vi.mock('@/lib/remoteDataOwnerPushFence', () => ({ isDeviceLinkRemotePushCurrent: () => true }));
import { useRemoteBotSync, useRemoteBots, useRemoteCindyIds, markRemoteBotRead, retryRemoteBotRoster, setRemoteBotPinned } from '../useRemoteBots';
import {
  __resetRemoteGroupAssistantSessionsForTests,
  useRemoteGroupAssistantSessionKeys,
  useRemoteGroupAssistantSessionSync,
} from '../remoteGroupAssistantSessions';
import {
  BOT_GROUP_ASSISTANT_SESSION_LINK_REL,
  BOT_GROUP_REMOTE_COLLECTION_ID,
  BOT_GROUP_REMOTE_RESOURCE_KIND,
} from '@cindy/maker-shared/botGroupChat';
import { DeviceLinkError, PEER_NOT_REACHED_MESSAGE, parseRemoteCollectionListRequest, REMOTE_RESOURCE_INVOKE_CHANNEL, REMOTE_RESOURCE_LIST_CHANNEL, REMOTE_RESOURCE_CHANGED_CHANNEL } from '@cindy/device-link';
import { parseRemoteBots, remoteBotKey, isRemoteBotUnread, remoteBotUnread } from '../remoteBotRoster';
import { setDataOwnerGeneration, getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { clearAllPeerUpstreamDisconnected, clearPeerUpstreamDisconnected, isPeerUpstreamDisconnected, registerPeerUpstreamProber } from '@/features/device-link/remoteChannelBackoff';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { resetBotReadStateForTests, startBotReadStateSync, getBotReadStateSyncStatus, subscribeBotReadState } from '../botReadState';
import { botReadStateFixture } from './botReadStateFixture';
import { HIDDEN_ANIMATION_ATTR } from '@/lib/hiddenAnimationGate';
import { createResponsivenessTracker } from '../../../../main/device-link/responsivenessTracker';
let reads: ReturnType<typeof botReadStateFixture>;
let stopReads: () => void;
const host = (deviceId: string, online = true, extra: Record<string, unknown> = {}) => ({
  deviceId,
  name: deviceId,
  online,
  isSelf: false,
  controlEnabled: true,
  remoteControlEnabled: true,
  ...extra,
});
const collection = (name = 'Writer') => ({
  collectionId: 'teammates',
  items: [
    {
      ref: { collectionId: 'teammates', kind: 'bot', id: 'same-bot' },
      display: { title: name },
      links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'canonical' } }],
    },
  ],
});
function useRoster() {
  useRemoteBotSync();
  return useRemoteBots();
}
async function readStateSettled() {
  const settled = () => getBotReadStateSyncStatus().phase !== 'loading' && getBotReadStateSyncStatus().phase !== 'idle';
  await new Promise<void>(resolve => {
    const off = subscribeBotReadState(() => { if (settled()) { off(); resolve(); } });
    if (settled()) { off(); resolve(); }
  });
  expect(getBotReadStateSyncStatus().phase).toBe('ready');
}
beforeEach(async () => {
  window.history.replaceState({}, '', '/');
  window.localStorage.clear();
  resetBotReadStateForTests();
  h.cloudEnabled = false;
  h.actors = [];
  h.copies.mockReset();
  h.owner = `owner-${Math.random()}`;
  h.authenticated = true;
  revokedDevicesStore.clearAll();
  setDataOwnerGeneration(h.owner);
  reads = botReadStateFixture();
  h.devices = [host('a'), host('b')];
  h.invoke.mockReset().mockResolvedValue(collection());
  vi.stubGlobal('electronAPI', undefined);
  window.electronAPI = {
    maker: reads.bridge,
    deviceLink: {
      invoke: h.invoke,
      getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
      onStatusChanged: (fn: any) => {
        h.status = fn;
        return () => {};
      },
      onRemotePush: (fn: any) => {
        h.push = fn;
        return () => {};
      },
      onPeerLinkReopened: (fn: any) => {
        h.reopen = fn;
        return () => {};
      },
      onPeerLinkReset: (fn: any) => {
        h.reset = fn;
        return () => {};
      },
      onPresenceChanged: (fn: any) => {
        h.presence = fn;
        return () => {};
      },
      onAccessRevoked: (fn: any) => {
        h.accessRevoked = fn;
        return () => {};
      },
      onControlTargetChanged: (fn: any) => {
        h.controlTarget = fn;
        return () => {};
      },
      onOwnershipChanged: (fn: any) => {
        h.ownership = fn;
        return () => {};
      },
      onResponsivenessChanged: (fn: any) => {
        h.responsiveness = fn;
        return () => {};
      },
    },
  } as any;
  stopReads = startBotReadStateSync();
  await readStateSettled();
});
afterEach(async () => {
  cleanup(); stopReads(); resetBotReadStateForTests();
  const owner = getDataOwnerGeneration();
  await reads.bridge.botReadState({ owner: { ...owner, dataOwnerId: owner.dataOwnerId! }, action: 'snapshot' });
  reads.dispose(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
});
it('keeps more than 200 device-qualified companions and never scans read storage per delegation', async () => {
  const get = vi.spyOn(Storage.prototype, 'getItem');
  const keys = vi.spyOn(Storage.prototype, 'key');
  const many = { collectionId: 'teammates', items: Array.from({ length: 110 }, (_, i) => ({
    ref: { collectionId: 'teammates', kind: 'bot', id: `bot-${i}` },
    display: { title: `Writer ${i}`, lastReplyAt: 100 },
    links: [{ rel: 'conversation', target: { kind: 'session', sessionId: `canonical-${i}` } }],
  })) };
  h.invoke.mockImplementation(async (_device, channel) => channel === REMOTE_RESOURCE_LIST_CHANNEL
    ? many : { ok: true, delegations: [] });
  const { result, rerender } = renderHook(useRoster);
  await waitFor(() => expect(result.current).toHaveLength(220));
  await waitFor(() => expect(result.current.every(bot => bot.delegatedSessionIds !== undefined)).toBe(true));
  expect(keys).not.toHaveBeenCalled();
  expect(get).toHaveBeenCalledTimes(1);
  act(() => markRemoteBotRead('b', 'bot-109', 300));
  h.devices = [host('a', false), host('b', false)]; rerender();
  const late = result.current.find(bot => bot.deviceId === 'b' && bot.id === 'bot-109')!;
  expect(late.readAt).toBe(300);
  expect(result.current).toHaveLength(220);
});
it('restores all cached rows beyond 200 and imports legacy device-qualified acknowledgements', async () => {
  stopReads(); resetBotReadStateForTests();
  const rows = Array.from({ length: 205 }, (_, i) => ({ id: `old-${i}`, deviceId: 'a', deviceName: 'A', name: 'Writer',
    avatar: '', avatarColor: '', description: '', preview: '', activityAt: 100, lastReplyAt: 200, readAt: 300 }));
  localStorage.setItem(`cindy.remoteBots.v1.${h.owner}`, JSON.stringify(rows));
  stopReads = startBotReadStateSync();
  await readStateSettled();
  h.devices = [host('a', false)];
  const { result } = renderHook(useRoster);
  await waitFor(() => expect(result.current).toHaveLength(205));
  expect(result.current[204].readAt).toBe(300);
  expect(result.current.some(isRemoteBotUnread)).toBe(false);
});
it('keeps a corrupt migration source intact even after the main window obtains a live roster', async () => {
  stopReads(); resetBotReadStateForTests();
  const key = `cindy.remoteBots.v1.${h.owner}`;
  localStorage.setItem(key, '{corrupt');
  stopReads = startBotReadStateSync();
  await readStateSettled();
  vi.useFakeTimers();
  try {
    const { result } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(result.current).toHaveLength(2);
    expect(getBotReadStateSyncStatus().corruptSources).toContain(key);
    expect(localStorage.getItem(key)).toBe('{corrupt');
  } finally { vi.useRealTimers(); }
});
it('lets secondary mirrors update but never replace the main window roster cache', async () => {
  window.history.replaceState({}, '', '/?secondaryWindow=1');
  const write = vi.spyOn(Storage.prototype, 'setItem');
  vi.useFakeTimers();
  try {
    const { result } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(result.current).toHaveLength(2);
    act(() => markRemoteBotRead('a', 'same-bot', 300));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(result.current.find(bot => bot.deviceId === 'a')?.readAt).toBe(300);
    expect(write).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

describe('remote teammate roster', () => {
  it('keeps identical bot ids on two hosts distinct and retains only the offline host as offline', async () => {
    const { result, rerender } = renderHook(useRoster);
    await waitFor(() => expect(result.current).toHaveLength(2));
    expect(new Set(result.current.map(remoteBotKey)).size).toBe(2);
    for (const call of h.invoke.mock.calls.filter(call => call[1] === REMOTE_RESOURCE_LIST_CHANNEL))
      expect(parseRemoteCollectionListRequest(call[2][0])).not.toBeNull();
    h.devices = [host('a', false), host('b')];
    rerender();
    expect(result.current.find((b) => b.deviceId === 'b')?.online).toBe(true);
    await waitFor(() => expect(result.current.find((b) => b.deviceId === 'b')?.online).toBe(true));
    expect(result.current.find((b) => b.deviceId === 'a')?.online).toBe(false);
    h.devices = [host('a'), host('b')];
    rerender();
    await waitFor(() => expect(result.current.every((b) => b.online)).toBe(true));
  });
  it('rejects a late reply after the relay stops', async () => {
    let finish!: (value: unknown) => void;
    h.invoke.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { result } = renderHook(useRoster);
    await waitFor(() => expect(h.invoke).toHaveBeenCalled());
    act(() => h.status({ status: 'stopped' }));
    await act(async () => finish(collection()));
    expect(result.current).toEqual([]);
  });
  it('drops the previous account and its late response', async () => {
    let finish!: (value: unknown) => void;
    h.invoke.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { result, rerender } = renderHook(useRoster);
    await waitFor(() => expect(h.invoke).toHaveBeenCalled());
    h.owner = 'new-account';
    setDataOwnerGeneration(h.owner);
    h.devices = [];
    rerender();
    await act(async () => finish(collection('Old account')));
    expect(result.current).toEqual([]);
  });
  it('an unsupported older host cannot erase a working host', async () => {
    h.invoke.mockImplementation((id) =>
      id === 'a' ? Promise.reject(new Error('CHANNEL_NOT_ALLOWED')) : Promise.resolve(collection()),
    );
    const { result } = renderHook(useRoster);
    await waitFor(() => expect(result.current).toHaveLength(1));
    expect(result.current[0].deviceId).toBe('b');
  });
  it('rejects another resource kind instead of treating it as a writable companion', () => {
    const wrong = collection();
    wrong.items[0].ref.kind = 'document';
    expect(() => parseRemoteBots(wrong, 'a', 'A')).toThrow();
  });
});


it('rechecks unknown relay state on a manual roster retry', async () => {
  vi.mocked(window.electronAPI.deviceLink.getState).mockRejectedValueOnce(new Error('unavailable'));
  const { result } = renderHook(useRoster);
  await act(async () => {});
  expect(h.invoke).not.toHaveBeenCalled();
  await act(async () => retryRemoteBotRoster('a'));
  await waitFor(() => expect(result.current.some(row => row.deviceId === 'a' && row.online)).toBe(true));
  expect(h.invoke.mock.calls.filter(([, channel]) => channel === REMOTE_RESOURCE_LIST_CHANNEL)
    .map(([deviceId]) => deviceId)).toEqual(['a']);
});

it('does not let a late initial online state undo a stopped relay push', async () => {
  let finish!: (state: unknown) => void;
  (window.electronAPI.deviceLink.getState as any).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  renderHook(useRoster);
  act(() => h.status({ status: 'stopped' }));
  await act(async () => finish({ linkStatus: 'online' }));
  expect(h.invoke).not.toHaveBeenCalled();
});
it('requires fresh choice evidence after reconnect even if the first roster read fails', async () => {
  h.devices = [host('a')];
  const pending = collection();
  Object.assign(pending.items[0].display, { teammateActivity: { phase: 'needs-interaction', hasPendingChoice: true } });
  h.invoke.mockResolvedValue(pending);
  const { result } = renderHook(useRoster);
  await waitFor(() => expect(result.current[0]?.hasPendingChoice).toBe(true));
  act(() => h.status({ status: 'reconnecting' }));
  expect(result.current[0]).toMatchObject({ online: false });
  expect(result.current[0].hasPendingChoice).toBeFalsy();
  h.invoke.mockRejectedValue(new Error('roster temporarily unavailable'));
  act(() => h.status({ status: 'online' }));
  await waitFor(() => expect(result.current[0].online).toBe(true));
  expect(result.current[0].hasPendingChoice).toBeFalsy();
  expect(result.current[0].teammateActivity).toBeUndefined();

  h.invoke.mockResolvedValue(collection());
  act(() => h.status({ status: 'online' }));
  await waitFor(() => expect(result.current[0].hasPendingChoice).toBe(false));
  h.invoke.mockResolvedValue(pending);
  act(() => h.status({ status: 'online' }));
  await waitFor(() => expect(result.current[0].hasPendingChoice).toBe(true));
});

it('keeps cached companions offline on reconnect and preserves device-qualified unread state', async () => {
  const withReply = (at: number) => { const value = collection(); Object.assign(value.items[0].display, { lastReplyAt: at }); return value; };
  h.invoke.mockResolvedValue(withReply(100));
  const { result } = renderHook(useRoster);
  await waitFor(() => expect(result.current).toHaveLength(2));
  expect(result.current.some(isRemoteBotUnread)).toBe(false);
  act(() => h.status({ status: 'reconnecting' }));
  expect(result.current.every((bot) => !bot.online)).toBe(true);
  h.invoke.mockResolvedValue(withReply(200));
  act(() => h.status({ status: 'online' }));
  await waitFor(() => expect(result.current.every(isRemoteBotUnread)).toBe(true));
  act(() => markRemoteBotRead('a', 'same-bot', 200));
  expect(isRemoteBotUnread(result.current.find((bot) => bot.deviceId === 'a')!)).toBe(false);
  expect(isRemoteBotUnread(result.current.find((bot) => bot.deviceId === 'b')!)).toBe(true);
});

it('re-sends a read position the home computer has not acknowledged, on the next read and on reconnect', async () => {
  let hostRead = 100;
  let failing = true;
  const published = () => { const value = collection(); Object.assign(value.items[0].display, { lastReplyAt: 200, lastReadAt: hostRead }); return value; };
  h.invoke.mockImplementation(async (_device, channel) => {
    if (channel === REMOTE_RESOURCE_LIST_CHANNEL) return published();
    if (channel === REMOTE_RESOURCE_INVOKE_CHANNEL) { if (failing) throw new Error('offline'); return { effects: [], lastReadAt: 200 }; }
    return { ok: true, delegations: [] };
  });
  const reads = () => h.invoke.mock.calls.filter(call => call[0] === 'a' && call[1] === REMOTE_RESOURCE_INVOKE_CHANNEL);
  const { result } = renderHook(useRoster);
  await waitFor(() => expect(result.current).toHaveLength(2));
  await act(async () => markRemoteBotRead('a', 'same-bot', 200));
  expect(reads()).toHaveLength(1);
  expect(reads()[0][2][0]).toMatchObject({ actionId: 'read', resourceRef: { id: 'same-bot' }, input: { at: 200 } });
  await act(async () => markRemoteBotRead('a', 'same-bot', 200));
  expect(reads()).toHaveLength(2);
  const lists = () => h.invoke.mock.calls.filter(call => call[1] === REMOTE_RESOURCE_LIST_CHANNEL).length;
  failing = false;
  let before = lists();
  act(() => h.status({ status: 'online' }));
  await waitFor(() => expect(reads()).toHaveLength(3));
  hostRead = 200;
  before = lists();
  act(() => h.status({ status: 'online' }));
  await waitFor(() => expect(lists()).toBeGreaterThan(before));
  expect(reads()).toHaveLength(3);
  expect(isRemoteBotUnread(result.current.find((bot) => bot.deviceId === 'a')!)).toBe(false);
  expect(reads().every(call => call[0] === 'a')).toBe(true);
});

it('does not reinterpret a resource read error as device disconnection', async () => {
  h.devices = [host('reachable')];
  h.invoke.mockResolvedValue(collection());
  const { result } = renderHook(useRoster);
  await waitFor(() => expect(result.current).toHaveLength(1));
  expect(result.current[0].online).toBe(true);
  h.invoke.mockRejectedValue(new Error('model/resource failure'));
  act(() => h.status({ status: 'online' }));
  await waitFor(() => expect(h.invoke.mock.calls.filter(call => call[1] === REMOTE_RESOURCE_LIST_CHANNEL)).toHaveLength(2));
  expect(result.current[0].online).toBe(true);
  act(() => h.status({ status: 'stopped' }));
  expect(result.current[0].online).toBe(false);
  expect(result.current[0].connectionKnown).toBe(true);
});

it('parses exact following links without confusing them with the canonical conversation', () => {
  const response = collection();
  response.items[0].links.push(
    { rel: 'following', target: { kind: 'session', sessionId: 'taken-over' } },
    { rel: 'following', target: { kind: 'session', sessionId: 'taken-over' } },
    { rel: 'following', target: { kind: 'resource', sessionId: 'not-a-task' } },
  );
  expect(parseRemoteBots(response, 'a', 'Laptop')[0]).toMatchObject({
    sessionId: 'canonical', followingSessionIds: ['taken-over'],
  });
  expect(parseRemoteBots(collection(), 'a', 'Laptop')[0]).toMatchObject({
    followingSessionIds: [],
  });
});

it('hydrates exact creation attribution through the existing task-card API on each computer', async () => {
  h.invoke.mockImplementation(async (device, channel) => channel === REMOTE_RESOURCE_LIST_CHANNEL
    ? collection() : { ok: true, delegations: [
      { requestingBotId: 'same-bot', childSessionId: `${device}-child` },
      { requestingBotId: 'same-bot', childSessionId: `${device}-child` },
      { requestingBotId: 'someone-else', childSessionId: 'not-owned' },
      { requestingBotId: 'same-bot', childSessionId: null },
    ] });
  const { result } = renderHook(useRoster);
  await waitFor(() => expect(result.current.map(bot => bot.delegatedSessionIds)).toEqual([['a-child'], ['b-child']]));
  expect(h.invoke).toHaveBeenCalledWith('a', 'maker:bot-delegations:list', ['canonical']);
  expect(h.invoke).toHaveBeenCalledWith('b', 'maker:bot-delegations:list', ['canonical']);
});

const taskReads = () => h.invoke.mock.calls.filter(call => call[1] === 'maker:bot-delegations:list').length;
const rosterReads = () => h.invoke.mock.calls.filter(call => call[1] === REMOTE_RESOURCE_LIST_CHANNEL).length;

describe('remote roster invalidation', () => {
  it('refreshes a completed remote conversation when its last choice opens or closes', async () => {
    let pending = false;
    h.invoke.mockImplementation(async (device, channel) => {
      if (channel !== REMOTE_RESOURCE_LIST_CHANNEL) return { ok: true, delegations: [] };
      const response = collection();
      Object.assign(response.items[0].display, {
        teammateActivity: { phase: 'completed', hasPendingChoice: device === 'a' && pending },
      });
      return response;
    });
    const { result } = renderHook(useRoster);
    await waitFor(() => expect(result.current).toHaveLength(2));
    for (const value of [true, false]) {
      pending = value;
      act(() => h.push({ deviceId: 'a', channel: REMOTE_RESOURCE_CHANGED_CHANNEL, payload: { collectionId: 'teammates' } }));
      await waitFor(() => expect(result.current.find(bot => bot.deviceId === 'a')?.hasPendingChoice).toBe(value));
      expect(result.current.find(bot => bot.deviceId === 'b')?.hasPendingChoice).toBe(false);
    }
  });

  it('ignores group changes and still refreshes on a payload-less notification', async () => {
    h.devices = [host('a')];
    vi.useFakeTimers();
    try {
      const { result } = renderHook(useRoster);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      h.invoke.mockClear().mockResolvedValue(collection('Updated'));

      act(() => h.push({
        deviceId: 'a',
        channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
        payload: { collectionId: 'bot-groups', resourceRefs: [{ collectionId: 'bot-groups', kind: 'bot-group', id: 'group' }] },
      }));
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(rosterReads()).toBe(0);

      act(() => h.push({ deviceId: 'a', channel: REMOTE_RESOURCE_CHANGED_CHANNEL }));
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(rosterReads()).toBe(1);
      expect(result.current[0].name).toBe('Updated');
    } finally { vi.useRealTimers(); }
  });

  it('reads once more after a slow roster request and folds later bursts into that read', async () => {
    h.devices = [host('a')];
    h.invoke.mockResolvedValueOnce({ collectionId: 'teammates', items: [] });
    const heldReads: Array<(value: unknown) => void> = [];
    const heldAttribution: Array<(value: unknown) => void> = [];
    let hold = true;
    let active = 0;
    let peak = 0;
    const invalidate = () => h.push({
      deviceId: 'a', channel: REMOTE_RESOURCE_CHANGED_CHANNEL, payload: { collectionId: 'teammates' },
    });
    vi.useFakeTimers();
    try {
      const { result } = renderHook(useRoster);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      h.invoke.mockClear().mockImplementation(async (_device, channel) => {
        if (channel === 'maker:bot-delegations:list') return new Promise(resolve => heldAttribution.push(resolve));
        peak = Math.max(peak, ++active);
        try {
          return hold ? await new Promise(resolve => heldReads.push(resolve)) : collection('Fresh');
        } finally {
          active -= 1;
        }
      });

      for (let burst = 0; burst < 3; burst += 1) {
        act(() => { invalidate(); invalidate(); });
        await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      }
      hold = false;
      await act(async () => {
        heldReads.forEach(finish => finish(collection('While changing')));
        await vi.advanceTimersByTimeAsync(0);
        heldAttribution.forEach(finish => finish({ ok: true, delegations: [] }));
      });
      expect({ reads: rosterReads(), peak, name: result.current[0].name }).toEqual({
        reads: 2, peak: 1, name: 'Fresh',
      });
      expect(taskTargets()).toEqual(['canonical']);
    } finally { vi.useRealTimers(); }
  });

  it('discards the old connection’s queued refresh and late result after reconnect', async () => {
    h.devices = [host('a')];
    let finish!: (value: unknown) => void;
    h.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    h.invoke.mockResolvedValue(collection('Reconnected'));
    vi.useFakeTimers();
    try {
      const { result } = renderHook(useRoster);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      act(() => h.push({ deviceId: 'a', channel: REMOTE_RESOURCE_CHANGED_CHANNEL }));
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      act(() => {
        h.status({ status: 'reconnecting' });
        h.status({ status: 'online' });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(result.current[0]?.name).toBe('Reconnected');
      await act(async () => { finish(collection('Old connection')); });
      expect(rosterReads()).toBe(2);
      expect(result.current[0].name).toBe('Reconnected');
    } finally { vi.useRealTimers(); }
  });
});

it('reads creation attribution once, then only on delegation pushes, keeping it on failure', async () => {
  h.devices = [host('a')];
  let response: unknown = { ok: true, delegations: [{ requestingBotId: 'same-bot', childSessionId: 'child' }] };
  h.invoke.mockImplementation(async (_device, channel) => channel === REMOTE_RESOURCE_LIST_CHANNEL ? collection() : response);
  const { result } = renderHook(useRoster);
  await waitFor(() => expect(result.current[0]?.delegatedSessionIds).toEqual(['child']));
  expect(taskReads()).toBe(1);
  vi.useFakeTimers();
  try {
    act(() => h.push({ deviceId: 'a', channel: REMOTE_RESOURCE_CHANGED_CHANNEL }));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    act(() => h.status({ status: 'reconnecting' }));
    act(() => h.status({ status: 'online' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(rosterReads()).toBe(3);
    expect(taskReads()).toBe(1);
    response = { ok: false, errorCode: 'HOST_NOT_READY' };
    act(() => h.push({ deviceId: 'a', channel: 'maker:bot-delegation:changed' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(taskReads()).toBe(2);
    expect(result.current[0].delegatedSessionIds).toEqual(['child']);
    response = { ok: true, delegations: [] };
    act(() => h.status({ status: 'online' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(taskReads()).toBe(3);
    expect(result.current[0].delegatedSessionIds).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it('retries attribution for a changed main chat until a read succeeds', async () => {
  h.devices = [host('a')];
  let roster = collection();
  let response: unknown = { ok: true, delegations: [{ requestingBotId: 'same-bot', childSessionId: 'child' }] };
  h.invoke.mockImplementation(async (_device, channel) => channel === REMOTE_RESOURCE_LIST_CHANNEL ? roster : response);
  const { result } = renderHook(useRoster);
  await waitFor(() => expect(result.current[0]?.delegatedSessionIds).toEqual(['child']));
  roster = collection();
  roster.items[0].links = [{ rel: 'conversation', target: { kind: 'session', sessionId: 'moved' } }];
  response = { ok: false, errorCode: 'HOST_NOT_READY' };
  vi.useFakeTimers();
  try {
    act(() => h.status({ status: 'online' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(taskReads()).toBe(2);
    expect(result.current[0]).toMatchObject({ sessionId: 'moved', delegatedSessionIds: ['child'] });
    response = { ok: true, delegations: [{ requestingBotId: 'same-bot', childSessionId: 'moved-child' }] };
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
    act(() => h.status({ status: 'online' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(taskReads()).toBe(3);
    expect(result.current[0].delegatedSessionIds).toEqual(['moved-child']);
  } finally { vi.useRealTimers(); }
});

it('reads attribution only for cached teammates that do not have it yet', async () => {
  const cached = (deviceId: string, extra = {}) => ({ id: 'same-bot', deviceId, deviceName: deviceId, name: 'Writer',
    avatar: '', avatarColor: '', description: '', preview: '', activityAt: 100, sessionId: 'canonical', ...extra });
  localStorage.setItem(`cindy.remoteBots.v1.${h.owner}`, JSON.stringify([cached('a', { delegatedSessionIds: ['a-child'] }), cached('b')]));
  h.invoke.mockImplementation(async (device, channel) => channel === REMOTE_RESOURCE_LIST_CHANNEL
    ? collection() : { ok: true, delegations: [{ requestingBotId: 'same-bot', childSessionId: `${device}-new` }] });
  const { result } = renderHook(useRoster);
  await waitFor(() => expect(result.current.map(bot => bot.delegatedSessionIds)).toEqual([['a-child'], ['b-new']]));
  expect(h.invoke.mock.calls.filter(call => call[1] === 'maker:bot-delegations:list')).toEqual([['b', 'maker:bot-delegations:list', ['canonical']]]);
});

it('checks restored attribution once per sign-in so a task added while the app was closed gets its creator', async () => {
  h.devices = [host('a')];
  localStorage.setItem(`cindy.remoteBots.v1.${h.owner}`, JSON.stringify([{ id: 'same-bot', deviceId: 'a', deviceName: 'a',
    name: 'Writer', avatar: '', avatarColor: '', description: '', preview: '', activityAt: 100, sessionId: 'canonical',
    delegatedSessionIds: ['old-child'] }]));
  h.invoke.mockImplementation(async (_device, channel) => channel === REMOTE_RESOURCE_LIST_CHANNEL ? collection() : {
    ok: true, delegations: [{ requestingBotId: 'same-bot', childSessionId: 'old-child' }, { requestingBotId: 'same-bot', childSessionId: 'new-child' }] });
  const online = async () => {
    act(() => h.status({ status: 'online' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  };
  vi.useFakeTimers();
  try {
    const { result } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await online();
    expect(rosterReads()).toBe(2);
    expect(taskTargets()).toEqual([]);
    expect(result.current[0].delegatedSessionIds).toEqual(['old-child']);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(taskTargets()).toEqual(['canonical']);
    expect(result.current[0].delegatedSessionIds).toEqual(['old-child', 'new-child']);
    await online();
    expect(taskTargets()).toEqual(['canonical']);
  } finally { vi.useRealTimers(); }
});

it('skips the delayed check when restored attribution was already confirmed', async () => {
  h.devices = [host('a')];
  localStorage.setItem(`cindy.remoteBots.v1.${h.owner}`, JSON.stringify([{ id: 'same-bot', deviceId: 'a', deviceName: 'a',
    name: 'Writer', avatar: '', avatarColor: '', description: '', preview: '', activityAt: 100, sessionId: 'old-chat',
    delegatedSessionIds: ['old-child'] }]));
  h.invoke.mockImplementation(async (_device, channel) => channel === REMOTE_RESOURCE_LIST_CHANNEL ? collection()
    : { ok: true, delegations: [{ requestingBotId: 'same-bot', childSessionId: 'new-child' }] });
  vi.useFakeTimers();
  try {
    const { result } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(taskTargets()).toEqual(['canonical']);
    expect(result.current[0].delegatedSessionIds).toEqual(['new-child']);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(rosterReads()).toBe(1);
    expect(taskTargets()).toEqual(['canonical']);
  } finally { vi.useRealTimers(); }
});

const teammatesAB = () => {
  const roster = collection();
  roster.items.push({ ...roster.items[0], ref: { ...roster.items[0].ref, id: 'second-bot' },
    links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'second' } }] });
  return roster;
};
const createdBy = (sessionId: string) => ({ ok: true, delegations: [
  { requestingBotId: sessionId === 'canonical' ? 'same-bot' : 'second-bot', childSessionId: `${sessionId}-child` }] });
const taskTargets = () => h.invoke.mock.calls.filter(call => call[1] === 'maker:bot-delegations:list').map(call => call[2][0]);

const rosterWithBots = (count: number) => ({
  collectionId: 'teammates',
  items: Array.from({ length: count }, (_, i) => {
    const number = String(i).padStart(3, '0');
    return {
      ref: { collectionId: 'teammates', kind: 'bot', id: `bot-${number}` },
      display: { title: `Fixture ${number}`, lastReplyAt: 100 },
      links: [{ rel: 'conversation', target: { kind: 'session', sessionId: `session-${number}` } }],
    };
  }),
});

it('does not write the roster cache for read acknowledgements', async () => {
  h.devices = [host('a')];
  h.invoke.mockImplementation(async (_device, channel) => channel === REMOTE_RESOURCE_LIST_CHANNEL
    ? rosterWithBots(8) : { ok: true, delegations: [] });
  const key = `cindy.remoteBots.v1.${h.owner}`;
  const setItem = vi.spyOn(Storage.prototype, 'setItem');
  vi.useFakeTimers();
  try {
    const { result } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    const saved = window.localStorage.getItem(key)!;
    expect(JSON.parse(saved)).toHaveLength(8);
    setItem.mockClear();
    for (let at = 200; at < 210; at++) {
      await act(async () => { markRemoteBotRead('a', 'bot-000', at); });
      expect(result.current[0].readAt).toBe(at);
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    const writes = setItem.mock.calls.filter(([written]) => written === key);
    expect({ writes: writes.length, bytes: writes.reduce((total, [, value]) => total + Buffer.byteLength(value), 0) })
      .toEqual({ writes: 0, bytes: 0 });
    expect(window.localStorage.getItem(key)).toBe(saved);
  } finally { vi.useRealTimers(); }
});

it('batches 64 delegation results in the roster cache while publishing progress immediately', async () => {
  h.devices = [host('a')];
  const roster = rosterWithBots(64);
  const attribution = (suffix: string) => ({ ok: true, delegations: [{ requestingBotId: `bot-${suffix}`, childSessionId: `child-${suffix}` }] });
  let first!: (result: unknown) => void;
  let second!: (result: unknown) => void;
  h.invoke.mockImplementation(async (_device, channel, [session]) => {
    if (channel === REMOTE_RESOURCE_LIST_CHANNEL) return roster;
    if (session === 'session-000') return new Promise(resolve => { first = resolve; });
    if (session === 'session-001') return new Promise(resolve => { second = resolve; });
    return attribution(String(session).slice(-3));
  });
  const key = `cindy.remoteBots.v1.${h.owner}`;
  const setItem = vi.spyOn(Storage.prototype, 'setItem');
  vi.useFakeTimers();
  try {
    const { result } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    setItem.mockClear();
    await act(async () => { first(attribution('000')); });
    expect(result.current[0].delegatedSessionIds).toEqual(['child-000']);
    expect(result.current[1].delegatedSessionIds).toBeUndefined();
    await act(async () => { second(attribution('001')); });
    expect(result.current.filter(bot => bot.delegatedSessionIds?.length === 1)).toHaveLength(64);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    const saved = window.localStorage.getItem(key)!;
    expect(JSON.parse(saved)[63].delegatedSessionIds).toEqual(['child-063']);
    const writes = setItem.mock.calls.filter(([written]) => written === key);
    expect({ writes: writes.length, bytes: writes.reduce((total, [, value]) => total + Buffer.byteLength(value), 0) })
      .toEqual({ writes: 1, bytes: Buffer.byteLength(saved) });
  } finally { vi.useRealTimers(); }
});

it('retries an unchanged roster after a failed cache write', async () => {
  h.devices = [host('a')];
  h.invoke.mockImplementation(async (_device, channel) => channel === REMOTE_RESOURCE_LIST_CHANNEL
    ? collection() : createdBy('canonical'));
  const key = `cindy.remoteBots.v1.${h.owner}`;
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('storage temporarily unavailable'); });
  vi.useFakeTimers();
  try {
    renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(window.localStorage.getItem(key)).toBeNull();
    act(() => h.status({ status: 'online' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    const attempts = setItem.mock.calls.filter(([written]) => written === key);
    expect(attempts).toHaveLength(2);
    expect(attempts[0][1]).toBe(attempts[1][1]);
    expect(window.localStorage.getItem(key)).toBe(attempts[1][1]);
  } finally { vi.useRealTimers(); }
});

it('keeps completed delegations when a newer roster supersedes a pending read', async () => {
  h.devices = [host('a')];
  const held: Array<(value: unknown) => void> = [];
  h.invoke.mockImplementation(async (_device, channel, [session]) => {
    if (channel === REMOTE_RESOURCE_LIST_CHANNEL) return teammatesAB();
    if (session === 'canonical') return createdBy(session);
    return new Promise(resolve => { held.push(resolve); });
  });
  vi.useFakeTimers();
  try {
    const { result } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current[0].delegatedSessionIds).toEqual(['canonical-child']);
    await act(async () => { h.status({ status: 'online' }); });
    expect(held).toHaveLength(2);
    await act(async () => { held[0]({ ok: true, delegations: [{ requestingBotId: 'second-bot', childSessionId: 'stale' }] }); });
    expect(result.current.map(bot => bot.delegatedSessionIds)).toEqual([['canonical-child'], undefined]);
    await act(async () => { held[1](createdBy('second')); await vi.advanceTimersByTimeAsync(500); });
    expect(result.current.map(bot => bot.delegatedSessionIds)).toEqual([['canonical-child'], ['second-child']]);
    expect(taskTargets()).toEqual(['canonical', 'second', 'second']);
    const saved = JSON.parse(window.localStorage.getItem(`cindy.remoteBots.v1.${h.owner}`)!);
    expect(saved.map((bot: { delegatedSessionIds: string[] }) => bot.delegatedSessionIds)).toEqual([['canonical-child'], ['second-child']]);
  } finally { vi.useRealTimers(); }
});

it.each(['revocation', 'empty roster'] as const)('commits %s and ignores the interrupted delegation', async (reason) => {
  h.devices = [host('a')];
  let finish!: (value: unknown) => void;
  let roster = collection();
  h.invoke.mockImplementation(async (_device, channel) => channel === REMOTE_RESOURCE_LIST_CHANNEL
    ? roster : new Promise(resolve => { finish = resolve; }));
  const key = `cindy.remoteBots.v1.${h.owner}`;
  const setItem = vi.spyOn(Storage.prototype, 'setItem');
  vi.useFakeTimers();
  try {
    const { result } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(JSON.parse(window.localStorage.getItem(key)!)).toHaveLength(1);
    setItem.mockClear();
    await act(async () => {
      if (reason === 'revocation') revokedDevicesStore.markRevoked('a');
      else { roster = { ...roster, items: [] }; h.status({ status: 'online' }); }
    });
    expect(window.localStorage.getItem(key)).toBe('[]');
    await act(async () => { finish(createdBy('canonical')); await vi.advanceTimersByTimeAsync(500); });
    expect(result.current).toEqual([]);
    expect(setItem.mock.calls.filter(([written]) => written === key)).toEqual([[key, '[]']]);
  } finally { vi.useRealTimers(); }
});

it('commits a revocation while the device directory is unavailable', async () => {
  h.devices = [host('a'), host('b')];
  h.invoke.mockImplementation(async (_device, channel) => channel === REMOTE_RESOURCE_LIST_CHANNEL
    ? collection() : { ok: true, delegations: [] });
  const key = `cindy.remoteBots.v1.${h.owner}`;
  const storedDevices = () => JSON.parse(window.localStorage.getItem(key) ?? '[]').map((bot: { deviceId: string }) => bot.deviceId);
  const setItem = vi.spyOn(Storage.prototype, 'setItem');
  vi.useFakeTimers();
  try {
    const { result, rerender, unmount } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(getBotReadStateSyncStatus().phase).toBe('ready');
    expect(storedDevices()).toEqual(['a', 'b']);
    setItem.mockClear();

    h.devices = null;
    rerender();
    act(() => revokedDevicesStore.markRevoked('a'));
    const visible = result.current.map(bot => bot.deviceId);
    const storedAtRevocation = storedDevices();
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });

    expect({ visible, storedAtRevocation, storedAfterUnmount: storedDevices(),
      writes: setItem.mock.calls.filter(([written]) => written === key).length })
      .toEqual({ visible: ['b'], storedAtRevocation: ['b'], storedAfterUnmount: ['b'], writes: 1 });
  } finally { vi.useRealTimers(); }
});

it.each(['main', 'secondary'] as const)('handles a revocation while the first read snapshot is loading in the %s window', async (windowRole) => {
  stopReads();
  resetBotReadStateForTests();
  h.devices = null;
  if (windowRole === 'secondary') window.history.replaceState({}, '', '/?secondaryWindow=1');
  const key = `cindy.remoteBots.v1.${h.owner}`;
  window.localStorage.setItem(key, JSON.stringify(['a', 'b'].map(deviceId => ({
    id: 'same-bot', deviceId, deviceName: deviceId, name: 'Writer',
    avatar: '', avatarColor: '', description: '', preview: '', activityAt: 100,
  }))));
  const storedDevices = () => JSON.parse(window.localStorage.getItem(key) ?? '[]').map((bot: { deviceId: string }) => bot.deviceId);
  const setItem = vi.spyOn(Storage.prototype, 'setItem');
  const readState = reads.bridge.botReadState;
  let releaseSnapshot!: () => void;
  const held = new Promise<void>(resolve => { releaseSnapshot = resolve; });
  const read = vi.spyOn(reads.bridge, 'botReadState').mockImplementationOnce(async request => {
    await held;
    return readState(request);
  });

  vi.useFakeTimers();
  try {
    stopReads = startBotReadStateSync();
    const { result, unmount } = renderHook(useRoster);
    await act(async () => {});
    expect(read.mock.calls[0]?.[0].action).toBe('snapshot');
    expect(getBotReadStateSyncStatus().phase).toBe('loading');
    expect(result.current.map(bot => bot.deviceId)).toEqual(['a', 'b']);

    act(() => revokedDevicesStore.markRevoked('a'));
    expect(result.current.map(bot => bot.deviceId)).toEqual(['b']);
    expect(storedDevices()).toEqual(['a', 'b']);
    expect(setItem).not.toHaveBeenCalled();

    await act(async () => { releaseSnapshot(); await readStateSettled(); });
    unmount();
    expect({ devices: storedDevices(), writes: setItem.mock.calls.filter(([written]) => written === key).length })
      .toEqual(windowRole === 'main' ? { devices: ['b'], writes: 1 } : { devices: ['a', 'b'], writes: 0 });
  } finally {
    releaseSnapshot();
    vi.useRealTimers();
  }
});

it.each(['switch', 'logout', 'new generation'] as const)('cancels a queued roster cache write on %s', async (boundary) => {
  const previous = h.owner;
  h.devices = [host('a')];
  h.invoke.mockImplementation(async (_device, channel) => channel === REMOTE_RESOURCE_LIST_CHANNEL
    ? collection() : createdBy('canonical'));
  const setItem = vi.spyOn(Storage.prototype, 'setItem');
  vi.useFakeTimers();
  try {
    const { result, rerender } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current[0].delegatedSessionIds).toEqual(['canonical-child']);
    expect(setItem).not.toHaveBeenCalled();
    if (boundary === 'switch') h.owner = 'new-owner';
    if (boundary === 'logout') h.authenticated = false;
    setDataOwnerGeneration(h.authenticated ? h.owner : null);
    if (boundary !== 'new generation') { h.devices = []; rerender(); }
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(setItem.mock.calls.some(([written]) => written === `cindy.remoteBots.v1.${previous}`)).toBe(false);
    if (boundary !== 'new generation') expect(result.current).toEqual([]);
  } finally {
    if (!h.authenticated) setDataOwnerGeneration(previous);
    vi.useRealTimers();
  }
});

it('a superseded round timing out late cannot pause the round that replaced it', async () => {
  h.devices = [host('a')];
  let finishRoster!: (value: unknown) => void;
  let rosterCalls = 0;
  let aReads = 0;
  h.invoke.mockImplementation((_device, channel, args) => {
    if (channel === REMOTE_RESOURCE_LIST_CHANNEL) {
      return ++rosterCalls === 2 ? new Promise(resolve => { finishRoster = resolve; }) : Promise.resolve(teammatesAB());
    }
    return args[0] === 'canonical' && ++aReads === 1 ? new Promise(() => {}) : Promise.resolve(createdBy(args[0]));
  });
  vi.useFakeTimers();
  try {
    const { result } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    act(() => h.push({ deviceId: 'a', channel: REMOTE_RESOURCE_CHANGED_CHANNEL }));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(rosterReads()).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(9_500); });
    await act(async () => { finishRoster(teammatesAB()); await vi.advanceTimersByTimeAsync(0); });
    expect(taskTargets()).toEqual(['canonical', 'canonical', 'second']);
    expect(result.current.map(bot => bot.delegatedSessionIds)).toEqual([['canonical-child'], ['second-child']]);
  } finally { vi.useRealTimers(); }
});

it('stops waiting for a stalled attribution read, pauses the host, and does not starve later teammates', async () => {
  h.devices = [host('a')];
  h.invoke.mockImplementation((_device, channel, args) => channel === REMOTE_RESOURCE_LIST_CHANNEL
    ? Promise.resolve(teammatesAB()) : args[0] === 'canonical' ? new Promise(() => {}) : Promise.resolve(createdBy(args[0])));
  const online = async () => {
    act(() => h.status({ status: 'online' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  };
  vi.useFakeTimers();
  try {
    const { result } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    await online();
    expect(rosterReads()).toBe(2);
    expect(taskTargets()).toEqual(['canonical']);
    expect(result.current.map(bot => bot.delegatedSessionIds)).toEqual([undefined, undefined]);
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
    await online();
    expect(taskTargets()).toEqual(['canonical', 'second', 'canonical']);
    expect(result.current.map(bot => bot.delegatedSessionIds)).toEqual([undefined, ['second-child']]);
  } finally { vi.useRealTimers(); }
});

it('continues the delayed restored check after a stalled read once the host pause ends', async () => {
  h.devices = [host('a')];
  const row = (id: string, sessionId: string) => ({ id, deviceId: 'a', deviceName: 'a', name: 'Writer', avatar: '', avatarColor: '',
    description: '', preview: '', activityAt: 100, sessionId, delegatedSessionIds: [`${sessionId}-old`] });
  localStorage.setItem(`cindy.remoteBots.v1.${h.owner}`, JSON.stringify([row('same-bot', 'canonical'), row('second-bot', 'second')]));
  h.invoke.mockImplementation((_device, channel, args) => channel === REMOTE_RESOURCE_LIST_CHANNEL
    ? Promise.resolve(teammatesAB()) : args[0] === 'canonical' ? new Promise(() => {}) : Promise.resolve(createdBy(args[0])));
  vi.useFakeTimers();
  try {
    const { result } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(99_000); });
    expect(taskTargets()).toEqual(['canonical']);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(taskTargets()).toEqual(['canonical', 'second']);
    expect(result.current.find(bot => bot.id === 'second-bot')?.delegatedSessionIds).toEqual(['second-child']);
  } finally { vi.useRealTimers(); }
});

it.each([
  { label: 'after the host pause', wait: 30_000, rest: ['second'] },
  { label: 'only after the stalled teammate\'s backoff', wait: 5 * 60_000, rest: ['second', 'canonical'] },
])('keeps teammates skipped by a timed-out forced re-read unconfirmed for the next refresh ($label)', async ({ wait, rest }) => {
  h.devices = [host('a')];
  let aReads = 0;
  let bReads = 0;
  h.invoke.mockImplementation((_device, channel, args) => {
    if (channel === REMOTE_RESOURCE_LIST_CHANNEL) return Promise.resolve(teammatesAB());
    if (args[0] === 'canonical') return ++aReads >= 2 ? new Promise(() => {}) : Promise.resolve(createdBy('canonical'));
    return Promise.resolve(++bReads === 1 ? createdBy('second') : { ok: true, delegations: [
      { requestingBotId: 'second-bot', childSessionId: 'second-new' }] });
  });
  vi.useFakeTimers();
  try {
    const { result } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.map(bot => bot.delegatedSessionIds)).toEqual([['canonical-child'], ['second-child']]);
    act(() => h.push({ deviceId: 'a', channel: 'maker:bot-delegation:changed' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10_500); });
    expect(taskTargets()).toEqual(['canonical', 'second', 'canonical']);
    await act(async () => { await vi.advanceTimersByTimeAsync(wait); });
    act(() => h.push({ deviceId: 'a', channel: REMOTE_RESOURCE_CHANGED_CHANNEL }));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(taskTargets()).toEqual(['canonical', 'second', 'canonical', ...rest]);
    expect(result.current.map(bot => bot.delegatedSessionIds)).toEqual([['canonical-child'], ['second-new']]);
  } finally { vi.useRealTimers(); }
});

it('keeps a main chat change skipped by the host pause unconfirmed until it is read', async () => {
  h.devices = [host('a')];
  const rosterBA = (bChat: string) => {
    const roster = teammatesAB();
    roster.items.reverse();
    roster.items[0] = { ...roster.items[0], links: [{ rel: 'conversation', target: { kind: 'session', sessionId: bChat } }] };
    return roster;
  };
  let bChat = 'second';
  h.invoke.mockImplementation((_device, channel, args) => {
    if (channel === REMOTE_RESOURCE_LIST_CHANNEL) return Promise.resolve(rosterBA(bChat));
    if (args[0] === 'canonical') return new Promise(() => {});
    return Promise.resolve({ ok: true, delegations: [{ requestingBotId: 'second-bot', childSessionId: `${args[0]}-child` }] });
  });
  vi.useFakeTimers();
  try {
    const { result } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(taskTargets()).toEqual(['second', 'canonical']);
    bChat = 'moved';
    act(() => h.push({ deviceId: 'a', channel: REMOTE_RESOURCE_CHANGED_CHANNEL }));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(taskTargets()).toEqual(['second', 'canonical']);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    act(() => h.push({ deviceId: 'a', channel: REMOTE_RESOURCE_CHANGED_CHANNEL }));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(taskTargets()).toEqual(['second', 'canonical', 'moved']);
    expect(result.current.find(bot => bot.id === 'second-bot')?.delegatedSessionIds).toEqual(['moved-child']);
  } finally { vi.useRealTimers(); }
});

it('keeps a main chat change unconfirmed when an earlier teammate\'s timeout ends the round', async () => {
  h.devices = [host('a')];
  let roster = teammatesAB();
  roster.items.shift();
  h.invoke.mockImplementation((_device, channel, args) => {
    if (channel === REMOTE_RESOURCE_LIST_CHANNEL) return Promise.resolve(roster);
    if (args[0] === 'canonical') return new Promise(() => {});
    return Promise.resolve({ ok: true, delegations: [{ requestingBotId: 'second-bot', childSessionId: `${args[0]}-child` }] });
  });
  vi.useFakeTimers();
  try {
    const { result } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(taskTargets()).toEqual(['second']);
    roster = teammatesAB();
    roster.items[1] = { ...roster.items[1], links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'moved' } }] };
    act(() => h.push({ deviceId: 'a', channel: REMOTE_RESOURCE_CHANGED_CHANNEL }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10_500); });
    expect(taskTargets()).toEqual(['second', 'canonical']);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    act(() => h.push({ deviceId: 'a', channel: REMOTE_RESOURCE_CHANGED_CHANNEL }));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(taskTargets()).toEqual(['second', 'canonical', 'moved']);
    expect(result.current.find(bot => bot.id === 'second-bot')?.delegatedSessionIds).toEqual(['moved-child']);
  } finally { vi.useRealTimers(); }
});

it('reads for a delegation push that arrives while an ordinary roster request is in flight', async () => {
  h.devices = [host('a')];
  let finishRoster: ((value: unknown) => void) | null = null;
  let deferRoster = false;
  let aReads = 0;
  h.invoke.mockImplementation((_device, channel) => {
    if (channel === REMOTE_RESOURCE_LIST_CHANNEL) {
      return deferRoster ? new Promise(resolve => { deferRoster = false; finishRoster = resolve; }) : Promise.resolve(collection());
    }
    return Promise.resolve({ ok: true, delegations: [{ requestingBotId: 'same-bot', childSessionId: ++aReads === 1 ? 'child' : 'new-child' }] });
  });
  vi.useFakeTimers();
  try {
    const { result } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current[0].delegatedSessionIds).toEqual(['child']);
    deferRoster = true;
    act(() => h.status({ status: 'online' }));
    act(() => h.push({ deviceId: 'a', channel: 'maker:bot-delegation:changed' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    await act(async () => { finishRoster!(collection()); await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(taskTargets()).toEqual(['canonical', 'canonical']);
    expect(result.current[0].delegatedSessionIds).toEqual(['new-child']);
  } finally { vi.useRealTimers(); }
});

it('cannot restore old attribution when a pending task-card read completes after switching accounts', async () => {
  h.devices = [host('a')];
  let finish!: (value: unknown) => void;
  h.invoke.mockImplementation(async (_device, channel) => channel === REMOTE_RESOURCE_LIST_CHANNEL
    ? collection() : new Promise(resolve => { finish = resolve; }));
  const { result, rerender } = renderHook(useRoster);
  await waitFor(() => expect(finish).toBeDefined());
  h.owner = 'new-owner';
  setDataOwnerGeneration(h.owner);
  h.devices = [];
  rerender();
  await act(async () => finish({ ok: true, delegations: [{ requestingBotId: 'same-bot', childSessionId: 'old-child' }] }));
  expect(result.current).toEqual([]);
});

it('applies cloud Cindy identity regardless of roster arrival order and rejects a late old-owner reply', async () => {
  h.cloudEnabled = true;
  let finish!: (value: unknown) => void;
  h.copies.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const { result, rerender } = renderHook(useRoster);
  await waitFor(() => expect(result.current).toHaveLength(2));
  await act(async () => finish([{ botId: 'same-bot' }]));
  expect(result.current.every(bot => bot.templateId === 'cindy')).toBe(true);
  act(() => h.status({ status: 'online' }));
  await act(async () => {});
  expect(result.current.every(bot => bot.templateId === 'cindy')).toBe(true);
  h.owner = 'another-owner';
  setDataOwnerGeneration(h.owner);
  rerender();
  await act(async () => {});
  expect(result.current.every(bot => bot.templateId === undefined)).toBe(true);
  const oldFinish = finish;
  h.owner = 'third-owner';
  setDataOwnerGeneration(h.owner);
  h.cloudEnabled = false;
  rerender();
  await act(async () => oldFinish([{ botId: 'same-bot' }]));
  expect(result.current.every(bot => bot.templateId === undefined)).toBe(true);
});

it('exposes known Cindy IDs before an offline home provides its roster and clears on owner switch', async () => {
  h.devices = [];
  h.cloudEnabled = true;
  h.copies.mockResolvedValue([{ botId: 'same-bot' }]);
  const { result, rerender } = renderHook(() => {
    useRemoteBotSync();
    return { rows: useRemoteBots(), ids: useRemoteCindyIds() };
  });
  await waitFor(() => expect(result.current.ids.has('same-bot')).toBe(true));
  expect(result.current.rows).toEqual([]);
  h.owner = 'new-empty-owner';
  setDataOwnerGeneration(h.owner);
  h.cloudEnabled = false;
  rerender();
  expect(result.current.ids.size).toBe(0);
});

it('refreshes an online home roster when cloud actors assign a moved companion to it', async () => {
  h.devices = [host('new-mini')];
  h.cloudEnabled = true;
  h.actors = [{ externalId: 'same-bot', homeDeviceId: 'old-mac' }];
  h.copies.mockResolvedValue([]);
  let moved = false;
  h.invoke.mockImplementation(async (_device, channel) => {
    if (channel === REMOTE_RESOURCE_LIST_CHANNEL) return moved ? collection('Moved Writer') : { collectionId: 'teammates', items: [] };
    return { ok: true, delegations: [] };
  });
  const { result, rerender } = renderHook(useRoster);
  await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('new-mini', REMOTE_RESOURCE_LIST_CHANNEL, [expect.anything()]));
  expect(result.current).toEqual([]);

  moved = true;
  h.actors = [{ externalId: 'same-bot', homeDeviceId: 'new-mini' }];
  rerender();
  await waitFor(() => expect(result.current).toEqual([expect.objectContaining({
    deviceId: 'new-mini',
    id: 'same-bot',
    name: 'Moved Writer',
    online: true,
  })]));
});

it('pins on the hosting computer, refreshes from its result and accepts unpin pushes', async () => {
  h.devices = [host('mini'), host('older')];
  let pinned = false;
  h.invoke.mockImplementation(async (device, channel, args) => {
    if (channel === REMOTE_RESOURCE_LIST_CHANNEL) {
      const value = collection();
      if (device === 'mini') Object.assign(value.items[0]!.display, { pinned, ...(pinned ? { pinnedAt: 250 } : {}) });
      return value;
    }
    if (channel === REMOTE_RESOURCE_INVOKE_CHANNEL) {
      expect(args[0]).toMatchObject({ actionId: 'pin', resourceRef: { id: 'same-bot' }, input: { pinned: true } });
      pinned = true;
      return { pinned, pinnedAt: 250 };
    }
    return { ok: true, delegations: [] };
  });
  const { result } = renderHook(useRoster);
  await waitFor(() => expect(result.current).toHaveLength(2));
  await expect(setRemoteBotPinned('older', 'same-bot', true)).rejects.toThrow('Buddy unavailable');
  const buddy = () => result.current.find(bot => bot.deviceId === 'mini');
  await act(async () => setRemoteBotPinned('mini', 'same-bot', true));
  await waitFor(() => expect(buddy()).toMatchObject({ pinned: true, pinnedAt: 250 }));
  expect(h.invoke).toHaveBeenCalledWith('mini', REMOTE_RESOURCE_INVOKE_CHANNEL, [expect.objectContaining({ actionId: 'pin' })]);
  act(() => h.status({ status: 'reconnecting' }));
  expect(buddy()).toMatchObject({ online: false, pinned: true, pinnedAt: 250 });
  await expect(setRemoteBotPinned('mini', 'same-bot', false)).rejects.toThrow('Buddy unavailable');
  act(() => h.status({ status: 'online' }));
  await waitFor(() => expect(buddy()?.online).toBe(true));
  pinned = false;
  act(() => h.push({ deviceId: 'mini', channel: REMOTE_RESOURCE_CHANGED_CHANNEL, payload: { collectionId: 'teammates' } }));
  await waitFor(() => expect(buddy()?.pinned).toBe(false), { timeout: 2000 });
  expect(buddy()?.pinnedAt).toBeUndefined();
});

it('reconciles devices incrementally without fanning out to unchanged online hosts, updates deviceName locally on rename, and recovers single-peer path changes', async () => {
  vi.useFakeTimers();
  try {
    const listCallsFor = (deviceId: string) =>
      h.invoke.mock.calls.filter(([id, channel]) => id === deviceId && channel === REMOTE_RESOURCE_LIST_CHANNEL).length;
    h.devices = [
      host('a', true, { appVersion: '0.1.197', remoteDesktopEnabled: false }),
      host('b', true, { appVersion: '0.1.197' }),
      host('offline-mac', false, { lastSeenAt: '2026-12-21T01:00:00Z' }),
    ];
    h.invoke.mockImplementation(async (_device, channel) =>
      channel === REMOTE_RESOURCE_LIST_CHANNEL ? collection() : { ok: true, delegations: [] },
    );

    const { result, rerender } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(listCallsFor('a')).toBe(1);
    expect(listCallsFor('b')).toBe(1);

    h.devices = [
      ...h.devices,
      { deviceId: 'phone', name: 'iPhone', online: true, isSelf: false, controlEnabled: false, remoteControlEnabled: false, platform: 'ios' },
    ];
    rerender();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    h.devices = h.devices.map((device) =>
      device.deviceId === 'offline-mac' ? { ...device, lastSeenAt: '2026-12-21T01:10:00Z' } : device,
    );
    rerender();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    h.devices = h.devices.map((device) =>
      device.deviceId === 'a'
        ? { ...device, name: 'Studio A', remoteDesktopEnabled: true, deviceInfo: { modelLabel: 'Mac Studio' } }
        : device,
    );
    rerender();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    act(() => revokedDevicesStore.markRevoked('b'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(listCallsFor('a')).toBe(1);
    expect(result.current.find((bot) => bot.deviceId === 'a')?.deviceName).toBe('Studio A');

    act(() => revokedDevicesStore.clearRevoked('b'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(listCallsFor('a')).toBe(1);
    expect(listCallsFor('b')).toBe(2);

    act(() => h.presence({ deviceId: 'a', online: true, remoteControlEnabled: true, appVersion: '0.1.198' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(listCallsFor('a')).toBe(2);
    h.devices = h.devices.map((device) =>
      device.deviceId === 'a' ? { ...device, appVersion: '0.1.198' } : device,
    );
    rerender();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(listCallsFor('a')).toBe(2);
    expect(listCallsFor('b')).toBe(2);

    const held = Promise.withResolvers<unknown>();
    h.invoke.mockImplementation(async (device, channel) => {
      if (channel !== REMOTE_RESOURCE_LIST_CHANNEL) return { ok: true, delegations: [] };
      if (device === 'a' && listCallsFor('a') === 3) return held.promise;
      return collection('Recovered A');
    });
    act(() => h.push({ deviceId: 'a', channel: REMOTE_RESOURCE_CHANGED_CHANNEL, payload: { collectionId: 'teammates' } }));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(listCallsFor('a')).toBe(3);

    act(() => h.status({ status: 'online', dataPathChangedDeviceId: 'a' }));
    await act(async () => {
      held.resolve(collection('Stale A'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(listCallsFor('a')).toBe(4);
    expect(listCallsFor('b')).toBe(2);
    expect(result.current.find((bot) => bot.deviceId === 'a')?.name).toBe('Recovered A');
  } finally {
    vi.useRealTimers();
  }
});

it('cools down deterministic missing teammates collection errors across transient churn, clears on upgrade/semantic invalidation/retry, wakes once at TTL, and ignores late refusals', async () => {
  vi.useFakeTimers();
  try {
    const missingTeammatesError = () =>
      new Error("Error invoking remote method 'device-link:invoke': Error: [NOT_FOUND] remote resource collection 'teammates' does not exist");
    h.devices = [host('a', true, { appVersion: '0.1.190' })];
    h.invoke.mockRejectedValue(missingTeammatesError());

    const { result, rerender } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(rosterReads()).toBe(1);

    for (let i = 0; i < 10; i += 1) {
      act(() => h.status({ status: 'connecting' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      act(() => h.status({ status: 'online' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    }
    act(() => h.status({ status: 'online', dataPathChangedDeviceId: 'a' }));
    act(() => h.reopen({ deviceId: 'a' }));
    act(() => h.reset({ deviceId: 'a' }));
    act(() => h.reset({ deviceId: 'a', offline: true }));
    act(() => h.presence({ deviceId: 'a', online: false, remoteControlEnabled: false }));
    h.devices = [host('a', false, { appVersion: '0.1.190', remoteControlEnabled: false })];
    rerender();
    act(() => h.presence({ deviceId: 'a', online: true, remoteControlEnabled: true }));
    h.devices = [host('a', true, { appVersion: '0.1.190', remoteControlEnabled: true })];
    rerender();
    act(() => h.push({ deviceId: 'a', channel: REMOTE_RESOURCE_CHANGED_CHANNEL }));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(rosterReads()).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000 - 220_500 - 1); });
    expect(rosterReads()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(rosterReads()).toBe(2);

    await act(async () => retryRemoteBotRoster('a'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(rosterReads()).toBe(3);

    const stalePending = Promise.withResolvers<unknown>();
    h.invoke.mockImplementation(async (_device, channel) => {
      if (channel !== REMOTE_RESOURCE_LIST_CHANNEL) return { ok: true, delegations: [] };
      if (rosterReads() === 4) return stalePending.promise;
      return collection('Upgraded');
    });
    h.devices = [host('a', true, { appVersion: '0.1.198' })];
    rerender();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(rosterReads()).toBe(4);

    act(() => h.reopen({ deviceId: 'a' }));
    await act(async () => {
      stalePending.reject(missingTeammatesError());
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(rosterReads()).toBe(5);
    expect(result.current.find((bot) => bot.deviceId === 'a')?.name).toBe('Upgraded');

    const staleSuccess = Promise.withResolvers<unknown>();
    h.invoke.mockImplementationOnce(async () => staleSuccess.promise).mockResolvedValueOnce(collection('After Blink'));
    act(() => h.status({ status: 'online' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(rosterReads()).toBe(6);

    act(() => h.status({ status: 'connecting' }));
    act(() => h.status({ status: 'online' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => {
      staleSuccess.resolve(collection('Stale Before Blink'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(rosterReads()).toBe(7);
    expect(result.current.find((bot) => bot.deviceId === 'a')?.name).toBe('After Blink');

    h.invoke
      .mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] timed out'))
      .mockRejectedValueOnce(new Error("[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'maker:remote-resources:list' not allowed remotely"))
      .mockResolvedValueOnce(collection('New Owner'));
    act(() => h.status({ status: 'online' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(rosterReads()).toBe(8);

    act(() => h.status({ status: 'online' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(rosterReads()).toBe(9);

    act(() => h.status({ status: 'connecting' }));
    act(() => h.status({ status: 'online' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(rosterReads()).toBe(9);

    h.owner = 'owner-isolated-next';
    setDataOwnerGeneration(h.owner);
    rerender();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(rosterReads()).toBe(10);
    expect(result.current.find((bot) => bot.deviceId === 'a')?.name).toBe('New Owner');
  } finally {
    vi.useRealTimers();
  }
});

it('caps 60s relay blink probes to <=12/hour, wakes once when TTL expires after suppressed sparse recovery, and isolates collections across joint bot and group sync', async () => {
  vi.useFakeTimers();
  __resetRemoteGroupAssistantSessionsForTests();
  try {
    const missingGroupsError = () =>
      new Error(`Error invoking remote method 'device-link:invoke': Error: [NOT_FOUND] remote resource collection '${BOT_GROUP_REMOTE_COLLECTION_ID}' does not exist`);
    const groupCollection = (sessionId: string) => ({
      collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      items: [
        {
          ref: { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: BOT_GROUP_REMOTE_RESOURCE_KIND, id: 'g-1' },
          display: { title: 'Group', timestamp: 10 },
          links: [{ rel: BOT_GROUP_ASSISTANT_SESSION_LINK_REL, target: { kind: 'session', sessionId } }],
          revision: 'rev-1',
        },
      ],
    });
    const listCalls = (deviceId: string, collectionId: string) =>
      h.invoke.mock.calls.filter(
        ([id, channel, args]) => id === deviceId && channel === REMOTE_RESOURCE_LIST_CHANNEL && args?.[0]?.collectionId === collectionId,
      ).length;

    let groupsSupported = false;
    h.devices = [
      host('old-mac', true, { appVersion: '0.1.190' }),
      host('healthy-mac', true, { appVersion: '0.1.199' }),
    ];
    h.invoke.mockImplementation(async (deviceId, channel, args) => {
      if (channel !== REMOTE_RESOURCE_LIST_CHANNEL) return { ok: true, delegations: [] };
      const collectionId = args?.[0]?.collectionId;
      if (collectionId === 'teammates') return collection(`Bot-${deviceId}`);
      if (collectionId === BOT_GROUP_REMOTE_COLLECTION_ID) {
        if (deviceId === 'old-mac' && !groupsSupported) throw missingGroupsError();
        return groupCollection(`${deviceId}-sess`);
      }
      return { ok: true, delegations: [] };
    });

    const { result } = renderHook(() => {
      useRemoteBotSync();
      useRemoteGroupAssistantSessionSync();
      return {
        bots: useRemoteBots(),
        groupKeys: useRemoteGroupAssistantSessionKeys(),
      };
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(listCalls('old-mac', BOT_GROUP_REMOTE_COLLECTION_ID)).toBe(1);
    expect(listCalls('old-mac', 'teammates')).toBe(1);
    expect(listCalls('healthy-mac', BOT_GROUP_REMOTE_COLLECTION_ID)).toBe(1);

    for (let minute = 1; minute < 60; minute += 1) {
      act(() => h.status({ status: 'connecting' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      act(() => h.status({ status: 'online' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(58_000); });
    }
    expect(listCalls('old-mac', BOT_GROUP_REMOTE_COLLECTION_ID)).toBe(12);
    expect(listCalls('old-mac', 'teammates')).toBe(60);
    expect(listCalls('healthy-mac', BOT_GROUP_REMOTE_COLLECTION_ID)).toBe(60);

    const probesBeforeSparse = listCalls('old-mac', BOT_GROUP_REMOTE_COLLECTION_ID);
    act(() => h.status({ status: 'connecting' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    groupsSupported = true;
    act(() => h.presence({ deviceId: 'old-mac', online: false, remoteControlEnabled: false }));
    act(() => h.status({ status: 'online' }));
    act(() => h.presence({ deviceId: 'old-mac', online: true, remoteControlEnabled: true }));
    await act(async () => { await vi.advanceTimersByTimeAsync(58_999); });
    expect(listCalls('old-mac', BOT_GROUP_REMOTE_COLLECTION_ID)).toBe(probesBeforeSparse);

    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(listCalls('old-mac', BOT_GROUP_REMOTE_COLLECTION_ID)).toBe(probesBeforeSparse + 1);
    expect(result.current.groupKeys.get('g-1')?.has('old-mac:old-mac-sess')).toBe(true);

    groupsSupported = false;
    act(() => h.status({ status: 'online' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const probesBeforeOwnership = listCalls('old-mac', BOT_GROUP_REMOTE_COLLECTION_ID);
    act(() => h.ownership({ standby: false }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(listCalls('old-mac', BOT_GROUP_REMOTE_COLLECTION_ID)).toBe(probesBeforeOwnership + 1);

    const probesBeforeControl = listCalls('old-mac', BOT_GROUP_REMOTE_COLLECTION_ID);
    act(() => h.controlTarget({ deviceId: 'old-mac', enabled: true }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(listCalls('old-mac', BOT_GROUP_REMOTE_COLLECTION_ID)).toBe(probesBeforeControl + 1);

    const probesBeforeRevoke = listCalls('old-mac', BOT_GROUP_REMOTE_COLLECTION_ID);
    const teammatesBeforeRevoke = listCalls('old-mac', 'teammates');
    act(() => revokedDevicesStore.markRevoked('old-mac'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    groupsSupported = true;
    act(() => revokedDevicesStore.clearRevoked('old-mac'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(listCalls('old-mac', BOT_GROUP_REMOTE_COLLECTION_ID)).toBe(probesBeforeRevoke + 1);
    expect(listCalls('old-mac', 'teammates')).toBe(teammatesBeforeRevoke + 1);
    expect(result.current.groupKeys.get('g-1')?.has('old-mac:old-mac-sess')).toBe(true);
    expect(result.current.bots.some((bot) => bot.deviceId === 'old-mac' && bot.online)).toBe(true);
  } finally {
    __resetRemoteGroupAssistantSessionsForTests();
    vi.useRealTimers();
  }
});

it('invalidates teammates cooldown when an initially null appVersion first reports a non-empty version', async () => {
  vi.useFakeTimers();
  try {
    const missingTeammatesError = () =>
      new Error("Error invoking remote method 'device-link:invoke': Error: [NOT_FOUND] remote resource collection 'teammates' does not exist");
    h.devices = [host('a', true, { appVersion: null })];
    h.invoke.mockRejectedValueOnce(missingTeammatesError()).mockResolvedValue(collection('Recovered From Null'));

    const { result, rerender } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(rosterReads()).toBe(1);
    expect(result.current).toEqual([]);

    act(() => h.status({ status: 'connecting' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    act(() => h.status({ status: 'online' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    h.devices = [host('a', false, { appVersion: null, remoteControlEnabled: false })];
    rerender();
    h.devices = [host('a', true, { appVersion: null, remoteControlEnabled: true })];
    rerender();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(rosterReads()).toBe(1);

    h.devices = [host('a', true, { appVersion: '0.1.199', remoteControlEnabled: true })];
    rerender();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(rosterReads()).toBe(2);
    expect(result.current.find((bot) => bot.deviceId === 'a')?.name).toBe('Recovered From Null');
  } finally {
    vi.useRealTimers();
  }
});

it('defers TTL cooldown wake to an already-queued notification debounce timer without duplicate list reads', async () => {
  vi.useFakeTimers();
  try {
    const missingTeammatesError = () =>
      new Error("Error invoking remote method 'device-link:invoke': Error: [NOT_FOUND] remote resource collection 'teammates' does not exist");
    h.devices = [host('a', true, { appVersion: '0.1.190' })];
    h.invoke.mockRejectedValueOnce(missingTeammatesError()).mockResolvedValue(collection('Debounced Once'));

    const { result } = renderHook(useRoster);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(rosterReads()).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    act(() => h.status({ status: 'connecting' }));
    act(() => h.status({ status: 'online' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(rosterReads()).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(4 * 60_000 - 100); });
    act(() => h.push({ deviceId: 'a', channel: REMOTE_RESOURCE_CHANGED_CHANNEL }));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(rosterReads()).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(rosterReads()).toBe(2);
    expect(result.current.find((bot) => bot.deviceId === 'a')?.name).toBe('Debounced Once');
  } finally {
    vi.useRealTimers();
  }
});

describe.each([
  { spread: 'shortest', random: 0, delays: [3_500, 7_000], nextWait: 10_500 },
  { spread: 'longest', random: 1, delays: [5_000, 10_000], nextWait: 15_000 },
])('recovery after a transient remote roster failure with the $spread delays', ({ random, delays, nextWait }) => {
  const TEAMMATES = 'teammates';
  const GROUPS = BOT_GROUP_REMOTE_COLLECTION_ID;
  const timeout = () => new Error("Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_TIMEOUT] no invoke-result within 30000ms after first socket write");
  const groupCollection = () => ({
    collectionId: GROUPS,
    items: [{
      ref: { collectionId: GROUPS, kind: BOT_GROUP_REMOTE_RESOURCE_KIND, id: 'group' },
      display: { title: 'Group' },
      links: [{ rel: BOT_GROUP_ASSISTANT_SESSION_LINK_REL, target: { kind: 'session', sessionId: 'group-task' } }],
    }],
  });
  const healthy = (collectionId: string) => (collectionId === GROUPS ? groupCollection() : collection());
  const listCalls = (collectionId: string) => h.invoke.mock.calls.filter(([, channel, args]) =>
    channel === REMOTE_RESOURCE_LIST_CHANNEL && args[0].collectionId === collectionId).length;
  const calls = () => ({ teammates: listCalls(TEAMMATES), groups: listCalls(GROUPS) });
  const onList = (reply: (collectionId: string) => Promise<unknown>) => h.invoke.mockImplementation(
    async (_device, channel, args) => channel === REMOTE_RESOURCE_LIST_CHANNEL
      ? reply(args[0].collectionId) : { ok: true, delegations: [] },
  );
  const changed = (collectionId: string) => h.push({
    deviceId: 'a', channel: REMOTE_RESOURCE_CHANGED_CHANNEL, payload: { collectionId },
  });
  const pushBoth = () => act(() => { changed(TEAMMATES); changed(GROUPS); });
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const mount = () => renderHook(() => {
    useRemoteGroupAssistantSessionSync();
    return { bots: useRoster(), groups: useRemoteGroupAssistantSessionKeys() };
  });

  beforeEach(() => {
    __resetRemoteGroupAssistantSessionsForTests();
    h.devices = [host('a')];
    const pushListeners = new Set<(push: unknown) => void>();
    (window.electronAPI.deviceLink as any).onRemotePush = (fn: (push: unknown) => void) => {
      pushListeners.add(fn);
      return () => { pushListeners.delete(fn); };
    };
    h.push = (push: unknown) => pushListeners.forEach(fn => fn(push));
    const responsivenessListeners = new Set<(event: unknown) => void>();
    (window.electronAPI.deviceLink as any).onResponsivenessChanged = (fn: (event: unknown) => void) => {
      responsivenessListeners.add(fn);
      return () => { responsivenessListeners.delete(fn); };
    };
    h.responsiveness = (event: unknown) => responsivenessListeners.forEach(fn => fn(event));
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(random);
  });
  afterEach(() => {
    cleanup();
    document.documentElement.removeAttribute(HIDDEN_ANIMATION_ATTR);
    vi.useRealTimers();
  });

  it('spaces out reads of a connected but slow computer that keeps announcing changes, then catches up', async () => {
    let slow = true;
    onList(collectionId => (slow
      ? new Promise((_, reject) => { setTimeout(() => reject(timeout()), 30_000); })
      : Promise.resolve(healthy(collectionId))));
    const { result } = mount();
    await advance(0);
    for (let elapsed = 0; elapsed < 600_000; elapsed += 5_000) {
      pushBoth();
      await advance(5_000);
    }
    const { teammates, groups } = calls();
    expect(teammates).toBeLessThanOrEqual(13);
    expect(groups).toBeLessThanOrEqual(13);

    slow = false;
    pushBoth();
    await advance(60_000);
    expect(result.current.bots.map(bot => bot.name)).toEqual(['Writer']);
    expect([...result.current.groups.keys()]).toEqual(['group']);
    const settled = calls();
    await advance(600_000);
    expect(calls()).toEqual(settled);
  });

  it.each(['DEVICE_LINK_TIMEOUT', 'DEVICE_LINK_BUSY', 'DEVICE_LINK_NOT_CONNECTED'])(
    'reads both lists again after %s without waiting for another event', async (code) => {
      let failing = true;
      onList(async (collectionId) => {
        if (failing) throw new Error(`[${code}] transient`);
        return healthy(collectionId);
      });
      const { result } = mount();
      await advance(0);
      failing = false;
      expect(result.current.bots).toEqual([]);
      await advance(delays[0] - 1);
      expect(calls()).toEqual({ teammates: 1, groups: 1 });
      await advance(1);
      expect(calls()).toEqual({ teammates: 2, groups: 2 });
      expect(result.current.bots).toHaveLength(1);
      expect(result.current.groups.size).toBe(1);
    });

  describe('when the computer is listed online but cannot be reached', () => {
    const notReached = () => new Error(`Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_NOT_CONNECTED] ${PEER_NOT_REACHED_MESSAGE}`);
    let stopProbing: () => void;
    beforeEach(() => {
      clearAllPeerUpstreamDisconnected();
      stopProbing = registerPeerUpstreamProber(() => true);
    });
    afterEach(() => {
      stopProbing();
      clearAllPeerUpstreamDisconnected();
    });

    it('keeps its own retries in a window that does not probe the computer', async () => {
      stopProbing();
      let reachable = false;
      onList(async (collectionId) => {
        if (!reachable) throw notReached();
        return healthy(collectionId);
      });
      const { result } = mount();
      await advance(0);
      reachable = true;
      await advance(delays[0]);
      expect(calls()).toEqual({ teammates: 2, groups: 2 });
      expect(result.current.bots).toHaveLength(1);
      expect(result.current.groups.size).toBe(1);
    });

    it('takes its own retries back, still bounded, when probing stops', async () => {
      onList(async () => { throw notReached(); });
      mount();
      await advance(600_000);
      expect(calls()).toEqual({ teammates: 1, groups: 1 });
      act(() => stopProbing());
      await advance(3_600_000);
      expect(calls()).toEqual({ teammates: 3, groups: 3 });
    });

    it('reads each list once, then waits for the connection probe to succeed', async () => {
      let reachable = false;
      onList(async (collectionId) => {
        if (!reachable) throw notReached();
        return healthy(collectionId);
      });
      const { result } = mount();
      await advance(0);
      await advance(3_600_000);
      expect(calls()).toEqual({ teammates: 1, groups: 1 });
      expect(isPeerUpstreamDisconnected('a')).toBe(true);

      reachable = true;
      act(() => clearPeerUpstreamDisconnected('a'));
      await advance(0);
      expect(calls()).toEqual({ teammates: 2, groups: 2 });
      expect(result.current.bots).toHaveLength(1);
      expect(result.current.groups.size).toBe(1);
      await advance(3_600_000);
      expect(calls()).toEqual({ teammates: 2, groups: 2 });
    });

    it('still reads once the probe succeeds after the record expired with a disconnect', async () => {
      let reachable = false;
      onList(async (collectionId) => {
        if (!reachable) throw notReached();
        return healthy(collectionId);
      });
      const { result } = mount();
      await advance(0);
      act(() => {
        remoteProjectsStore.markDeviceDisconnected('a');
        expect(isPeerUpstreamDisconnected('a')).toBe(false);
      });
      await advance(60_000);
      expect(calls()).toEqual({ teammates: 1, groups: 1 });
      reachable = true;
      act(() => clearPeerUpstreamDisconnected('a'));
      await advance(0);
      expect(calls()).toEqual({ teammates: 2, groups: 2 });
      expect(result.current.bots).toHaveLength(1);
    });

    it('waits again after every probe that turns out not to have reached it', async () => {
      onList(async () => { throw notReached(); });
      mount();
      await advance(0);
      for (let round = 1; round <= 3; round += 1) {
        const before = calls();
        act(() => clearPeerUpstreamDisconnected('a'));
        await advance(600_000);
        const after = calls();
        expect(after.teammates - before.teammates).toBeLessThanOrEqual(1);
        expect(after.groups - before.groups).toBeLessThanOrEqual(1);
        expect(isPeerUpstreamDisconnected('a')).toBe(true);
      }
    });

    it('keeps retrying when the connection recovered while the read was failing', async () => {
      const pending: Array<(error: Error) => void> = [];
      let reachable = false;
      onList(collectionId => (reachable
        ? Promise.resolve(healthy(collectionId))
        : new Promise((_, reject) => { pending.push(reject); })));
      const { result } = mount();
      await advance(0);
      act(() => clearPeerUpstreamDisconnected('a'));
      reachable = true;
      await act(async () => { pending.forEach(reject => reject(notReached())); });
      expect(isPeerUpstreamDisconnected('a')).toBe(false);
      await advance(delays[0]);
      expect(calls()).toEqual({ teammates: 2, groups: 2 });
      expect(result.current.bots).toHaveLength(1);
    });

    it('reads at once when it comes back online', async () => {
      let reachable = false;
      onList(async (collectionId) => {
        if (!reachable) throw notReached();
        return healthy(collectionId);
      });
      const { result } = mount();
      await advance(0);
      reachable = true;
      act(() => h.status({ status: 'online', dataPathChangedDeviceId: 'a' }));
      await advance(0);
      expect(calls()).toEqual({ teammates: 2, groups: 2 });
      expect(result.current.bots).toHaveLength(1);
    });
  });

  it('stops retrying on its own after two attempts and still honours a later change', async () => {
    let failing = true;
    onList(async (collectionId) => {
      if (failing) throw timeout();
      return healthy(collectionId);
    });
    const { result } = mount();
    await advance(0);
    for (const [index, delay] of delays.entries()) {
      await advance(delay - 1);
      expect(calls()).toEqual({ teammates: index + 1, groups: index + 1 });
      await advance(1);
      expect(calls()).toEqual({ teammates: index + 2, groups: index + 2 });
    }
    await advance(3_600_000);
    expect(calls()).toEqual({ teammates: 3, groups: 3 });
    failing = false;
    pushBoth();
    await advance(500);
    expect(calls()).toEqual({ teammates: 4, groups: 4 });
    expect(result.current.bots).toHaveLength(1);
  });

  it('reads at once when the computer responds again, ignoring a failure from before the recovery', async () => {
    const pending: Array<(error: Error) => void> = [];
    let failing = true;
    onList(collectionId => (failing
      ? new Promise((_, reject) => { pending.push(reject); }) : Promise.resolve(healthy(collectionId))));
    const { result } = mount();
    await advance(0);
    act(() => h.responsiveness({ deviceId: 'a', unresponsive: true }));
    await advance(0);
    act(() => h.responsiveness({ deviceId: 'a', unresponsive: false, recovered: true }));
    failing = false;
    await act(async () => {
      pending.forEach(reject => reject(timeout()));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(calls()).toEqual({ teammates: 2, groups: 2 });
    expect(result.current.bots).toHaveLength(1);
    await advance(120_000);
    expect(calls()).toEqual({ teammates: 2, groups: 2 });
  });

  it.each([
    ['link recovery', () => h.reopen({ deviceId: 'a' })],
    ['a path change', () => h.status({ status: 'online', dataPathChangedDeviceId: 'a' })],
    ['a status update', () => h.status({ status: 'online' })],
    ['a responsiveness check', () => {
      h.responsiveness({ deviceId: 'a', unresponsive: true });
      h.responsiveness({ deviceId: 'a', unresponsive: false, recovered: true });
    }],
  ])('stops reading when every timeout is only followed by %s', async (_name, recovered) => {
    onList(collectionId => new Promise((_, reject) => {
      setTimeout(() => {
        reject(timeout());
        if (collectionId === GROUPS) setTimeout(recovered, 100);
      }, 30_000);
    }));
    mount();
    await act(async () => { await vi.advanceTimersByTimeAsync(3_600_000); });
    const { teammates, groups } = calls();
    expect(teammates).toBeLessThanOrEqual(4);
    expect(groups).toBeLessThanOrEqual(4);
  });

  it('waits for the computer to respond again instead of retrying while it is marked unresponsive', async () => {
    let failure: Error | null = timeout();
    onList(async (collectionId) => {
      if (failure) throw failure;
      return healthy(collectionId);
    });
    const { result } = mount();
    await advance(0);
    failure = new Error('[DEVICE_LINK_DEVICE_UNRESPONSIVE] device is not responding');
    await advance(600_000);
    expect(calls()).toEqual({ teammates: 2, groups: 2 });
    failure = null;
    act(() => h.responsiveness({ deviceId: 'a', unresponsive: false, recovered: true }));
    await advance(0);
    expect(calls()).toEqual({ teammates: 3, groups: 3 });
    expect(result.current.bots).toHaveLength(1);
  });

  it.each([1, 2])('stops reading when only the health check of a computer keeps succeeding, with %i window(s)', async (windows) => {
    let sent = 0;
    let markedUnresponsive = 0;
    const tracker = createResponsivenessTracker({
      isProbeEligible: () => true,
      probeInvoke: async () => [],
      onUnresponsiveChanged: (deviceId, unresponsive, recovered) => {
        if (unresponsive) markedUnresponsive += 1;
        h.responsiveness({ deviceId, unresponsive, recovered });
      },
    });
    const invoke = async (deviceId: string, channel: string) => {
      try {
        return await tracker.guardInvoke(deviceId, channel, () => {
          sent += 1;
          return new Promise((_, reject) => {
            setTimeout(() => reject(new DeviceLinkError('INVOKE_TIMEOUT', 'timeout')), 30_000);
          });
        });
      } catch (error) {
        throw (error as DeviceLinkError).code === 'INVOKE_TIMEOUT'
          ? timeout() : new Error('[DEVICE_LINK_DEVICE_UNRESPONSIVE] circuit open');
      }
    };
    for (let index = 0; index < windows; index += 1) {
      window.electronAPI.deviceLink = { ...window.electronAPI.deviceLink, invoke } as any;
      mount();
      await advance(0);
    }
    const healthCheck = setInterval(() => tracker.probeTick(), 5_000);
    await advance(600_000);
    const afterTenMinutes = { sent, markedUnresponsive };
    expect(markedUnresponsive).toBeGreaterThan(0);
    expect(markedUnresponsive).toBeLessThanOrEqual(windows);
    expect(sent).toBeLessThanOrEqual(6 * windows);
    await advance(3_600_000);
    clearInterval(healthCheck);
    expect({ sent, markedUnresponsive }).toEqual(afterTenMinutes);
  });

  it('holds the pending retry and later changes while the computer is marked unresponsive, then reads once', async () => {
    let failing = true;
    onList(async (collectionId) => {
      if (failing) throw timeout();
      return healthy(collectionId);
    });
    mount();
    await advance(0);
    act(() => h.responsiveness({ deviceId: 'a', unresponsive: true }));
    pushBoth();
    await advance(600_000);
    expect(calls()).toEqual({ teammates: 1, groups: 1 });
    failing = false;
    act(() => h.responsiveness({ deviceId: 'a', unresponsive: false, recovered: true }));
    await advance(0);
    expect(calls()).toEqual({ teammates: 2, groups: 2 });
    await advance(600_000);
    expect(calls()).toEqual({ teammates: 2, groups: 2 });
  });

  it('pauses automatic attempts in a hidden window, keeps announced changes, and catches up once when shown', async () => {
    const show = (shown: boolean) => act(async () => {
      if (shown) document.documentElement.removeAttribute(HIDDEN_ANIMATION_ATTR);
      else document.documentElement.setAttribute(HIDDEN_ANIMATION_ATTR, 'true');
      await vi.advanceTimersByTimeAsync(0);
    });
    let failing = true;
    onList(async (collectionId) => {
      if (failing) throw new Error('[DEVICE_LINK_BUSY] transient');
      return healthy(collectionId);
    });
    mount();
    await advance(0);
    await show(false);
    await advance(600_000);
    expect(calls()).toEqual({ teammates: 1, groups: 1 });
    act(() => changed(TEAMMATES));
    await advance(500);
    expect(calls()).toEqual({ teammates: 2, groups: 1 });
    await advance(600_000);
    expect(calls()).toEqual({ teammates: 2, groups: 1 });
    failing = false;
    await show(true);
    expect(calls()).toEqual({ teammates: 3, groups: 2 });
    await advance(600_000);
    expect(calls()).toEqual({ teammates: 3, groups: 2 });
  });

  describe('in a hidden window', () => {
    beforeEach(() => document.documentElement.setAttribute(HIDDEN_ANIMATION_ATTR, 'true'));

    it('hands over to the list with an announced change when the running read fails after a link reset', async () => {
      const running: Array<(error: Error) => void> = [];
      let slow = false;
      onList((collectionId) => {
        if (slow && collectionId === TEAMMATES) return new Promise((_, reject) => { running.push(reject); });
        return Promise.reject(new Error('[DEVICE_LINK_BUSY] transient'));
      });
      mount();
      await advance(0);
      await advance(20_000);
      slow = true;
      act(() => changed(TEAMMATES));
      await advance(500);
      act(() => changed(BOT_GROUP_REMOTE_COLLECTION_ID));
      await advance(500);
      expect(calls()).toEqual({ teammates: 2, groups: 1 });
      slow = false;
      onList(async collectionId => healthy(collectionId));
      act(() => h.reset({ deviceId: 'a' }));
      await act(async () => { running.forEach(fail => fail(new Error('[DEVICE_LINK_NOT_CONNECTED] transient'))); });
      await advance(3_000);
      expect(calls()).toEqual({ teammates: 3, groups: 2 });
      await advance(600_000);
      expect(calls()).toEqual({ teammates: 3, groups: 2 });
    });

    it('reads an announced change after recovery when the computer was already refusing requests', async () => {
      let refusing = false;
      onList(async (collectionId) => {
        if (refusing) throw new Error('[DEVICE_LINK_DEVICE_UNRESPONSIVE] circuit open');
        return healthy(collectionId);
      });
      mount();
      await advance(0);
      refusing = true;
      pushBoth();
      await advance(500);
      expect(calls()).toEqual({ teammates: 2, groups: 2 });
      refusing = false;
      act(() => h.responsiveness({ deviceId: 'a', unresponsive: false, recovered: true }));
      await advance(0);
      expect(calls()).toEqual({ teammates: 3, groups: 3 });
    });

    it('reads both failing lists once when the link reopens', async () => {
      onList(async () => { throw new Error('[DEVICE_LINK_BUSY] transient'); });
      const { result } = mount();
      await advance(20_000);
      onList(async collectionId => healthy(collectionId));
      act(() => h.reopen({ deviceId: 'a' }));
      await advance(0);
      expect(calls()).toEqual({ teammates: 2, groups: 2 });
      expect(result.current.bots).toHaveLength(1);
      expect(result.current.groups.size).toBe(1);
    });
  });

  it('asks a slow computer for one list at a time and reads the other at once when the first recovers', async () => {
    let slow = true;
    let active = 0;
    let mostActive = 0;
    const healthyReads: Array<[string, number]> = [];
    onList((collectionId) => {
      if (!slow) {
        healthyReads.push([collectionId, Date.now()]);
        return Promise.resolve(healthy(collectionId));
      }
      active += 1;
      mostActive = Math.max(mostActive, active);
      return new Promise((_, reject) => { setTimeout(() => { active -= 1; reject(timeout()); }, 30_000); });
    });
    const { result } = mount();
    await advance(30_000);
    mostActive = 0;
    for (let elapsed = 0; elapsed < 300_000; elapsed += 5_000) {
      pushBoth();
      await advance(5_000);
    }
    expect(mostActive).toBe(1);
    expect(Math.abs(calls().teammates - calls().groups)).toBeLessThanOrEqual(1);
    slow = false;
    while (active > 0) await advance(500);
    await advance(3_000);
    expect(new Set(healthyReads.slice(0, 2).map(([collectionId]) => collectionId)).size).toBe(2);
    expect(healthyReads[1][1]).toBe(healthyReads[0][1]);
    expect(result.current.bots).toHaveLength(1);
    expect(result.current.groups.size).toBe(1);
  });

  it('reads again when a refusal for an unresponsive computer arrives after it already recovered', async () => {
    const refusals: Array<(error: Error) => void> = [];
    let recovered = false;
    onList(collectionId => (recovered
      ? Promise.resolve(healthy(collectionId)) : new Promise((_, reject) => { refusals.push(reject); })));
    const { result } = mount();
    await advance(0);
    act(() => h.responsiveness({ deviceId: 'a', unresponsive: false, recovered: true }));
    recovered = true;
    await act(async () => {
      refusals.forEach(refuse => refuse(new Error('[DEVICE_LINK_DEVICE_UNRESPONSIVE] circuit open')));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(calls()).toEqual({ teammates: 2, groups: 2 });
    expect(result.current.bots).toHaveLength(1);
    pushBoth();
    await advance(500);
    expect(calls()).toEqual({ teammates: 3, groups: 3 });
  });

  it.each([
    ['a change', async () => { pushBoth(); await advance(500); }],
    ['a link reset', async () => { act(() => h.reset({ deviceId: 'a' })); await advance(0); }],
  ])('reads again after recovery when %s arrives while a read is running and the computer is marked unresponsive', async (_name, notify) => {
    const answers: Array<() => void> = [];
    let first = true;
    onList(collectionId => (first
      ? new Promise((resolve) => { answers.push(() => resolve(healthy(collectionId))); }) : Promise.resolve(healthy(collectionId))));
    const { result } = mount();
    await advance(0);
    act(() => h.responsiveness({ deviceId: 'a', unresponsive: true }));
    await notify();
    first = false;
    await act(async () => { answers.forEach(answer => answer()); await vi.advanceTimersByTimeAsync(0); });
    expect(calls()).toEqual({ teammates: 1, groups: 1 });
    act(() => h.responsiveness({ deviceId: 'a', unresponsive: false, recovered: true }));
    await advance(0);
    expect(calls()).toEqual({ teammates: 2, groups: 2 });
    expect(result.current.bots).toHaveLength(1);
    expect(result.current.groups.size).toBe(1);
  });

  it('runs the first read after recovery when the computer was marked unresponsive before it could start', async () => {
    let connect: (state: unknown) => void = () => {};
    const connecting = new Promise((resolve) => { connect = resolve; });
    (window.electronAPI.deviceLink as any).getState = () => connecting;
    onList(async collectionId => healthy(collectionId));
    const { result } = mount();
    await advance(0);
    act(() => h.responsiveness({ deviceId: 'a', unresponsive: true }));
    await act(async () => { connect({ linkStatus: 'online' }); await vi.advanceTimersByTimeAsync(0); });
    expect(calls()).toEqual({ teammates: 0, groups: 0 });
    act(() => h.responsiveness({ deviceId: 'a', unresponsive: false, recovered: true }));
    await advance(0);
    expect(calls()).toEqual({ teammates: 1, groups: 1 });
    expect(result.current.bots).toHaveLength(1);
  });

  it('keeps reading a healthy list at once while the other list of the same computer is failing', async () => {
    onList(collectionId => (collectionId === GROUPS
      ? new Promise((_, reject) => { setTimeout(() => reject(timeout()), 30_000); })
      : Promise.resolve(healthy(collectionId))));
    mount();
    await advance(36_000);
    expect(calls()).toEqual({ teammates: 1, groups: 2 });
    for (let index = 0; index < 10; index += 1) {
      act(() => changed(TEAMMATES));
      await advance(500);
    }
    expect(calls()).toEqual({ teammates: 11, groups: 2 });
  });

  it('keeps a change announced after the last automatic attempt until its wait ends', async () => {
    onList(async () => { throw timeout(); });
    mount();
    await advance(0);
    for (const delay of delays) await advance(delay);
    expect(calls()).toEqual({ teammates: 3, groups: 3 });
    pushBoth();
    await advance(nextWait - 1);
    expect(calls()).toEqual({ teammates: 3, groups: 3 });
    await advance(1);
    expect(calls()).toEqual({ teammates: 4, groups: 4 });
    await advance(3_600_000);
    expect(calls()).toEqual({ teammates: 4, groups: 4 });
  });

  it.each([
    ['the computer comes back online', (rerender: () => void) => {
      h.devices = [host('a', false, { appVersion: '1.0.0' })];
      rerender();
      h.devices = [host('a', true, { appVersion: '1.0.0' })];
      rerender();
    }],
    ['the computer updates its app', (rerender: () => void) => {
      h.devices = [host('a', true, { appVersion: '2.0.0' })];
      rerender();
    }],
    ['the computer reappears after a short presence gap', () => act(() => {
      h.presence({ deviceId: 'a', online: false });
      h.presence({ deviceId: 'a', online: true, remoteControlEnabled: true, appVersion: '1.0.0' });
    })],
    ['this window takes over the connection', () => act(() => h.ownership({ standby: false }))],
  ])('starts over at once when %s, even after an early read was already used', async (_name, restart) => {
    h.devices = [host('a', true, { appVersion: '1.0.0' })];
    onList(async () => { throw timeout(); });
    const { rerender } = mount();
    await advance(0);
    act(() => h.reopen({ deviceId: 'a' }));
    await advance(2_500);
    expect(calls()).toEqual({ teammates: 2, groups: 2 });
    act(() => h.reopen({ deviceId: 'a' }));
    await advance(0);
    expect(calls()).toEqual({ teammates: 2, groups: 2 });
    restart(() => act(() => rerender()));
    await advance(0);
    expect(calls()).toEqual({ teammates: 3, groups: 3 });
    await advance(delays[0] - 1);
    expect(calls()).toEqual({ teammates: 3, groups: 3 });
    await advance(1);
    expect(calls()).toEqual({ teammates: 4, groups: 4 });
  });

  it('reads at once when the user retries', async () => {
    onList(async () => { throw timeout(); });
    mount();
    await advance(0);
    await act(async () => { void retryRemoteBotRoster('a'); await vi.advanceTimersByTimeAsync(0); });
    expect(calls().teammates).toBe(2);
  });

  it('does not delay another computer while one is waiting to retry', async () => {
    h.devices = [host('a'), host('b')];
    h.invoke.mockImplementation(async (device, channel, args) => {
      if (channel !== REMOTE_RESOURCE_LIST_CHANNEL) return { ok: true, delegations: [] };
      if (device === 'a') throw timeout();
      return healthy(args[0].collectionId);
    });
    const listsFor = (deviceId: string) => h.invoke.mock.calls.filter(([device, channel]) =>
      device === deviceId && channel === REMOTE_RESOURCE_LIST_CHANNEL).length;
    mount();
    await advance(0);
    for (const deviceId of ['a', 'b']) {
      act(() => [TEAMMATES, GROUPS].forEach(collectionId => h.push({
        deviceId, channel: REMOTE_RESOURCE_CHANGED_CHANNEL, payload: { collectionId },
      })));
    }
    await advance(500);
    expect([listsFor('a'), listsFor('b')]).toEqual([2, 4]);
  });

  it('keeps the missing-collection pause when the computer responds again', async () => {
    onList(async (collectionId) => {
      throw new Error(`Error invoking remote method 'device-link:invoke': Error: [NOT_FOUND] remote resource collection '${collectionId}' does not exist`);
    });
    mount();
    await advance(0);
    expect(calls()).toEqual({ teammates: 1, groups: 1 });
    act(() => h.responsiveness({ deviceId: 'a', unresponsive: false, recovered: true }));
    await advance(60_000);
    expect(calls()).toEqual({ teammates: 1, groups: 1 });
  });

  it('does not retry after the lists are closed', async () => {
    onList(async () => { throw timeout(); });
    const { unmount } = mount();
    await advance(0);
    unmount();
    await advance(600_000);
    expect(calls()).toEqual({ teammates: 1, groups: 1 });
  });

  it('drops the pending retry on disconnect and reads once on reconnect', async () => {
    let failing = true;
    onList(async (collectionId) => {
      if (failing) throw timeout();
      return healthy(collectionId);
    });
    mount();
    await advance(0);
    act(() => h.status({ status: 'connecting' }));
    await advance(120_000);
    expect(calls()).toEqual({ teammates: 1, groups: 1 });
    failing = false;
    act(() => h.status({ status: 'online' }));
    await advance(120_000);
    expect(calls()).toEqual({ teammates: 2, groups: 2 });
  });

  it('does not add automatic retries for refusals or failures behind the other computer', async () => {
    onList(async () => { throw new Error('[INVALID_PARAMS] SERVICE_ERROR: upstream unavailable'); });
    mount();
    await advance(600_000);
    expect(calls()).toEqual({ teammates: 1, groups: 1 });
  });
});

describe('topic replies of a companion on another computer', () => {
  const roster = (display: Record<string, unknown>) => {
    const value = collection();
    Object.assign(value.items[0]!.display, display);
    return value;
  };
  const parsed = (display: Record<string, unknown>) => parseRemoteBots(roster(display), 'a', 'A')[0]!;
  let published: Record<string, unknown>;
  let answerRead: (input: { at: number; threadSessionId?: string }) => unknown;
  const topicReads = (deviceId = 'a') => h.invoke.mock.calls
    .filter(call => call[0] === deviceId && call[1] === REMOTE_RESOURCE_INVOKE_CHANNEL).map(call => call[2][0].input);
  const lists = () => h.invoke.mock.calls.filter(call => call[1] === REMOTE_RESOURCE_LIST_CHANNEL).length;
  const reread = async () => {
    const before = lists();
    act(() => h.status({ status: 'online' }));
    await waitFor(() => expect(lists()).toBeGreaterThan(before));
    await act(async () => {});
  };
  const follow = async () => {
    const view = renderHook(useRoster);
    await waitFor(() => expect(view.result.current.some(bot => bot.deviceId === 'a' && bot.online)).toBe(true));
    await act(async () => {});
    return { ...view, writer: () => view.result.current.find(bot => bot.deviceId === 'a')! };
  };

  beforeEach(() => {
    h.devices = [host('a')];
    published = { lastReplyAt: 100, lastReadAt: 100, unreadCount: 0, topicUnreadCount: 1 };
    answerRead = ({ at }) => ({ effects: [], lastReadAt: at });
    h.invoke.mockImplementation(async (_device, channel, args) => {
      if (channel === REMOTE_RESOURCE_LIST_CHANNEL) return roster(published);
      if (channel === REMOTE_RESOURCE_INVOKE_CHANNEL) return answerRead(args[0].input);
      return { ok: true, delegations: [] };
    });
  });

  it.each([
    ['a topic reply while the main chat is read', { lastReplyAt: 100, lastReadAt: 100, unreadCount: 0, topicUnreadCount: 1 }, 100, { unread: true, count: 1 }],
    ['two main chat replies and four topic replies', { lastReplyAt: 200, lastReadAt: 100, unreadCount: 2, topicUnreadCount: 4 }, 100, { unread: true, count: 6 }],
    ['a main chat read here before the other computer noticed', { lastReplyAt: 200, lastReadAt: 100, unreadCount: 2, topicUnreadCount: 4 }, 200, { unread: true, count: 4 }],
    ['everything read', { lastReplyAt: 100, lastReadAt: 100, unreadCount: 0, topicUnreadCount: 0 }, 100, { unread: false, count: 0 }],
    ['an unread reply on a computer without counts', { lastReplyAt: 200, lastReadAt: 100 }, 100, { unread: true }],
    ['a read reply on a computer without counts', { lastReplyAt: 200, lastReadAt: 100 }, 200, { unread: false }],
    ['counts that are not numbers of messages', { lastReplyAt: 200, unreadCount: '3', topicUnreadCount: -2 }, 100, { unread: true }],
  ])('counts %s', (_label, display, readAt, expected) => {
    const bot = { ...parsed(display), readAt };
    expect(remoteBotUnread(bot)).toEqual(expected);
    expect(isRemoteBotUnread(bot)).toBe((display.lastReplyAt as number) > readAt);
  });

  it.each([[-1], ['2'], [Number.NaN], [1.5], [null]])('treats %j as unknown instead of zero', (value) => {
    const bot = parsed({ unreadCount: value, topicUnreadCount: value, topicTimestamp: value, topicPreview: 7 });
    expect([bot.unreadCount, bot.topicUnreadCount, bot.topicPreview]).toEqual([undefined, undefined, undefined]);
  });

  it('keeps the last known topic replies while the computer is offline, also after a restart', async () => {
    const key = `cindy.remoteBots.v1.${h.owner}`;
    const saved = { id: 'same-bot', deviceId: 'a', deviceName: 'A', name: 'Writer', avatar: '', avatarColor: '',
      description: '', preview: 'main words', activityAt: 100, unreadCount: 0, topicUnreadCount: 3, topicPreview: 'topic words', topicTimestamp: 300 };
    localStorage.setItem(key, JSON.stringify([saved, { ...saved, id: 'broken', topicUnreadCount: 'many', topicTimestamp: 'today' }]));
    h.devices = [host('a', false)];
    const { result } = renderHook(useRoster);
    await waitFor(() => expect(result.current).toHaveLength(2));
    expect(result.current[0]).toMatchObject({ topicUnreadCount: 3, topicPreview: 'topic words', topicTimestamp: 300 });
    expect(result.current[1]!.topicUnreadCount).toBeUndefined();
    expect(result.current[1]!.topicTimestamp).toBeUndefined();
  });

  it('reports one topic without touching the main chat or the shown number until the home computer confirms', async () => {
    published = { lastReplyAt: 200, lastReadAt: 100, unreadCount: 1, topicUnreadCount: 4 };
    const { writer } = await follow();
    const mainReadAt = writer().readAt;
    await act(async () => markRemoteBotRead('a', 'same-bot', 300, 'topic-1', 300));
    expect(topicReads()).toEqual([{ at: 300, threadSessionId: 'topic-1' }]);
    expect(writer()).toMatchObject({ readAt: mainReadAt, topicUnreadCount: 4 });
    published = { ...published, topicUnreadCount: 3 };
    await reread();
    expect(writer().topicUnreadCount).toBe(3);
    await act(async () => markRemoteBotRead('a', 'same-bot', 300, 'topic-1', 300));
    await act(async () => markRemoteBotRead('a', 'same-bot', 200, 'topic-1', 200));
    expect(topicReads()).toHaveLength(1);
    await act(async () => markRemoteBotRead('a', 'same-bot', 300, 'topic-2', 300));
    expect(topicReads()).toHaveLength(2);
  });

  it('keeps the number when the link drops and re-reports only what was seen after reconnecting', async () => {
    const { writer } = await follow();
    answerRead = () => { throw new Error('offline'); };
    await act(async () => markRemoteBotRead('a', 'same-bot', 300, 'topic-1', 300));
    act(() => h.status({ status: 'reconnecting' }));
    expect(writer()).toMatchObject({ online: false, topicUnreadCount: 1 });
    await act(async () => markRemoteBotRead('a', 'same-bot', 400, 'topic-1', 400));
    expect(topicReads()).toHaveLength(1);
    published = { ...published, topicUnreadCount: 2 };
    answerRead = ({ at }) => { published = { ...published, topicUnreadCount: 1 }; return { effects: [], lastReadAt: at }; };
    await reread();
    await waitFor(() => expect(topicReads()).toHaveLength(2));
    expect(topicReads()[1]).toEqual({ at: 400, threadSessionId: 'topic-1' });
    await reread();
    expect(writer().topicUnreadCount).toBe(1);
    expect(topicReads()).toHaveLength(2);
  });

  it('accepts another report when the home computer held the position before an unfinished reply', async () => {
    await follow();
    answerRead = () => ({ effects: [], lastReadAt: 299 });
    await act(async () => markRemoteBotRead('a', 'same-bot', 300, 'topic-1', 300));
    await reread();
    expect(topicReads()).toHaveLength(1);
    answerRead = ({ at }) => ({ effects: [], lastReadAt: at });
    await act(async () => markRemoteBotRead('a', 'same-bot', 300, 'topic-1', 300));
    await act(async () => markRemoteBotRead('a', 'same-bot', 300, 'topic-1', 300));
    expect(topicReads()).toHaveLength(2);
  });

  it.each([
    ['nothing when no reply is known to be finished', 0, []],
    ['the last finished reply when a later one is not', 200, [{ at: 200, threadSessionId: 'topic-1' }]],
  ])('sends the seen position at once and after a failure re-reports %s', async (_label, finishedAt, expected) => {
    await follow();
    answerRead = () => { throw new Error('timeout'); };
    await act(async () => markRemoteBotRead('a', 'same-bot', 300, 'topic-1', finishedAt));
    expect(topicReads()).toEqual([{ at: 300, threadSessionId: 'topic-1' }]);
    answerRead = ({ at }) => ({ effects: [], lastReadAt: at });
    await reread();
    await reread();
    expect(topicReads().slice(1)).toEqual(expected);
  });

  it('stops re-reporting a topic the home computer no longer has', async () => {
    await follow();
    answerRead = () => { throw new Error('[NOT_FOUND] Topic unavailable'); };
    await act(async () => markRemoteBotRead('a', 'same-bot', 300, 'topic-1', 300));
    await reread();
    expect(topicReads()).toHaveLength(1);
  });

  it('never sends a topic to a computer that would take it for the main chat', async () => {
    published = { lastReplyAt: 200, lastReadAt: 100 };
    const { writer } = await follow();
    const mainReadAt = writer().readAt;
    await act(async () => markRemoteBotRead('a', 'same-bot', 300, 'topic-1', 300));
    await reread();
    expect(topicReads()).toEqual([]);
    expect(writer().readAt).toBe(mainReadAt);
  });

  it('drops a waiting topic report when the computer comes back with an older version', async () => {
    await follow();
    answerRead = () => { throw new Error('offline'); };
    await act(async () => markRemoteBotRead('a', 'same-bot', 300, 'topic-1', 300));
    expect(topicReads()).toHaveLength(1);
    published = { lastReplyAt: 100, lastReadAt: 100 };
    await reread();
    published = { ...published, topicUnreadCount: 1 };
    await reread();
    expect(topicReads()).toHaveLength(1);
  });

  describe('before a new connection has said what the computer supports', () => {
    const oldVersion = { lastReplyAt: 100, lastReadAt: 100 };
    const withTopics = { ...oldVersion, topicUnreadCount: 1 };
    const deviceComesBack = (view: { rerender: () => void }, back: ReturnType<typeof host>) => {
      h.devices = [host('a', false)];
      act(() => view.rerender());
      h.devices = [back];
      act(() => view.rerender());
    };
    const reconnects: Array<[string, (view: { rerender: () => void }) => void]> = [
      ['the link dropped', () => { act(() => h.status({ status: 'connecting' })); act(() => h.status({ status: 'online' })); }],
      ['the connection was reopened', () => act(() => h.reopen({ deviceId: 'a' }))],
      ['the data path changed', () => act(() => h.status({ status: 'online', dataPathChangedDeviceId: 'a' }))],
      ['the computer left the device list for a moment', view => deviceComesBack(view, host('a'))],
      ['the computer restarted with another version', (view) => {
        h.devices = [host('a', true, { appVersion: '2.0.0' })];
        act(() => view.rerender());
        h.devices = [host('a', true, { appVersion: '1.0.0' })];
        act(() => view.rerender());
      }],
    ];
    const reconnectWithoutAnswer = async (reconnect: (view: { rerender: () => void }) => void) => {
      const view = await follow();
      const invoke = h.invoke.getMockImplementation()!;
      const answers: Array<(value: unknown) => void> = [];
      h.invoke.mockImplementation((device, channel, args) => channel === REMOTE_RESOURCE_LIST_CHANNEL
        ? new Promise(resolve => { answers.push(resolve); }) : invoke(device, channel, args));
      reconnect(view);
      await waitFor(() => expect(answers.length).toBeGreaterThan(0));
      expect(view.writer()).toMatchObject({ online: true, topicUnreadCount: 1 });
      return { ...view, answer: (display: Record<string, unknown>) => act(async () => {
        h.invoke.mockImplementation(invoke);
        published = display;
        answers.forEach(resolve => resolve(roster(display)));
      }) };
    };

    it.each(reconnects)('sends nothing and drops the report for an older version after %s', async (_label, reconnect) => {
      const { answer } = await reconnectWithoutAnswer(reconnect);
      await act(async () => markRemoteBotRead('a', 'same-bot', 300, 'topic-1', 300));
      expect(topicReads()).toEqual([]);
      await answer(oldVersion);
      await reread();
      expect(topicReads()).toEqual([]);
      published = withTopics;
      await reread();
      expect(topicReads()).toEqual([]);
    });

    it.each(reconnects)('reports once when topics are still supported after %s', async (_label, reconnect) => {
      const { answer } = await reconnectWithoutAnswer(reconnect);
      await act(async () => markRemoteBotRead('a', 'same-bot', 300, 'topic-1', 300));
      expect(topicReads()).toEqual([]);
      await answer(withTopics);
      await waitFor(() => expect(topicReads()).toEqual([{ at: 300, threadSessionId: 'topic-1' }]));
      await reread();
      expect(topicReads()).toHaveLength(1);
    });
  });

  it('leaves other computers alone and forgets waiting reports when the account changes', async () => {
    h.devices = [host('a'), host('b')];
    const view = await follow();
    let settle!: (value: unknown) => void;
    answerRead = () => new Promise(resolve => { settle = resolve; });
    await act(async () => markRemoteBotRead('a', 'same-bot', 300, 'topic-1', 300));
    expect(topicReads('b')).toEqual([]);
    h.owner = `${h.owner}-next`;
    act(() => { setDataOwnerGeneration(h.owner); view.rerender(); });
    await waitFor(() => expect(view.result.current.some(bot => bot.deviceId === 'a' && bot.online)).toBe(true));
    await act(async () => settle({ effects: [], lastReadAt: 1 }));
    await reread();
    expect(topicReads()).toHaveLength(1);
    expect(topicReads('b')).toEqual([]);
  });

  describe('seen in a popped-out sidebar window', () => {
    const writes = () => {
      const saved: Array<[string, string]> = [];
      const setItem = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
        saved.push([key, value]);
        setItem.call(this, key, value);
      });
      return saved;
    };
    const passOn = async ([key, newValue]: [string, string]) => act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
    });
    const seenInSidebarWindow = (at: number, topic: string, finishedAt = at) => {
      const saved = writes();
      window.history.replaceState({}, '', '/?sidebarWindow=1');
      markRemoteBotRead('a', 'same-bot', at, topic, finishedAt);
      window.history.replaceState({}, '', '/');
      expect(saved).toHaveLength(1);
      expect(localStorage.getItem(saved[0]![0])).toBeNull();
      return saved[0]!;
    };

    it('hands the position to the main window, which reports and re-reports it', async () => {
      const message = seenInSidebarWindow(300, 'topic-1');
      expect(topicReads()).toEqual([]);
      await follow();
      answerRead = () => { throw new Error('offline'); };
      await passOn(message);
      expect(topicReads()).toEqual([{ at: 300, threadSessionId: 'topic-1' }]);
      answerRead = ({ at }) => ({ effects: [], lastReadAt: at });
      await reread();
      await waitFor(() => expect(topicReads()).toHaveLength(2));
    });

    it('does not keep a reply that is not known to be finished', async () => {
      const message = seenInSidebarWindow(300, 'topic-1', 0);
      await follow();
      answerRead = () => { throw new Error('offline'); };
      await passOn(message);
      expect(topicReads()).toEqual([{ at: 300, threadSessionId: 'topic-1' }]);
      answerRead = ({ at }) => ({ effects: [], lastReadAt: at });
      await reread();
      expect(topicReads()).toHaveLength(1);
    });

    it('waits like the main window while a new connection has not answered yet', async () => {
      const message = seenInSidebarWindow(300, 'topic-1');
      await follow();
      const invoke = h.invoke.getMockImplementation()!;
      let answer!: (value: unknown) => void;
      h.invoke.mockImplementation((device, channel, args) => channel === REMOTE_RESOURCE_LIST_CHANNEL
        ? new Promise(resolve => { answer = resolve; }) : invoke(device, channel, args));
      act(() => h.status({ status: 'connecting' }));
      act(() => h.status({ status: 'online' }));
      await waitFor(() => expect(answer).toBeTypeOf('function'));
      await passOn(message);
      expect(topicReads()).toEqual([]);
      await act(async () => answer(roster({ lastReplyAt: 100, lastReadAt: 100 })));
      expect(topicReads()).toEqual([]);
    });

    it('leaves one safe log line when passing on starts to fail and one when it works again', async () => {
      const logToMain = vi.fn();
      Object.assign(window.electronAPI, { logToMain });
      const lines = () => logToMain.mock.calls.filter(([, scope]) => scope === 'RemoteBots');
      const full = vi.spyOn(Storage.prototype, 'setItem')
        .mockImplementation(() => { throw new DOMException('topic-1 is over quota', 'QuotaExceededError'); });
      window.history.replaceState({}, '', '/?sidebarWindow=1');
      markRemoteBotRead('a', 'same-bot', 300, 'topic-1', 300);
      markRemoteBotRead('a', 'same-bot', 310, 'topic-1', 310);
      expect(lines()).toEqual([['warn', 'RemoteBots', 'stage=topic-read-handover-write code=HANDOVER_FAILED']]);
      full.mockRestore();
      const message = seenInSidebarWindow(320, 'topic-1');
      expect(lines().slice(1)).toEqual([['info', 'RemoteBots', 'stage=topic-read-handover-write code=HANDOVER_RECOVERED']]);
      await follow();
      await passOn([message[0], '{topic-1']);
      await passOn([message[0], '{topic-1']);
      await passOn(message);
      expect(lines().slice(2)).toEqual([
        ['warn', 'RemoteBots', 'stage=topic-read-handover-read code=HANDOVER_FAILED'],
        ['info', 'RemoteBots', 'stage=topic-read-handover-read code=HANDOVER_RECOVERED'],
      ]);
      expect(topicReads()).toEqual([{ at: 320, threadSessionId: 'topic-1' }]);
    });

    it('ignores a position from another account, from a broken message and in secondary windows', async () => {
      const message = seenInSidebarWindow(300, 'topic-1');
      const view = await follow();
      await passOn([message[0], message[1].replace(h.owner, 'someone-else')]);
      await passOn([message[0], '{broken']);
      await passOn([message[0], 'null']);
      expect(topicReads()).toEqual([]);
      view.unmount();
      window.history.replaceState({}, '', '/?secondaryWindow=1');
      await follow();
      await passOn(message);
      expect(topicReads()).toEqual([]);
    });
  });
});
