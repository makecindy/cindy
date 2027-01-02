// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import * as historyDisk from '@/session/remoteHistoryDiskCache';

const files = vi.hoisted(() => new Map<string, string>());
const ioGate = vi.hoisted(() => ({
  holdRead: false,
  releaseRead: null as null | (() => void),
  holdWrite: false,
  releaseWrite: null as null | (() => void),
}));
const h = vi.hoisted(() => {
  const resourceChanges = new Set<(device: string, payload: unknown) => void>();
  return {
    accountGeneration: 1,
    online: true,
    connectionEpoch: 1,
    invoke: vi.fn(),
    botChanges: new Set<(device: string, channel: string, payload: unknown) => void>(),
    resourceChanges,
    onRemoteResourceChanged: (listener: (device: string, payload: unknown) => void) => {
      resourceChanges.add(listener);
      return () => { resourceChanges.delete(listener); };
    },
  };
});

vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
}));
vi.mock('@/session/historyDiskStoreExpo', () => ({
  createHistoryDiskIO: () => ({
    read: async (name: string) => {
      if (ioGate.holdRead && name.startsWith('view-')) {
        ioGate.holdRead = false;
        await new Promise<void>(resolve => { ioGate.releaseRead = resolve; });
      }
      return files.get(name) ?? null;
    },
    write: async (name: string, value: string) => {
      if (ioGate.holdWrite && name.startsWith('view-')) {
        ioGate.holdWrite = false;
        await new Promise<void>(resolve => { ioGate.releaseWrite = resolve; });
      }
      files.set(name, value);
    },
    remove: async (name: string) => { files.delete(name); },
    files: async () => [...files.keys()],
  }),
}));
vi.mock('@/config/env', () => ({ getActiveMobileSessionRealm: () => 'global' }));
vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'u' }, accountGeneration: h.accountGeneration }),
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({
    status: h.online ? 'online' : 'offline',
    connectionEpoch: h.connectionEpoch,
    getPresenceAvailability: () => h.online,
    invoke: h.invoke,
    onRemoteResourceChanged: h.onRemoteResourceChanged,
  }),
  subscribeRemoteBotChanges: (listener: (device: string, channel: string, payload: unknown) => void) => {
    h.botChanges.add(listener);
    return () => { h.botChanges.delete(listener); };
  },
}));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return { useFocusEffect: (fn: () => void) => useEffect(fn, [fn]) };
});

import { useRemoteCompanionQuery } from '@/session/useRemoteCompanionQuery';
import { cacheChatMessages, flushChatMessageCache, readChatMessages } from '@/chat/chatMessageCache';
import { cacheCloudConversation, readCloudConversation } from '@/chat/cloudConversationCache';
import type { ChatMessage } from '@/chat/chatServerClient';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

async function waitForPersistedThread(value: unknown) {
  await vi.waitFor(() => expect([...files.values()]).toContain(JSON.stringify(value)));
}

describe('useRemoteCompanionQuery disk persistence and chat cache shrinking', () => {
  let root: Root;

  beforeEach(async () => {
    files.clear();
    h.accountGeneration = 1;
    h.online = true;
    h.connectionEpoch = 1;
    h.invoke.mockReset();
    h.botChanges.clear();
    h.resourceChanges.clear();
    setMobileAuthOwner('account-a');
    await historyDisk.clearHistoryDisk();
    root = createRoot(document.createElement('div'));
  });

  afterEach(async () => {
    act(() => root.unmount());
    await historyDisk.clearHistoryDisk();
    setMobileAuthOwner(null);
  });

  it('refreshes visible private topics once after a burst of anchors from the same device and parent', async () => {
    const channel = 'local-db:bots:dm-thread:list';
    const args = { botId: 'buddy', rootSessionId: 'main-chat' };
    const row = { rootClientId: 'summary', sessionId: 'topic', replyCount: 0 };
    h.invoke.mockResolvedValueOnce([]).mockResolvedValueOnce([row]);
    let latest!: ReturnType<typeof useRemoteCompanionQuery<typeof row[]>>;
    function Probe() {
      latest = useRemoteCompanionQuery<typeof row[]>('pc-1', channel, [args]);
      return null;
    }
    const pushAnchor = (source: string, sessionId: string) => {
      for (const listener of h.botChanges) listener(source, 'local-db:messages:created', { sessionId });
    };

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => root.render(createElement(Probe)));
      expect(latest.value).toEqual([]);
      await act(async () => {
        pushAnchor('pc-2', 'main-chat');
        pushAnchor('pc-1', 'different-chat');
        vi.advanceTimersByTime(300);
      });
      expect(h.invoke).toHaveBeenCalledTimes(1);

      await act(async () => {
        pushAnchor('pc-1', 'main-chat');
        pushAnchor('pc-1', 'main-chat');
        vi.advanceTimersByTime(300);
      });
      expect(latest.value).toEqual([row]);
      expect(h.invoke).toHaveBeenCalledTimes(2);
      expect(h.invoke).toHaveBeenLastCalledWith('pc-1', channel, [args]);

      await act(async () => {
        pushAnchor('pc-1', 'main-chat');
        root.render(null);
      });
      expect(h.botChanges.size).toBe(0);
      vi.advanceTimersByTime(300);
      expect(h.invoke).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('persists companion direct thread queries and restores them offline without flashing an error', async () => {
    type ThreadResult = { ok: true; thread: { id: string; messages: string[] } } | { ok: false; errorCode: string };
    const thread: ThreadResult = { ok: true, thread: { id: 'thread-1', messages: ['hello'] } };
    h.invoke.mockResolvedValueOnce(thread);

    let latest!: ReturnType<typeof useRemoteCompanionQuery<ThreadResult>>;
    function Probe({ deviceId = 'pc-1', threadId = 'thread-1' }: { deviceId?: string; threadId?: string }) {
      latest = useRemoteCompanionQuery<ThreadResult>(
        deviceId,
        'maker:bot-direct-message-thread:get',
        [threadId, 'bot-1'],
        {
          persist: {
            key: `direct-thread:${threadId}:bot-1`,
            validate: (v): v is ThreadResult => !!v && typeof v === 'object' && (v as { ok?: unknown }).ok === true,
          },
        },
      );
      return createElement('div');
    }

    await act(async () => root.render(createElement(Probe)));
    await vi.waitFor(() => expect(latest.value).toEqual(thread));
    expect(latest.error).toBe(false);
    await waitForPersistedThread(thread);

    act(() => root.unmount());
    setMobileAuthOwner('other');
    setMobileAuthOwner('account-a');
    h.online = false;
    h.connectionEpoch = 2;
    root = createRoot(document.createElement('div'));
    await act(async () => root.render(createElement(Probe)));
    await vi.waitFor(() => expect(latest.value).toEqual(thread));
    expect(latest.error).toBe(false);
    expect(h.invoke).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
    await historyDisk.clearHistoryDisk('pc-1');
    setMobileAuthOwner('other');
    setMobileAuthOwner('account-a');
    root = createRoot(document.createElement('div'));
    await act(async () => root.render(createElement(Probe)));
    await act(async () => { await Promise.resolve(); });
    expect(latest.value).toBeNull();
  });

  it('writes a refreshed list to disk only when it changed or the saved copy is gone', async () => {
    const written = vi.spyOn(historyDisk, 'writeConversationDiskWithResidency');
    h.invoke.mockResolvedValueOnce([{ id: 'a' }]).mockResolvedValueOnce([{ id: 'a' }]).mockResolvedValue([{ id: 'b' }]);
    let latest!: ReturnType<typeof useRemoteCompanionQuery<{ id: string }[]>>;
    function Probe() {
      latest = useRemoteCompanionQuery<{ id: string }[]>('pc-1', 'local-db:bots:dm-thread:list', [{ botId: 'bot-1' }],
        { persist: { key: 'dm-topics:main:bot-1' } });
      return null;
    }
    await act(async () => root.render(createElement(Probe)));
    expect(written).toHaveBeenCalledTimes(1);
    await act(async () => { await written.mock.results[0]!.value; });
    await act(async () => { latest.refresh(); });
    expect(h.invoke).toHaveBeenCalledTimes(2);
    expect(written).toHaveBeenCalledTimes(1);
    await act(async () => { latest.refresh(); });
    expect(written).toHaveBeenCalledTimes(2);
    expect(latest.value).toEqual([{ id: 'b' }]);
    await written.mock.results[1]!.value;
    await historyDisk.clearHistoryDisk('pc-1');
    await act(async () => { latest.refresh(); });
    expect(written).toHaveBeenCalledTimes(3);
    written.mockResolvedValueOnce(null);
    await act(async () => { await written.mock.results[2]!.value; });
    await historyDisk.clearHistoryDisk('pc-1');
    await act(async () => { latest.refresh(); });
    await act(async () => { latest.refresh(); });
    expect(written).toHaveBeenCalledTimes(5);
    written.mockRestore();
  });

  it('reports a task missing from the batch read only after the first read finishes, and clears it once a retry finds the task', async () => {
    const task = { id: 'topic-1', title: 'Synthetic topic' };
    let finishFirst!: (rows: unknown[]) => void;
    h.invoke
      .mockImplementationOnce(() => new Promise<unknown[]>(resolve => { finishFirst = resolve; }))
      .mockResolvedValueOnce([task]);
    let latest!: ReturnType<typeof useRemoteCompanionQuery<typeof task>>;
    function Probe() {
      latest = useRemoteCompanionQuery<typeof task>('pc-1', 'local-db:sessions:get', [task.id]);
      return null;
    }

    await act(async () => root.render(createElement(Probe)));
    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(h.invoke).toHaveBeenLastCalledWith('pc-1', 'local-db:sessions:get-many', [[task.id]]);
    expect(latest.value).toBeNull();
    expect(latest.error).toBe(false);
    const missingWhilePending = latest.missing;

    await act(async () => { finishFirst([]); });
    expect(missingWhilePending).toBe(false);
    expect(latest.value).toBeNull();
    expect(latest.error).toBe(false);
    expect(latest.missing).toBe(true);
    expect(h.invoke).toHaveBeenCalledTimes(1);

    await act(async () => { latest.refresh(); });
    expect(h.invoke).toHaveBeenCalledTimes(2);
    expect(h.invoke).toHaveBeenLastCalledWith('pc-1', 'local-db:sessions:get-many', [[task.id]]);
    expect(latest.value).toEqual(task);
    expect(latest.error).toBe(false);
    expect(latest.missing).toBe(false);
  });

  it('does not reopen a cached task once a successful batch no longer contains it', async () => {
    const task = { id: 'removed-topic', title: 'Previous title' };
    let finish!: (rows: unknown[]) => void;
    h.invoke.mockResolvedValueOnce([task]).mockResolvedValueOnce([])
      .mockImplementationOnce(() => new Promise<unknown[]>(resolve => { finish = resolve; }));
    let latest!: ReturnType<typeof useRemoteCompanionQuery<typeof task>>;
    function Probe() {
      latest = useRemoteCompanionQuery<typeof task>('pc-removed', 'local-db:sessions:get', [task.id]);
      return null;
    }
    await act(async () => root.render(createElement(Probe)));
    expect(latest.value).toEqual(task);
    await act(async () => { latest.refresh(); });
    expect(h.invoke).toHaveBeenCalledTimes(2);
    expect(latest.value).toBeNull();
    await act(async () => root.render(null));
    await act(async () => root.render(createElement(Probe)));
    expect(h.invoke).toHaveBeenCalledTimes(3);
    expect(latest.value).toBeNull();
    await act(async () => { finish([]); });
    expect(latest.missing).toBe(true);
  });

  it('clears persisted companion thread when host returns logical failure', async () => {
    type ThreadResult = { ok: true; thread: { id: string } } | { ok: false; errorCode: string };
    h.invoke
      .mockResolvedValueOnce({ ok: true, thread: { id: 'thread-2' } })
      .mockResolvedValueOnce({ ok: false, errorCode: 'NOT_FOUND' });

    let latest!: ReturnType<typeof useRemoteCompanionQuery<ThreadResult>>;
    function Probe({ refreshKey }: { refreshKey: number }) {
      latest = useRemoteCompanionQuery<ThreadResult>(
        'pc-1',
        'maker:bot-direct-message-thread:get',
        ['thread-2', 'bot-1'],
        {
          refreshKey,
          persist: { key: 'direct-thread:thread-2:bot-1' },
        },
      );
      return createElement('div');
    }

    await act(async () => root.render(createElement(Probe, { refreshKey: 0 })));
    await vi.waitFor(() => expect(latest.value).toEqual({ ok: true, thread: { id: 'thread-2' } }));
    await waitForPersistedThread(latest.value);
    await act(async () => root.render(createElement(Probe, { refreshKey: 1 })));
    await vi.waitFor(() => expect(latest.error).toBe(true));

    act(() => root.unmount());
    setMobileAuthOwner('other');
    setMobileAuthOwner('account-a');
    h.online = false;
    root = createRoot(document.createElement('div'));
    await act(async () => root.render(createElement(Probe, { refreshKey: 1 })));
    await act(async () => { await Promise.resolve(); });
    expect(latest.value).toBeNull();
  });

  it('exposes a new settledRevision for an unchanged re-read', async () => {
    type ThreadResult = { ok: true; thread: { id: string; messages: string[] } };
    const thread: ThreadResult = { ok: true, thread: { id: 'thread-settle', messages: ['hello'] } };
    h.invoke.mockImplementation(async () => structuredClone(thread));
    let latest!: ReturnType<typeof useRemoteCompanionQuery<ThreadResult>>;
    function Probe() {
      latest = useRemoteCompanionQuery<ThreadResult>('pc-1', 'maker:bot-direct-message-thread:get', ['thread-settle', 'bot-1']);
      return createElement('div');
    }

    await act(async () => root.render(createElement(Probe)));
    await vi.waitFor(() => expect(latest.settledRevision).toBe(1));
    const firstValue = latest.value;
    expect(firstValue).toEqual(thread);

    await act(async () => { latest.refresh(); });
    await vi.waitFor(() => expect(latest.settledRevision).toBe(2));
    expect(h.invoke).toHaveBeenCalledTimes(2);
    expect(latest.value).toBe(firstValue);
    expect(latest.error).toBe(false);
  });

  it('advances settledRevision when a re-read rejects or returns a logical failure', async () => {
    type ThreadResult = { ok: true; thread: { id: string } } | { ok: false; errorCode: string };
    h.invoke
      .mockResolvedValueOnce({ ok: true, thread: { id: 'thread-fail' } })
      .mockRejectedValueOnce(new Error('link dropped'))
      .mockResolvedValueOnce({ ok: false, errorCode: 'NOT_FOUND' });
    let latest!: ReturnType<typeof useRemoteCompanionQuery<ThreadResult>>;
    function Probe() {
      latest = useRemoteCompanionQuery<ThreadResult>('pc-1', 'maker:bot-direct-message-thread:get', ['thread-fail', 'bot-1']);
      return createElement('div');
    }

    await act(async () => root.render(createElement(Probe)));
    await vi.waitFor(() => expect(latest.settledRevision).toBe(1));
    expect(latest.error).toBe(false);

    await act(async () => { latest.refresh(); });
    await vi.waitFor(() => expect(latest.settledRevision).toBe(2));
    expect(latest.error).toBe(true);

    await act(async () => { latest.refresh(); });
    await vi.waitFor(() => expect(latest.settledRevision).toBe(3));
    expect(latest.error).toBe(true);
    expect(h.invoke).toHaveBeenCalledTimes(3);
  });

  it('does not advance settledRevision for a response that belongs to a superseded read', async () => {
    type ThreadResult = { ok: true; thread: { id: string; messages: string[] } };
    let resolveFirst!: (value: ThreadResult) => void;
    let resolveSecond!: (value: ThreadResult) => void;
    h.invoke
      .mockImplementationOnce(() => new Promise<ThreadResult>((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<ThreadResult>((resolve) => { resolveSecond = resolve; }));
    let latest!: ReturnType<typeof useRemoteCompanionQuery<ThreadResult>>;
    function Probe({ refreshKey }: { refreshKey: number }) {
      latest = useRemoteCompanionQuery<ThreadResult>('pc-1', 'maker:bot-direct-message-thread:get', ['thread-stale', 'bot-1'], { refreshKey });
      return createElement('div');
    }

    await act(async () => root.render(createElement(Probe, { refreshKey: 0 })));
    expect(h.invoke).toHaveBeenCalledTimes(1);

    await act(async () => root.render(createElement(Probe, { refreshKey: 1 })));
    expect(h.invoke).toHaveBeenCalledTimes(1);

    await act(async () => { resolveFirst({ ok: true, thread: { id: 'thread-stale', messages: ['stale'] } }); });
    for (let round = 0; round < 6; round += 1) await act(async () => { await Promise.resolve(); });
    expect(h.invoke).toHaveBeenCalledTimes(2);
    expect(latest.value).toBeNull();
    expect(latest.settledRevision).toBe(0);

    await act(async () => { resolveSecond({ ok: true, thread: { id: 'thread-stale', messages: ['fresh'] } }); });
    await vi.waitFor(() => expect(latest.settledRevision).toBe(1));
    expect(latest.value).toEqual({ ok: true, thread: { id: 'thread-stale', messages: ['fresh'] } });
  });

  it('progressively shrinks oversized chat-server and cloud-companion caches to keep newest messages fresh', async () => {
    const makeMsg = (seq: number, body: string): ChatMessage => ({
      id: `m-${seq}`,
      seq: String(seq),
      revision: 1,
      authorId: 'a1',
      author: { kind: 'human', name: 'Dash' },
      content: [{ type: 'text', text: body }],
      createdAt: '2026-10-01T00:00:00Z',
      deleted: false,
      threadRootId: null,
    });

    const newest = makeMsg(300, 'n'.repeat(4 * 1024 * 1024));
    const middle = makeMsg(200, 'm'.repeat(4 * 1024 * 1024));
    const oldest = makeMsg(100, 'o'.repeat(4 * 1024 * 1024));

    const savedChat = await cacheChatMessages('room-big', {
      version: 1,
      self: 'a1',
      actors: [{ id: 'a1', kind: 'human', name: 'Dash' } as never],
      page: {
        snapshot: {
          room: { id: 'room-big', name: 'Big Room', kind: 'group' } as never,
          members: [{ id: 'a1', name: 'Dash', state: 'active' } as never],
          cursor: '300',
        } as never,
        messages: [newest, middle, oldest],
        before: null,
      },
    });
    await flushChatMessageCache();
    expect(savedChat).toBe(true);
    setMobileAuthOwner('other');
    setMobileAuthOwner('account-a');
    const restoredChat = await readChatMessages('room-big');
    expect(restoredChat?.page.messages.map(m => m.id)).toEqual(['m-300']);
    expect(restoredChat?.page.before).toBe('300');

    await cacheCloudConversation('actor-big', {
      roomId: 'cloud-room',
      messages: [newest, middle, oldest],
      before: null,
    });
    setMobileAuthOwner('other');
    setMobileAuthOwner('account-a');
    const restoredCloud = await readCloudConversation('actor-big');
    expect(restoredCloud?.messages.map(m => m.id)).toEqual(['m-300']);
    expect(restoredCloud?.before).toBe('300');
  });

  it('prevents a delayed disk read from overwriting a newer live query response in memory', async () => {
    type ThreadResult = { ok: true; thread: { id: string; messages: string[] } };
    const staleDisk: ThreadResult = { ok: true, thread: { id: 'thread-race', messages: ['old-disk'] } };
    const freshLive: ThreadResult = { ok: true, thread: { id: 'thread-race', messages: ['fresh-live'] } };

    h.invoke.mockResolvedValueOnce(staleDisk);
    let latest!: ReturnType<typeof useRemoteCompanionQuery<ThreadResult>>;
    function Probe() {
      latest = useRemoteCompanionQuery<ThreadResult>(
        'pc-1',
        'maker:bot-direct-message-thread:get',
        ['thread-race', 'bot-1'],
        { persist: { key: 'direct-thread:thread-race:bot-1' } },
      );
      return createElement('div');
    }
    await act(async () => root.render(createElement(Probe)));
    await vi.waitFor(() => expect(latest.value).toEqual(staleDisk));
    await waitForPersistedThread(staleDisk);

    act(() => root.unmount());
    setMobileAuthOwner('other');
    setMobileAuthOwner('account-a');
    h.connectionEpoch = 2;
    ioGate.holdRead = true;
    h.invoke.mockResolvedValueOnce(freshLive);
    root = createRoot(document.createElement('div'));
    await act(async () => root.render(createElement(Probe)));
    await vi.waitFor(() => expect(latest.value).toEqual(freshLive));
    await vi.waitFor(() => expect(ioGate.releaseRead).not.toBeNull());
    await act(async () => {
      ioGate.releaseRead?.();
      ioGate.releaseRead = null;
      await Promise.resolve();
    });
    expect(latest.value).toEqual(freshLive);

    act(() => root.unmount());
    h.online = false;
    root = createRoot(document.createElement('div'));
    await act(async () => root.render(createElement(Probe)));
    expect(latest.value).toEqual(freshLive);
  });

  it('flushChatMessageCache awaits already in-flight disk writes before resolving', async () => {
    ioGate.holdWrite = true;
    const writePromise = cacheChatMessages('room-inflight', {
      version: 1,
      self: 'a1',
      actors: [{ id: 'a1', kind: 'human', name: 'Dash' } as never],
      page: {
        snapshot: {
          room: { id: 'room-inflight', name: 'In-Flight', kind: 'group' } as never,
          members: [{ id: 'a1', name: 'Dash', state: 'active' } as never],
          cursor: '1',
        } as never,
        messages: [],
        before: null,
      },
    }, false);
    await vi.waitFor(() => expect(ioGate.releaseWrite).not.toBeNull());

    let flushSettled = false;
    const flushPromise = flushChatMessageCache().then(() => { flushSettled = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(flushSettled).toBe(false);

    ioGate.releaseWrite?.();
    ioGate.releaseWrite = null;
    await flushPromise;
    expect(flushSettled).toBe(true);
    expect(await writePromise).toBe(true);
  });

  it('silently refreshes around-client-id on matching parent-session message activity without dropping retained data', async () => {
    const channel = 'local-db:messages:around-client-id';
    const initial = [{ id: 'm1', clientId: 'root-1', role: 'assistant', content: 'Partial answer', createdAt: 1_000 }];
    const corrected = [{ id: 'm1', clientId: 'root-1', role: 'assistant', content: 'Corrected late-final answer', createdAt: 1_000 }];
    const unchanged = [{ id: 'm1', clientId: 'root-1', role: 'assistant', content: 'Corrected late-final answer', createdAt: 1_000 }];
    let resolveCorrection!: (value: typeof corrected) => void;
    h.invoke
      .mockResolvedValueOnce(initial)
      .mockImplementationOnce(() => new Promise<typeof corrected>((resolve) => { resolveCorrection = resolve; }))
      .mockResolvedValueOnce(unchanged);
    let latest!: ReturnType<typeof useRemoteCompanionQuery<typeof initial>>;
    function Probe() {
      latest = useRemoteCompanionQuery<typeof initial>('pc-1', channel, ['main-chat', 'root-1', { radius: 0 }]);
      return null;
    }
    const pushResourceChanged = (source: string, payload: unknown) => {
      for (const listener of h.resourceChanges) listener(source, payload);
    };

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => root.render(createElement(Probe)));
      expect(h.invoke).toHaveBeenCalledTimes(1);
      expect(latest.value).toEqual(initial);

      await act(async () => {
        pushResourceChanged('pc-1', { collectionId: 'teammates', activity: { kind: 'topic-message' } });
        pushResourceChanged('pc-1', { collectionId: 'teammates', activity: { kind: 'read-position' } });
        pushResourceChanged('pc-1', { collectionId: 'teammates', activity: { kind: 'message', sessionId: 'other-main' } });
        pushResourceChanged('pc-1', { collectionId: 'other', activity: { kind: 'message', sessionId: 'main-chat' } });
        pushResourceChanged('other-pc', { collectionId: 'teammates', activity: { kind: 'message', sessionId: 'main-chat' } });
        vi.advanceTimersByTime(500);
        await Promise.resolve();
      });
      expect(h.invoke).toHaveBeenCalledTimes(1);

      await act(async () => {
        pushResourceChanged('pc-1', { collectionId: 'teammates', activity: { kind: 'message', sessionId: 'main-chat' } });
        pushResourceChanged('pc-1', { collectionId: 'teammates', activity: { kind: 'message', sessionId: 'main-chat' } });
        vi.advanceTimersByTime(300);
        await Promise.resolve();
      });
      expect(h.invoke).toHaveBeenCalledTimes(2);
      expect(latest.value).toEqual(initial);

      await act(async () => {
        resolveCorrection(corrected);
        await Promise.resolve();
      });
      expect(latest.value).toEqual(corrected);
      const settledRef = latest.value;

      await act(async () => {
        pushResourceChanged('pc-1', { collectionId: 'teammates', activity: { kind: 'message', sessionId: 'main-chat' } });
        vi.advanceTimersByTime(300);
        await Promise.resolve();
      });
      expect(h.invoke).toHaveBeenCalledTimes(3);
      expect(latest.value).toBe(settledRef);
    } finally {
      vi.useRealTimers();
    }
  });
});
