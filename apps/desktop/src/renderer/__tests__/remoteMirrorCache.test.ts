import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import type { Message } from '@/lib/ccAgent.types';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  around: vi.fn(async () => []),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
}));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({
    agentKind: 'cc',
    remoteHostId: null,
    sdkSessionId: null,
    fastMode: false,
    contextTokens: 0,
    contextWindow: 0,
    totalCostUsd: 0,
  })),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));

import { makerChatStore, getRemoteHistoryView } from '@/lib/makerChatStore';
import { projectHistoryView, type HistoryViewSnapshot } from '@cindy/maker-shared/message-window';
import { decodeRemoteHistory, encodeRemoteHistory, fitsRemoteHistoryCache } from '../../shared/remoteHistoryCache';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { remoteProjectAliases } from '@/features/device-link/remoteProjectAliases';
import { listMessagesFor } from '@/lib/makerTransport';
import { collectSessionListSnapshot } from '@/features/device-link/refreshRemoteSessions';
import {
  cancelSessionListPersist,
  clearCachedDevice,
  clearCachedMessages,
  clearMirrorCacheAccountState,
  readCachedMessages,
  readCachedSessionList,
  scheduleSessionListPersist,
  sessionListOwnerTokensReady,
  persistListMessage,
} from '@/features/device-link/mirrorCacheClient';
import {
  __testing as dataOwnerGenTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import * as messageService from '@/lib/messageService';

const DEVICE_ID = 'dev-A';
let n = 0;
const sid = (): string => `mirror-cache-${n++}`;

function dbMessage(sessionId: string, id: string, content: string, ts: string): Message {
  return {
    id,
    clientId: `client-${id}`,
    sessionId,
    role: 'assistant',
    content,
    toolUseId: null,
    agentMeta: null,
    createdAt: ts,
  };
}

function dbPlanToolMessage(sessionId: string, id: string, ts: string): Message {
  const toolUseId = `tool-${id}`;
  return {
    id,
    clientId: `client-${id}`,
    sessionId,
    role: 'tool_use',
    content: {
      toolName: 'update_plan',
      toolUseId,
      input: {
        plan: [{ content: 'Cached remote plan', status: 'in_progress' }],
      },
    },
    toolUseId,
    agentMeta: null,
    createdAt: ts,
  } as unknown as Message;
}

let remoteList: Message[] = [];
let remoteListPromise: Promise<Message[]> | null = null;
const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
  if (channel === 'local-db:messages:list') return remoteListPromise ?? remoteList;
  if (channel === 'local-db:sessions:get') {
    return {
      agentKind: 'cc',
      remoteHostId: null,
      sdkSessionId: null,
      fastMode: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
    };
  }
  if (channel === 'maker:input:get-projection' || channel === 'maker:input:clear-session') {
    return emptyProjection(String(args[0]));
  }
  return null;
});

function emptyProjection(sessionId: string) {
  return {
    sessionId,
    pendingQueue: [],
    steeringQueueClientIds: [],
    queuePaused: false,
    queueExpanded: false,
    queueInteractionLocks: [],
    queueEditLocks: [],
    queueAbortPending: false,
    error: null,
    recovery: null,
    errorRetryText: null,
  };
}

let cachedMessages = new Map<string, Record<string, unknown>[]>();
type CachedRead = {
  messages: Record<string, unknown>[];
  invalidation: number;
  ownerToken?: string;
  accountCounter?: number;
};
let cachedInvalidation = 7;
let cachedOwnerToken = 'opaque-owner-token-a';
let cachedAccountCounter = 0;
const getMessages = vi.fn<
  (
    deviceId: string,
    sessionId: string,
  ) => Promise<{
    messages: Record<string, unknown>[];
    invalidation: number;
    ownerToken?: string;
    accountCounter?: number;
  }>
>(async (deviceId: string, sessionId: string) => ({
  messages: cachedMessages.get(`${deviceId}::${sessionId}`) ?? [],
  invalidation: cachedInvalidation,
  ownerToken: cachedOwnerToken,
  accountCounter: cachedAccountCounter,
}));
const putMessages = vi.fn<
  (
    deviceId: string,
    sessionId: string,
    rows: readonly Record<string, unknown>[],
    expectedInvalidation?: number,
    expectedOwnerToken?: string,
    expectedAccountCounter?: number,
    historyView?: string,
    mergeListMessage?: boolean,
  ) => Promise<{ ok: true }>
>(async () => ({ ok: true as const }));

function expectPut(deviceId: string, sessionId: string, rows: unknown[]): void {
  const hit = putMessages.mock.calls.some(
    ([d, s2, r]) =>
      d === deviceId && s2 === sessionId && JSON.stringify(r) === JSON.stringify(rows),
  );
  expect(hit).toBe(true);
}

function expectNoPut(deviceId: string, sessionId: string, rows: unknown[]): void {
  const hit = putMessages.mock.calls.some(
    ([d, s2, r]) =>
      d === deviceId && s2 === sessionId && JSON.stringify(r) === JSON.stringify(rows),
  );
  expect(hit).toBe(false);
}
const getSessionList = vi.fn(async () => ({
  devices: [] as never[],
  ownerToken: cachedOwnerToken,
  accountCounter: cachedAccountCounter,
}));
const putSessionList = vi.fn<
  (
    devices: readonly Record<string, unknown>[],
    expectedOwnerToken?: string,
    expectedAccountCounter?: number,
  ) => Promise<{ ok: true }>
>(async () => ({ ok: true as const }));
const clearCache = vi.fn(async () => ({ ok: true as const }));

function stubApi(): void {
  const onNoop = vi.fn(() => vi.fn());
  vi.stubGlobal('window', {
    dispatchEvent: vi.fn(),
    electronAPI: {
      maker: {
        input: { getProjection: vi.fn(async (s: string) => emptyProjection(s)) },
        getPendingInteractions: vi.fn(async () => []),
        onEvent: onNoop,
        onStatusChanged: onNoop,
        onInputProjection: onNoop,
        onInteractionRequest: onNoop,
        onInteractionDismissed: onNoop,
      },
      localDb: { messages: { onCreated: onNoop } },
      onUsageMessageTurnCost: onNoop,
      deviceLink: {
        invoke,
        onRemotePush: onNoop,
        mirrorCache: {
          getMessages,
          putMessages,
          getSessionList,
          putSessionList,
          clear: clearCache,
        },
      },
    },
  });
}

async function flush(ticks = 12): Promise<void> {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

function registerRemote(sessionId: string): void {
  remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: sessionId }] as never);
}

beforeEach(() => {
  makerChatStore.__teardownGlobalListeners();
  stubApi();
  remoteList = [];
  remoteListPromise = null;
  cachedMessages = new Map();
  invoke.mockClear();
  cachedInvalidation = 7;
  cachedOwnerToken = 'opaque-owner-token-a';
  cachedAccountCounter = 0;
  getMessages.mockClear();
  putMessages.mockClear();
  putSessionList.mockClear();
  clearCache.mockClear();
});

afterEach(() => {
  makerChatStore.__teardownGlobalListeners();
  remoteProjectsStore.clear();
  remoteProjectAliases.clear();
  clearMirrorCacheAccountState();
  dataOwnerGenTesting.reset();
  vi.unstubAllGlobals();
});

describe('冷缓存 hydrate', () => {
  it('merges older disk history under a list-pushed reply before the network returns', async () => {
    const s = sid();
    setDataOwnerGeneration('owner-a', 1);
    registerRemote(s);
    const old = dbMessage(s, 'old', 'earlier history', '2026-10-10T00:00:00.000Z');
    const latest = dbMessage(s, 'new', 'latest reply', '2026-10-10T00:01:00.000Z');
    cachedMessages.set(`${DEVICE_ID}::${s}`, [old as unknown as Record<string, unknown>]);
    let push!: Parameters<typeof window.electronAPI.deviceLink.onRemotePush>[0];
    window.electronAPI.deviceLink.onRemotePush = vi.fn(callback => { push = callback; return () => {}; });
    makerChatStore.initGlobalListeners();
    push({ deviceId: DEVICE_ID, channel: 'local-db:messages:created', payload: { sessionId: s, listMessage: true, message: latest } });
    remoteListPromise = new Promise<Message[]>(() => {});
    makerChatStore.ensureInitialMessages(s);
    await flush(30);
    expect(makerChatStore.getSnapshot(s).messages.map(message => message.content)).toEqual(['earlier history', 'latest reply']);
  });

  it.each([false, true])('keeps an unmarked live body when disk hydration is delayed (cached page=%s)', async (cachedPage) => {
    const s = sid();
    setDataOwnerGeneration('owner-a', 1);
    registerRemote(s);
    const live = dbMessage(s, 'reply', 'live body', '2026-10-11T00:00:01.000Z');
    let release!: () => void;
    if (cachedPage) getMessages.mockResolvedValueOnce({ messages: [], invalidation: cachedInvalidation,
      ownerToken: cachedOwnerToken, accountCounter: cachedAccountCounter,
      historyView: encodeRemoteHistory({ items: projectHistoryView([{ ...live, content: 'old page' }], false),
        details: new Map(), expanded: new Set(), readReceipt: { run: 'old-run', order: 1 },
        ready: true, loading: false, error: null, nextCursor: null, hasMore: false }) } as CachedRead);
    getMessages.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return { messages: [{ ...live, content: 'old disk body', cacheReceipt: { run: 'old-run', order: 99 } }],
        invalidation: cachedInvalidation, ownerToken: cachedOwnerToken, accountCounter: cachedAccountCounter };
    });
    let push!: Parameters<typeof window.electronAPI.deviceLink.onRemotePush>[0];
    window.electronAPI.deviceLink.onRemotePush = vi.fn(callback => { push = callback; return () => {}; });
    makerChatStore.initGlobalListeners();
    remoteListPromise = new Promise<Message[]>(() => {});
    if (cachedPage) remoteProjectsStore.markDeviceDisconnected(DEVICE_ID);
    makerChatStore.ensureInitialMessages(s);
    await flush(30);
    if (cachedPage) expect(makerChatStore.getSnapshot(s).messages.map(message => message.content)).toEqual(['old page']);
    push({ deviceId: DEVICE_ID, channel: 'local-db:messages:created', payload: { sessionId: s, message: live } });
    expect(makerChatStore.getSnapshot(s).messages[0].cacheReceipt).toBeUndefined();
    release();
    await flush(30);
    expect(makerChatStore.getSnapshot(s).messages.map(message => message.content)).toEqual(['live body']);
  });

  it.each([true, false])('shows list text while pending and only its owner persists receipts (owner=%s)', async (ownsRemoteListCache) => {
    const s = sid();
    setDataOwnerGeneration('owner-a', 1);
    registerRemote(s);
    let push!: Parameters<typeof window.electronAPI.deviceLink.onRemotePush>[0];
    window.electronAPI.deviceLink.onRemotePush = vi.fn(callback => { push = callback; return () => {}; });
    makerChatStore.initGlobalListeners({ ownsRemoteListCache });
    const row = dbMessage(s, 'prefetched', '完整长正文'.repeat(2000), '2026-10-10T00:00:00.000Z');
    push({ deviceId: DEVICE_ID, channel: 'local-db:messages:created', payload: { sessionId: s, listMessage: true, message: row } });
    await flush(30);
    expect(makerChatStore.getSnapshot(s).messages.map(message => message.content)).toEqual([row.content]);
    expect(invoke.mock.calls.filter(([, channel]) => channel.startsWith('local-db:messages:'))).toEqual([]);
    if (ownsRemoteListCache) {
      expect(putMessages.mock.calls.find(([device, session]) => device === DEVICE_ID && session === s)?.[2])
        .toEqual([{ ...row, cacheReceipt: { run: expect.any(String), order: expect.any(Number) } }]);
    } else expect(putMessages).not.toHaveBeenCalled();
    remoteListPromise = new Promise<Message[]>(() => {});
    makerChatStore.ensureInitialMessages(s);
    await flush(30);
    expect(makerChatStore.getSnapshot(s).messages.map(message => message.content)).toEqual([row.content]);
  });

  it('merges prefetched list text into the protected disk window', async () => {
    const s = sid();
    const earlier = dbMessage(s, 'old', 'earlier', '2026-10-10T00:00:00.000Z');
    const latest = dbMessage(s, 'new', '完整正文'.repeat(2000), '2026-10-10T00:01:00.000Z');
    cachedMessages.set(`${DEVICE_ID}::${s}`, [earlier as unknown as Record<string, unknown>]);
    persistListMessage(DEVICE_ID, s, latest);
    await vi.waitFor(() => expectPut(DEVICE_ID, s, [latest]));
    expect(putMessages.mock.calls[0].slice(3, 6)).toEqual([7, cachedOwnerToken, 0]);
    expect(putMessages.mock.calls[0].slice(6)).toEqual([undefined, true]);
  });

  it('reclaims never-opened list messages through the existing idle budget', async () => {
    vi.useFakeTimers();
    const s = sid();
    try {
      setDataOwnerGeneration('owner-a', 1);
      registerRemote(s);
      let push!: Parameters<typeof window.electronAPI.deviceLink.onRemotePush>[0];
      window.electronAPI.deviceLink.onRemotePush = vi.fn(callback => { push = callback; return () => {}; });
      makerChatStore.initGlobalListeners();
      makerChatStore.__activeViewTest.setSoftEvictionBudget({ messages: 0, characters: 0 });
      const row = dbMessage(s, 'prefetched', 'full body', '2026-10-10T00:00:00.000Z');
      push({ deviceId: DEVICE_ID, channel: 'local-db:messages:created', payload: { sessionId: s, listMessage: true, message: row } });
      expect(makerChatStore.__activeViewTest.getLastViewedAt(s)).toBeDefined();
      expect(makerChatStore.getSnapshot(s).messages).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(makerChatStore.getSnapshot(s).messages).toHaveLength(0);
    } finally {
      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);
      makerChatStore.purgeSession(s);
      makerChatStore.__teardownGlobalListeners();
      vi.useRealTimers();
    }
  });

  it.each(['prefix', 'collapsed', 'latest', 'gap'] as const)('never clears the mirror when read ahead exceeds its budget (%s)', async (kind) => {
    const s = sid();
    const old = dbMessage(s, 'old', 'x'.repeat(400_000), '2026-10-11T00:00:01.000Z');
    const anchor = dbMessage(s, 'anchor', 'anchor', '2026-10-11T00:00:02.000Z');
    const previous: HistoryViewSnapshot<Message> = {
      items: projectHistoryView([old, anchor], false), details: new Map(), expanded: new Set(),
      ready: true, loading: false, error: null, hasMore: false, nextCursor: null,
    };
    if (kind === 'collapsed') {
      previous.items = [{ type: 'work', key: 'work', summary: {
        key: 'work', firstMessageId: old.id, lastMessageId: old.id, revision: 'r1',
        startedAtMs: Date.parse(old.createdAt), endedAtMs: Date.parse(old.createdAt),
        messageCount: 1, toolCount: 1, isStreaming: false,
      } }, ...projectHistoryView([anchor], false)];
      previous.details = new Map([['work', { messages: [old], revision: 'r1', lastMessageId: old.id,
        complete: true, loading: false, error: null }]]);
    }
    const historyView = encodeRemoteHistory(previous);
    expect(fitsRemoteHistoryCache(historyView)).toBe(true);
    getMessages.mockResolvedValue({ messages: [], invalidation: 0, ownerToken: cachedOwnerToken, accountCounter: 0, historyView } as CachedRead);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [
      { id: s, status: 'active', updatedAt: '2026-10-11T00:00:09.000Z' },
    ] as never);
    const reply = dbMessage(s, 'new', 'y'.repeat(kind === 'latest' ? 600_000 : 180_000), '2026-10-11T00:00:09.000Z');
    invoke.mockImplementationOnce((async () => ({ version: 1,
      items: projectHistoryView(kind === 'gap' ? [reply] : [anchor, reply], false), hasMore: true,
      nextCursor: kind === 'gap' ? reply.id : anchor.id,
    })) as unknown as Parameters<typeof invoke.mockImplementationOnce>[0]);
    if (kind === 'gap') invoke.mockImplementationOnce((async () => ({ version: 1,
      items: projectHistoryView([anchor, dbMessage(s, 'gap', 'z'.repeat(600_000), '2026-10-11T00:00:05.000Z')], false),
      hasMore: true, nextCursor: anchor.id,
    })) as unknown as Parameters<typeof invoke.mockImplementationOnce>[0]);
    try {
      await makerChatStore.prefetchRemoteHistories(DEVICE_ID);
      await flush(30);
      expect(clearCache).not.toHaveBeenCalled();
      if (kind === 'latest') {
        expect(putMessages).not.toHaveBeenCalled();
        invoke.mockImplementationOnce((async () => ({ version: 1,
          items: projectHistoryView([anchor, { ...reply, content: 'small reply' }], false), hasMore: true, nextCursor: anchor.id,
        })) as unknown as Parameters<typeof invoke.mockImplementationOnce>[0]);
        await makerChatStore.prefetchRemoteHistories(DEVICE_ID);
        await vi.waitFor(() => expect(putMessages).toHaveBeenCalled());
        expect(invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view')).toHaveLength(2);
      } else {
        await vi.waitFor(() => expect(putMessages).toHaveBeenCalled());
        const text = putMessages.mock.calls.at(-1)![6]!;
        expect(fitsRemoteHistoryCache(text)).toBe(true);
        const saved = decodeRemoteHistory(text)!;
        expect(saved.items.at(-1)?.key).toBe(reply.clientId);
        expect(saved.details.size).toBe(0);
        expect(saved).toMatchObject(kind === 'gap' ? { hasMore: true, nextCursor: reply.id } : kind === 'prefix'
          ? { hasMore: true, nextCursor: anchor.id } : { hasMore: false, nextCursor: null });
        if (kind === 'gap') {
          expect(saved.items.map(item => item.key)).toEqual([reply.clientId]);
          await makerChatStore.prefetchRemoteHistories(DEVICE_ID);
          expect(invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view')).toHaveLength(2);
        }
      }
    } finally {
      getMessages.mockReset();
      getMessages.mockImplementation(async (deviceId: string, sessionId: string) => ({
        messages: cachedMessages.get(`${deviceId}::${sessionId}`) ?? [],
        invalidation: cachedInvalidation, ownerToken: cachedOwnerToken, accountCounter: cachedAccountCounter,
      }));
    }
  });

  it('fills the missed-page gap before writing a refreshed mirror', async () => {
    const s = sid();
    const rows = Array.from({ length: 8 }, (_, i) => ({
      ...dbMessage(s, String(i + 1), String(i + 1), `2026-10-11T00:00:0${i + 1}.000Z`), role: 'user' as const,
    }));
    const historyView = encodeRemoteHistory({ items: projectHistoryView(rows.slice(0, 3), false),
      details: new Map(), expanded: new Set(), ready: true, loading: false, error: null, nextCursor: null, hasMore: false });
    getMessages.mockResolvedValueOnce({ messages: [], invalidation: 0, ownerToken: cachedOwnerToken, accountCounter: 0, historyView } as CachedRead);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [
      { id: s, status: 'active', updatedAt: rows[7].createdAt },
    ] as never);
    let finish!: () => void;
    invoke.mockImplementationOnce((async () => ({ version: 1,
      items: projectHistoryView(rows.slice(6), false), hasMore: true, nextCursor: '7',
    })) as unknown as Parameters<typeof invoke.mockImplementationOnce>[0]);
    invoke.mockImplementationOnce((async (_device: string, channel: string, args: unknown[]) => {
      expect(channel).toBe('local-db:messages:view');
      expect(args).toEqual([s, { lazyDetails: true, before: '7' }]);
      await new Promise<void>(resolve => { finish = resolve; });
      return { version: 1, items: projectHistoryView(rows.slice(2, 6), false), hasMore: true, nextCursor: '3' };
    }) as unknown as Parameters<typeof invoke.mockImplementationOnce>[0]);
    const pending = makerChatStore.prefetchRemoteHistories(DEVICE_ID);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'), { interval: 1 });
    expect(putMessages).not.toHaveBeenCalled();
    finish();
    await pending;
    await vi.waitFor(() => expect(putMessages).toHaveBeenCalled());
    const saved = decodeRemoteHistory(putMessages.mock.calls.at(-1)![6]!)!;
    expect(saved.items.map(item => item.key)).toEqual(rows.map(row => row.clientId));
    expect(saved.hasMore).toBe(false);
  });

  it('reads changed tasks ahead into the mirror after a refresh that may follow missed pushes', async () => {
    const s = sid();
    const old = dbMessage(s, 'old', 'cached reply', '2026-10-11T00:00:01.000Z');
    const reply = dbMessage(s, 'new', 'reply written while away', '2026-10-11T00:00:09.000Z');
    const historyView = encodeRemoteHistory({ items: projectHistoryView([{ ...old, clientId: old.clientId }], false),
      details: new Map(), expanded: new Set(), ready: true, loading: false, error: null, nextCursor: null, hasMore: false });
    getMessages.mockResolvedValue({ messages: [], invalidation: 0, ownerToken: cachedOwnerToken, accountCounter: 0, historyView } as CachedRead);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [
      { id: s, status: 'active', updatedAt: '2026-10-11T00:00:09.000Z' },
    ] as never);
    invoke.mockImplementationOnce((async (_deviceId: string, channel: string) => {
      expect(channel).toBe('local-db:messages:view');
      return { version: 1, items: projectHistoryView([old, reply], false), hasMore: false, nextCursor: null };
    }) as unknown as Parameters<typeof invoke.mockImplementationOnce>[0]);
    try {
      await makerChatStore.prefetchRemoteHistories(DEVICE_ID);
      await vi.waitFor(() => expect(putMessages).toHaveBeenCalled());
      const written = putMessages.mock.calls.at(-1)!;
      expect(written.slice(0, 3)).toEqual([DEVICE_ID, s, []]);
      expect(written[6]).toContain('reply written while away');
      await makerChatStore.prefetchRemoteHistories(DEVICE_ID);
      expect(invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view')).toHaveLength(1);
      clearCachedMessages(DEVICE_ID, s);
      getMessages.mockResolvedValue({ messages: [], invalidation: 0, ownerToken: cachedOwnerToken, accountCounter: 0 } as CachedRead);
      await makerChatStore.prefetchRemoteHistories(DEVICE_ID);
      expect(invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view')).toHaveLength(2);
    } finally {
      getMessages.mockReset();
      getMessages.mockImplementation(async (deviceId: string, sessionId: string) => ({
        messages: cachedMessages.get(`${deviceId}::${sessionId}`) ?? [],
        invalidation: cachedInvalidation, ownerToken: cachedOwnerToken, accountCounter: cachedAccountCounter,
      }));
    }
  });

  it('reads only the completed task and coalesces its duplicate completion', async () => {
    const completed = sid();
    const other = sid();
    const running = sid();
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [
      { id: completed, status: 'active', updatedAt: '2026-10-11T00:00:00Z', lastTurnEndedAt: 100 },
      { id: other, status: 'active', updatedAt: '2026-10-11T00:00:00Z', lastTurnEndedAt: 100 },
      { id: running, status: 'active', updatedAt: '2026-10-11T00:00:00Z', lastTurnEndedAt: 100, activeTurnStartedAt: 200 },
    ] as never);
    invoke.mockImplementationOnce((async (_device: string, channel: string, args: unknown[]) => {
      expect(channel).toBe('local-db:messages:view');
      expect(args[0]).toBe(completed);
      return { version: 1, items: projectHistoryView([dbMessage(completed, 'reply', 'finished body', '2026-10-11T00:00:01Z')], false),
        hasMore: false, nextCursor: null };
    }) as unknown as Parameters<typeof invoke.mockImplementationOnce>[0]);
    await makerChatStore.prefetchRemoteHistories(DEVICE_ID, new Set([completed, running]));
    await flush(30);
    expect(putMessages.mock.calls.at(-1)?.[6]).toContain('finished body');
    await makerChatStore.prefetchRemoteHistories(DEVICE_ID, new Set([completed]));
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view')).toHaveLength(1);
  });

  it.each([false, true])('keeps a completion outside the queued reconnect budget (recent first=%s)', async (recentFirst) => {
    const held = sid();
    const done = sid();
    const running = Array.from({ length: 5 }, () => sid());
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [
      { id: held, status: 'active', updatedAt: '2026-10-11T00:00:00Z' },
      { id: done, status: 'active', updatedAt: '2026-10-11T00:00:01Z', lastTurnEndedAt: 100 },
      ...running.map(id => ({ id, status: 'active', updatedAt: '2026-10-11T00:00:09Z', activeTurnStartedAt: 100 })),
    ] as never);
    let release!: () => void;
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation((async (_device: string, channel: string, args: unknown[]) => {
      expect(channel).toBe('local-db:messages:view');
      const id = String(args[0]);
      if (id === held) await new Promise<void>(resolve => { release = resolve; });
      return { version: 1, items: projectHistoryView([dbMessage(id, 'reply', id, '2026-10-11T00:00:10Z')], false), hasMore: false, nextCursor: null };
    }) as unknown as Parameters<typeof invoke.mockImplementation>[0]);
    try {
      const first = makerChatStore.prefetchRemoteHistories(DEVICE_ID, new Set([held]));
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      const reconnect = () => makerChatStore.prefetchRemoteHistories(DEVICE_ID);
      const completion = () => makerChatStore.prefetchRemoteHistories(DEVICE_ID, new Set([done]));
      if (recentFirst) { await reconnect(); await completion(); }
      else { await completion(); await reconnect(); }
      release();
      await first;
      await flush(30);
      expect(invoke.mock.calls.map(([, , args]) => args[0])).toEqual(expect.arrayContaining([done, ...running]));
      expect(putMessages.mock.calls.find(([, id]) => id === done)?.[6]).toContain(done);
    } finally { invoke.mockImplementation(original); }
  });

  it('isolates a scan-budget session failure from healthy siblings and skips it on repeated prefetch passes', async () => {
    const huge = sid();
    const healthy = sid();
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [
      { id: huge, status: 'active', updatedAt: '2026-10-11T00:00:10Z' },
      { id: healthy, status: 'active', updatedAt: '2026-10-11T00:00:09Z' },
    ] as never);
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation((async (_device: string, channel: string, args: unknown[]) => {
      expect(channel).toBe('local-db:messages:view');
      const id = String(args[0]);
      if (id === huge) {
        throw new Error('[UNSUPPORTED_CAPABILITY] History view scan budget exceeded');
      }
      return {
        version: 1,
        items: projectHistoryView([dbMessage(id, 'reply', 'healthy body', '2026-10-11T00:00:09Z')], false),
        hasMore: false,
        nextCursor: null,
      };
    }) as unknown as Parameters<typeof invoke.mockImplementation>[0]);
    try {
      await makerChatStore.prefetchRemoteHistories(DEVICE_ID);
      await flush(30);
      expect(invoke.mock.calls.filter(([, ch]) => ch === 'local-db:messages:view').map(([, , a]) => a[0])).toEqual([huge, healthy]);
      expect(putMessages.mock.calls.find(([, id]) => id === healthy)?.[6]).toContain('healthy body');
      await makerChatStore.prefetchRemoteHistories(DEVICE_ID);
      await makerChatStore.prefetchRemoteHistories(DEVICE_ID);
      expect(invoke.mock.calls.filter(([, ch, a]) => ch === 'local-db:messages:view' && a[0] === huge)).toHaveLength(1);

      remoteProjectsStore.markDeviceDisconnected(DEVICE_ID);
      remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [
        { id: huge, status: 'active', updatedAt: '2026-10-11T00:00:10Z' },
        { id: healthy, status: 'active', updatedAt: '2026-10-11T00:00:09Z' },
      ] as never);
      await makerChatStore.prefetchRemoteHistories(DEVICE_ID);
      expect(invoke.mock.calls.filter(([, ch, a]) => ch === 'local-db:messages:view' && a[0] === huge)).toHaveLength(1);

      clearCachedMessages(DEVICE_ID, huge);
      await makerChatStore.prefetchRemoteHistories(DEVICE_ID);
      expect(invoke.mock.calls.filter(([, ch, a]) => ch === 'local-db:messages:view' && a[0] === huge)).toHaveLength(2);
    } finally {
      invoke.mockImplementation(original);
    }
  });

  it('caches whole-device history view unavailability until capability recovery or disconnect and isolates stale failures after foreground success', async () => {
    const s1 = sid();
    const s2 = sid();
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [
      { id: s1, status: 'active', updatedAt: '2026-10-11T00:00:10Z' },
      { id: s2, status: 'active', updatedAt: '2026-10-11T00:00:09Z' },
    ] as never);
    const original = invoke.getMockImplementation()!;
    let mode: 'unsupported' | 'ok' | 'stale-race' = 'unsupported';
    const deferredFailure = Promise.withResolvers<never>();
    invoke.mockImplementation((async (_device: string, channel: string, args: unknown[]) => {
      if (channel !== 'local-db:messages:view') return original(_device, channel, args);
      if (mode === 'unsupported') {
        throw new Error("[CHANNEL_NOT_ALLOWED] channel 'local-db:messages:view' not allowed remotely");
      }
      if (mode === 'stale-race' && args[0] === s1 && !(args[1] as { workLines?: boolean })?.workLines) {
        return deferredFailure.promise;
      }
      return {
        version: 1,
        items: projectHistoryView([dbMessage(String(args[0]), 'ok', 'recovered body', '2026-10-11T00:00:10Z')], false),
        hasMore: false,
        nextCursor: null,
      };
    }) as unknown as Parameters<typeof invoke.mockImplementation>[0]);
    try {
      await makerChatStore.prefetchRemoteHistories(DEVICE_ID);
      await makerChatStore.prefetchRemoteHistories(DEVICE_ID);
      expect(invoke.mock.calls.filter(([, ch]) => ch === 'local-db:messages:view')).toHaveLength(1);

      mode = 'ok';
      makerChatStore.clearRemoteHistoryPrefetchDeviceCapability(DEVICE_ID);
      await makerChatStore.prefetchRemoteHistories(DEVICE_ID);
      expect(invoke.mock.calls.filter(([, ch]) => ch === 'local-db:messages:view')).toHaveLength(3);

      clearCachedMessages(DEVICE_ID, s1);
      mode = 'stale-race';
      const inFlightPrefetch = makerChatStore.prefetchRemoteHistories(DEVICE_ID, new Set([s1]));
      await flush(10);
      makerChatStore.ensureInitialMessages(s1);
      await flush(30);
      makerChatStore.purgeSession(s1);
      deferredFailure.reject(new Error('[NOT_FOUND] Session does not exist'));
      await inFlightPrefetch;

      mode = 'ok';
      invoke.mockClear();
      await makerChatStore.prefetchRemoteHistories(DEVICE_ID, new Set([s1]));
      expect(invoke.mock.calls.filter(([, ch, a]) => ch === 'local-db:messages:view' && a[0] === s1)).toHaveLength(1);
    } finally {
      invoke.mockImplementation(original);
    }
  });

  it('suppresses consecutive identical transient prefetch abort warnings until code changes or prefetch recovers', async () => {
    const s1 = sid();
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [
      { id: s1, status: 'active', updatedAt: '2026-10-11T00:00:10Z' },
    ] as never);
    const original = invoke.getMockImplementation()!;
    let mode: 'timeout' | 'offline' | 'ok' = 'timeout';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    invoke.mockImplementation((async (_device: string, channel: string, args: unknown[]) => {
      if (channel !== 'local-db:messages:view') return original(_device, channel, args);
      if (mode === 'timeout') throw new Error('[INVOKE_TIMEOUT] timed out');
      if (mode === 'offline') throw new Error('[PEER_OFFLINE] offline');
      return {
        version: 1,
        items: projectHistoryView([dbMessage(String(args[0]), 'ok', 'recovered', '2026-10-11T00:00:10Z')], false),
        hasMore: false,
        nextCursor: null,
      };
    }) as unknown as Parameters<typeof invoke.mockImplementation>[0]);
    const abortedWarnings = () => warnSpy.mock.calls.filter((call) => call.includes('remote history prefetch aborted'));
    try {
      await makerChatStore.prefetchRemoteHistories(DEVICE_ID);
      await makerChatStore.prefetchRemoteHistories(DEVICE_ID);
      await makerChatStore.prefetchRemoteHistories(DEVICE_ID);
      expect(abortedWarnings()).toHaveLength(1);

      mode = 'offline';
      await makerChatStore.prefetchRemoteHistories(DEVICE_ID);
      await makerChatStore.prefetchRemoteHistories(DEVICE_ID);
      expect(abortedWarnings()).toHaveLength(2);

      mode = 'ok';
      await makerChatStore.prefetchRemoteHistories(DEVICE_ID);
      clearCachedMessages(DEVICE_ID, s1);
      mode = 'timeout';
      await makerChatStore.prefetchRemoteHistories(DEVICE_ID, new Set([s1]));
      expect(abortedWarnings()).toHaveLength(3);
    } finally {
      warnSpy.mockRestore();
      invoke.mockImplementation(original);
    }
  });

  it('restores the structured view through the actual offline session entry', async () => {
    const s = sid();
    const rows = [{ id: 'cached', clientId: 'cached', role: 'user', content: 'offline history', createdAt: '2026-09-17T00:00:00Z' }];
    const historyView = encodeRemoteHistory({ items: projectHistoryView(rows, false), details: new Map(), expanded: new Set(),
      ready: true, loading: false, error: null, nextCursor: 'older', hasMore: true });
    getMessages.mockResolvedValueOnce({ messages: [], invalidation: 0, ownerToken: cachedOwnerToken, accountCounter: 0, historyView } as CachedRead);
    registerRemote(s);
    remoteProjectsStore.markDeviceDisconnected(DEVICE_ID);
    makerChatStore.ensureInitialMessages(s);
    await flush(30);
    expect(getRemoteHistoryView(s)?.getSnapshot().items).toEqual(projectHistoryView(rows, false));
    expect(makerChatStore.getSnapshot(s).messages.map((row) => row.content)).toEqual(['offline history']);
    expect(invoke).not.toHaveBeenCalled();
    makerChatStore.purgeSession(s);
  });

  it.each([[false, true], [true, true], [false, false], [true, false]])('restores disk receipts only in a comparable run (raw delayed=%s, same run=%s)', async (delayed, sameRun) => {
    const s = sid();
    const old = dbMessage(s, 'reply', 'old body', '2026-10-11T00:00:01.000Z');
    const latest = { ...old, content: 'latest body', cacheReceipt: { run: sameRun ? 'cached' : 'other-old-run', order: 2 } };
    const historyView = encodeRemoteHistory({ items: projectHistoryView([old], false), details: new Map(), expanded: new Set(),
      readReceipt: { run: 'cached', order: 1 }, ready: true, loading: false, error: null, nextCursor: null, hasMore: false });
    let reads = 0;
    getMessages.mockImplementation(async () => {
      if (++reads === 2 && delayed) await flush(30);
      return { messages: [latest], historyView, invalidation: cachedInvalidation,
        ownerToken: cachedOwnerToken, accountCounter: cachedAccountCounter };
    });
    registerRemote(s);
    remoteProjectsStore.markDeviceDisconnected(DEVICE_ID);
    makerChatStore.ensureInitialMessages(s);
    await flush(60);
    expect(makerChatStore.getSnapshot(s).messages.map(row => row.content)).toEqual([sameRun ? 'latest body' : 'old body']);
    getRemoteHistoryView(s)?.setActive(true);
    expect(makerChatStore.getSnapshot(s).messages.map(row => row.content)).toEqual([sameRun ? 'latest body' : 'old body']);
    expect(invoke).not.toHaveBeenCalled();
    makerChatStore.purgeSession(s);
    getMessages.mockImplementation(async (deviceId, sessionId) => ({
      messages: cachedMessages.get(`${deviceId}::${sessionId}`) ?? [], invalidation: cachedInvalidation,
      ownerToken: cachedOwnerToken, accountCounter: cachedAccountCounter,
    }));
  });

  it('首拉未回来时用缓存种入,行带 cacheHydrated 且不置 historyLoaded', async () => {
    const s = sid();
    cachedMessages.set(`${DEVICE_ID}::${s}`, [
      dbMessage(s, 'a', 'cached A', '2026-01-01T00:00:00.000Z') as unknown as Record<
        string,
        unknown
      >,
    ]);
    registerRemote(s);
    remoteListPromise = new Promise<Message[]>(() => {});

    makerChatStore.ensureInitialMessages(s);
    await flush();

    const snapshot = makerChatStore.getSnapshot(s);
    expect(snapshot.messages.map((m) => m.clientId)).toEqual(['client-a']);
    expect(snapshot.messages[0].cacheHydrated).toBe(true);
    expect(snapshot.historyLoaded).toBe(false);
    expect(snapshot.hasMoreMessages).toBe(false);
  });

  it('缓存页只有计划工具行时仍种入,供 PinnedPlanPanel 派生计划', async () => {
    const s = sid();
    cachedMessages.set(`${DEVICE_ID}::${s}`, [
      dbPlanToolMessage(s, 'plan', '2026-01-01T00:00:00.000Z') as unknown as Record<
        string,
        unknown
      >,
    ]);
    registerRemote(s);
    remoteListPromise = new Promise<Message[]>(() => {});

    makerChatStore.ensureInitialMessages(s);
    await flush();

    const snapshot = makerChatStore.getSnapshot(s);
    expect(snapshot.messages.map((m) => m.clientId)).toEqual(['client-plan']);
    expect(snapshot.messages[0].cacheHydrated).toBe(true);
    expect(snapshot.historyLoaded).toBe(false);
  });

  it('fresh 落地后整批剔除缓存行:权威页里没有的缓存消息不残留', async () => {
    const s = sid();
    cachedMessages.set(`${DEVICE_ID}::${s}`, [
      dbMessage(s, 'gone', 'deleted upstream', '2026-01-01T00:00:00.000Z') as unknown as Record<
        string,
        unknown
      >,
      dbMessage(s, 'kept', 'still there', '2026-01-02T00:00:00.000Z') as unknown as Record<
        string,
        unknown
      >,
    ]);
    registerRemote(s);
    remoteList = [dbMessage(s, 'kept', 'still there', '2026-01-02T00:00:00.000Z')];

    makerChatStore.ensureInitialMessages(s);
    await flush(30);

    const snapshot = makerChatStore.getSnapshot(s);
    expect(snapshot.messages.map((m) => m.clientId)).toEqual(['client-kept']);
    expect(snapshot.messages.every((m) => m.cacheHydrated !== true)).toBe(true);
    expect(snapshot.historyLoaded).toBe(true);
  });

  it('权威页为空(被控端 /clear)→ 缓存行清空,不留旧正文', async () => {
    const s = sid();
    cachedMessages.set(`${DEVICE_ID}::${s}`, [
      dbMessage(s, 'stale', 'cleared upstream', '2026-01-01T00:00:00.000Z') as unknown as Record<
        string,
        unknown
      >,
    ]);
    registerRemote(s);
    remoteList = [];

    makerChatStore.ensureInitialMessages(s);
    await flush(30);

    const snapshot = makerChatStore.getSnapshot(s);
    expect(snapshot.messages).toHaveLength(0);
    expect(snapshot.historyLoaded).toBe(true);
    expectPut(DEVICE_ID, s, []);
  });

  it('读缓存期间设备已离场 → 不种入(不把另一台机器的历史画上去)', async () => {
    const s = sid();
    cachedMessages.set(`${DEVICE_ID}::${s}`, [
      dbMessage(s, 'a', 'cached A', '2026-01-01T00:00:00.000Z') as unknown as Record<
        string,
        unknown
      >,
    ]);
    registerRemote(s);
    remoteListPromise = new Promise<Message[]>(() => {});
    let resolveRead: (value: CachedRead) => void = () => {};
    getMessages.mockImplementationOnce(
      () =>
        new Promise<CachedRead>((resolve) => {
          resolveRead = resolve;
        }),
    );

    makerChatStore.ensureInitialMessages(s);
    await flush();
    remoteProjectsStore.removeDevice(DEVICE_ID);
    resolveRead({
      messages: cachedMessages.get(`${DEVICE_ID}::${s}`) ?? [],
      invalidation: cachedInvalidation,
    });
    await flush(20);

    expect(makerChatStore.getSnapshot(s).messages).toHaveLength(0);
  });

  it('本机会话不读缓存(本机历史就在本机 DB)', async () => {
    const s = sid();
    makerChatStore.ensureInitialMessages(s);
    await flush();
    expect(getMessages).not.toHaveBeenCalled();
  });

  it('rewind 重载后首拉失败 → 重挂会话仍不借那份过期缓存', async () => {
    const s = sid();
    cachedMessages.set(`${DEVICE_ID}::${s}`, [
      dbMessage(
        s,
        'pre-rewind',
        '被 rewind 截掉的消息',
        '2026-01-01T00:00:00.000Z',
      ) as unknown as Record<string, unknown>,
    ]);
    registerRemote(s);
    remoteList = [dbMessage(s, 'kept', 'kept', '2026-01-02T00:00:00.000Z')];
    makerChatStore.ensureInitialMessages(s);
    await flush(30);

    remoteListPromise = Promise.reject(new Error('DEVICE_OFFLINE'));
    makerChatStore.reloadMessages(s);
    await flush(30);
    expect(makerChatStore.getSnapshot(s).messages).toHaveLength(0);

    makerChatStore.ensureInitialMessages(s);
    await flush(30);
    expect(makerChatStore.getSnapshot(s).messages).toHaveLength(0);
  });

  it('在途的缓存读遇上 rewind → 不把 rewind 之前的行插进刚清空的切片', async () => {
    const s = sid();
    cachedMessages.set(`${DEVICE_ID}::${s}`, [
      dbMessage(s, 'pre', '被 rewind 截掉', '2026-01-01T00:00:00.000Z') as unknown as Record<
        string,
        unknown
      >,
    ]);
    registerRemote(s);
    remoteListPromise = new Promise<Message[]>(() => {});
    let resolveRead: (value: CachedRead) => void = () => {};
    getMessages.mockImplementationOnce(
      () =>
        new Promise<CachedRead>((resolve) => {
          resolveRead = resolve;
        }),
    );

    makerChatStore.ensureInitialMessages(s);
    await flush();
    makerChatStore.reloadMessages(s);
    await flush();
    resolveRead({
      messages: cachedMessages.get(`${DEVICE_ID}::${s}`) ?? [],
      invalidation: cachedInvalidation,
    });
    await flush(20);

    expect(makerChatStore.getSnapshot(s).messages).toHaveLength(0);
  });

  it('权威页落地后粘滞抑制解除:再一次重挂可以照常借缓存', async () => {
    const s = sid();
    registerRemote(s);
    remoteList = [dbMessage(s, 'fresh', 'fresh', '2026-01-02T00:00:00.000Z')];
    makerChatStore.reloadMessages(s);
    await flush(30);
    expect(makerChatStore.getSnapshot(s).historyLoaded).toBe(true);

    cachedMessages.set(`${DEVICE_ID}::${s}`, [
      dbMessage(s, 'cold', 'cold', '2026-01-03T00:00:00.000Z') as unknown as Record<
        string,
        unknown
      >,
    ]);
    remoteListPromise = new Promise<Message[]>(() => {});
    makerChatStore.reloadMessages(s, { allowCacheHydrate: true });
    await flush(30);
    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-cold']);
  });

  it('缓存页整页都是 orphan tool_result → 不种入,留给 loading 覆盖层', async () => {
    const s = sid();
    cachedMessages.set(`${DEVICE_ID}::${s}`, [
      {
        id: 'tr1',
        clientId: 'client-tr1',
        sessionId: s,
        role: 'tool_result',
        content: 'orphan result',
        toolUseId: 'tu-missing',
        agentMeta: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    registerRemote(s);
    remoteListPromise = new Promise<Message[]>(() => {});

    makerChatStore.ensureInitialMessages(s);
    await flush();

    expect(makerChatStore.getSnapshot(s).messages).toHaveLength(0);
  });

  it('origin 首次解析(undefined → deviceId)后的重载仍然借缓存', async () => {
    const s = sid();
    makerChatStore.ensureInitialMessages(s);
    await flush(20);
    expect(makerChatStore.getSnapshot(s).historyLoaded).toBe(true);

    cachedMessages.set(`${DEVICE_ID}::${s}`, [
      dbMessage(
        s,
        'cold',
        'cached before restart',
        '2026-01-01T00:00:00.000Z',
      ) as unknown as Record<string, unknown>,
    ]);
    registerRemote(s);
    remoteListPromise = Promise.reject(new Error('DEVICE_OFFLINE'));

    makerChatStore.reconcileOpenSessionOrigins();
    await flush(30);

    const snapshot = makerChatStore.getSnapshot(s);
    expect(snapshot.messages.map((m) => m.clientId)).toEqual(['client-cold']);
    expect(snapshot.messages[0].cacheHydrated).toBe(true);
  });

  it('缓存页里只要有一条可见锚点就照常种入', async () => {
    const s = sid();
    cachedMessages.set(`${DEVICE_ID}::${s}`, [
      {
        id: 'tr1',
        clientId: 'client-tr1',
        sessionId: s,
        role: 'tool_result',
        content: 'orphan result',
        toolUseId: 'tu-missing',
        agentMeta: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      dbMessage(s, 'a1', 'visible answer', '2026-01-02T00:00:00.000Z') as unknown as Record<
        string,
        unknown
      >,
    ]);
    registerRemote(s);
    remoteListPromise = new Promise<Message[]>(() => {});

    makerChatStore.ensureInitialMessages(s);
    await flush();

    expect(makerChatStore.getSnapshot(s).messages.some((m) => m.clientId === 'client-a1')).toBe(
      true,
    );
  });
});

describe('缓存写点纪律', () => {
  it('远程会话最新页 → 写缓存', async () => {
    const s = sid();
    registerRemote(s);
    remoteList = [dbMessage(s, 'm1', 'x', '2026-01-01T00:00:00.000Z')];

    await listMessagesFor(s);
    await flush();

    expect(putMessages).toHaveBeenCalledTimes(1);
    expect(putMessages.mock.calls[0]?.[0]).toBe(DEVICE_ID);
    expect(putMessages.mock.calls[0]?.[1]).toBe(s);
  });

  it('本地还没有令牌时,在请求发起时补读一次计数,并把它带给这次写入', async () => {
    const s = sid();
    registerRemote(s);
    cachedInvalidation = 11;
    remoteList = [dbMessage(s, 'm1', 'x', '2026-01-01T00:00:00.000Z')];

    await listMessagesFor(s);
    await flush(20);

    expect(putMessages).toHaveBeenCalledTimes(1);
    expect(putMessages.mock.calls[0]?.[3]).toBe(11);
  });

  it('本地还没有 owner root 时,写入不携带 owner root(由 store fail-closed 决定去留)', async () => {
    const s = sid();
    registerRemote(s);
    cachedOwnerToken = 'opaque-owner-token-b';
    remoteList = [dbMessage(s, 'm1', 'x', '2026-01-01T00:00:00.000Z')];

    await listMessagesFor(s);
    await flush(20);

    expect(putMessages).toHaveBeenCalledTimes(1);
    expect(putMessages.mock.calls[0]?.[4]).toBeUndefined();
  });

  it('账号切换后复用同一 sessionId:旧账号残留 owner root 被清,新账号可重建缓存', async () => {
    const s = sid();
    registerRemote(s);

    cachedOwnerToken = 'opaque-owner-token-a';
    await readCachedMessages(DEVICE_ID, s);
    expect(putMessages).not.toHaveBeenCalled();

    cachedOwnerToken = 'opaque-owner-token-b';
    clearMirrorCacheAccountState();

    await readCachedMessages(DEVICE_ID, s);
    remoteList = [dbMessage(s, 'm1', 'x', '2026-01-01T00:00:00.000Z')];
    await listMessagesFor(s);
    await flush(20);

    expect(putMessages).toHaveBeenCalledTimes(1);
    expect(putMessages.mock.calls[0]?.[4]).toBe('opaque-owner-token-b');
  });

  it('在途缓存读在账号切换后才完成 → 不把旧账号 owner root 写回 knownOwnerToken', async () => {
    const s = sid();
    registerRemote(s);

    setDataOwnerGeneration('owner-a', 1);
    let resolveRead!: (v: CachedRead) => void;
    getMessages.mockImplementationOnce(
      () =>
        new Promise<CachedRead>((resolve) => {
          resolveRead = resolve;
        }),
    );
    const readPromise = readCachedMessages(DEVICE_ID, s);
    await flush(2);

    setDataOwnerGeneration('owner-b', 2);
    clearMirrorCacheAccountState();
    resolveRead({
      messages: [{ id: 'a-msg', role: 'user', content: 'secret A message' }] as never,
      invalidation: 0,
      ownerToken: 'opaque-owner-token-a',
      accountCounter: 0,
    });
    const rows = await readPromise;
    expect(rows).toEqual([]);

    cachedOwnerToken = 'opaque-owner-token-b';
    remoteList = [dbMessage(s, 'm1', 'x', '2026-01-01T00:00:00.000Z')];
    await listMessagesFor(s);
    await flush(20);

    expect(putMessages).toHaveBeenCalledTimes(1);
    expect(putMessages.mock.calls[0]?.[4]).toBeUndefined();
  });

  it('accountCounter 不可读(-1)时整份读作废:消息不种入、owner root 不缓存', async () => {
    const s = sid();
    registerRemote(s);
    cachedMessages.set(`${DEVICE_ID}::${s}`, [
      dbMessage(s, 'm1', 'x', '2026-01-01T00:00:00.000Z') as unknown as Record<string, unknown>,
    ]);
    cachedAccountCounter = -1;

    const rows = await readCachedMessages(DEVICE_ID, s);
    expect(rows).toEqual([]);

    remoteList = [dbMessage(s, 'm2', 'x', '2026-01-01T00:00:01.000Z')];
    await listMessagesFor(s);
    await flush(20);

    expect(putMessages).toHaveBeenCalledTimes(1);
    expect(putMessages.mock.calls[0]?.[4]).toBeUndefined();
    expect(putMessages.mock.calls[0]?.[5]).toBeUndefined();
  });

  it('翻页(before / beforeTs)不写缓存:老窗口不是"最近一页"', async () => {
    const s = sid();
    registerRemote(s);
    remoteList = [dbMessage(s, 'old', 'x', '2025-01-01T00:00:00.000Z')];

    await listMessagesFor(s, { limit: 50, before: 'some-id' });
    await listMessagesFor(s, { limit: 50, beforeTs: 1_700_000_000_000 });
    await flush();

    expect(putMessages).not.toHaveBeenCalled();
  });

  it('本机会话不写缓存', async () => {
    const s = sid();
    vi.mocked(messageService.list).mockResolvedValueOnce([
      dbMessage(s, 'local', 'x', '2026-01-01T00:00:00.000Z'),
    ]);

    await listMessagesFor(s);
    await flush();

    expect(putMessages).not.toHaveBeenCalled();
  });

  it('响应回来前设备已离场 → 丢弃这次写入(不把被撤销对端的正文写回)', async () => {
    const s = sid();
    registerRemote(s);
    let resolveList: (rows: Message[]) => void = () => {};
    remoteListPromise = new Promise<Message[]>((resolve) => {
      resolveList = resolve;
    });

    const pending = listMessagesFor(s);
    remoteProjectsStore.removeDevice(DEVICE_ID);
    resolveList([dbMessage(s, 'm1', 'x', '2026-01-01T00:00:00.000Z')]);
    await pending;
    await flush();

    expect(putMessages).not.toHaveBeenCalled();
  });

  it('隧道失败不写缓存(旧缓存留着,离线时正好还能用)', async () => {
    const s = sid();
    registerRemote(s);
    remoteListPromise = Promise.reject(new Error('DEVICE_OFFLINE'));

    await expect(listMessagesFor(s)).rejects.toThrow();
    await flush();

    expect(putMessages).not.toHaveBeenCalled();
  });
});

describe('remoteProjectsStore.hydrateFromCache', () => {
  it('种入的设备一律标 connecting(缓存不是 live 设备,但也不是确认离线)', () => {
    remoteProjectsStore.hydrateFromCache([
      { deviceId: 'dev-cold', deviceName: 'Cold Mac', sessions: [{ id: 's-cold' }] as never },
    ]);
    const sessions = remoteProjectsStore.getDeviceSessions('dev-cold');
    expect(sessions).toHaveLength(1);
    expect(sessions[0].deviceLinkConnectionStatus).toBe('connecting');
    expect(sessions[0].deviceLinkDeviceName).toBe('Cold Mac');
    expect(remoteProjectsStore.getDeviceList()[0]?.connected).toBe(false);
  });

  it('markAllConnecting 只降 connected,不升 disconnected;markAllDisconnected 把 connecting 收口', () => {
    remoteProjectsStore.setDeviceSessions('dev-live', 'Live Mac', [{ id: 's-live' }] as never);
    remoteProjectsStore.hydrateFromCache([
      { deviceId: 'dev-cold', deviceName: 'Cold Mac', sessions: [{ id: 's-cold' }] as never },
    ]);
    remoteProjectsStore.markDeviceDisconnected('dev-cold');
    const statusOf = (deviceId: string) => remoteProjectsStore.getDeviceSessions(deviceId)[0]?.deviceLinkConnectionStatus;
    expect([statusOf('dev-live'), statusOf('dev-cold')]).toEqual(['connected', 'disconnected']);

    remoteProjectsStore.markAllConnecting();
    expect([statusOf('dev-live'), statusOf('dev-cold')]).toEqual(['connecting', 'disconnected']);
    expect(remoteProjectsStore.getDeviceList().every((d) => d.connected === false)).toBe(true);

    remoteProjectsStore.markAllDisconnected();
    expect([statusOf('dev-live'), statusOf('dev-cold')]).toEqual(['disconnected', 'disconnected']);

    remoteProjectsStore.setDeviceSessions('dev-live', 'Live Mac', [{ id: 's-live' }] as never);
    expect(statusOf('dev-live')).toBe('connected');
  });

  it('已有权威分片的设备不被覆盖', () => {
    remoteProjectsStore.setDeviceSessions('dev-live', 'Live Mac', [{ id: 's-live' }] as never);
    remoteProjectsStore.hydrateFromCache([
      { deviceId: 'dev-live', deviceName: 'Stale Name', sessions: [{ id: 's-stale' }] as never },
    ]);
    const sessions = remoteProjectsStore.getDeviceSessions('dev-live');
    expect(sessions.map((s) => s.id)).toEqual(['s-live']);
    expect(sessions[0].deviceLinkConnectionStatus).toBe('connected');
  });

  it('bootstrap 的权威快照整片替换缓存种入的分片', () => {
    remoteProjectsStore.hydrateFromCache([
      { deviceId: 'dev-cold', deviceName: 'Cold', sessions: [{ id: 'gone' }] as never },
    ]);
    remoteProjectsStore.setDeviceSessions('dev-cold', 'Cold', [{ id: 'fresh' }] as never);
    const sessions = remoteProjectsStore.getDeviceSessions('dev-cold');
    expect(sessions.map((s) => s.id)).toEqual(['fresh']);
    expect(sessions[0].deviceLinkConnectionStatus).toBe('connected');
  });

  it('缓存里的 archived 行可先显示，但重连后仍需按需权威校准', () => {
    remoteProjectsStore.hydrateFromCache([
      {
        deviceId: 'dev-cold',
        deviceName: 'Cold',
        sessions: [{ id: 'cached-archived', status: 'archived' }] as never,
      },
    ]);
    expect(remoteProjectsStore.hasLoadedSessionStatus('dev-cold', 'archived')).toBe(false);

    remoteProjectsStore.setDeviceSessions('dev-cold', 'Cold', [{ id: 'fresh-active' }] as never);

    expect(remoteProjectsStore.getDeviceSessions('dev-cold', 'archived')).toEqual([
      expect.objectContaining({
        id: 'cached-archived',
        status: 'archived',
        deviceLinkConnectionStatus: 'connected',
      }),
    ]);
    expect(remoteProjectsStore.hasLoadedSessionStatus('dev-cold', 'active')).toBe(true);
    expect(remoteProjectsStore.hasLoadedSessionStatus('dev-cold', 'archived')).toBe(false);
  });

  it('空会话列表的设备不种入(不画出一台空壳设备)', () => {
    remoteProjectsStore.hydrateFromCache([
      { deviceId: 'dev-empty', deviceName: 'Empty', sessions: [] },
    ]);
    expect(remoteProjectsStore.hasDevice('dev-empty')).toBe(false);
  });
});

describe('在途 hydrate 遇上权威删除', () => {
  it('删消息期间的在途缓存读 → 不把已删的行插回来', async () => {
    const s = sid();
    cachedMessages.set(`${DEVICE_ID}::${s}`, [
      dbMessage(s, 'gone', '已被删掉', '2026-01-01T00:00:00.000Z') as unknown as Record<
        string,
        unknown
      >,
    ]);
    registerRemote(s);
    remoteListPromise = new Promise<Message[]>(() => {});
    let resolveRead: (value: CachedRead) => void = () => {};
    getMessages.mockImplementationOnce(
      () =>
        new Promise<CachedRead>((resolve) => {
          resolveRead = resolve;
        }),
    );

    makerChatStore.ensureInitialMessages(s);
    await flush();
    makerChatStore.removeMessagesByClientIds(s, ['client-gone']);
    resolveRead({
      messages: cachedMessages.get(`${DEVICE_ID}::${s}`) ?? [],
      invalidation: cachedInvalidation,
    });
    await flush(20);

    expect(makerChatStore.getSnapshot(s).messages).toHaveLength(0);
    expectPut(DEVICE_ID, s, []);
  });

  it('edit-last 截断(dropMessagesFromClientId)也清缓存', async () => {
    const s = sid();
    registerRemote(s);
    remoteList = [dbMessage(s, 'm1', 'x', '2026-01-01T00:00:00.000Z')];
    makerChatStore.ensureInitialMessages(s);
    await flush(30);
    putMessages.mockClear();

    makerChatStore.dropMessagesFromClientId(s, 'client-m1');
    await flush(20);

    expectPut(DEVICE_ID, s, []);
  });
});

describe('在途最新页遇上权威作废', () => {
  it('请求在途期间 /clear → 迟到的最新页不写缓存', async () => {
    const s = sid();
    registerRemote(s);
    let resolveList: (rows: Message[]) => void = () => {};
    remoteListPromise = new Promise<Message[]>((resolve) => {
      resolveList = resolve;
    });

    const pending = listMessagesFor(s);
    clearCachedMessages(DEVICE_ID, s);
    putMessages.mockClear();
    resolveList([dbMessage(s, 'stale', '作废前的行', '2026-01-01T00:00:00.000Z')]);
    await pending;
    await flush(20);

    expect(putMessages).not.toHaveBeenCalled();
  });

  it('没有发生作废时,最新页照常写缓存(令牌没变)', async () => {
    const s = sid();
    registerRemote(s);
    remoteList = [dbMessage(s, 'm1', 'x', '2026-01-01T00:00:00.000Z')];
    putMessages.mockClear();

    await listMessagesFor(s);
    await flush(20);

    expect(putMessages).toHaveBeenCalledTimes(1);
  });
});

describe('首拉在途遇上消息代际失效', () => {
  it('messages:deleted 作废首拉后自动重拉当前代,不让 historyLoaded 永久卡 false', async () => {
    const s = sid();
    registerRemote(s);
    let resolveInitial: (rows: Message[]) => void = () => {};
    remoteListPromise = new Promise<Message[]>((resolve) => {
      resolveInitial = resolve;
    });

    makerChatStore.ensureInitialMessages(s);
    await flush();
    expect(
      invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:list'),
    ).toHaveLength(1);

    makerChatStore.removeMessagesByClientIds(s, ['client-deleted']);
    remoteListPromise = Promise.resolve([
      dbMessage(s, 'fresh', '当前代的消息', '2026-01-02T00:00:00.000Z'),
    ]);
    resolveInitial([dbMessage(s, 'stale', '上一代的迟到消息', '2026-01-01T00:00:00.000Z')]);
    await flush(40);

    expect(
      invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:list'),
    ).toHaveLength(2);
    const snapshot = makerChatStore.getSnapshot(s);
    expect(snapshot.historyLoaded).toBe(true);
    expect(snapshot.messages.map((message) => message.clientId)).toEqual(['client-fresh']);
  });
});

describe('作废式重载 → 缓存一起清', () => {
  it('rewind 重载(不允许借缓存)→ 同时清掉盘上那份', async () => {
    const s = sid();
    registerRemote(s);
    remoteList = [dbMessage(s, 'm1', 'x', '2026-01-01T00:00:00.000Z')];
    makerChatStore.ensureInitialMessages(s);
    await flush(30);
    putMessages.mockClear();

    makerChatStore.reloadMessages(s);
    await flush(20);

    expectPut(DEVICE_ID, s, []);
  });

  it('origin 首次解析的重载(允许借缓存)不清盘', async () => {
    const s = sid();
    makerChatStore.ensureInitialMessages(s);
    await flush(20);
    registerRemote(s);
    remoteListPromise = new Promise<Message[]>(() => {});
    putMessages.mockClear();

    makerChatStore.reloadMessages(s, { allowCacheHydrate: true });
    await flush(20);

    expect(putMessages).not.toHaveBeenCalledWith(DEVICE_ID, s, []);
  });

  it('connecting 镜像热分配触发 allowCacheHydrate 重载且远端离线/超时后仍保留离线缓存并在重连后更新为权威页', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    remoteProjectsStore.hydrateFromCache([
      {
        deviceId: DEVICE_ID,
        deviceName: 'Remote Mac',
        sessions: [
          {
            id: s,
            title: 'Mirrored task',
            status: 'active',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ] as never,
      },
    ]);
    cachedMessages.set(`${DEVICE_ID}::${s}`, [
      dbMessage(s, 'offline-m1', 'cached history', '2026-01-01T00:00:00.000Z') as unknown as Record<
        string,
        unknown
      >,
    ]);
    remoteListPromise = Promise.reject(new Error('DEVICE_OFFLINE'));
    putMessages.mockClear();

    makerChatStore.reloadMessages(s, { allowCacheHydrate: true });
    await flush(30);

    expect(putMessages).not.toHaveBeenCalledWith(DEVICE_ID, s, []);
    expect(cachedMessages.get(`${DEVICE_ID}::${s}`)).toHaveLength(1);
    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-offline-m1']);

    remoteProjectsStore.markDeviceDisconnected(DEVICE_ID);
    makerChatStore.ensureInitialMessages(s);
    await flush(30);
    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-offline-m1']);

    registerRemote(s);
    remoteListPromise = null;
    remoteList = [dbMessage(s, 'fresh-m2', 'authoritative history', '2026-01-02T00:00:00.000Z')];
    makerChatStore.reloadMessages(s, { allowCacheHydrate: true });
    await flush(30);
    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-fresh-m2']);
    expect(makerChatStore.getSnapshot(s).historyLoaded).toBe(true);
  });
});

describe('权威侧删消息 → 缓存一起清', () => {
  it('远程会话 /clear → 清掉该会话的缓存文件', async () => {
    const s = sid();
    registerRemote(s);
    remoteList = [dbMessage(s, 'm1', 'x', '2026-01-01T00:00:00.000Z')];
    makerChatStore.ensureInitialMessages(s);
    await flush(30);
    putMessages.mockClear();

    makerChatStore.clearSession(s);
    await flush(40);

    expectPut(DEVICE_ID, s, []);
  });

  it('删消息(菜单删除 / messages:deleted 推送)→ 清掉该会话的缓存文件', async () => {
    const s = sid();
    registerRemote(s);
    remoteList = [dbMessage(s, 'm1', 'x', '2026-01-01T00:00:00.000Z')];
    makerChatStore.ensureInitialMessages(s);
    await flush(30);
    putMessages.mockClear();

    makerChatStore.removeMessagesByClientIds(s, ['client-m1']);
    await flush(20);

    expectPut(DEVICE_ID, s, []);
  });
});

describe('清某设备缓存不牵连别的设备', () => {
  it('清 B 的缓存不会吞掉 A 刚排下的列表回写', async () => {
    vi.useFakeTimers();
    try {
      scheduleSessionListPersist(() => [
        { deviceId: 'dev-A', deviceName: 'Mac A', sessions: [{ id: 's-a' }] as never },
      ]);
      clearCachedDevice('dev-B');

      await vi.advanceTimersByTimeAsync(2_000);

      expect(clearCache).toHaveBeenCalledWith('dev-B');
      expect(putSessionList).toHaveBeenCalledTimes(1);
      const written = putSessionList.mock.calls[0]?.[0] as Array<{ deviceId: string }>;
      expect(written.map((d) => d.deviceId)).toEqual(['dev-A']);
    } finally {
      cancelSessionListPersist();
      vi.useRealTimers();
    }
  });
});

describe('session-list 去抖回写的账号令牌时序', () => {
  it('排程时令牌未知、触发前补读成功 → 使用同账号的最新令牌写入', async () => {
    vi.useFakeTimers();
    try {
      setDataOwnerGeneration('owner-a', 1);
      clearMirrorCacheAccountState();
      scheduleSessionListPersist(() => [
        { deviceId: 'dev-A', deviceName: 'Mac A', sessions: [{ id: 's-a' }] as never },
      ]);

      await readCachedSessionList();
      await vi.advanceTimersByTimeAsync(2_000);

      expect(putSessionList).toHaveBeenCalledTimes(1);
      expect(putSessionList.mock.calls[0]?.[1]).toBe(cachedOwnerToken);
      expect(putSessionList.mock.calls[0]?.[2]).toBe(cachedAccountCounter);
    } finally {
      cancelSessionListPersist();
      vi.useRealTimers();
    }
  });

  it('排程后账号切换 → 不用新账号令牌提交旧账号排下的快照', async () => {
    vi.useFakeTimers();
    try {
      setDataOwnerGeneration('owner-a', 1);
      await readCachedSessionList();
      scheduleSessionListPersist(() => [
        { deviceId: 'dev-A', deviceName: 'Mac A', sessions: [{ id: 'secret-a' }] as never },
      ]);

      setDataOwnerGeneration('owner-b', 2);
      clearMirrorCacheAccountState();
      cachedOwnerToken = 'opaque-owner-token-b';
      await readCachedSessionList();
      await vi.advanceTimersByTimeAsync(2_000);

      expect(putSessionList).not.toHaveBeenCalled();
    } finally {
      cancelSessionListPersist();
      vi.useRealTimers();
    }
  });
});

describe('cancelSessionListPersist 不丢 owner token(relay-stopped 非账号边界)', () => {
  it('relay stopped(普通 cancel)后,列表回写仍携带 owner root / 账号代际', async () => {
    vi.useFakeTimers();
    try {
      await readCachedSessionList();
      cancelSessionListPersist();
      scheduleSessionListPersist(() => [
        { deviceId: 'dev-A', deviceName: 'Mac A', sessions: [{ id: 's-a' }] as never },
      ]);
      await vi.advanceTimersByTimeAsync(2_000);

      expect(putSessionList).toHaveBeenCalledTimes(1);
      expect(putSessionList.mock.calls[0]?.[1]).toBe(cachedOwnerToken);
      expect(putSessionList.mock.calls[0]?.[2]).toBe(cachedAccountCounter);
    } finally {
      cancelSessionListPersist();
      vi.useRealTimers();
    }
  });

  it('连续排程完全相同的 session-list 快照时不重复跨 IPC 序列化写入', async () => {
    vi.useFakeTimers();
    try {
      await readCachedSessionList();
      const snapshot = [
        { deviceId: 'dev-A', deviceName: 'Mac A', sessions: [{ id: 's-a', title: 'Task A' }] as never },
      ];
      scheduleSessionListPersist(() => snapshot);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(putSessionList).toHaveBeenCalledTimes(1);

      scheduleSessionListPersist(() => snapshot);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(putSessionList).toHaveBeenCalledTimes(1);

      scheduleSessionListPersist(() => [
        { deviceId: 'dev-A', deviceName: 'Mac A', sessions: [{ id: 's-a', title: 'Task A updated' }] as never },
      ]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(putSessionList).toHaveBeenCalledTimes(2);
    } finally {
      cancelSessionListPersist();
      vi.useRealTimers();
    }
  });
});

describe('会话作废计数补读的等待纪律', () => {
  it('独立 getMessages IPC 永久挂起时,超时后以 undefined 计数安全降级', async () => {
    vi.useFakeTimers();
    try {
      const s = sid();
      registerRemote(s);
      let resolveRead!: (value: CachedRead) => void;
      getMessages.mockImplementationOnce(
        () =>
          new Promise<CachedRead>((resolve) => {
            resolveRead = resolve;
          }),
      );
      remoteList = [dbMessage(s, 'm1', 'x', '2026-01-01T00:00:00.000Z')];

      await listMessagesFor(s);
      await vi.advanceTimersByTimeAsync(2_999);
      expect(putMessages).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(putMessages).toHaveBeenCalledTimes(1);
      expect(putMessages.mock.calls[0]?.[3]).toBeUndefined();
      expect(putMessages.mock.calls[0]?.[4]).toBeUndefined();
      expect(putMessages.mock.calls[0]?.[5]).toBeUndefined();

      resolveRead({
        messages: [],
        invalidation: 99,
        ownerToken: 'opaque-owner-token-a',
        accountCounter: 0,
      });
      await vi.advanceTimersByTimeAsync(0);
      putMessages.mockClear();
      remoteList = [dbMessage(s, 'm2', 'y', '2026-01-01T00:00:01.000Z')];
      await listMessagesFor(s);
      await vi.advanceTimersByTimeAsync(0);

      expect(getMessages).toHaveBeenCalledTimes(2);
      expect(putMessages).toHaveBeenCalledTimes(1);
      expect(putMessages.mock.calls[0]?.[3]).toBe(cachedInvalidation);
    } finally {
      vi.useRealTimers();
    }
  });

  it('补读完成前切换账号:旧账号计数作废且不写回 knownMainInvalidation', async () => {
    const s = sid();
    registerRemote(s);
    setDataOwnerGeneration('owner-a', 1);
    let resolveRead!: (value: CachedRead) => void;
    getMessages.mockImplementationOnce(
      () =>
        new Promise<CachedRead>((resolve) => {
          resolveRead = resolve;
        }),
    );
    remoteList = [dbMessage(s, 'm1', 'x', '2026-01-01T00:00:00.000Z')];
    await listMessagesFor(s);

    setDataOwnerGeneration('owner-b', 2);
    clearMirrorCacheAccountState();
    resolveRead({
      messages: [],
      invalidation: 99,
      ownerToken: 'opaque-owner-token-a',
      accountCounter: 0,
    });
    await flush(20);

    expect(putMessages).not.toHaveBeenCalled();

    putMessages.mockClear();
    remoteList = [dbMessage(s, 'm2', 'y', '2026-01-01T00:00:01.000Z')];
    await listMessagesFor(s);
    await flush(20);
    expect(getMessages).toHaveBeenCalledTimes(2);
    expect(putMessages.mock.calls[0]?.[3]).toBe(cachedInvalidation);
  });
});

describe('在途受保护读的等待纪律', () => {
  it('IPC 永久挂起时写入不被无限阻塞:超时后降级为 undefined 令牌', async () => {
    vi.useFakeTimers();
    try {
      const s = sid();
      registerRemote(s);
      getMessages.mockImplementationOnce(() => new Promise(() => {}));
      void readCachedMessages(DEVICE_ID, s);
      await vi.advanceTimersByTimeAsync(0);

      remoteList = [dbMessage(s, 'm1', 'x', '2026-01-01T00:00:00.000Z')];
      await listMessagesFor(s);
      await vi.advanceTimersByTimeAsync(500);
      expect(putMessages).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(4_000);
      expect(putMessages).toHaveBeenCalledTimes(1);
      expect(putMessages.mock.calls[0]?.[4]).toBeUndefined();
      expect(putMessages.mock.calls[0]?.[5]).toBeUndefined();

      putMessages.mockClear();
      remoteList = [dbMessage(s, 'm2', 'y', '2026-01-01T00:00:01.000Z')];
      await listMessagesFor(s);
      await vi.advanceTimersByTimeAsync(0);
      expect(putMessages).toHaveBeenCalledTimes(1);
      expect(putMessages.mock.calls[0]?.[4]).toBeUndefined();
      expect(putMessages.mock.calls[0]?.[5]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('账号切换后 B 不等 A 的在途读:立即降级,不白等一场', async () => {
    const s = sid();
    registerRemote(s);
    getMessages.mockImplementationOnce(() => new Promise(() => {}));
    void readCachedMessages(DEVICE_ID, s);
    await flush(2);

    setDataOwnerGeneration('owner-b', 2);
    clearMirrorCacheAccountState();

    remoteList = [dbMessage(s, 'm1', 'x', '2026-01-01T00:00:00.000Z')];
    await listMessagesFor(s);
    await flush(20);

    expect(putMessages).toHaveBeenCalledTimes(1);
    expect(putMessages.mock.calls[0]?.[4]).toBeUndefined();
    expect(putMessages.mock.calls[0]?.[5]).toBeUndefined();
  });
});

describe('列表读在账号切换后整份作废', () => {
  it('does not restore session-list tokens after the reading lifecycle is retired', async () => {
    setDataOwnerGeneration('owner-a', 1);
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof getSessionList>>>();
    getSessionList.mockReturnValueOnce(pending.promise);
    let active = true;
    const read = readCachedSessionList(() => active);
    active = false;
    clearMirrorCacheAccountState();
    pending.resolve({ devices: [], ownerToken: 'fixture-token', accountCounter: 1 });

    await read;
    expect(sessionListOwnerTokensReady()).toBe(false);
    await readCachedSessionList();
    expect(sessionListOwnerTokensReady()).toBe(true);
  });

  it('在途 getSessionList 在切账号后完成:不返回旧账号设备、不缓存旧令牌', async () => {
    let resolveRead!: (v: {
      devices: unknown[];
      ownerToken?: string;
      accountCounter?: number;
    }) => void;
    getSessionList.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve as never;
        }) as never,
    );
    const readPromise = readCachedSessionList();
    await flush(2);

    setDataOwnerGeneration('owner-b', 2);
    clearMirrorCacheAccountState();

    resolveRead({
      devices: [
        { deviceId: 'dev-A', deviceName: "Alice's Mac", sessions: [{ id: 'secret-a-session' }] },
      ],
      ownerToken: 'opaque-owner-token-a',
      accountCounter: 0,
    });

    expect(await readPromise).toEqual([]);

    vi.useFakeTimers();
    try {
      scheduleSessionListPersist(() => [
        { deviceId: 'dev-B', deviceName: 'Mac B', sessions: [{ id: 's-b' }] as never },
      ]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(putSessionList).toHaveBeenCalledTimes(1);
      expect(putSessionList.mock.calls[0]?.[1]).toBeUndefined();
      expect(putSessionList.mock.calls[0]?.[2]).toBeUndefined();
    } finally {
      cancelSessionListPersist();
      vi.useRealTimers();
    }
  });
});

describe('会话删除时清消息缓存', () => {
  it('会话不在分片里(甚至没有分片)时,deleted 推送同样清缓存', () => {
    remoteProjectsStore.applyPatch('dev-unknown', 'sess-ghost', { status: 'deleted' });
    expectPut('dev-unknown', 'sess-ghost', []);

    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: 's-in' }] as never);
    putMessages.mockClear();
    remoteProjectsStore.applyPatch(DEVICE_ID, 's-outside-window', { status: 'deleted' });
    expectPut(DEVICE_ID, 's-outside-window', []);
  });

  it('deleted 清缓存，archived 保留缓存供归档任务离线查看', () => {
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [
      { id: 's-del' },
      { id: 's-arch' },
    ] as never);

    remoteProjectsStore.applyPatch(DEVICE_ID, 's-del', { status: 'deleted' });
    remoteProjectsStore.applyPatch(DEVICE_ID, 's-arch', { status: 'archived' });

    expectPut(DEVICE_ID, 's-del', []);
    expectNoPut(DEVICE_ID, 's-arch', []);
  });
});

describe('分片变更通知(冷缓存回写的触发源)', () => {
  it('applyPatch 的 deleted / archived 会通知订阅者', () => {
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [
      { id: 's-del' },
      { id: 's-arch' },
    ] as never);
    let notified = 0;
    const off = remoteProjectsStore.subscribe(() => {
      notified += 1;
    });
    try {
      remoteProjectsStore.applyPatch(DEVICE_ID, 's-del', { status: 'deleted' });
      expect(notified).toBeGreaterThan(0);
      const afterDelete = notified;
      remoteProjectsStore.applyPatch(DEVICE_ID, 's-arch', { status: 'archived' });
      expect(notified).toBeGreaterThan(afterDelete);
    } finally {
      off();
    }
  });

  it('markDeviceDisconnected / removeDevice 同样通知订阅者', () => {
    remoteProjectsStore.setDeviceSessions('dev-x', 'X', [{ id: 's-x' }] as never);
    let notified = 0;
    const off = remoteProjectsStore.subscribe(() => {
      notified += 1;
    });
    try {
      remoteProjectsStore.markDeviceDisconnected('dev-x');
      const afterDisconnect = notified;
      expect(afterDisconnect).toBeGreaterThan(0);
      remoteProjectsStore.removeDevice('dev-x');
      expect(notified).toBeGreaterThan(afterDisconnect);
    } finally {
      off();
    }
  });
});

describe('列表快照的采集口径', () => {
  it('断连设备仍进快照(否则冷启动就恢复不出离线设备)', () => {
    remoteProjectsStore.setDeviceSessions('dev-online', 'Online Mac', [{ id: 's-on' }] as never);
    remoteProjectsStore.setDeviceSessions('dev-offline', 'Offline Mac', [{ id: 's-off' }] as never);
    remoteProjectsStore.markDeviceDisconnected('dev-offline');

    const snapshot = collectSessionListSnapshot();

    expect(snapshot.map((d) => d.deviceId).sort()).toEqual(['dev-offline', 'dev-online']);
    expect(snapshot.find((d) => d.deviceId === 'dev-offline')?.sessions.map((s) => s.id)).toEqual([
      's-off',
    ]);
  });

  it('缓存种入的(disconnected)分片也在采集范围内', () => {
    remoteProjectsStore.hydrateFromCache([
      { deviceId: 'dev-cold', deviceName: 'Cold', sessions: [{ id: 's-cold' }] as never },
    ]);
    expect(collectSessionListSnapshot().map((d) => d.deviceId)).toEqual(['dev-cold']);
  });

  it('getDeviceIds 仍是「在线可控」语义(anti-entropy 只该轮询在线设备)', () => {
    remoteProjectsStore.setDeviceSessions('dev-online', 'Online', [{ id: 's-on' }] as never);
    remoteProjectsStore.setDeviceSessions('dev-offline', 'Offline', [{ id: 's-off' }] as never);
    remoteProjectsStore.markDeviceDisconnected('dev-offline');

    expect(remoteProjectsStore.getDeviceIds()).toEqual(['dev-online']);
    expect(remoteProjectsStore.getAllDeviceIds().sort()).toEqual(['dev-offline', 'dev-online']);
  });

  it('跨 IPC 前按活跃度预收敛到缓存上限，剔除大字段并仅携带留存会话的项目别名', () => {
    setDataOwnerGeneration('owner-a', 1);
    const active = Array.from({ length: 150 }, (_, i) => ({
      id: `act-${i}`,
      status: 'active',
      title: `Active ${i}`,
      workingDir: i >= 100 ? '/repo/kept-active' : '/repo/old-active',
      projectDir: i >= 100 ? '/repo/kept-active' : '/repo/old-active',
      summary: 'x'.repeat(20_000),
      updatedAt: new Date(Date.UTC(2026, 4, 1, 0, 0, i)).toISOString(),
    }));
    const archived = [
      ...Array.from({ length: 400 }, (_, i) => ({
        id: `arch-old-${i}`,
        status: 'archived',
        title: `Old Archived ${i}`,
        workingDir: '/repo/dropped-archived',
        projectDir: '/repo/dropped-archived',
        updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      })),
      ...Array.from({ length: 50 }, (_, i) => ({
        id: `arch-recent-${i}`,
        status: 'archived',
        title: `Recent Archived ${i}`,
        workingDir: '/repo/kept-archived',
        projectDir: '/repo/kept-archived',
        updatedAt: new Date(Date.UTC(2026, 5, 1, 0, 0, i)).toISOString(),
      })),
    ];
    remoteProjectsStore.setDeviceSessions('dev-busy', 'Busy Mac', active as never, 'active');
    remoteProjectsStore.setDeviceSessions('dev-busy', 'Busy Mac', archived as never, 'archived');
    remoteProjectAliases.hydrate('dev-busy', {
      platform: 'darwin',
      aliases: [
        { projectKey: 'local:/repo/kept-active', alias: 'Kept Active' },
        { projectKey: 'local:/repo/kept-archived', alias: 'Kept Archived' },
        { projectKey: 'local:/repo/old-active', alias: 'Old Active' },
        { projectKey: 'local:/repo/dropped-archived', alias: 'Dropped Archived' },
      ],
    });
    for (let i = 0; i < 9; i += 1) {
      remoteProjectsStore.setDeviceSessions(
        `dev-extra-${i}`,
        `Extra ${i}`,
        [{ id: `e-${i}`, updatedAt: new Date(Date.UTC(2026, 2, 1, 0, 0, i)).toISOString() }] as never,
      );
    }

    const snapshot = collectSessionListSnapshot();

    expect(snapshot).toHaveLength(8);
    expect(snapshot[0].deviceId).toBe('dev-busy');
    expect(snapshot.some((d) => d.deviceId === 'dev-extra-0')).toBe(false);
    expect(snapshot[0].sessions).toHaveLength(100);
    expect(snapshot[0].sessions[0].id).toBe('arch-recent-49');
    expect(snapshot[0].sessions[49].id).toBe('arch-recent-0');
    expect(snapshot[0].sessions[50].id).toBe('act-149');
    expect(snapshot[0].sessions[99].id).toBe('act-100');
    expect(snapshot[0].sessions[50]).not.toHaveProperty('summary');
    expect(snapshot[0].sessions[50]).not.toHaveProperty('deviceLinkConnectionStatus');
    expect(snapshot[0].projectAliases).toEqual({
      platform: 'darwin',
      aliases: [
        { projectKey: 'local:/repo/kept-archived', alias: 'Kept Archived' },
        { projectKey: 'local:/repo/kept-active', alias: 'Kept Active' },
      ],
    });
  });
});

describe('软淘汰与权威对齐后的缓存恢复边界', () => {
  it('离线远端会话经软淘汰清空后再次打开仍能重新从镜像缓存恢复消息', async () => {
    vi.useFakeTimers();
    try {
      const s = sid();
      cachedMessages.set(`${DEVICE_ID}::${s}`, [
        dbMessage(s, 'offline-m1', 'cached offline history', '2026-01-01T00:00:00.000Z') as unknown as Record<string, unknown>,
      ]);
      remoteProjectsStore.hydrateFromCache([
        {
          deviceId: DEVICE_ID,
          deviceName: 'Remote Mac',
          sessions: [{ id: s, title: 'Offline Task', status: 'active', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }] as never,
        },
      ]);
      remoteProjectsStore.markDeviceDisconnected(DEVICE_ID);

      const leaveFirst = makerChatStore.enterView(s);
      makerChatStore.ensureInitialMessages(s);
      await vi.advanceTimersByTimeAsync(0);
      expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-offline-m1']);

      leaveFirst();
      makerChatStore.__activeViewTest.setSoftEvictionBudget({ messages: 0, characters: 0 });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(makerChatStore.getSnapshot(s).messages).toHaveLength(0);

      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);
      const leaveSecond = makerChatStore.enterView(s);
      try {
        makerChatStore.ensureInitialMessages(s);
        await vi.advanceTimersByTimeAsync(0);
        expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-offline-m1']);
      } finally {
        leaveSecond();
      }
    } finally {
      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);
      vi.useRealTimers();
    }
  });

  it('首拉在途期间触发软淘汰会释放旧在途锁且不因旧请求迟到而在后台复活已淘汰会话', async () => {
    vi.useFakeTimers();
    let resolveStale: (rows: Message[]) => void = () => {};
    try {
      const s = sid();
      cachedMessages.set(`${DEVICE_ID}::${s}`, [
        dbMessage(s, 'cached-m1', 'cached history', '2026-01-01T00:00:00.000Z') as unknown as Record<string, unknown>,
      ]);
      registerRemote(s);
      remoteListPromise = new Promise<Message[]>((resolve) => {
        resolveStale = resolve;
      });

      const leaveFirst = makerChatStore.enterView(s);
      makerChatStore.ensureInitialMessages(s);
      await vi.advanceTimersByTimeAsync(0);
      expect(makerChatStore.isInitialHistoryLoading(s)).toBe(true);
      expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-cached-m1']);

      leaveFirst();
      makerChatStore.__activeViewTest.setSoftEvictionBudget({ messages: 0, characters: 0 });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(makerChatStore.getSnapshot(s).messages).toHaveLength(0);
      expect(makerChatStore.isInitialHistoryLoading(s)).toBe(false);

      const listCallsBeforeLateResolve = invoke.mock.calls.filter(
        ([, channel]) => channel === 'local-db:messages:list',
      ).length;
      putMessages.mockClear();
      resolveStale([dbMessage(s, 'stale-m1', 'stale', '2026-01-01T00:00:00.000Z')]);
      resolveStale = () => {};
      await vi.advanceTimersByTimeAsync(0);
      expect(
        invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:list'),
      ).toHaveLength(listCallsBeforeLateResolve);
      expect(makerChatStore.getSnapshot(s).messages).toHaveLength(0);
      expect(putMessages).not.toHaveBeenCalled();

      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);
      remoteListPromise = null;
      remoteList = [dbMessage(s, 'fresh-m2', 'fresh', '2026-01-02T00:00:00.000Z')];
      const leaveSecond = makerChatStore.enterView(s);
      try {
        makerChatStore.ensureInitialMessages(s);
        await vi.advanceTimersByTimeAsync(0);
        expect(makerChatStore.getSnapshot(s).historyLoaded).toBe(true);
        expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-fresh-m2']);
        expectPut(DEVICE_ID, s, remoteList);
      } finally {
        leaveSecond();
      }
    } finally {
      resolveStale([]);
      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);
      vi.useRealTimers();
    }
  });

  it('软淘汰后重开的新首拉先落盘时,早先被淘汰的迟到首拉不会覆盖新镜像快照', async () => {
    vi.useFakeTimers();
    let resolveStale: (rows: Message[]) => void = () => {};
    let resolveFresh: (rows: Message[]) => void = () => {};
    try {
      const s = sid();
      const staleRow = dbMessage(s, 'stale-m1', 'stale response', '2026-01-01T00:00:00.000Z');
      const freshRow = dbMessage(s, 'fresh-m2', 'newer snapshot', '2026-01-02T00:00:00.000Z');
      cachedMessages.set(`${DEVICE_ID}::${s}`, [
        dbMessage(s, 'cached-m0', 'initial cache', '2026-01-01T00:00:00.000Z') as unknown as Record<string, unknown>,
      ]);
      registerRemote(s);
      remoteListPromise = new Promise<Message[]>((resolve) => {
        resolveStale = resolve;
      });

      const leaveFirst = makerChatStore.enterView(s);
      makerChatStore.ensureInitialMessages(s);
      await vi.advanceTimersByTimeAsync(0);
      expect(makerChatStore.isInitialHistoryLoading(s)).toBe(true);

      leaveFirst();
      makerChatStore.__activeViewTest.setSoftEvictionBudget({ messages: 0, characters: 0 });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(makerChatStore.getSnapshot(s).messages).toHaveLength(0);
      expect(makerChatStore.isInitialHistoryLoading(s)).toBe(false);

      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);
      remoteListPromise = new Promise<Message[]>((resolve) => {
        resolveFresh = resolve;
      });
      putMessages.mockClear();
      const leaveSecond = makerChatStore.enterView(s);
      makerChatStore.ensureInitialMessages(s);
      await vi.advanceTimersByTimeAsync(0);

      resolveFresh([freshRow]);
      resolveFresh = () => {};
      await vi.advanceTimersByTimeAsync(0);
      expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-fresh-m2']);
      expectPut(DEVICE_ID, s, [freshRow]);
      cachedMessages.set(`${DEVICE_ID}::${s}`, [freshRow as unknown as Record<string, unknown>]);

      putMessages.mockClear();
      resolveStale([staleRow]);
      resolveStale = () => {};
      await vi.advanceTimersByTimeAsync(0);
      expect(putMessages).not.toHaveBeenCalled();
      expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-fresh-m2']);

      leaveSecond();
      makerChatStore.__activeViewTest.setSoftEvictionBudget({ messages: 0, characters: 0 });
      await vi.advanceTimersByTimeAsync(30_000);
      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);
      remoteProjectsStore.markDeviceDisconnected(DEVICE_ID);
      const leaveOffline = makerChatStore.enterView(s);
      try {
        makerChatStore.ensureInitialMessages(s);
        await vi.advanceTimersByTimeAsync(0);
        expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-fresh-m2']);
      } finally {
        leaveOffline();
      }
    } finally {
      resolveStale([]);
      resolveFresh([]);
      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);
      vi.useRealTimers();
    }
  });

  it('删消息作废缓存后经权威 reconcile 恢复的新镜像可在软淘汰离线重开时恢复,但对齐在途又作废时保持抑制', async () => {
    vi.useFakeTimers();
    let resolveInFlightReconcile: (rows: Message[]) => void = () => {};
    try {
      const s = sid();
      registerRemote(s);
      remoteList = [dbMessage(s, 'm1', 'initial', '2026-01-01T00:00:00.000Z')];
      const leaveInitial = makerChatStore.enterView(s);
      makerChatStore.ensureInitialMessages(s);
      await vi.advanceTimersByTimeAsync(0);
      expect(makerChatStore.getSnapshot(s).historyLoaded).toBe(true);

      makerChatStore.removeMessagesByClientIds(s, ['client-m1']);
      await vi.advanceTimersByTimeAsync(0);

      remoteList = [dbMessage(s, 'm2', 'authoritative after delete', '2026-01-02T00:00:00.000Z')];
      putMessages.mockClear();
      await makerChatStore.reconcileRemoteMessages(s, { force: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-m2']);
      expectPut(DEVICE_ID, s, remoteList);
      cachedMessages.set(`${DEVICE_ID}::${s}`, [
        remoteList[0] as unknown as Record<string, unknown>,
      ]);

      leaveInitial();
      makerChatStore.__activeViewTest.setSoftEvictionBudget({ messages: 0, characters: 0 });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(makerChatStore.getSnapshot(s).messages).toHaveLength(0);

      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);
      remoteProjectsStore.markDeviceDisconnected(DEVICE_ID);
      const leaveOffline = makerChatStore.enterView(s);
      makerChatStore.ensureInitialMessages(s);
      await vi.advanceTimersByTimeAsync(0);
      expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-m2']);
      leaveOffline();

      const s2 = sid();
      registerRemote(s2);
      remoteList = [
        dbMessage(s2, 'a1', 'before race', '2026-01-01T00:00:00.000Z'),
        dbMessage(s2, 'a2', 'kept', '2026-01-01T00:01:00.000Z'),
      ];
      const leaveRace = makerChatStore.enterView(s2);
      makerChatStore.ensureInitialMessages(s2);
      await vi.advanceTimersByTimeAsync(0);

      remoteListPromise = new Promise<Message[]>((resolve) => {
        resolveInFlightReconcile = resolve;
      });
      const reconcileRun = makerChatStore.reconcileRemoteMessages(s2, { force: true });
      await vi.advanceTimersByTimeAsync(0);
      makerChatStore.removeMessagesByClientIds(s2, ['client-a1'], { invalidateHistory: false });
      resolveInFlightReconcile([dbMessage(s2, 'a2', 'kept', '2026-01-01T00:01:00.000Z')]);
      resolveInFlightReconcile = () => {};
      await reconcileRun;
      await vi.advanceTimersByTimeAsync(0);
      leaveRace();

      makerChatStore.__activeViewTest.setSoftEvictionBudget({ messages: 0, characters: 0 });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(makerChatStore.getSnapshot(s2).messages).toHaveLength(0);
      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);

      cachedMessages.set(`${DEVICE_ID}::${s2}`, [
        dbMessage(s2, 'stale-disk', 'must stay suppressed', '2026-01-01T00:00:00.000Z') as unknown as Record<string, unknown>,
      ]);
      remoteProjectsStore.markDeviceDisconnected(DEVICE_ID);
      const leaveSuppressed = makerChatStore.enterView(s2);
      try {
        makerChatStore.ensureInitialMessages(s2);
        await vi.advanceTimersByTimeAsync(0);
        expect(makerChatStore.getSnapshot(s2).messages).toHaveLength(0);
      } finally {
        leaveSuppressed();
      }
    } finally {
      resolveInFlightReconcile([]);
      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);
      vi.useRealTimers();
    }
  });

  it('outline history view 经删消息作废后由权威 reconcile 刷新成功会解除缓存抑制并允许软淘汰离线恢复', async () => {
    vi.useFakeTimers();
    const baseInvoke = invoke.getMockImplementation();
    try {
      const s = sid();
      const row1 = dbMessage(s, 'hv1', 'first view row', '2026-01-01T00:00:00.000Z');
      const row2 = dbMessage(s, 'hv2', 'second view row', '2026-01-02T00:00:00.000Z');
      let currentPageRows = [row1];
      invoke.mockImplementation(async (deviceId, channel, args) => {
        if (channel === 'local-db:messages:view') {
          return {
            version: 1,
            items: projectHistoryView(currentPageRows, false),
            hasMore: false,
            nextCursor: null,
          } as never;
        }
        return baseInvoke ? baseInvoke(deviceId, channel, args) : null;
      });
      registerRemote(s);

      const leaveFirst = makerChatStore.enterView(s);
      makerChatStore.ensureInitialMessages(s);
      await vi.advanceTimersByTimeAsync(0);
      expect(getRemoteHistoryView(s)?.getSnapshot().ready).toBe(true);

      makerChatStore.removeMessagesByClientIds(s, ['client-hv1']);
      await vi.advanceTimersByTimeAsync(0);

      currentPageRows = [row2];
      await makerChatStore.reconcileRemoteMessages(s, { force: true });
      await vi.advanceTimersByTimeAsync(0);

      cachedMessages.set(`${DEVICE_ID}::${s}`, [
        row2 as unknown as Record<string, unknown>,
      ]);
      leaveFirst();
      makerChatStore.__activeViewTest.setSoftEvictionBudget({ messages: 0, characters: 0 });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(makerChatStore.getSnapshot(s).messages).toHaveLength(0);

      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);
      remoteProjectsStore.markDeviceDisconnected(DEVICE_ID);
      const leaveOffline = makerChatStore.enterView(s);
      try {
        makerChatStore.ensureInitialMessages(s);
        await vi.advanceTimersByTimeAsync(0);
        expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-hv2']);
      } finally {
        leaveOffline();
      }

      const s2 = sid();
      const raceRow1 = dbMessage(s2, 'hv-r1', 'before race', '2026-01-01T00:00:00.000Z');
      const raceRow2 = dbMessage(s2, 'hv-r2', 'kept row', '2026-01-01T00:01:00.000Z');
      const pendingViewPage = Promise.withResolvers<unknown>();
      let holdNextViewPage = false;
      invoke.mockImplementation(async (deviceId, channel, args) => {
        if (channel === 'local-db:messages:view') {
          if (holdNextViewPage) {
            holdNextViewPage = false;
            return pendingViewPage.promise as never;
          }
          return {
            version: 1,
            items: projectHistoryView([raceRow1, raceRow2], false),
            hasMore: false,
            nextCursor: null,
          } as never;
        }
        return baseInvoke ? baseInvoke(deviceId, channel, args) : null;
      });
      registerRemote(s2);
      const leaveRace = makerChatStore.enterView(s2);
      makerChatStore.ensureInitialMessages(s2);
      await vi.advanceTimersByTimeAsync(0);

      holdNextViewPage = true;
      const raceReconcile = makerChatStore.reconcileRemoteMessages(s2, { force: true });
      await vi.advanceTimersByTimeAsync(0);
      makerChatStore.removeMessagesByClientIds(s2, ['client-hv-r1'], { invalidateHistory: false });
      pendingViewPage.resolve({
        version: 1,
        items: projectHistoryView([raceRow2], false),
        hasMore: false,
        nextCursor: null,
      });
      await raceReconcile;
      await vi.advanceTimersByTimeAsync(0);
      leaveRace();

      makerChatStore.__activeViewTest.setSoftEvictionBudget({ messages: 0, characters: 0 });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(makerChatStore.getSnapshot(s2).messages).toHaveLength(0);
      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);

      cachedMessages.set(`${DEVICE_ID}::${s2}`, [
        dbMessage(s2, 'hv-stale', 'must stay suppressed', '2026-01-01T00:00:00.000Z') as unknown as Record<string, unknown>,
      ]);
      remoteProjectsStore.markDeviceDisconnected(DEVICE_ID);
      const leaveSuppressed = makerChatStore.enterView(s2);
      try {
        makerChatStore.ensureInitialMessages(s2);
        await vi.advanceTimersByTimeAsync(0);
        expect(makerChatStore.getSnapshot(s2).messages).toHaveLength(0);
      } finally {
        leaveSuppressed();
      }
    } finally {
      if (baseInvoke) invoke.mockImplementation(baseInvoke);
      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);
      vi.useRealTimers();
    }
  });
});
