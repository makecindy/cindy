// @vitest-environment jsdom
import { act, createContext, createElement, memo, useContext, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  appListeners: new Set<(state: string) => void>(),
  appState: 'active',
  prCalls: 0,
  messageRendererRenders: 0,
  messageRendererMounts: 0,
  messageRendererUnmounts: 0,
  lastCompanionThreads: undefined as unknown,
  companionQueryCalls: 0,
  companionThreadsValue: null as unknown,
  disk: new Map<string, unknown>(),
  diskReads: 0,
  diskReadGate: null as null | { promise: Promise<void>; release: () => void },
  diskReadGatesByKey: new Map<string, Array<{ promise: Promise<void>; release: () => void }>>(),
  diskWriteGatesByKey: new Map<string, Array<{ promise: Promise<void>; release: () => void }>>(),
  diskWriteOutcomesByKey: new Map<string, boolean[]>(),
}));

const MockDeviceLinkCtx = createContext<any>(null);

vi.mock('react-native', () => ({
  AppState: {
    get currentState() { return h.appState; },
    addEventListener: (_event: string, cb: (state: string) => void) => {
      h.appListeners.add(cb);
      return { remove: () => h.appListeners.delete(cb) };
    },
  },
  Platform: { OS: 'ios', select: (map: Record<string, unknown>) => map.ios ?? map.default },
  StyleSheet: { create: <T,>(value: T) => value, flatten: (value: unknown) => value ?? {} },
  View: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  Text: ({ children }: { children?: React.ReactNode }) => createElement('span', null, children),
  Pressable: ({ children }: { children?: React.ReactNode }) => createElement('button', null, children),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async () => null,
    setItem: async () => undefined,
    removeItem: async () => undefined,
    getAllKeys: async () => [],
    multiRemove: async () => undefined,
  },
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children?: React.ReactNode }) => createElement('span', null, children),
}));
vi.mock('lucide-react-native', () => ({
  GitMerge: () => null,
  GitPullRequest: () => null,
  GitPullRequestClosed: () => null,
  GitPullRequestDraft: () => null,
}));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }) };
});
vi.mock('@/utils/useMinuteNow', () => ({ useMinuteNow: () => 0 }));
vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => ({ accountGeneration: 1, user: { id: 'u-fluidity' } }),
}));
vi.mock('expo-router', () => ({
  useIsFocused: () => true,
  useRouter: () => ({ push: vi.fn() }),
  useFocusEffect: () => {},
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => useContext(MockDeviceLinkCtx),
}));
vi.mock('@/session/BotGroupMessageText', () => ({ BotGroupMarkdownText: () => null }));
vi.mock('@/session/MessageRenderer', async () => {
  const { useEffect } = await import('react');
  return {
    MessageRenderer: (props: { companionThreads?: unknown }) => {
      h.messageRendererRenders += 1;
      h.lastCompanionThreads = props.companionThreads;
      useEffect(() => {
        h.messageRendererMounts += 1;
        return () => { h.messageRendererUnmounts += 1; };
      }, []);
      return createElement('div', { 'data-mr': '1' });
    },
  };
});
vi.mock('@/session/useRemoteCompanionQuery', () => ({
  useRemoteCompanionQuery: (_deviceId: string, channel: string) => {
    useContext(MockDeviceLinkCtx);
    h.companionQueryCalls += 1;
    if (channel === 'local-db:bots:get') {
      return { value: h.companionThreadsValue ? { dmThreadsSupported: true, canonicalSessionId: 's-0' } : null, online: true };
    }
    return { value: h.companionThreadsValue, online: true };
  },
}));
vi.mock('@/session/remoteHistoryDiskCache', async () => {
  const { getMobileAuthOwner, isMobileAuthOwnerCurrent } = await import('@/auth/authOwnerGeneration');
  let fileSeq = 0;
  const filesByScoped = new Map<string, string>();
  const scopedKey = (authority: { deviceId: string; key: string; ownerId: string }) =>
    `${authority.ownerId}:${authority.deviceId}:${authority.key}`;
  const readWithResidency = async (authority: { deviceId: string; key: string; ownerId: string; current: () => boolean }) => {
    h.diskReads += 1;
    const scoped = scopedKey(authority);
    const keyedGate = h.diskReadGatesByKey.get(scoped)?.shift();
    if (keyedGate) await keyedGate.promise;
    if (h.diskReadGate) await h.diskReadGate.promise;
    const value = h.disk.get(scoped) ?? null;
    const file = filesByScoped.get(scoped);
    if (!value || !file || !authority.current()) return null;
    return { value, residency: { authority, generation: scoped, file } };
  };
  const writeWithResidency = async (authority: { deviceId: string; key: string; ownerId: string; current: () => boolean }, value: unknown) => {
    const scoped = scopedKey(authority);
    const keyedGate = h.diskWriteGatesByKey.get(scoped)?.shift();
    if (keyedGate) await keyedGate.promise;
    if (!authority.current()) return null;
    const outcome = h.diskWriteOutcomesByKey.get(scoped)?.shift();
    if (outcome === false) return null;
    const file = `view-${++fileSeq}.json`;
    h.disk.set(scoped, value);
    filesByScoped.set(scoped, file);
    return { authority, generation: scoped, file };
  };
  return {
    historyDiskAuthority: (deviceId: string, key: string) => {
      const captured = getMobileAuthOwner();
      return {
        deviceId,
        key,
        ownerId: captured.accountId ?? '',
        current: () => isMobileAuthOwnerCurrent(captured),
      };
    },
    isConversationDiskResident: (residency: { authority: { deviceId: string; key: string; ownerId: string; current: () => boolean }; generation: string; file: string } | null | undefined) => {
      if (!residency || !residency.authority.current()) return false;
      const scoped = scopedKey(residency.authority);
      return h.disk.has(scoped) && filesByScoped.get(scoped) === residency.file;
    },
    readConversationDiskWithResidency: readWithResidency,
    writeConversationDiskWithResidency: writeWithResidency,
    readConversationDisk: async (authority: { deviceId: string; key: string; ownerId: string; current: () => boolean }) =>
      (await readWithResidency(authority))?.value ?? null,
    writeConversationDisk: async (authority: { deviceId: string; key: string; ownerId: string; current: () => boolean }, value: unknown) =>
      (await writeWithResidency(authority, value)) !== null,
    clearConversationDisk: async (roomId: string) => {
      const currentOwner = getMobileAuthOwner().accountId ?? '';
      for (const key of [...h.disk.keys()]) {
        if (key.startsWith(`${currentOwner}:`) && key.includes(roomId)) {
          h.disk.delete(key);
          filesByScoped.delete(key);
        }
      }
    },
    clearHistoryDisk: async (namespace: string, actorId: string) => {
      const currentOwner = getMobileAuthOwner().accountId ?? '';
      const scoped = `${currentOwner}:${namespace}:${actorId}`;
      h.disk.delete(scoped);
      filesByScoped.delete(scoped);
    },
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  __testing as chatCacheTesting,
  cacheChatMessages,
  cacheChatThreadIndex,
  flushChatMessageCache,
  forgetChatMessages,
  MAX_CHAT_PAGE_MEMORY_ENTRIES,
  MAX_CHAT_REVISIONS,
  peekChatMessages,
  peekChatThreadIndex,
  readChatMessages,
  readChatThreadIndex,
  releaseIdleChatMessageCaches,
  retainChatMessageCache,
  type CachedChatPage,
  type CachedChatThreadIndex,
} from '@/chat/chatMessageCache';
import {
  __testing as cloudCacheTesting,
  cacheCloudConversation,
  forgetCloudConversation,
  MAX_CLOUD_CONVERSATION_MEMORY_ENTRIES,
  MAX_CLOUD_CONVERSATION_REVISIONS,
  peekCloudConversation,
  readCloudConversation,
  releaseIdleCloudConversationCaches,
  retainCloudConversationCache,
  type CachedCloudConversation,
} from '@/chat/cloudConversationCache';
import { runMemoryPressureReleasers } from '@/session/memoryPressureRegistry';
import { HomeRowDisplayContext, HomeSessionInfoMeta, useHomeSessionPr } from '@/session/HomeSessionInfoMeta';
import { clearHomeSessionPrCache, homeSessionPrCacheKey, refreshHomeSessionPr } from '@/session/homeSessionPrStore';
import { MessageHistoryActive } from '@/session/messageHistoryActivity';
import { SessionMessageHistory } from '@/session/SessionMessageHistory';

function makeChatPage(roomId: string, text = `hello ${roomId}`): CachedChatPage {
  return {
    version: 1,
    self: 'u1',
    actors: [{ id: 'u1', kind: 'human', name: 'User' } as never],
    page: {
      snapshot: {
        room: { id: roomId, name: roomId } as never,
        members: [{ id: 'u1', name: 'User', state: 'active' } as never],
      } as never,
      before: null,
      messages: [{
        id: `m-${roomId}`,
        seq: '1',
        authorId: 'u1',
        author: { kind: 'human', name: 'User' } as never,
        content: [{ type: 'text', text } as never],
      } as never],
    },
  };
}

function makeThreadIndex(roomId: string, cursor: string): CachedChatThreadIndex {
  return {
    version: 1,
    roomId,
    cursor,
    mentionVersion: '1',
    result: {
      messages: [],
      roots: {},
      retryRoots: [],
      pendingEdits: new Set<string>(),
    },
  };
}

function enqueueGate(map: Map<string, Array<{ promise: Promise<void>; release: () => void }>>, key: string) {
  let release!: () => void;
  const gate = {
    promise: new Promise<void>((resolve) => { release = resolve; }),
    release: () => release(),
  };
  const queue = map.get(key) ?? [];
  queue.push(gate);
  map.set(key, queue);
  return gate;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  setMobileAuthOwner('u-fluidity');
  h.appListeners.clear();
  h.appState = 'active';
  h.prCalls = 0;
  h.messageRendererRenders = 0;
  h.messageRendererMounts = 0;
  h.messageRendererUnmounts = 0;
  h.lastCompanionThreads = undefined;
  h.companionQueryCalls = 0;
  h.companionThreadsValue = null;
  h.disk.clear();
  h.diskReads = 0;
  h.diskReadGate = null;
  h.diskReadGatesByKey.clear();
  h.diskWriteGatesByKey.clear();
  h.diskWriteOutcomesByKey.clear();
  await clearHomeSessionPrCache();
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  await clearHomeSessionPrCache();
});

describe('session history and cache fluidity regressions', () => {
  it('isolates SessionMessageHistory from DeviceLink presence churn and keeps MessageRenderer mounted across companion toggle', async () => {
    let bumpPresence!: () => void;
    let setEnabled!: (enabled: boolean) => void;
    const emptyMessages: never[] = [];
    const StableHistory = memo(function StableHistory({ enabled }: { enabled: boolean }) {
      return createElement(
        MessageHistoryActive.Provider,
        { value: false },
        createElement(SessionMessageHistory, {
          messages: emptyMessages,
          deviceId: 'dev-0',
          sessionId: 's-0',
          companionThreadOptions: {
            deviceId: 'dev-0',
            deviceName: 'Mac',
            botId: 'bot-1',
            sessionId: 's-0',
            enabled,
            avatar: undefined,
          },
        } as never),
      );
    });

    function Harness() {
      const [pv, setPv] = useState(0);
      const [enabled, setEn] = useState(false);
      bumpPresence = () => setPv((v) => v + 1);
      setEnabled = setEn;
      const ctxValue = {
        status: 'online',
        connectionEpoch: 1,
        presenceVersion: pv,
        getPresenceAvailability: () => true,
        invoke: vi.fn(),
      };
      return createElement(
        MockDeviceLinkCtx.Provider,
        { value: ctxValue },
        createElement(StableHistory, { enabled }),
      );
    }

    await act(async () => root.render(createElement(Harness)));
    expect(h.messageRendererRenders).toBe(1);
    expect(h.messageRendererMounts).toBe(1);
    expect(h.companionQueryCalls).toBe(0);

    for (let i = 0; i < 10; i += 1) {
      await act(async () => bumpPresence());
    }
    expect(h.messageRendererRenders).toBe(1);
    expect(h.companionQueryCalls).toBe(0);

    await act(async () => setEnabled(true));
    expect(h.messageRendererMounts).toBe(1);
    expect(h.messageRendererUnmounts).toBe(0);
    expect(h.companionQueryCalls).toBe(2);

    const rendersBeforePresence = h.messageRendererRenders;
    for (let i = 0; i < 5; i += 1) {
      await act(async () => bumpPresence());
    }
    expect(h.messageRendererRenders).toBe(rendersBeforePresence);

    h.companionThreadsValue = [{ rootClientId: 'c1', replyCount: 2, lastReplyAt: '2026-12-01T00:00:00Z' }];
    await act(async () => bumpPresence());
    expect(h.messageRendererRenders).toBe(rendersBeforePresence + 1);
    expect(h.lastCompanionThreads).toBeDefined();

    await act(async () => setEnabled(false));
    expect(h.messageRendererMounts).toBe(1);
    expect(h.messageRendererUnmounts).toBe(0);
    expect(h.lastCompanionThreads).toBeUndefined();
  });

  it('shares a single AppState listener and interval across HomeSessionInfoMeta rows and reuses fresh PR statuses on quick resume', async () => {
    const invokeMock = vi.fn(async () => {
      h.prCalls += 1;
      return [];
    });
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    let intervalCreates = 0;
    let intervalClears = 0;
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      intervalCreates += 1;
      return origSetInterval(...args);
    }) as typeof setInterval;
    globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
      intervalClears += 1;
      return origClearInterval(id);
    }) as typeof clearInterval;

    try {
      const items = Array.from({ length: 20 }, (_, i) => ({
        lastActivityAt: '2026-12-01T00:00:00Z',
        session: { id: `s-pr-${i}`, deviceLinkDeviceId: 'dev-0', updatedAt: '2026-12-01T00:00:00Z' },
      }));
      const now = Date.now();
      for (const row of items) {
        refreshHomeSessionPr(
          homeSessionPrCacheKey('1', 'dev-0', row.session.id, false),
          () => Promise.resolve(null),
          { now: now - 15_000, refreshKey: row.session.updatedAt },
        );
      }
      await Promise.resolve();
      await Promise.resolve();
      h.prCalls = 0;

      const ctxValue = {
        status: 'online',
        connectionEpoch: 1,
        getPresenceAvailability: () => true,
        getConnectionEpoch: () => 1,
        getDevicePresenceEpoch: () => 0,
        getPeerLinkIdentity: () => null,
        invoke: invokeMock,
      };

      await act(async () => {
        root.render(
          createElement(
            MockDeviceLinkCtx.Provider,
            { value: ctxValue },
            createElement(
              HomeRowDisplayContext.Provider,
              { value: { viewMode: 'list', taskInfoFields: ['pr'] } },
              ...items.map((item) => createElement(HomeSessionInfoMeta, { key: item.session.id, item: item as never, textStyle: {} })),
            ),
          ),
        );
      });

      expect(h.appListeners.size).toBe(1);
      expect(intervalCreates).toBe(1);

      h.prCalls = 0;
      await act(async () => {
        h.appState = 'background';
        for (const listener of [...h.appListeners]) listener('background');
        h.appState = 'active';
        for (const listener of [...h.appListeners]) listener('active');
      });
      expect(h.prCalls).toBe(0);

      await act(async () => root.unmount());
      expect(h.appListeners.size).toBe(0);
      expect(intervalClears).toBe(1);

      root = createRoot(container);
      function ForegroundProbe() {
        useHomeSessionPr('dev-0', 's-pr-0', true, '2026-12-01T00:00:00Z', true, false);
        return null;
      }
      await act(async () => {
        root.render(createElement(MockDeviceLinkCtx.Provider, { value: ctxValue }, createElement(ForegroundProbe)));
      });
      h.prCalls = 0;
      await act(async () => {
        h.appState = 'background';
        for (const listener of [...h.appListeners]) listener('background');
        h.appState = 'active';
        for (const listener of [...h.appListeners]) listener('active');
      });
      expect(h.prCalls).toBe(1);
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  });

  it('bounds chatMessageCache and cloudConversationCache with LRU eviction, reloads evicted entries from disk, and keeps forgetChatMessages race-safe', async () => {
    for (let i = 0; i < 40; i += 1) {
      await cacheChatMessages(`room-${i}`, makeChatPage(`room-${i}`));
    }
    let chatRetained = 0;
    for (let i = 0; i < 40; i += 1) {
      if (peekChatMessages(`room-${i}`)) chatRetained += 1;
    }
    expect(chatRetained).toBe(MAX_CHAT_PAGE_MEMORY_ENTRIES);
    expect(peekChatMessages('room-0')).toBeNull();
    expect(peekChatMessages('room-39')).not.toBeNull();

    const reloaded = await readChatMessages('room-0');
    expect(reloaded?.page.snapshot.room.id).toBe('room-0');
    expect(peekChatMessages('room-0')).not.toBeNull();

    for (let i = 0; i < 40; i += 1) {
      await cacheCloudConversation(`actor-${i}`, {
        roomId: `cloud-${i}`,
        before: null,
        messages: [{
          id: `cm-${i}`,
          seq: '1',
          authorId: 'u1',
          author: { kind: 'human', name: 'User' } as never,
          content: [{ type: 'text', text: `hi ${i}` } as never],
        } as never],
      });
    }
    let cloudRetained = 0;
    for (let i = 0; i < 40; i += 1) {
      if (peekCloudConversation(`actor-${i}`)) cloudRetained += 1;
    }
    expect(cloudRetained).toBe(MAX_CLOUD_CONVERSATION_MEMORY_ENTRIES);
    expect(peekCloudConversation('actor-0')).toBeNull();
    const reloadedCloud = await readCloudConversation('actor-0');
    expect(reloadedCloud?.roomId).toBe('cloud-0');

    let release!: () => void;
    h.diskReadGate = { promise: new Promise<void>((resolve) => { release = resolve; }), release: () => {} };
    const pendingRead = readChatMessages('room-1');
    await Promise.resolve();
    await forgetChatMessages('room-1');
    release();
    h.diskReadGate = null;
    expect(await pendingRead).toBeNull();
    expect(peekChatMessages('room-1')).toBeNull();
  });

  it('preserves queued afterPaint chat pages and thread indexes across LRU eviction without falling back to stale disk data', async () => {
    vi.useFakeTimers();
    try {
      const targetPageKey = `u-fluidity:chat-server:${JSON.stringify(['room-hot', null])}`;
      const targetIndexKey = `u-fluidity:chat-server:${JSON.stringify(['room-hot', '__thread_index__'])}`;
      await cacheChatMessages('room-hot', makeChatPage('room-hot', 'OLD_MSG'), false);
      cacheChatThreadIndex('room-hot', makeThreadIndex('room-hot', '10'));
      await flushChatMessageCache();

      const pageWriteGate = enqueueGate(h.diskWriteGatesByKey, targetPageKey);
      const indexWriteGate = enqueueGate(h.diskWriteGatesByKey, targetIndexKey);

      const pendingPageSave = cacheChatMessages('room-hot', makeChatPage('room-hot', 'NEW_LIVE_MSG'), true);
      cacheChatThreadIndex('room-hot', makeThreadIndex('room-hot', '25'));

      for (let i = 0; i < 20; i += 1) {
        await cacheChatMessages(`room-evict-${i}`, makeChatPage(`room-evict-${i}`, `other-${i}`), false);
      }
      for (let i = 0; i < 12; i += 1) {
        cacheChatThreadIndex(`room-idx-${i}`, makeThreadIndex(`room-idx-${i}`, String(i + 1)));
      }

      const peekedPage = peekChatMessages('room-hot');
      expect((peekedPage?.page.messages[0]?.content[0] as { text?: string } | undefined)?.text).toBe('NEW_LIVE_MSG');
      const readPageBeforeFlush = await readChatMessages('room-hot');
      expect((readPageBeforeFlush?.page.messages[0]?.content[0] as { text?: string } | undefined)?.text).toBe('NEW_LIVE_MSG');

      expect(peekChatThreadIndex('room-hot')?.cursor).toBe('25');
      expect((await readChatThreadIndex('room-hot'))?.cursor).toBe('25');

      pageWriteGate.release();
      indexWriteGate.release();
      vi.advanceTimersByTime(500);
      await pendingPageSave;
      await flushChatMessageCache();

      for (let i = 0; i < 20; i += 1) {
        await cacheChatMessages(`room-evict-after-${i}`, makeChatPage(`room-evict-after-${i}`, `after-${i}`), false);
      }
      const readPageAfterFlush = await readChatMessages('room-hot');
      expect((readPageAfterFlush?.page.messages[0]?.content[0] as { text?: string } | undefined)?.text).toBe('NEW_LIVE_MSG');

      for (let i = 0; i < 12; i += 1) {
        cacheChatThreadIndex(`room-idx-after-${i}`, makeThreadIndex(`room-idx-after-${i}`, String(i + 100)));
      }
      await flushChatMessageCache();
      expect((await readChatThreadIndex('room-hot'))?.cursor).toBe('25');
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates activeReads across account switches and bounds chat revisions without resurrecting forgotten rooms', async () => {
    setMobileAuthOwner('u-account-a');
    await cacheChatMessages('room-shared', makeChatPage('room-shared', 'A_DISK'), false);
    for (let i = 0; i < 20; i += 1) {
      await cacheChatMessages(`room-a-pad-${i}`, makeChatPage(`room-a-pad-${i}`), false);
    }

    const keyA = `u-account-a:chat-server:${JSON.stringify(['room-shared', null])}`;
    const gateA = enqueueGate(h.diskReadGatesByKey, keyA);
    const readA = readChatMessages('room-shared');
    await Promise.resolve();

    setMobileAuthOwner('u-account-b');
    await cacheChatMessages('room-shared', makeChatPage('room-shared', 'B_STALE_DISK'), false);
    for (let i = 0; i < 20; i += 1) {
      await cacheChatMessages(`room-b-pad-${i}`, makeChatPage(`room-b-pad-${i}`), false);
    }

    const keyB = `u-account-b:chat-server:${JSON.stringify(['room-shared', null])}`;
    const gateB = enqueueGate(h.diskReadGatesByKey, keyB);
    const readB = readChatMessages('room-shared');
    await Promise.resolve();
    expect(chatCacheTesting.activeReadCount()).toBe(1);

    gateA.release();
    expect(await readA).toBeNull();
    expect(chatCacheTesting.activeReadCount()).toBe(1);

    await forgetChatMessages('room-shared');
    for (let i = 0; i < 160; i += 1) {
      await cacheChatMessages(`room-b-bulk-${i}`, makeChatPage(`room-b-bulk-${i}`), false);
    }
    expect(chatCacheTesting.revisionCount()).toBeLessThanOrEqual(MAX_CHAT_REVISIONS + 1);

    gateB.release();
    expect(await readB).toBeNull();
    expect(peekChatMessages('room-shared')).toBeNull();
    expect(chatCacheTesting.activeReadCount()).toBe(0);
    expect(chatCacheTesting.revisionCount()).toBeLessThanOrEqual(MAX_CHAT_REVISIONS);
  });

  it('prevents stale readCloudConversation from pinning older disk data across LRU eviction, forget, and account switches', async () => {
    const makeCloudPage = (actorId: string, text: string): CachedCloudConversation => ({
      roomId: `cloud-${actorId}`,
      before: null,
      messages: [{
        id: `cm-${actorId}-${text}`,
        seq: '1',
        authorId: 'u1',
        author: { kind: 'human', name: 'User' } as never,
        content: [{ type: 'text', text } as never],
      } as never],
    });
    const textOf = (page: CachedCloudConversation | null) =>
      (page?.messages[0]?.content[0] as { text?: string } | undefined)?.text;

    await cacheCloudConversation('actor-hot', makeCloudPage('actor-hot', 'OLD_CLOUD'));
    for (let i = 0; i < 20; i += 1) {
      await cacheCloudConversation(`actor-pad-${i}`, makeCloudPage(`actor-pad-${i}`, `pad-${i}`));
    }
    expect(peekCloudConversation('actor-hot')).toBeNull();

    const hotKey = 'u-fluidity:cloud-companion:actor-hot';
    const staleReadGate = enqueueGate(h.diskReadGatesByKey, hotKey);
    const staleRead = readCloudConversation('actor-hot');
    await Promise.resolve();

    const hotWriteGate = enqueueGate(h.diskWriteGatesByKey, hotKey);
    const liveWrite = cacheCloudConversation('actor-hot', makeCloudPage('actor-hot', 'NEW_CLOUD'));
    for (let i = 0; i < 20; i += 1) {
      await cacheCloudConversation(`actor-evict-${i}`, makeCloudPage(`actor-evict-${i}`, `evict-${i}`));
    }
    expect(textOf(peekCloudConversation('actor-hot'))).toBe('NEW_CLOUD');

    staleReadGate.release();
    expect(textOf(await staleRead)).toBe('NEW_CLOUD');
    expect(textOf(peekCloudConversation('actor-hot'))).toBe('NEW_CLOUD');

    hotWriteGate.release();
    await liveWrite;
    expect(cloudCacheTesting.pendingWriteCount()).toBe(0);

    for (let i = 0; i < 20; i += 1) {
      await cacheCloudConversation(`actor-after-${i}`, makeCloudPage(`actor-after-${i}`, `after-${i}`));
    }
    expect(textOf(await readCloudConversation('actor-hot'))).toBe('NEW_CLOUD');

    await cacheCloudConversation('actor-done', makeCloudPage('actor-done', 'OLD_DONE'));
    for (let i = 0; i < 20; i += 1) {
      await cacheCloudConversation(`actor-done-pad-${i}`, makeCloudPage(`actor-done-pad-${i}`, `p-${i}`));
    }
    const doneKey = 'u-fluidity:cloud-companion:actor-done';
    const doneReadGate = enqueueGate(h.diskReadGatesByKey, doneKey);
    const staleDoneRead = readCloudConversation('actor-done');
    await Promise.resolve();
    await cacheCloudConversation('actor-done', makeCloudPage('actor-done', 'NEW_DONE'));
    for (let i = 0; i < 20; i += 1) {
      await cacheCloudConversation(`actor-done-evict-${i}`, makeCloudPage(`actor-done-evict-${i}`, `e-${i}`));
    }
    doneReadGate.release();
    expect(await staleDoneRead).toBeNull();
    expect(peekCloudConversation('actor-done')).toBeNull();
    expect(textOf(await readCloudConversation('actor-done'))).toBe('NEW_DONE');

    setMobileAuthOwner('u-cloud-a');
    await cacheCloudConversation('actor-shared', makeCloudPage('actor-shared', 'A_CLOUD'));
    for (let i = 0; i < 20; i += 1) {
      await cacheCloudConversation(`actor-a-pad-${i}`, makeCloudPage(`actor-a-pad-${i}`, `a-${i}`));
    }
    const gateA = enqueueGate(h.diskReadGatesByKey, 'u-cloud-a:cloud-companion:actor-shared');
    const readA = readCloudConversation('actor-shared');
    await Promise.resolve();

    setMobileAuthOwner('u-cloud-b');
    await cacheCloudConversation('actor-shared', makeCloudPage('actor-shared', 'B_STALE_CLOUD'));
    for (let i = 0; i < 20; i += 1) {
      await cacheCloudConversation(`actor-b-pad-${i}`, makeCloudPage(`actor-b-pad-${i}`, `b-${i}`));
    }
    const gateB = enqueueGate(h.diskReadGatesByKey, 'u-cloud-b:cloud-companion:actor-shared');
    const readB = readCloudConversation('actor-shared');
    await Promise.resolve();
    expect(cloudCacheTesting.activeReadCount()).toBe(1);

    gateA.release();
    expect(await readA).toBeNull();
    expect(cloudCacheTesting.activeReadCount()).toBe(1);

    await forgetCloudConversation('actor-shared');
    for (let i = 0; i < 160; i += 1) {
      await cacheCloudConversation(`actor-b-bulk-${i}`, makeCloudPage(`actor-b-bulk-${i}`, `bulk-${i}`));
    }
    expect(cloudCacheTesting.revisionCount()).toBeLessThanOrEqual(MAX_CLOUD_CONVERSATION_REVISIONS + 1);

    gateB.release();
    expect(await readB).toBeNull();
    expect(peekCloudConversation('actor-shared')).toBeNull();
    expect(cloudCacheTesting.activeReadCount()).toBe(0);
    expect(cloudCacheTesting.revisionCount()).toBeLessThanOrEqual(MAX_CLOUD_CONVERSATION_REVISIONS);
  });

  it('releases idle chat and cloud memory caches under memory pressure while retaining active rooms and reloading evicted entries from disk', async () => {
    const makeCloudPage = (actorId: string, text: string): CachedCloudConversation => ({
      roomId: `cloud-${actorId}`,
      before: null,
      messages: [{
        id: `cm-${actorId}`,
        seq: '1',
        authorId: 'u1',
        author: { kind: 'human', name: 'User' } as never,
        content: [{ type: 'text', text } as never],
      } as never],
    });

    await cacheChatMessages('room-active', makeChatPage('room-active', 'ACTIVE_GROUP'), false);
    await cacheChatMessages('room-idle', makeChatPage('room-idle', 'IDLE_GROUP'), false);
    cacheChatThreadIndex('room-active', makeThreadIndex('room-active', '11'));
    cacheChatThreadIndex('room-idle', makeThreadIndex('room-idle', '22'));
    await flushChatMessageCache();

    await cacheCloudConversation('actor-active', makeCloudPage('actor-active', 'ACTIVE_CLOUD'));
    await cacheCloudConversation('actor-idle', makeCloudPage('actor-idle', 'IDLE_CLOUD'));

    const releaseActiveGroup = retainChatMessageCache('room-active');
    const releaseActiveCloud = retainCloudConversationCache('actor-active', 'cloud-actor-active');
    try {
      runMemoryPressureReleasers();

      expect(peekChatMessages('room-active')).not.toBeNull();
      expect(peekChatThreadIndex('room-active')?.cursor).toBe('11');
      expect(peekChatMessages('room-idle')).toBeNull();
      expect(peekChatThreadIndex('room-idle')).toBeNull();

      expect(peekCloudConversation('actor-active')?.roomId).toBe('cloud-actor-active');
      expect(peekCloudConversation('actor-idle')).toBeNull();

      const reloadedGroup = await readChatMessages('room-idle');
      expect(reloadedGroup?.page.snapshot.room.id).toBe('room-idle');
      const reloadedIndex = await readChatThreadIndex('room-idle');
      expect(reloadedIndex?.cursor).toBe('22');
      const reloadedCloud = await readCloudConversation('actor-idle');
      expect(reloadedCloud?.roomId).toBe('cloud-actor-idle');
    } finally {
      releaseActiveGroup();
      releaseActiveCloud();
    }

    expect(releaseIdleChatMessageCaches()).toBeGreaterThanOrEqual(2);
    expect(releaseIdleCloudConversationCaches()).toBeGreaterThanOrEqual(2);
    expect(peekChatMessages('room-active')).toBeNull();
    expect(peekCloudConversation('actor-active')).toBeNull();
  });

  it('protects queued and in-flight chat and cloud disk writes across memory pressure without losing state', async () => {
    vi.useFakeTimers();
    try {
      const makeCloudPage = (actorId: string, text: string): CachedCloudConversation => ({
        roomId: `cloud-${actorId}`,
        before: null,
        messages: [{
          id: `cm-${actorId}-${text}`,
          seq: '1',
          authorId: 'u1',
          author: { kind: 'human', name: 'User' } as never,
          content: [{ type: 'text', text } as never],
        } as never],
      });
      const textOfChat = (page: CachedChatPage | null) =>
        (page?.page.messages[0]?.content[0] as { text?: string } | undefined)?.text;
      const textOfCloud = (page: CachedCloudConversation | null) =>
        (page?.messages[0]?.content[0] as { text?: string } | undefined)?.text;

      await cacheChatMessages('room-queued', makeChatPage('room-queued', 'OLD_QUEUED'), false);
      await cacheChatMessages('room-writing', makeChatPage('room-writing', 'OLD_WRITING'), false);
      await flushChatMessageCache();
      await cacheCloudConversation('actor-writing', makeCloudPage('actor-writing', 'OLD_CLOUD_WRITE'));

      const queuedWrite = cacheChatMessages('room-queued', makeChatPage('room-queued', 'NEW_QUEUED'), true);
      cacheChatThreadIndex('room-queued', makeThreadIndex('room-queued', '99'));

      const chatWriteGate = enqueueGate(
        h.diskWriteGatesByKey,
        `u-fluidity:chat-server:${JSON.stringify(['room-writing', null])}`,
      );
      const inFlightChatWrite = cacheChatMessages('room-writing', makeChatPage('room-writing', 'NEW_WRITING'), false);

      const cloudWriteGate = enqueueGate(h.diskWriteGatesByKey, 'u-fluidity:cloud-companion:actor-writing');
      const inFlightCloudWrite = cacheCloudConversation('actor-writing', makeCloudPage('actor-writing', 'NEW_CLOUD_WRITE'));

      runMemoryPressureReleasers();

      expect(textOfChat(peekChatMessages('room-queued'))).toBe('NEW_QUEUED');
      expect(peekChatThreadIndex('room-queued')?.cursor).toBe('99');
      expect(textOfChat(peekChatMessages('room-writing'))).toBe('NEW_WRITING');
      expect(textOfCloud(peekCloudConversation('actor-writing'))).toBe('NEW_CLOUD_WRITE');

      chatWriteGate.release();
      cloudWriteGate.release();
      vi.advanceTimersByTime(500);
      await Promise.all([queuedWrite, inFlightChatWrite, inFlightCloudWrite]);
      await flushChatMessageCache();

      runMemoryPressureReleasers();
      expect(peekChatMessages('room-queued')).toBeNull();
      expect(peekChatThreadIndex('room-queued')).toBeNull();
      expect(peekChatMessages('room-writing')).toBeNull();
      expect(peekCloudConversation('actor-writing')).toBeNull();

      expect(textOfChat(await readChatMessages('room-queued'))).toBe('NEW_QUEUED');
      expect((await readChatThreadIndex('room-queued'))?.cursor).toBe('99');
      expect(textOfChat(await readChatMessages('room-writing'))).toBe('NEW_WRITING');
      expect(textOfCloud(await readCloudConversation('actor-writing'))).toBe('NEW_CLOUD_WRITE');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not evict unpersisted entries after failed disk writes, handles same-key/account/forget races, restores evictability on subsequent success, and stays LRU-bounded', async () => {
    const cloudKey = 'u-fluidity:cloud-companion:actor-fail';
    const chatPageKey = `u-fluidity:chat-server:${JSON.stringify(['room-fail', null])}`;
    const threadIndexKey = `u-fluidity:chat-server:${JSON.stringify(['room-fail', '__thread_index__'])}`;
    const makeCloudPage = (
      actorId: string,
      texts: string[],
      clearedAtMs: number | null = null,
    ): CachedCloudConversation => ({
      roomId: `cloud-${actorId}`,
      before: null,
      clearedAtMs,
      messages: texts.map((text, index) => ({
        id: `cm-${actorId}-${index + 1}`,
        seq: String(index + 1),
        authorId: 'u1',
        author: { kind: 'human', name: 'User' } as never,
        content: [{ type: 'text', text } as never],
      } as never)),
    });
    const chatText = (page: CachedChatPage | null) =>
      (page?.page.messages[0]?.content[0] as { text?: string } | undefined)?.text;
    const cloudTexts = (page: CachedCloudConversation | null) =>
      page?.messages.map(message => (message.content[0] as { text?: string } | undefined)?.text) ?? [];

    await cacheCloudConversation('actor-fail', makeCloudPage('actor-fail', ['before-clear'], null));
    await cacheChatMessages('room-fail', makeChatPage('room-fail', '1'), false);
    cacheChatThreadIndex('room-fail', makeThreadIndex('room-fail', '1'));
    await flushChatMessageCache();

    h.diskWriteOutcomesByKey.set(cloudKey, [false]);
    h.diskWriteOutcomesByKey.set(chatPageKey, [false]);
    h.diskWriteOutcomesByKey.set(threadIndexKey, [false]);

    await cacheCloudConversation('actor-fail', makeCloudPage('actor-fail', [], 1_780_000_000_000));
    await cacheChatMessages('room-fail', makeChatPage('room-fail', '2'), false);
    cacheChatThreadIndex('room-fail', makeThreadIndex('room-fail', '2'));
    await flushChatMessageCache();

    runMemoryPressureReleasers();

    const cloudAfterFail = await readCloudConversation('actor-fail');
    const chatAfterFail = await readChatMessages('room-fail');
    const indexAfterFail = await readChatThreadIndex('room-fail');
    expect([
      cloudAfterFail?.clearedAtMs ?? null,
      cloudTexts(cloudAfterFail),
      chatText(chatAfterFail),
      indexAfterFail?.cursor,
    ]).toEqual([1_780_000_000_000, [], '2', '2']);

    await cacheCloudConversation('actor-fail', makeCloudPage('actor-fail', [], 1_780_000_000_000));
    await cacheChatMessages('room-fail', makeChatPage('room-fail', '3'), false);
    cacheChatThreadIndex('room-fail', makeThreadIndex('room-fail', '3'));
    await flushChatMessageCache();

    runMemoryPressureReleasers();

    expect(peekCloudConversation('actor-fail')).toBeNull();
    expect(peekChatMessages('room-fail')).toBeNull();
    expect(peekChatThreadIndex('room-fail')).toBeNull();
    expect((await readCloudConversation('actor-fail'))?.clearedAtMs).toBe(1_780_000_000_000);
    expect(chatText(await readChatMessages('room-fail'))).toBe('3');
    expect((await readChatThreadIndex('room-fail'))?.cursor).toBe('3');

    const raceCloudKey = 'u-fluidity:cloud-companion:actor-race';
    const slowWrite1Gate = enqueueGate(h.diskWriteGatesByKey, raceCloudKey);
    const slowWrite1 = cacheCloudConversation('actor-race', makeCloudPage('actor-race', ['v1'], null));
    const fastWrite2 = cacheCloudConversation('actor-race', makeCloudPage('actor-race', ['v2'], null));
    await fastWrite2;
    slowWrite1Gate.release();
    await slowWrite1;

    runMemoryPressureReleasers();
    expect(cloudTexts(peekCloudConversation('actor-race'))).toEqual(['v2']);

    const raceChatKey = `u-fluidity:chat-server:${JSON.stringify(['room-race', null])}`;
    const slowChatGate = enqueueGate(h.diskWriteGatesByKey, raceChatKey);
    const slowChat1 = cacheChatMessages('room-race', makeChatPage('room-race', 'chat-v1'), false);
    const fastChat2 = cacheChatMessages('room-race', makeChatPage('room-race', 'chat-v2'), false);
    await fastChat2;
    slowChatGate.release();
    await slowChat1;
    await flushChatMessageCache();

    runMemoryPressureReleasers();
    expect(chatText(peekChatMessages('room-race'))).toBe('chat-v2');

    const forgetRaceKey = 'u-fluidity:cloud-companion:actor-forget-race';
    const forgetWriteGate = enqueueGate(h.diskWriteGatesByKey, forgetRaceKey);
    const pendingBeforeForget = cacheCloudConversation('actor-forget-race', makeCloudPage('actor-forget-race', ['gone'], null));
    await forgetCloudConversation('actor-forget-race');
    forgetWriteGate.release();
    await pendingBeforeForget;
    expect(peekCloudConversation('actor-forget-race')).toBeNull();

    const forgetChatRaceKey = `u-fluidity:chat-server:${JSON.stringify(['room-forget-race', null])}`;
    const forgetChatGate = enqueueGate(h.diskWriteGatesByKey, forgetChatRaceKey);
    const pendingChatBeforeForget = cacheChatMessages('room-forget-race', makeChatPage('room-forget-race', 'gone'), false);
    await forgetChatMessages('room-forget-race');
    forgetChatGate.release();
    await pendingChatBeforeForget;
    await flushChatMessageCache();
    expect(peekChatMessages('room-forget-race')).toBeNull();

    setMobileAuthOwner('u-switch-a');
    const switchKeyA = 'u-switch-a:cloud-companion:actor-switch';
    const switchWriteGate = enqueueGate(h.diskWriteGatesByKey, switchKeyA);
    const writeFromA = cacheCloudConversation('actor-switch', makeCloudPage('actor-switch', ['acct-a'], null));
    const switchChatKeyA = `u-switch-a:chat-server:${JSON.stringify(['room-switch', null])}`;
    const switchChatGate = enqueueGate(h.diskWriteGatesByKey, switchChatKeyA);
    const chatWriteFromA = cacheChatMessages('room-switch', makeChatPage('room-switch', 'acct-a-chat'), false);
    setMobileAuthOwner('u-switch-b');
    h.diskWriteOutcomesByKey.set('u-switch-b:cloud-companion:actor-switch', [false]);
    h.diskWriteOutcomesByKey.set(`u-switch-b:chat-server:${JSON.stringify(['room-switch', null])}`, [false]);
    await cacheCloudConversation('actor-switch', makeCloudPage('actor-switch', ['acct-b-unsaved'], null));
    await cacheChatMessages('room-switch', makeChatPage('room-switch', 'acct-b-chat-unsaved'), false);
    switchWriteGate.release();
    switchChatGate.release();
    await Promise.all([writeFromA, chatWriteFromA]);
    await flushChatMessageCache();
    runMemoryPressureReleasers();
    expect(cloudTexts(peekCloudConversation('actor-switch'))).toEqual(['acct-b-unsaved']);
    expect(chatText(peekChatMessages('room-switch'))).toBe('acct-b-chat-unsaved');

    vi.useFakeTimers();
    try {
      setMobileAuthOwner('u-queued-b');
      await cacheChatMessages('room-shared-q', makeChatPage('room-shared-q', 'b-disk'), false);
      cacheChatThreadIndex('room-shared-q', makeThreadIndex('room-shared-q', 'b-idx'));
      await flushChatMessageCache();

      setMobileAuthOwner('u-queued-a');
      const staleQueuedWriteA = cacheChatMessages('room-shared-q', makeChatPage('room-shared-q', 'a-delayed'), true);
      cacheChatThreadIndex('room-shared-q', makeThreadIndex('room-shared-q', 'a-idx'));

      setMobileAuthOwner('u-queued-b');
      expect(chatText(await readChatMessages('room-shared-q'))).toBe('b-disk');
      expect((await readChatThreadIndex('room-shared-q'))?.cursor).toBe('b-idx');
      expect(await staleQueuedWriteA).toBe(false);

      runMemoryPressureReleasers();
      expect(peekChatMessages('room-shared-q')).toBeNull();
      expect(peekChatThreadIndex('room-shared-q')).toBeNull();

      setMobileAuthOwner('u-queued-a');
      const staleCoalesceA = cacheChatMessages('room-shared-q', makeChatPage('room-shared-q', 'a-stale-coalesce'), true);
      setMobileAuthOwner('u-queued-b');
      const freshWriteB = cacheChatMessages('room-shared-q', makeChatPage('room-shared-q', 'b-fresh'), false);
      expect(await staleCoalesceA).toBe(false);
      expect(await freshWriteB).toBe(true);
      vi.advanceTimersByTime(500);
      await flushChatMessageCache();
    } finally {
      vi.useRealTimers();
    }
    setMobileAuthOwner('u-switch-b');

    for (let i = 0; i < MAX_CLOUD_CONVERSATION_MEMORY_ENTRIES + 8; i += 1) {
      h.diskWriteOutcomesByKey.set(`u-switch-b:cloud-companion:actor-bound-${i}`, [false]);
      await cacheCloudConversation(`actor-bound-${i}`, makeCloudPage(`actor-bound-${i}`, [`b-${i}`], null));
    }
    let retainedBoundCloud = 0;
    for (let i = 0; i < MAX_CLOUD_CONVERSATION_MEMORY_ENTRIES + 8; i += 1) {
      if (peekCloudConversation(`actor-bound-${i}`)) retainedBoundCloud += 1;
    }
    expect(retainedBoundCloud).toBe(MAX_CLOUD_CONVERSATION_MEMORY_ENTRIES);

    for (let i = 0; i < MAX_CHAT_PAGE_MEMORY_ENTRIES + 8; i += 1) {
      h.diskWriteOutcomesByKey.set(`u-switch-b:chat-server:${JSON.stringify([`room-bound-${i}`, null])}`, [false]);
      await cacheChatMessages(`room-bound-${i}`, makeChatPage(`room-bound-${i}`, `p-${i}`), false);
    }
    await flushChatMessageCache();
    let retainedBoundChat = 0;
    for (let i = 0; i < MAX_CHAT_PAGE_MEMORY_ENTRIES + 8; i += 1) {
      if (peekChatMessages(`room-bound-${i}`)) retainedBoundChat += 1;
    }
    expect(retainedBoundChat).toBe(MAX_CHAT_PAGE_MEMORY_ENTRIES);
  });
});
