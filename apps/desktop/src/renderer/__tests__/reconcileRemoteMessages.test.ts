import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import type { Message } from '@/lib/ccAgent.types';
import {
  __testing as dataOwnerTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  around: vi.fn(async () => []),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
}));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({
    agentKind: 'cc', remoteHostId: null, sdkSessionId: null, fastMode: false,
    contextTokens: 0, contextWindow: 0, totalCostUsd: 0,
  })),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));

import { makerChatStore } from '@/lib/makerChatStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import {
  markSessionAutomaticHistoryLoadCompleted,
  restoreSessionAutomaticHistoryLoadAttempts,
} from '@/lib/sessionScrollStore';

const DEVICE_ID = 'dev-A';
const DEVICE_B_ID = 'dev-B';
const TEST_OWNER_STAMP = { dataOwnerId: 'test-owner', ownerGeneration: 0 } as const;
let n = 0;
const sid = () => `reconcile-${n++}`;
type RemotePush = {
  deviceId: string;
  channel: string;
  payload: unknown;
  ownerStamp?: typeof TEST_OWNER_STAMP;
};
let remotePush: ((push: RemotePush) => void) | undefined;

function dbMessage(sessionId: string, id: string, content: string, ts: string, role: Message['role'] = 'assistant'): Message {
  return { id, clientId: `client-${id}`, sessionId, role, content, toolUseId: null, agentMeta: null, createdAt: ts };
}

function thinkingDbMessage(
  sessionId: string,
  id: string,
  text: string,
  createdAt: string,
  durationMs: number,
  finishedAt: string,
): Message {
  return {
    id,
    clientId: id,
    sessionId,
    role: 'thinking',
    content: { kind: 'thinking', text, durationMs, finishedAt, isRedacted: false },
    toolUseId: null,
    agentMeta: null,
    createdAt,
  };
}

let remoteList: Message[] = [];
let remoteListResolver: ((args: unknown[]) => Message[] | Promise<Message[]>) | null = null;
let remoteAround: Message[] = [];
let remoteProjectionResult: Promise<unknown> | null = null;
let remoteExpandedResult: Promise<unknown> | null = null;
const invoke = vi.fn(async (_deviceId: string, channel: string, _args: unknown[]) => {
  if (channel === 'local-db:messages:list') return remoteListResolver?.(_args) ?? remoteList;
  if (channel === 'local-db:messages:around-client-id') return remoteAround;
  if (channel === 'local-db:sessions:get') {
    return { agentKind: 'cc', remoteHostId: null, sdkSessionId: null, fastMode: false, contextTokens: 0, contextWindow: 0, totalCostUsd: 0 };
  }
  if (channel === 'maker:input:get-projection') {
    if (remoteProjectionResult) return remoteProjectionResult;
    return { sessionId: _args[0], pendingQueue: [], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false, queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null, recovery: null, errorRetryText: null };
  }
  if (channel === 'maker:input:set-expanded') {
    if (remoteExpandedResult) return remoteExpandedResult;
    return { sessionId: _args[0], pendingQueue: [], steeringQueueClientIds: [], queuePaused: false, queueExpanded: Boolean(_args[1]), queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, continuationTurnClientId: null, error: null, recovery: null, errorRetryText: null };
  }
  return null;
});

function stubApi(): void {
  remotePush = undefined;
  const onNoop = vi.fn(() => vi.fn());
  vi.stubGlobal('window', {
    dispatchEvent: vi.fn(),
    electronAPI: {
      maker: {
        input: { getProjection: vi.fn(async (s: string) => ({ sessionId: s, pendingQueue: [], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false, queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null, recovery: null, errorRetryText: null })) },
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
        onRemotePush: (cb: (push: RemotePush) => void) => {
          remotePush = (push) => cb({ ...push, ownerStamp: push.ownerStamp ?? TEST_OWNER_STAMP });
          return vi.fn();
        },
      },
    },
  });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

async function flushMany(count: number): Promise<void> {
  for (let i = 0; i < count; i++) await Promise.resolve();
}

const REMOTE_RECONCILE_FLUSH_TICKS = 60;

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function openRemoteWithHistory(s: string, initial: Message[]): Promise<void> {
  remoteList = initial;
  remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s }] as never);
  makerChatStore.ensureInitialMessages(s);
  await flush();
}

beforeEach(() => {
  dataOwnerTesting.reset();
  setDataOwnerGeneration(TEST_OWNER_STAMP.dataOwnerId, TEST_OWNER_STAMP.ownerGeneration);
  makerChatStore.__teardownGlobalListeners();
  stubApi();
  remoteList = [];
  remoteListResolver = null;
  remoteAround = [];
  remoteProjectionResult = null;
  remoteExpandedResult = null;
  invoke.mockClear();
});

afterEach(() => {
  makerChatStore.__teardownGlobalListeners();
  remoteProjectsStore.clear();
  vi.unstubAllGlobals();
  dataOwnerTesting.reset();
});

describe('makerChatStore.reconcileRemoteMessages', () => {
  it('丢弃来源漂移前设备发来的旧 input projection push', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s }] as never);

    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'maker:input:projection',
      payload: {
        sessionId: s,
        pendingQueue: [],
        steeringQueueClientIds: [],
        queuePaused: false,
        queueExpanded: false,
        queueInteractionLocks: [],
        queueEditLocks: [],
        queueAbortPending: false,
        continuationTurnClientId: 'owner-a',
        error: null,
        recovery: null,
        errorRetryText: null,
      },
    });
    expect(makerChatStore.getSnapshot(s).continuationTurnClientId).toBe('owner-a');

    remoteProjectsStore.setDeviceSessions(DEVICE_B_ID, 'Mac B', [{ id: s }] as never);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', []);
    expect(remoteProjectsStore.getSessionDeviceId(s)).toBe(DEVICE_B_ID);

    remotePush?.({
      deviceId: DEVICE_B_ID,
      channel: 'maker:input:projection',
      payload: {
        sessionId: s,
        pendingQueue: [],
        steeringQueueClientIds: [],
        queuePaused: false,
        queueExpanded: false,
        queueInteractionLocks: [],
        queueEditLocks: [],
        queueAbortPending: false,
        continuationTurnClientId: 'owner-b',
        error: null,
        recovery: null,
        errorRetryText: null,
      },
    });
    expect(makerChatStore.getSnapshot(s).continuationTurnClientId).toBe('owner-b');

    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'maker:input:projection',
      payload: {
        sessionId: s,
        pendingQueue: [],
        steeringQueueClientIds: [],
        queuePaused: false,
        queueExpanded: false,
        queueInteractionLocks: [],
        queueEditLocks: [],
        queueAbortPending: false,
        continuationTurnClientId: null,
        error: null,
        recovery: null,
        errorRetryText: null,
      },
    });

    expect(makerChatStore.getSnapshot(s).continuationTurnClientId).toBe('owner-b');
  });

  it('丢弃 origin 漂移前旧设备返回的直接操作 projection', async () => {
    const s = sid();
    const oldOperation = deferred<unknown>();
    remoteExpandedResult = oldOperation.promise;
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s }] as never);
    makerChatStore.initGlobalListeners();

    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'maker:input:projection',
      payload: {
        sessionId: s,
        pendingQueue: [],
        steeringQueueClientIds: [],
        queuePaused: false,
        queueExpanded: false,
        queueInteractionLocks: [],
        queueEditLocks: [],
        queueAbortPending: false,
        continuationTurnClientId: 'owner-a',
        error: null,
        recovery: null,
        errorRetryText: null,
      },
    });

    makerChatStore.setQueueExpanded(s, true);
    await flush();
    expect(invoke).toHaveBeenCalledWith(
      DEVICE_ID,
      'maker:input:set-expanded',
      [s, true],
    );

    remoteProjectsStore.setDeviceSessions(DEVICE_B_ID, 'Mac B', [{ id: s }] as never);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', []);
    remotePush?.({
      deviceId: DEVICE_B_ID,
      channel: 'maker:input:projection',
      payload: {
        sessionId: s,
        pendingQueue: [],
        steeringQueueClientIds: [],
        queuePaused: false,
        queueExpanded: false,
        queueInteractionLocks: [],
        queueEditLocks: [],
        queueAbortPending: false,
        continuationTurnClientId: 'owner-b',
        error: null,
        recovery: null,
        errorRetryText: null,
      },
    });

    oldOperation.resolve({
      sessionId: s,
      pendingQueue: [],
      steeringQueueClientIds: [],
      queuePaused: false,
      queueExpanded: true,
      queueInteractionLocks: [],
      queueEditLocks: [],
      queueAbortPending: false,
      continuationTurnClientId: 'owner-a-stale',
      error: null,
      recovery: null,
      errorRetryText: null,
    });
    await flush();

    const snapshot = makerChatStore.getSnapshot(s);
    expect(snapshot.continuationTurnClientId).toBe('owner-b');
    expect(snapshot.queueExpanded).toBe(false);
  });

  it('终态之后丢弃此前发出的同源直接操作 projection', async () => {
    const s = sid();
    const oldOperation = deferred<unknown>();
    remoteExpandedResult = oldOperation.promise;
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s }] as never);
    makerChatStore.initGlobalListeners();

    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'maker:input:projection',
      payload: {
        sessionId: s,
        pendingQueue: [],
        steeringQueueClientIds: [],
        queuePaused: false,
        queueExpanded: false,
        queueInteractionLocks: [],
        queueEditLocks: [],
        queueAbortPending: false,
        continuationTurnClientId: 'owner-live',
        error: null,
        recovery: null,
        errorRetryText: null,
      },
    });
    makerChatStore.setQueueExpanded(s, true);
    await flush();

    makerChatStore.__applyStreamEventForTest(s, {
      sessionId: s,
      type: 'done',
      data: {},
    } as CCAgentStreamEvent);
    oldOperation.resolve({
      sessionId: s,
      pendingQueue: [],
      steeringQueueClientIds: [],
      queuePaused: false,
      queueExpanded: true,
      queueInteractionLocks: [],
      queueEditLocks: [],
      queueAbortPending: false,
      continuationTurnClientId: 'owner-stale',
      error: null,
      recovery: null,
      errorRetryText: null,
    });
    await flush();

    const snapshot = makerChatStore.getSnapshot(s);
    expect(snapshot.continuationTurnClientId).toBeNull();
    expect(snapshot.queueExpanded).toBe(false);
  });

  it('origin 切换后立即清除旧设备 owner 并退回 unknown', async () => {
    const s = sid();
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s }] as never);
    makerChatStore.initGlobalListeners();
    remoteProjectionResult = new Promise(() => {});

    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'maker:input:projection',
      payload: {
        sessionId: s,
        pendingQueue: [],
        steeringQueueClientIds: [],
        queuePaused: false,
        queueExpanded: false,
        queueInteractionLocks: [],
        queueEditLocks: [],
        queueAbortPending: false,
        continuationTurnClientId: 'owner-a',
        error: null,
        recovery: null,
        errorRetryText: null,
      },
    });
    expect(makerChatStore.getSnapshot(s).continuationTurnClientId).toBe('owner-a');

    remoteProjectsStore.setDeviceSessions(DEVICE_B_ID, 'Mac B', [{ id: s }] as never);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', []);
    await flush();

    const snapshot = makerChatStore.getSnapshot(s);
    expect(snapshot.continuationTurnClientId).toBeNull();
    expect(snapshot.continuationInFlightProjectionCapability).toBe('unknown');
  });

  it('同源权威 projection push 到达后丢弃已在途旧查询', async () => {
    const s = sid();
    const oldProjection = deferred<unknown>();
    remoteProjectionResult = oldProjection.promise;
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s }] as never);
    makerChatStore.ensureInitialMessages(s);
    await flush();
    makerChatStore.initGlobalListeners();

    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'maker:input:projection',
      payload: {
        sessionId: s,
        pendingQueue: [],
        steeringQueueClientIds: [],
        queuePaused: false,
        queueExpanded: false,
        queueInteractionLocks: [],
        queueEditLocks: [],
        queueAbortPending: false,
        continuationTurnClientId: 'owner-new',
        error: null,
        recovery: null,
        errorRetryText: null,
      },
    });
    expect(makerChatStore.getSnapshot(s).continuationTurnClientId).toBe('owner-new');

    oldProjection.resolve({
      sessionId: s,
      pendingQueue: [],
      steeringQueueClientIds: [],
      queuePaused: false,
      queueExpanded: false,
      queueInteractionLocks: [],
      queueEditLocks: [],
      queueAbortPending: false,
      continuationTurnClientId: 'owner-old',
      error: null,
      recovery: null,
      errorRetryText: null,
    });
    await flush();

    expect(makerChatStore.getSnapshot(s).continuationTurnClientId).toBe('owner-new');
  });

  it('remote stall watchdog only counts heavy session pushes, not lightweight activity', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();

    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'local-db:sessions:activity',
      payload: {
        sessionId: s,
        phase: 'running',
        compactDetail: 'still running',
      },
    });

    expect(makerChatStore.getLastInboundEventAt(s)).toBeUndefined();

    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'maker:event',
      payload: {
        sessionId: s,
        event: {
          type: 'status',
          source: 'codex',
          data: { status: 'Running', isRunning: true },
        },
      },
    });

    expect(makerChatStore.getLastInboundEventAt(s)).toEqual(expect.any(Number));
  });

  it('remote stall watchdog counts persisted message pushes as heavy inbound traffic', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();

    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'local-db:messages:created',
      payload: {
        sessionId: s,
        message: dbMessage(s, 'heavy-msg', 'persisted push', '2026-06-15T00:00:00.000Z'),
      },
    });

    expect(makerChatStore.getLastInboundEventAt(s)).toEqual(expect.any(Number));
  });

  it.each(['idle', 'force', 'session-sync'] as const)('远程会话:对账找不到重叠时替换为权威最新窗口,避免跨断层合并 (%s)', async (recovery) => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    await openRemoteWithHistory(s, [
      dbMessage(s, 'old-cache', 'old cached text', '2026-06-15T00:00:00.000Z'),
      dbMessage(s, 'cached-future', 'controller clock ahead text', '2026-06-16T00:00:00.000Z'),
    ]);
    if (recovery !== 'idle') {
      remotePush?.({
        deviceId: DEVICE_ID,
        channel: 'maker:event',
        payload: {
          sessionId: s,
          event: { type: 'status', source: 'claude-code', data: { status: 'thinking', isRunning: true } },
        },
      });
      expect(makerChatStore.getSnapshot(s).isStreaming).toBe(true);
    }
    markSessionAutomaticHistoryLoadCompleted(s);
    const completionAttemptsAtRebuildNotification: number[] = [];
    const unsubscribe = makerChatStore.subscribe(s, () => {
      if (makerChatStore.getSnapshot(s).messages[0]?.clientId === 'client-new-50') {
        completionAttemptsAtRebuildNotification.push(
          restoreSessionAutomaticHistoryLoadAttempts(s, 5),
        );
      }
    });

    const remoteHistory = Array.from({ length: 550 }, (_, index) =>
      dbMessage(
        s,
        `new-${index}`,
        `remote ${index}`,
        new Date(Date.UTC(2026, 5, 15, 1, 0, index)).toISOString(),
      ),
    );
    remoteListResolver = (args) => pageMessages(remoteHistory, args);

    invoke.mockClear();
    if (recovery === 'session-sync') {
      remotePush?.({
        deviceId: DEVICE_ID,
        channel: 'maker:session-sync',
        payload: { sessionId: s, resyncRequired: true },
      });
    } else {
      await makerChatStore.reconcileRemoteMessages(s, { force: recovery === 'force' });
    }
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);
    unsubscribe();

    const snapshot = makerChatStore.getSnapshot(s);
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:list')).toHaveLength(10);
    expect(snapshot.messages).toHaveLength(500);
    expect(snapshot.messages.map((m) => m.clientId)).not.toContain('client-old-cache');
    expect(snapshot.messages.map((m) => m.clientId)).not.toContain('client-cached-future');
    expect(snapshot.messages[0]?.clientId).toBe('client-new-50');
    expect(snapshot.messages.at(-1)?.clientId).toBe('client-new-549');
    expect(snapshot.oldestMessageId).toBe('new-50');
    expect(snapshot.hasMoreMessages).toBe(true);
    expect(snapshot.historyWindowIslands).toHaveLength(0);
    expect(restoreSessionAutomaticHistoryLoadAttempts(s, 5)).toBe(0);
    expect(completionAttemptsAtRebuildNotification).toContain(0);
  });

  it('远程会话:无重叠对账保留分页期间新到的 remote push', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    await openRemoteWithHistory(s, [
      dbMessage(s, 'old-cache', 'old cached text', '2026-06-15T00:00:00.000Z'),
    ]);

    const pendingList = deferred<Message[]>();
    remoteListResolver = () => pendingList.promise;

    makerChatStore.reconcileRemoteMessages(s);
    await flush();
    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'local-db:messages:created',
      payload: {
        sessionId: s,
        message: dbMessage(s, 'late', 'late push text', '2026-06-15T02:00:00.000Z'),
      },
    });

    pendingList.resolve([
      dbMessage(s, 'new-1', 'remote latest page', '2026-06-15T01:00:00.000Z'),
    ]);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);

    const ids = makerChatStore.getSnapshot(s).messages.map((m) => m.clientId);
    expect(ids).toEqual(['client-new-1', 'client-late']);
    expect(ids).not.toContain('client-old-cache');
  });

  it('远程会话:重拉合并把 push 丢失的消息补回(去重不重复)', async () => {
    const s = sid();
    await openRemoteWithHistory(s, [
      dbMessage(s, 'u1', 'hi', '2026-06-15T00:00:00.000Z', 'user'),
      dbMessage(s, 'a1', '在', '2026-06-15T00:00:01.000Z'),
    ]);
    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-u1', 'client-a1']);

    remoteList = [
      dbMessage(s, 'u1', 'hi', '2026-06-15T00:00:00.000Z', 'user'),
      dbMessage(s, 'a1', '在', '2026-06-15T00:00:01.000Z'),
      dbMessage(s, 'a2', '收到', '2026-06-15T00:00:02.000Z'),
    ];
    makerChatStore.reconcileRemoteMessages(s);
    await flush();

    const ids = makerChatStore.getSnapshot(s).messages.map((m) => m.clientId);
    expect(ids).toEqual(['client-u1', 'client-a1', 'client-a2']);
  });

  it('远程会话:reconcile 命中重复 clientId 时 hydrate DB 权威时间', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    await openRemoteWithHistory(s, []);

    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'maker:event',
      payload: {
        sessionId: s,
        persistId: 'client-a1',
        event: {
          type: 'text',
          source: 'claude-code',
          data: { text: 'draft', isFinal: true },
        },
      },
    });

    const live = makerChatStore.getSnapshot(s).messages[0];
    expect(live).toEqual(expect.objectContaining({ clientId: 'client-a1', content: 'draft' }));
    expect(live?.createdAt).not.toBe('2026-06-15T00:00:05.000Z');

    remoteList = [dbMessage(s, 'a1', 'persisted', '2026-06-15T00:00:05.000Z')];
    makerChatStore.reconcileRemoteMessages(s);
    await flush();

    const messages = makerChatStore.getSnapshot(s).messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toEqual(
      expect.objectContaining({
        clientId: 'client-a1',
        role: 'assistant',
        content: 'persisted',
        isStreaming: false,
        createdAt: '2026-06-15T00:00:05.000Z',
      }),
    );
  });

  it('远程会话:reconcile 用 DB 权威 tool_result 全文覆盖 live summary,即使全文更短', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    await openRemoteWithHistory(s, []);

    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'maker:event',
      payload: {
        sessionId: s,
        persistId: 'tool-result-1',
        event: {
          type: 'tool_result',
          source: 'claude-code',
          data: { toolUseIds: ['tool-1'] },
        },
        resolvedContent: 'summary',
      },
    });

    expect(makerChatStore.getSnapshot(s).messages).toEqual([
      expect.objectContaining({
        clientId: 'tool-result-1',
        role: 'tool_result',
        content: 'summary',
      }),
    ]);

    remoteList = [
      {
        ...dbMessage(s, 'tool-result-1', 'ok', '2026-06-15T00:00:06.000Z', 'tool_result'),
        clientId: 'tool-result-1',
        toolUseId: 'tool-1',
      },
    ];
    makerChatStore.reconcileRemoteMessages(s);
    await flush();

    expect(makerChatStore.getSnapshot(s).messages).toEqual([
      expect.objectContaining({
        clientId: 'tool-result-1',
        role: 'tool_result',
        content: 'ok',
        toolUseId: 'tool-1',
        createdAt: '2026-06-15T00:00:06.000Z',
      }),
    ]);
  });

  it('远程会话:初始历史 hydrate 用 DB 全文覆盖 live summary,即使全文更短', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s }] as never);

    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'maker:event',
      payload: {
        sessionId: s,
        persistId: 'tool-result-1',
        event: {
          type: 'tool_result',
          source: 'claude-code',
          data: { toolUseIds: ['tool-1'] },
        },
        resolvedContent: 'summary',
      },
    });
    expect(makerChatStore.getSnapshot(s).messages).toEqual([
      expect.objectContaining({
        clientId: 'tool-result-1',
        role: 'tool_result',
        content: 'summary',
      }),
    ]);

    remoteList = [
      {
        ...dbMessage(s, 'tool-result-1', 'ok', '2026-06-15T00:00:06.000Z', 'tool_result'),
        clientId: 'tool-result-1',
        toolUseId: 'tool-1',
      },
    ];
    makerChatStore.ensureInitialMessages(s);
    await flush();

    expect(makerChatStore.getSnapshot(s).messages).toEqual([
      expect.objectContaining({
        clientId: 'tool-result-1',
        role: 'tool_result',
        content: 'ok',
        toolUseId: 'tool-1',
        createdAt: '2026-06-15T00:00:06.000Z',
      }),
    ]);
  });

  it('远程会话:DB-created echo 回填 thinking 开始时间后重新排序', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    await openRemoteWithHistory(s, []);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-15T00:00:10.000Z'));

    try {
      remotePush?.({
        deviceId: DEVICE_ID,
        channel: 'maker:event',
        payload: {
          sessionId: s,
          persistId: 'assistant-after-thinking',
          event: {
            type: 'text',
            source: 'claude-code',
            data: { text: 'later assistant text', isFinal: true },
          },
        },
      });
      remotePush?.({
        deviceId: DEVICE_ID,
        channel: 'maker:event',
        payload: {
          sessionId: s,
          event: {
            type: 'thinking',
            source: 'claude-code',
            data: {
              stage: 'final',
              blockId: 'thinking-1',
              text: 'thinking result',
              durationMs: 5000,
            },
          },
        },
      });

      expect(makerChatStore.getSnapshot(s).messages.map((message) => message.clientId)).toEqual([
        'assistant-after-thinking',
        'thinking-1',
      ]);

      remotePush?.({
        deviceId: DEVICE_ID,
        channel: 'local-db:messages:created',
        payload: {
          sessionId: s,
          message: thinkingDbMessage(
            s,
            'thinking-1',
            'thinking result',
            '2026-06-15T00:00:09.000Z',
            5000,
            '2026-06-15T00:00:05.000Z',
          ),
        },
      });

      const messages = makerChatStore.getSnapshot(s).messages;
      expect(messages.map((message) => message.clientId)).toEqual([
        'thinking-1',
        'assistant-after-thinking',
      ]);
      expect(messages[0]).toEqual(
        expect.objectContaining({
          clientId: 'thinking-1',
          role: 'thinking',
          content: 'thinking result',
          isStreaming: false,
          thinkingDurationMs: 5000,
          createdAt: '2026-06-15T00:00:00.000Z',
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('远程会话:新 DB-created echo 的 thinking 也按回填开始时间排序', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    await openRemoteWithHistory(s, []);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-15T00:00:10.000Z'));

    try {
      remotePush?.({
        deviceId: DEVICE_ID,
        channel: 'maker:event',
        payload: {
          sessionId: s,
          persistId: 'assistant-after-thinking',
          event: {
            type: 'text',
            source: 'claude-code',
            data: { text: 'later assistant text', isFinal: true },
          },
        },
      });

      expect(makerChatStore.getSnapshot(s).messages.map((message) => message.clientId)).toEqual([
        'assistant-after-thinking',
      ]);

      remotePush?.({
        deviceId: DEVICE_ID,
        channel: 'local-db:messages:created',
        payload: {
          sessionId: s,
          message: thinkingDbMessage(
            s,
            'thinking-1',
            'thinking result',
            '2026-06-15T00:00:09.000Z',
            5000,
            '2026-06-15T00:00:05.000Z',
          ),
        },
      });

      const messages = makerChatStore.getSnapshot(s).messages;
      expect(messages.map((message) => message.clientId)).toEqual([
        'thinking-1',
        'assistant-after-thinking',
      ]);
      expect(messages[0]).toEqual(
        expect.objectContaining({
          clientId: 'thinking-1',
          role: 'thinking',
          content: 'thinking result',
          isStreaming: false,
          thinkingDurationMs: 5000,
          createdAt: '2026-06-15T00:00:00.000Z',
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('远程会话:reconcile 信任更短的 DB 权威 tool_result 内容', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    await openRemoteWithHistory(s, []);

    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'maker:event',
      payload: {
        sessionId: s,
        persistId: 'tool-result-1',
        event: {
          type: 'tool_result',
          source: 'claude-code',
          data: { toolUseIds: ['tool-1'] },
        },
        resolvedContent: 'verbose summary',
      },
    });

    remoteList = [
      {
        ...dbMessage(s, 'tool-result-1', 'ok', '2026-06-15T00:00:06.000Z', 'tool_result'),
        clientId: 'tool-result-1',
        toolUseId: 'tool-1',
      },
    ];
    makerChatStore.reconcileRemoteMessages(s);
    await flush();

    expect(makerChatStore.getSnapshot(s).messages).toEqual([
      expect.objectContaining({
        clientId: 'tool-result-1',
        role: 'tool_result',
        content: 'ok',
        toolUseId: 'tool-1',
        createdAt: '2026-06-15T00:00:06.000Z',
      }),
    ]);
  });

  it('无缺失:不换 messages 引用(避免无谓重渲染)', async () => {
    const s = sid();
    await openRemoteWithHistory(s, [dbMessage(s, 'a1', 'x', '2026-06-15T00:00:01.000Z')]);
    const snap1 = makerChatStore.getSnapshot(s);
    remoteList = [dbMessage(s, 'a1', 'x', '2026-06-15T00:00:01.000Z')];
    makerChatStore.reconcileRemoteMessages(s);
    await flush();
    expect(makerChatStore.getSnapshot(s).messages).toBe(snap1.messages);
  });

  it('本机会话:no-op(不经隧道、不动消息)', async () => {
    const s = sid();
    makerChatStore.ensureInitialMessages(s);
    await flush();
    invoke.mockClear();
    makerChatStore.reconcileRemoteMessages(s);
    await flush();
    expect(invoke).not.toHaveBeenCalledWith(DEVICE_ID, 'local-db:messages:list', expect.anything());
  });

  it('historyLoaded=false:no-op(交给 ensureInitialMessages)', async () => {
    const s = sid();
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s }] as never);
    invoke.mockClear();
    makerChatStore.reconcileRemoteMessages(s);
    await flush();
    expect(invoke).not.toHaveBeenCalledWith(DEVICE_ID, 'local-db:messages:list', expect.anything());
  });

  it('远程会话:fire-and-forget 调用不产生 unhandled rejection(请求失败时)', async () => {
    const s = sid();
    await openRemoteWithHistory(s, [dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z')]);
    remoteListResolver = () => Promise.reject(new Error('tunnel down'));

    void makerChatStore.reconcileRemoteMessages(s);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);

    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-seed']);
    await expect(makerChatStore.reconcileRemoteMessages(s)).rejects.toThrow('tunnel down');
  });

  it('远程会话:同一会话不并发对账 —— 第二次触发被合并,收尾后补跑一次', async () => {
    const s = sid();
    await openRemoteWithHistory(s, [dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z')]);

    const first = deferred<Message[]>();
    let calls = 0;
    remoteListResolver = () => {
      calls += 1;
      if (calls === 1) return first.promise;
      return [
        dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z'),
        dbMessage(s, 'from-rerun', 'row fetched by the trailing rerun', '2026-06-17T00:00:00.000Z'),
      ];
    };

    makerChatStore.reconcileRemoteMessages(s);
    await flush();
    expect(calls).toBe(1);

    makerChatStore.reconcileRemoteMessages(s);
    makerChatStore.reconcileRemoteMessages(s);
    await flush();
    expect(calls).toBe(1);

    first.resolve([
      dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z'),
      dbMessage(s, 'from-first', 'row fetched by the first run', '2026-06-16T00:00:00.000Z'),
    ]);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);

    const ids = makerChatStore.getSnapshot(s).messages.map((m) => m.clientId);
    expect(ids).toContain('client-from-first');
    expect(ids).toContain('client-from-rerun');
    expect(calls).toBe(2);
  });

  it.each([true, false])('returns the final applied result to coalesced callers (first stale=%s)', async (firstStale) => {
    const s = sid();
    const keep = dbMessage(s, 'keep', 'keep', '2026-06-15T00:00:00.000Z');
    const cut = dbMessage(s, 'cut', 'cut', '2026-06-16T00:00:00.000Z');
    await openRemoteWithHistory(s, [keep, cut]);
    const first = deferred<Message[]>();
    const trailing = deferred<Message[]>();
    let calls = 0;
    remoteListResolver = () => ++calls === 1 ? first.promise : trailing.promise;
    const result = makerChatStore.reconcileRemoteMessages(s);
    await flush();
    const coalesced = makerChatStore.reconcileRemoteMessages(s);
    if (firstStale) makerChatStore.dropMessagesFromClientId(s, 'client-cut');
    first.resolve([keep, cut]);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);
    expect(calls).toBe(2);
    if (!firstStale) makerChatStore.dropMessagesFromClientId(s, 'client-cut');
    trailing.resolve([keep]);
    expect(await result).toBe(firstStale);
    expect(await coalesced).toBe(firstStale);
  });

  it('远程会话:飞行期间窗口被重置(rewind)时,陈旧对账整体作废;尾随重跑照常补', async () => {
    const s = sid();
    await openRemoteWithHistory(s, [
      dbMessage(s, 'keep', 'kept prefix', '2026-06-15T00:00:00.000Z'),
      dbMessage(s, 'rewound', 'to be rewound', '2026-06-16T00:00:00.000Z'),
    ]);

    const stale = deferred<Message[]>();
    let calls = 0;
    remoteListResolver = () => {
      calls += 1;
      if (calls === 1) return stale.promise;
      return [dbMessage(s, 'keep', 'kept prefix', '2026-06-15T00:00:00.000Z')];
    };

    makerChatStore.reconcileRemoteMessages(s);
    await flush();

    makerChatStore.dropMessagesFromClientId(s, 'client-rewound');
    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-keep']);

    stale.resolve([
      dbMessage(s, 'keep', 'kept prefix', '2026-06-15T00:00:00.000Z'),
      dbMessage(s, 'rewound', 'to be rewound', '2026-06-16T00:00:00.000Z'),
    ]);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);

    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-keep']);
  });

  it('远程会话:purge 期间在飞的对账不把陈旧行塞回重开后的窗口', async () => {
    const s = sid();
    await openRemoteWithHistory(s, [dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z')]);

    const prePurge = deferred<Message[]>();
    let calls = 0;
    remoteListResolver = () => {
      calls += 1;
      if (calls === 1) return prePurge.promise;
      return [dbMessage(s, 'fresh', 'fresh row', '2026-06-25T00:00:00.000Z')];
    };

    makerChatStore.reconcileRemoteMessages(s);
    await flush();

    makerChatStore.purgeSession(s);
    makerChatStore.ensureInitialMessages(s);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);

    prePurge.resolve([
      dbMessage(s, 'stale', 'stale authoritative', '2026-05-01T00:00:00.000Z'),
    ]);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);

    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).not.toContain(
      'client-stale',
    );
  });

  it('远程会话:分页期间被 live 更新过的行,对账不用旧快照盖回去;未被动过的照常 hydrate', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    await openRemoteWithHistory(s, [
      dbMessage(s, 'touched', 'old content', '2026-06-15T00:00:00.000Z'),
      dbMessage(s, 'untouched', 'old content', '2026-06-16T00:00:00.000Z'),
    ]);

    const pendingList = deferred<Message[]>();
    remoteListResolver = () => pendingList.promise;
    makerChatStore.reconcileRemoteMessages(s);
    await flush();

    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'local-db:messages:created',
      payload: {
        sessionId: s,
        message: dbMessage(s, 'touched', 'live newer content', '2026-06-15T00:00:00.000Z'),
      },
    });
    expect(
      makerChatStore.getSnapshot(s).messages.find((m) => m.clientId === 'client-touched')?.content,
    ).toBe('live newer content');

    pendingList.resolve([
      dbMessage(s, 'touched', 'stale page content', '2026-06-15T00:00:00.000Z'),
      dbMessage(s, 'untouched', 'authoritative content', '2026-06-16T00:00:00.000Z'),
    ]);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);

    const rows = makerChatStore.getSnapshot(s).messages;
    expect(rows.find((m) => m.clientId === 'client-touched')?.content).toBe('live newer content');
    expect(rows.find((m) => m.clientId === 'client-untouched')?.content).toBe(
      'authoritative content',
    );
  });

  it('远程会话:thinking 晚到行按落库时间线判脱离,不被块结束时刻骗过', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    await openRemoteWithHistory(s, [dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z')]);

    const pendingList = deferred<Message[]>();
    remoteListResolver = () => pendingList.promise;
    makerChatStore.reconcileRemoteMessages(s);
    await flush();
    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'local-db:messages:created',
      payload: {
        sessionId: s,
        message: thinkingDbMessage(
          s,
          'long-thinking',
          'thought for a long time',
          '2026-06-05T00:00:00.000Z',
          10 * 24 * 60 * 60 * 1000,
          '2026-06-15T00:00:00.000Z',
        ),
      },
    });

    pendingList.resolve([
      dbMessage(s, 'auth-a', 'authoritative a', '2026-06-10T00:00:00.000Z'),
      dbMessage(s, 'auth-b', 'authoritative b', '2026-06-20T00:00:00.000Z'),
    ]);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);

    const ids = makerChatStore.getSnapshot(s).messages.map((m) => m.clientId);
    expect(ids).toContain('long-thinking');
    expect(ids).toContain('client-auth-b');
    expect(makerChatStore.getSnapshot(s).historyWindowIslands.length).toBeGreaterThan(0);
  });

  it('远程会话:同毫秒但没有 rowid 的 live push 保守按脱离处理', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    await openRemoteWithHistory(s, [dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z')]);

    const pendingList = deferred<Message[]>();
    remoteListResolver = () => pendingList.promise;
    makerChatStore.reconcileRemoteMessages(s);
    await flush();
    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'local-db:messages:created',
      payload: {
        sessionId: s,
        message: dbMessage(s, 'same-ms-no-rowid', 'no rowid in broadcast', '2026-06-20T00:00:00.000Z'),
      },
    });

    pendingList.resolve([
      { ...dbMessage(s, 'auth-1', 'authoritative', '2026-06-20T00:00:00.000Z'), rowid: 10 },
    ]);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);

    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toContain(
      'client-same-ms-no-rowid',
    );
    expect(makerChatStore.getSnapshot(s).historyWindowIslands.length).toBeGreaterThan(0);
  });

  it('远程会话:同毫秒、rowid 更小的范围内晚到行不被误判成脱离', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    await openRemoteWithHistory(s, [dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z')]);

    const pendingList = deferred<Message[]>();
    remoteListResolver = () => pendingList.promise;
    makerChatStore.reconcileRemoteMessages(s);
    await flush();
    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'local-db:messages:created',
      payload: {
        sessionId: s,
        message: {
          ...dbMessage(s, 'inside', 'inside the authoritative range', '2026-06-20T00:00:00.000Z'),
          rowid: 11,
        },
      },
    });

    pendingList.resolve([
      { ...dbMessage(s, 'auth-a', 'authoritative a', '2026-06-20T00:00:00.000Z'), rowid: 10 },
      { ...dbMessage(s, 'auth-b', 'authoritative b', '2026-06-20T00:00:00.000Z'), rowid: 12 },
    ]);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);

    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toContain(
      'client-inside',
    );
    expect(makerChatStore.getSnapshot(s).historyWindowIslands.length).toBe(0);
  });

  it('远程会话:加性提交不能替一次无关的 rewind 背书,rewind 掉的尾部不得被补回', async () => {
    const s = sid();
    await openRemoteWithHistory(s, [
      dbMessage(s, 'keep', 'kept prefix', '2026-06-15T00:00:00.000Z'),
      dbMessage(s, 'rewound', 'to be rewound', '2026-06-16T00:00:00.000Z'),
    ]);

    const prePage = deferred<Message[]>();
    let calls = 0;
    remoteListResolver = () => {
      calls += 1;
      if (calls === 1) return prePage.promise;
      return [dbMessage(s, 'keep', 'kept prefix', '2026-06-15T00:00:00.000Z')];
    };

    makerChatStore.reconcileRemoteMessages(s);
    await flush();

    makerChatStore.dropMessagesFromClientId(s, 'client-rewound');
    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-keep']);

    makerChatStore.reconcileRemoteMessages(s);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);
    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-keep']);

    prePage.resolve([
      dbMessage(s, 'keep', 'kept prefix', '2026-06-15T00:00:00.000Z'),
      dbMessage(s, 'rewound', 'to be rewound', '2026-06-16T00:00:00.000Z'),
    ]);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);

    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-keep']);
  });

  it('远程会话:与权威窗口最新行同毫秒、rowid 更大的晚到行也算脱离', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    await openRemoteWithHistory(s, [dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z')]);

    const pendingList = deferred<Message[]>();
    remoteListResolver = () => pendingList.promise;
    makerChatStore.reconcileRemoteMessages(s);
    await flush();
    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'local-db:messages:created',
      payload: {
        sessionId: s,
        message: {
          ...dbMessage(s, 'same-ms-later', 'same ms, later rowid', '2026-06-20T00:00:00.000Z'),
          rowid: 12,
        },
      },
    });

    pendingList.resolve([
      { ...dbMessage(s, 'auth-1', 'authoritative', '2026-06-20T00:00:00.000Z'), rowid: 10 },
    ]);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);

    const ids = makerChatStore.getSnapshot(s).messages.map((m) => m.clientId);
    expect(ids).toContain('client-same-ms-later');
    expect(ids).toContain('client-auth-1');
    expect(makerChatStore.getSnapshot(s).historyWindowIslands.length).toBeGreaterThan(0);
  });

  it('远程会话:权威重建保留了比权威窗口更新的晚到行时也记孤岛(推送有损)', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    await openRemoteWithHistory(s, [dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z')]);

    const pendingList = deferred<Message[]>();
    remoteListResolver = () => pendingList.promise;
    makerChatStore.reconcileRemoteMessages(s);
    await flush();
    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'local-db:messages:created',
      payload: {
        sessionId: s,
        message: dbMessage(s, 'last-of-burst', 'only the last row arrived', '2026-06-30T00:00:00.000Z'),
      },
    });

    pendingList.resolve([dbMessage(s, 'auth-1', 'authoritative', '2026-06-20T00:00:00.000Z')]);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);

    const ids = makerChatStore.getSnapshot(s).messages.map((m) => m.clientId);
    expect(ids).toContain('client-last-of-burst');
    expect(ids).toContain('client-auth-1');
    expect(makerChatStore.getSnapshot(s).historyWindowIslands.length).toBeGreaterThan(0);
  });

  it('远程会话:purge 清掉对账次序簿,但旧代际的对账仍被代际守卫拦下', async () => {
    const s = sid();
    await openRemoteWithHistory(s, [dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z')]);

    const pendingList = deferred<Message[]>();
    remoteListResolver = () => pendingList.promise;
    makerChatStore.reconcileRemoteMessages(s);
    await flush();

    makerChatStore.purgeSession(s);

    pendingList.resolve([dbMessage(s, 'stale', 'stale authoritative', '2026-06-20T00:00:00.000Z')]);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);

    expect(makerChatStore.getSnapshot(s).messages).toHaveLength(0);
  });

  it('远程会话:权威重建保留了更老的晚到行时,按事实记上孤岛', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    await openRemoteWithHistory(s, [dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z')]);
    expect(makerChatStore.getSnapshot(s).historyWindowIslands.length).toBe(0);

    const pendingList = deferred<Message[]>();
    remoteListResolver = () => pendingList.promise;
    makerChatStore.reconcileRemoteMessages(s);
    await flush();
    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'local-db:messages:created',
      payload: {
        sessionId: s,
        message: dbMessage(s, 'far-older', 'far older row', '2026-05-01T00:00:00.000Z'),
      },
    });

    pendingList.resolve([dbMessage(s, 'auth-1', 'authoritative', '2026-06-20T00:00:00.000Z')]);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);

    const ids = makerChatStore.getSnapshot(s).messages.map((m) => m.clientId);
    expect(ids).toContain('client-far-older');
    expect(ids).toContain('client-auth-1');
    expect(makerChatStore.getSnapshot(s).historyWindowIslands.length).toBeGreaterThan(0);
  });

  it('远程会话:分页期间转入 streaming 时,不 bump 代际也不抢别人的分页锁', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    await openRemoteWithHistory(s, [dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z')]);

    const reconcilePage = deferred<Message[]>();
    const jumpPage = deferred<Message[]>();
    remoteListResolver = (args) => {
      const opts = (args[1] ?? {}) as { limit?: number };
      if (opts.limit === 100) return jumpPage.promise;
      return reconcilePage.promise;
    };

    makerChatStore.reconcileRemoteMessages(s);
    await flush();

    const target = dbMessage(s, 'jump-target', 'jump target', '2026-06-14T00:00:00.000Z');
    remoteAround = [target];
    const jump = makerChatStore.loadAroundMessageClientId(s, 'client-jump-target', { radius: 60 });
    await flush();
    expect(makerChatStore.getSnapshot(s).isLoadingMore).toBe(true);

    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'maker:event',
      payload: {
        sessionId: s,
        event: {
          type: 'status',
          source: 'claude-code',
          data: { status: 'thinking', isRunning: true, tokenUsage: 0, contextTokens: 0, contextWindow: 0 },
        },
      },
    });
    expect(makerChatStore.getSnapshot(s).isStreaming).toBe(true);

    reconcilePage.resolve([dbMessage(s, 'auth-1', 'authoritative', '2026-06-20T00:00:00.000Z')]);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);

    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).not.toContain('client-auth-1');
    expect(makerChatStore.getSnapshot(s).isLoadingMore).toBe(true);

    jumpPage.resolve([target]);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);
    expect((await jump)?.clientId).toBe('client-jump-target');
    expect(makerChatStore.getSnapshot(s).isLoadingMore).toBe(false);
  });

  it('远程会话:streaming 期间的修复对账只追加缺失持久化消息', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    await openRemoteWithHistory(s, [dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z')]);

    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'maker:event',
      payload: {
        sessionId: s,
        event: {
          type: 'status',
          source: 'claude-code',
          data: { status: 'thinking', isRunning: true, tokenUsage: 0, contextTokens: 0, contextWindow: 0 },
        },
      },
    });
    expect(makerChatStore.getSnapshot(s).isStreaming).toBe(true);

    remoteList = [
      dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z'),
      dbMessage(s, 'repaired', 'message whose push was lost', '2026-06-15T00:00:02.000Z'),
    ];
    await makerChatStore.reconcileRemoteMessages(s, { repair: true });

    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual([
      'client-seed',
      'client-repaired',
    ]);
    expect(makerChatStore.getSnapshot(s).isStreaming).toBe(true);
  });

  it.each(['direct', 'queued', 'queued-sealed'])('远程会话:session-sync 修复旧行且只保护当前快照 (%s)', async (mode) => {
    const queued = mode !== 'direct';
    const s = sid();
    makerChatStore.initGlobalListeners();
    await openRemoteWithHistory(s, [dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z')]);

    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'maker:event',
      payload: {
        sessionId: s,
        event: {
          type: 'status',
          source: 'claude-code',
          data: { status: 'thinking', isRunning: true, tokenUsage: 0, contextTokens: 0, contextWindow: 0 },
        },
      },
    });

    remotePush?.({
      deviceId: DEVICE_ID, channel: 'maker:event', payload: { sessionId: s, event: {
        type: 'thinking', data: { stage: 'start', blockId: 'client-previous-thought', startedAt: 1781481601000 },
      } },
    });
    remotePush?.({
      deviceId: DEVICE_ID, channel: 'maker:event', payload: { sessionId: s, event: {
        type: 'thinking', data: { stage: 'delta', blockId: 'client-previous-thought', text: 'stale thought' },
      } },
    });
    await vi.waitFor(() => {
      expect(makerChatStore.getSnapshot(s).messages.find(m => m.clientId === 'client-previous-thought'))
        .toMatchObject({ content: 'stale thought', isStreaming: true });
    });

    remoteList = [
      dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z'),
      { ...dbMessage(s, 'previous-thought', '', '2026-06-15T00:00:01.000Z', 'thinking'),
        content: { kind: 'thinking', text: 'sealed thought', durationMs: 500 } },
      dbMessage(s, 'recovered-assistant', 'assistant row recovered from the host', '2026-06-15T00:00:02.000Z'),
      { ...dbMessage(s, 'in-flight-assistant', 'older persisted text', '2026-06-15T00:00:03.000Z'), clientId: 'in-flight-assistant' },
    ];

    const firstRead = deferred<Message[]>();
    let pending: Promise<boolean> | undefined;
    if (queued) {
      remoteListResolver = () => firstRead.promise;
      pending = makerChatStore.reconcileRemoteMessages(s, { repair: true });
      await flush();
    }

    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'maker:session-sync',
      payload: {
        sessionId: s,
        persistId: 'in-flight-assistant',
        event: {
          type: 'text',
          data: { text: 'current in-flight text', isFinal: false, isFullText: true },
        },
        resyncRequired: true,
      },
    });
    if (mode === 'queued-sealed') {
      remoteList = remoteList.map(row => row.clientId === 'in-flight-assistant'
        ? { ...row, content: 'sealed current text' } : row);
      remotePush?.({ deviceId: DEVICE_ID, channel: 'maker:session-sync', payload: { sessionId: s, resyncRequired: true } });
    }
    if (queued) {
      remoteListResolver = null;
      firstRead.resolve(remoteList);
      await pending;
    }
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);

    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toContain(
      'client-recovered-assistant',
    );
    expect(makerChatStore.getSnapshot(s).messages.find((m) => m.clientId === 'in-flight-assistant'))
      .toMatchObject(mode === 'queued-sealed'
        ? { content: 'sealed current text', isStreaming: false }
        : { content: 'current in-flight text', isStreaming: true });
    expect(makerChatStore.getSnapshot(s).messages.find(m => m.clientId === 'client-previous-thought'))
      .toMatchObject({ content: 'sealed thought', isStreaming: false, thinkingDurationMs: 500 });
  });

  it('远程会话:resyncRequired 强制对账可替换 streaming 中已封存消息的旧正文', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    await openRemoteWithHistory(s, [dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z')]);

    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'maker:event',
      payload: {
        sessionId: s,
        event: {
          type: 'status', source: 'claude-code',
          data: { status: 'thinking', isRunning: true, tokenUsage: 0, contextTokens: 0, contextWindow: 0 },
        },
      },
    });
    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'maker:event',
      payload: {
        sessionId: s,
        persistId: 'streaming-assistant',
        event: {
          type: 'text', source: 'claude-code',
          data: { text: 'stale streaming text', isFinal: false },
        },
      },
    });
    expect(makerChatStore.getSnapshot(s).isStreaming).toBe(true);

    remoteList = [
      dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z'),
      dbMessage(s, 'streaming-assistant', 'authoritative sealed text', '2026-06-15T00:00:02.000Z'),
    ];
    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'maker:session-sync',
      payload: { sessionId: s, resyncRequired: true },
    });
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);

    expect(makerChatStore.getSnapshot(s).messages).toEqual([
      expect.objectContaining({
        clientId: 'client-seed', content: 'seed row', isStreaming: false,
      }),
      expect.objectContaining({
        clientId: 'client-streaming-assistant', content: 'authoritative sealed text', isStreaming: false,
      }),
    ]);
  });

  it('远程会话:单飞期间 force 触发会压过先到的 repair', async () => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    await openRemoteWithHistory(s, [dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z')]);
    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'maker:event',
      payload: {
        sessionId: s,
        event: { type: 'status', source: 'claude-code', data: { status: 'thinking', isRunning: true, tokenUsage: 0, contextTokens: 0, contextWindow: 0 } },
      },
    });
    remotePush?.({
      deviceId: DEVICE_ID,
      channel: 'maker:event',
      payload: {
        sessionId: s, persistId: 'sealed-assistant',
        event: { type: 'text', source: 'claude-code', data: { text: 'stale', isFinal: false } },
      },
    });
    const firstRead = deferred<Message[]>();
    remoteListResolver = () => firstRead.promise;
    const repair = makerChatStore.reconcileRemoteMessages(s, { repair: true });
    await flush();
    remoteListResolver = null;
    remoteList = [
      dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z'),
      dbMessage(s, 'sealed-assistant', 'sealed authoritative text', '2026-06-15T00:00:02.000Z'),
    ];
    const forced = makerChatStore.reconcileRemoteMessages(s, { force: true });
    firstRead.resolve(remoteList);
    await repair;
    await forced;
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);
    expect(makerChatStore.getSnapshot(s).messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ clientId: 'client-sealed-assistant', content: 'sealed authoritative text', isStreaming: false }),
    ]));
  });

  it('远程会话:普通 streaming text delta 不周期性触发历史修复', async () => {
    vi.useFakeTimers();
    try {
      const s = sid();
      makerChatStore.initGlobalListeners();
      await openRemoteWithHistory(s, [dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z')]);
      invoke.mockClear();

      remotePush?.({
        deviceId: DEVICE_ID,
        channel: 'maker:event',
        payload: {
          sessionId: s,
          persistId: 'streaming-assistant',
          event: {
            type: 'text', source: 'claude-code',
            data: { text: 'delta', isFinal: false },
          },
        },
      });
      await flush();
      await vi.advanceTimersByTimeAsync(1_600);
      expect(invoke).not.toHaveBeenCalledWith(
        DEVICE_ID,
        'local-db:messages:list',
        expect.anything(),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('远程会话:权威重建没保留任何晚到的行时,孤岛标记清零', async () => {
    const s = sid();
    await openRemoteWithHistory(s, [dbMessage(s, 'seed', 'seed row', '2026-06-15T00:00:00.000Z')]);
    remoteAround = [dbMessage(s, 'island', 'island row', '2026-06-01T00:00:00.000Z')];
    await makerChatStore.loadAroundMessageClientId(s, 'client-island', { radius: 60 });
    expect(makerChatStore.getSnapshot(s).historyWindowIslands.length).toBeGreaterThan(0);

    remoteListResolver = () => [
      dbMessage(s, 'auth-1', 'authoritative', '2026-06-20T00:00:00.000Z'),
    ];
    makerChatStore.reconcileRemoteMessages(s);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);

    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual([
      'client-auth-1',
    ]);
    expect(makerChatStore.getSnapshot(s).historyWindowIslands.length).toBe(0);
  });

  it.each([false, true])('远程会话:权威重建作废在飞行中的跳转补齐,并释放分页锁 (force=%s)', async (force) => {
    const s = sid();
    makerChatStore.initGlobalListeners();
    await openRemoteWithHistory(s, [
      dbMessage(s, 'stale-tail', 'stale cached tail', '2026-06-15T00:00:00.000Z'),
    ]);
    if (force) {
      remotePush?.({
        deviceId: DEVICE_ID,
        channel: 'maker:event',
        payload: {
          sessionId: s,
          event: { type: 'status', source: 'claude-code', data: { status: 'thinking', isRunning: true } },
        },
      });
      expect(makerChatStore.getSnapshot(s).isStreaming).toBe(true);
    }

    const target = dbMessage(s, 'jump-target', 'jump target', '2026-06-10T00:00:00.000Z');
    const backfillPage = deferred<Message[]>();
    remoteListResolver = (args) => {
      const opts = (args[1] ?? {}) as { limit?: number };
      if (opts.limit === 100) return backfillPage.promise;
      return [dbMessage(s, 'auth-1', 'authoritative latest', '2026-06-20T00:00:00.000Z')];
    };

    remoteAround = [target];
    const jump = makerChatStore.loadAroundMessageClientId(s, 'client-jump-target', { radius: 60 });
    await flush();
    expect(makerChatStore.getSnapshot(s).isLoadingMore).toBe(true);

    await makerChatStore.reconcileRemoteMessages(s, { force });
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);
    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-auth-1']);
    expect(makerChatStore.getSnapshot(s).isLoadingMore).toBe(false);

    backfillPage.resolve([target]);
    await flushMany(REMOTE_RECONCILE_FLUSH_TICKS);
    await jump;

    const ids = makerChatStore.getSnapshot(s).messages.map((m) => m.clientId);
    expect(ids).toEqual(['client-auth-1']);
    expect(makerChatStore.getSnapshot(s).isLoadingMore).toBe(false);
  });
});

function pageMessages(all: Message[], args: unknown[]): Message[] {
  const opts = (args[1] ?? {}) as { limit?: number; before?: string; beforeTs?: number };
  const limit = typeof opts.limit === 'number' ? opts.limit : 50;
  let beforeMs = Number.POSITIVE_INFINITY;
  if (typeof opts.before === 'string') {
    const beforeRow = all.find((row) => row.id === opts.before);
    if (beforeRow) beforeMs = new Date(beforeRow.createdAt).getTime();
  } else if (typeof opts.beforeTs === 'number' && Number.isFinite(opts.beforeTs)) {
    beforeMs = opts.beforeTs;
  }
  return [...all]
    .filter((row) => new Date(row.createdAt).getTime() < beforeMs)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, limit);
}
