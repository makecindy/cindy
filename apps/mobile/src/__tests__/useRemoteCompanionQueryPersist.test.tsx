// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { clearHistoryDisk } from '@/session/remoteHistoryDiskCache';

const files = vi.hoisted(() => new Map<string, string>());
const ioGate = vi.hoisted(() => ({
  holdRead: false,
  releaseRead: null as null | (() => void),
  holdWrite: false,
  releaseWrite: null as null | (() => void),
}));
const h = vi.hoisted(() => ({
  appState: 'active',
  stateListeners: new Set<(state: string) => void>(),
  accountGeneration: 1,
  online: true,
  connectionEpoch: 1,
  invoke: vi.fn(),
}));

vi.mock('react-native', () => ({
  AppState: {
    get currentState() { return h.appState; },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      h.stateListeners.add(listener);
      return { remove: () => h.stateListeners.delete(listener) };
    },
  },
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
  }),
  subscribeRemoteBotChanges: () => () => undefined,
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

function changeAppState(state: string) {
  h.appState = state;
  for (const listener of h.stateListeners) listener(state);
}

describe('useRemoteCompanionQuery disk persistence and chat cache shrinking', () => {
  let root: Root;

  beforeEach(async () => {
    files.clear();
    h.appState = 'active';
    h.accountGeneration = 1;
    h.online = true;
    h.connectionEpoch = 1;
    h.invoke.mockReset();
    setMobileAuthOwner('account-a');
    await clearHistoryDisk();
    root = createRoot(document.createElement('div'));
  });

  afterEach(async () => {
    act(() => root.unmount());
    await clearHistoryDisk();
    setMobileAuthOwner(null);
  });

  function useDirectThread() {
    type Thread = { ok: boolean; thread: { id: string; messages: string[] } };
    return useRemoteCompanionQuery<Thread>('pc', 'maker:bot-direct-message-thread:get', ['thread', 'bot'], {
      persist: { key: 'direct-thread:thread:bot' },
    });
  }

  it.each(['pull', 'foreground', 'foreground-error'] as const)(
    'rereads a direct thread instead of publishing the pre-refresh response (%s)', async reason => {
      const prior = Promise.withResolvers<unknown>();
      const fresh = Promise.withResolvers<unknown>();
      const thread = { ok: true, thread: { id: 'thread', messages: ['new reply'] } };
      h.invoke.mockReturnValueOnce(prior.promise).mockReturnValueOnce(fresh.promise);
      let latest!: ReturnType<typeof useDirectThread>;
      function Probe() {
        latest = useDirectThread();
        return null;
      }
      await act(async () => root.render(createElement(Probe)));
      if (reason === 'pull') {
        act(() => { latest.refresh(); latest.refresh(); });
      } else {
        act(() => changeAppState('background'));
        act(() => changeAppState('active'));
      }
      expect(h.invoke).toHaveBeenCalledTimes(1);
      await act(async () => {
        if (reason === 'foreground-error') prior.reject(new Error('previous connection timed out'));
        else prior.resolve({ ok: true, thread: { id: 'thread', messages: ['old reply'] } });
      });
      expect(h.invoke).toHaveBeenCalledTimes(2);
      expect(h.invoke.mock.calls[1]).toEqual(h.invoke.mock.calls[0]);
      expect(latest.value).toBeNull();
      expect(latest.error).toBe(false);
      await act(async () => fresh.resolve(thread));
      expect(latest.value).toEqual(thread);
    },
  );

  it.each(['old reply', 'not found'])(
    'keeps the last valid offline thread when an obsolete result arrives on resume (%s)', async result => {
      const prior = Promise.withResolvers<unknown>();
      const saved = { ok: true, thread: { id: 'thread', messages: ['last valid'] } };
      h.invoke.mockResolvedValueOnce(saved).mockReturnValueOnce(prior.promise).mockRejectedValueOnce(new Error('timeout'));
      let latest!: ReturnType<typeof useDirectThread>;
      function Probe() {
        latest = useDirectThread();
        return null;
      }
      await act(async () => root.render(createElement(Probe)));
      expect(latest.value).toEqual(saved);
      act(() => latest.refresh());
      act(() => changeAppState('background'));
      act(() => changeAppState('active'));
      await act(async () => prior.resolve(result === 'not found'
        ? { ok: false, errorCode: 'NOT_FOUND' }
        : { ok: true, thread: { id: 'thread', messages: [result] } }));
      await act(async () => root.render(null));
      setMobileAuthOwner('other');
      setMobileAuthOwner('account-a');
      h.online = false;
      await act(async () => root.render(createElement(Probe)));
      expect(latest.value).toEqual(saved);
      expect(h.invoke).toHaveBeenCalledTimes(3);
    },
  );

  it('coalesces foreground reads for shared task cards and stops when both leave', async () => {
    const prior = Promise.withResolvers<unknown>();
    const next = Promise.withResolvers<unknown>();
    h.invoke.mockReturnValueOnce(prior.promise).mockReturnValueOnce(next.promise);
    function Cards() {
      useRemoteCompanionQuery('pc', 'maker:bot-delegations:list', ['parent']);
      useRemoteCompanionQuery('pc', 'maker:bot-delegations:list', ['parent']);
      return null;
    }
    await act(async () => root.render(createElement(Cards)));
    act(() => changeAppState('background'));
    act(() => changeAppState('active'));
    expect(h.invoke).toHaveBeenCalledTimes(1);
    await act(async () => prior.resolve({ ok: true, delegations: [] }));
    expect(h.invoke).toHaveBeenCalledTimes(2);
    act(() => changeAppState('background'));
    act(() => changeAppState('active'));
    act(() => root.render(null));
    await act(async () => next.resolve({ ok: true, delegations: [] }));
    expect(h.invoke).toHaveBeenCalledTimes(2);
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
    await clearHistoryDisk('pc-1');
    setMobileAuthOwner('other');
    setMobileAuthOwner('account-a');
    root = createRoot(document.createElement('div'));
    await act(async () => root.render(createElement(Probe)));
    await act(async () => { await Promise.resolve(); });
    expect(latest.value).toBeNull();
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
    await vi.waitFor(() => expect(files.size).toBeGreaterThan(0));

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
});
