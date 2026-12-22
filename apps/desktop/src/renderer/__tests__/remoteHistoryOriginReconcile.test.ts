import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Message, Session } from '@/lib/ccAgent.types';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  around: vi.fn(async () => []),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
}));

vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => {
    throw new Error('[NOT_FOUND] Session 不存在');
  }),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));

import { makerChatStore, getRemoteHistoryView } from '@/lib/makerChatStore';
import * as messageService from '@/lib/messageService';
import * as sessionService from '@/lib/sessionService';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';

const DEVICE_ID = 'dev-A';
let n = 0;
const sid = () => `origin-reconcile-${n++}`;

function dbMessage(sessionId: string, id: string, content: string): Message {
  return {
    id,
    clientId: `client-${id}`,
    sessionId,
    role: 'assistant',
    content,
    toolUseId: null,
    agentMeta: null,
    createdAt: '2026-06-15T00:00:00.000Z',
  };
}

let remoteHistory: Message[] = [];
let remoteProjectionOwner: string | null = null;
const invoke = vi.fn(async (_deviceId: string, channel: string, _args: unknown[]) => {
  if (channel === 'local-db:messages:list') return remoteHistory;
  if (channel === 'local-db:sessions:get') {
    return { agentKind: 'cc', remoteHostId: null, sdkSessionId: null, fastMode: false, contextTokens: 0, contextWindow: 0, totalCostUsd: 0 };
  }
  if (channel === 'maker:input:get-projection') {
    return {
      sessionId: _args[0], pendingQueue: [], steeringQueueClientIds: [], queuePaused: false,
      queueExpanded: false, queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false,
      ...(remoteProjectionOwner ? { continuationTurnClientId: remoteProjectionOwner } : {}),
      error: null, recovery: null, errorRetryText: null,
    };
  }
  return null;
});

function stubElectronApi(): void {
  vi.stubGlobal('window', {
    electronAPI: {
      maker: {
        input: {
          getProjection: vi.fn(async (sessionId: string) => ({
            sessionId, pendingQueue: [], steeringQueueClientIds: [], queuePaused: false,
            queueExpanded: false, queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false,
            error: null, recovery: null, errorRetryText: null,
          })),
        },
      },
      deviceLink: { invoke },
    },
  });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

function seedRemote(sessionId: string): void {
  remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: sessionId } as Session]);
}

beforeEach(() => {
  stubElectronApi();
  remoteHistory = [];
  remoteProjectionOwner = null;
  invoke.mockClear();
});

afterEach(() => {
  remoteProjectsStore.clear();
  vi.unstubAllGlobals();
});

describe('makerChatStore.reconcileOpenSessionOrigins (device-link 历史竞速)', () => {
  it('keeps offline cached rows stable through store updates and starts first read when the host returns', async () => {
    const s = sid();
    const cached = dbMessage(s, 'cached', 'Saved answer');
    const getMessages = vi.fn(async () => ({ accountCounter: 0, messages: [cached] }));
    Object.assign(window.electronAPI.deviceLink, { mirrorCache: { getMessages,
      putMessages: vi.fn(async () => ({ ok: true, invalidation: 1 })),
    } });
    seedRemote(s);
    remoteProjectsStore.markDeviceDisconnected(DEVICE_ID);
    const leave = makerChatStore.enterView(s);
    makerChatStore.ensureInitialMessages(s);
    await flush();
    const messages = makerChatStore.getSnapshot(s).messages;
    expect(messages.map((message) => message.clientId)).toEqual([cached.clientId]);
    expect(getMessages).toHaveBeenCalledTimes(2);
    makerChatStore.reconcileOpenSessionOrigins();
    makerChatStore.reconcileOpenSessionOrigins();
    await flush();
    expect(makerChatStore.getSnapshot(s).messages).toBe(messages);
    expect(getMessages).toHaveBeenCalledTimes(2);
    expect(invoke).not.toHaveBeenCalled();
    remoteHistory = [cached, dbMessage(s, 'new', 'New answer')];
    seedRemote(s);
    getRemoteHistoryView(s)?.setNetworkAvailable(true);
    makerChatStore.reconcileOpenSessionOrigins();
    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(DEVICE_ID, 'local-db:messages:list', expect.anything());
      expect(makerChatStore.getSnapshot(s).messages.map((message) => message.clientId)).toContain('client-new');
    });
    leave();
  });
  it('启动竞速:origin 解析后经隧道重载被控端真历史(不再停留本机空库)', async () => {
    const s = sid();
    makerChatStore.ensureInitialMessages(s);
    await flush();
    expect(makerChatStore.getSnapshot(s).historyLoaded).toBe(true);
    expect(makerChatStore.getSnapshot(s).messages).toHaveLength(0);
    expect(invoke).not.toHaveBeenCalledWith(DEVICE_ID, 'local-db:messages:list', expect.anything());

    remoteHistory = [dbMessage(s, 'r1', '被控端的历史消息')];
    seedRemote(s);

    makerChatStore.reconcileOpenSessionOrigins();
    await flush();

    expect(invoke).toHaveBeenCalledWith(DEVICE_ID, 'local-db:messages:list', expect.anything());
    const msgs = makerChatStore.getSnapshot(s).messages;
    expect(msgs).toHaveLength(1);
    expect(msgs[0].clientId).toBe('client-r1');
  });

  it('幂等:来源未变(current === loaded)再次 reconcile 不重复隧道拉取', async () => {
    const s = sid();
    remoteHistory = [dbMessage(s, 'r1', 'x')];
    seedRemote(s);
    makerChatStore.ensureInitialMessages(s);
    await flush();
    const firstCalls = invoke.mock.calls.filter((c) => c[1] === 'local-db:messages:list').length;
    expect(firstCalls).toBe(1);

    makerChatStore.reconcileOpenSessionOrigins();
    await flush();
    const afterCalls = invoke.mock.calls.filter((c) => c[1] === 'local-db:messages:list').length;
    expect(afterCalls).toBe(1);
  });

  it('本机会话:从不注入来源 → reconcile 永不触发隧道(零回归)', async () => {
    const s = sid();
    vi.mocked(messageService.list).mockResolvedValueOnce([dbMessage(s, 'local1', '本机历史')]);
    makerChatStore.ensureInitialMessages(s);
    await flush();
    expect(makerChatStore.getSnapshot(s).messages).toHaveLength(1);

    makerChatStore.reconcileOpenSessionOrigins();
    await flush();
    expect(invoke).not.toHaveBeenCalledWith(DEVICE_ID, 'local-db:messages:list', expect.anything());
  });

  it('设备下线(current 变 undefined)不重载——避免回落本机空库', async () => {
    const s = sid();
    remoteHistory = [dbMessage(s, 'r1', 'x')];
    seedRemote(s);
    makerChatStore.ensureInitialMessages(s);
    await flush();
    expect(makerChatStore.getSnapshot(s).messages).toHaveLength(1);

    remoteProjectsStore.removeDevice(DEVICE_ID);
    makerChatStore.reconcileOpenSessionOrigins();
    await flush();
    expect(makerChatStore.getSnapshot(s).messages).toHaveLength(1);
  });

  it('来源漂移后丢弃旧 sessions:get 响应，避免本机 metadata 覆盖远程状态', async () => {
    const s = sid();
    let resolveStaleMetadata!: (session: unknown) => void;
    vi.mocked(sessionService.get).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveStaleMetadata = resolve;
      }) as never,
    );

    makerChatStore.ensureInitialMessages(s);
    await flush();
    expect(makerChatStore.getSnapshot(s).historyLoaded).toBe(true);

    remoteHistory = [dbMessage(s, 'r1', 'remote')];
    seedRemote(s);
    makerChatStore.reconcileOpenSessionOrigins();
    await flush();

    resolveStaleMetadata({
      agentKind: 'codex',
      remoteHostId: null,
      sdkSessionId: 'stale-local-session',
      fastMode: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
    });
    await flush();

    expect(makerChatStore.getSnapshot(s).agentKind).toBe('claude-code');
    expect(makerChatStore.getSnapshot(s).sdkSessionId).toBeNull();
  });

  it('purge 后丢弃此前发起的旧投影查询', async () => {
    const s = sid();
    let resolveLocalProjection!: (projection: unknown) => void;
    const localProjection = new Promise((resolve) => {
      resolveLocalProjection = resolve;
    });
    vi.stubGlobal('window', {
      electronAPI: {
        maker: {
          input: {
            getProjection: vi.fn().mockReturnValueOnce(localProjection),
          },
        },
        deviceLink: { invoke },
      },
    });

    makerChatStore.ensureInitialMessages(s);
    makerChatStore.purgeSession(s);
    resolveLocalProjection({
      sessionId: s,
      pendingQueue: [],
      steeringQueueClientIds: [],
      queuePaused: false,
      queueExpanded: false,
      queueInteractionLocks: [],
      queueEditLocks: [],
      queueAbortPending: false,
      continuationTurnClientId: 'stale-owner',
      error: null,
      recovery: null,
      errorRetryText: null,
    });
    await flush();

    expect(makerChatStore.getSnapshot(s).continuationTurnClientId).toBeNull();
  });

  it('来源漂移时丢弃旧投影查询，避免旧本机 null 覆盖远程续跑 owner', async () => {
    const s = sid();
    let resolveLocalProjection!: (projection: unknown) => void;
    const localProjection = new Promise((resolve) => {
      resolveLocalProjection = resolve;
    });
    const localGetProjection = vi
      .fn()
      .mockReturnValueOnce(localProjection)
      .mockResolvedValue({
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
      });
    vi.stubGlobal('window', {
      electronAPI: {
        maker: { input: { getProjection: localGetProjection } },
        deviceLink: { invoke },
      },
    });

    makerChatStore.ensureInitialMessages(s);
    seedRemote(s);
    remoteProjectionOwner = 'continue-owner';
    makerChatStore.reconcileOpenSessionOrigins();
    await flush();

    expect(makerChatStore.getSnapshot(s).continuationTurnClientId).toBe('continue-owner');

    resolveLocalProjection({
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
    });
    await flush();

    expect(makerChatStore.getSnapshot(s).continuationTurnClientId).toBe('continue-owner');
  });

  it('未打开且从未加载历史的远程后台会话，reconcileOpenSessionOrigins 不触发远程拉取风暴', async () => {
    const s = sid();
    remoteHistory = [dbMessage(s, 'r1', 'remote')];
    seedRemote(s);
    makerChatStore.mirrorSessionFields(s, { fastMode: true });
    expect(makerChatStore.__hasSessionForTest(s)).toBe(true);

    makerChatStore.reconcileOpenSessionOrigins();
    makerChatStore.reconcileOpenSessionOrigins();
    await flush();

    expect(invoke).not.toHaveBeenCalled();
    expect(makerChatStore.getSnapshot(s).historyLoaded).toBe(false);
    makerChatStore.purgeSession(s);
  });

  it('非当前视图的已加载远程会话在设备断连重连后不主动风暴重载', async () => {
    const s = sid();
    remoteHistory = [dbMessage(s, 'r1', 'initial')];
    seedRemote(s);
    makerChatStore.ensureInitialMessages(s);
    await flush();
    expect(makerChatStore.getSnapshot(s).historyLoaded).toBe(true);
    invoke.mockClear();

    remoteProjectsStore.markDeviceDisconnected(DEVICE_ID);
    makerChatStore.reconcileOpenSessionOrigins();
    seedRemote(s);
    makerChatStore.reconcileOpenSessionOrigins();
    await flush();

    expect(invoke).not.toHaveBeenCalled();
    makerChatStore.purgeSession(s);
  });
});

it('caches a missing forward history channel per device and rechecks it after expiry or a peer reconnect', async () => {
  const firstSession = sid();
  const sameDeviceSession = sid();
  const otherDeviceSession = sid();
  const otherDevice = 'forward-history-device-b';
  const unsupported = new Set([DEVICE_ID]);
  let now = Date.now();
  const time = vi.spyOn(Date, 'now').mockImplementation(() => now);
  let reset: ((event: { deviceId: string }) => void) | undefined;
  let reopened: ((event: { deviceId: string }) => void) | undefined;
  const released = vi.fn();
  const forwardReads: string[] = [];
  const remoteInvoke = async (device: string, channel: string, args: unknown[]) => {
    if (channel === 'local-db:messages:view') return { version: 1, items: [], hasMore: false, nextCursor: null };
    if (channel !== 'local-db:messages:view-after') return invoke(device, channel, args);
    forwardReads.push(device);
    if (unsupported.has(device)) {
      throw new Error("Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'local-db:messages:view-after' not allowed remotely");
    }
    return { version: 1, items: [{
      type: 'messages', key: 'client-target', messages: [dbMessage(String(args[0]), 'target', 'stored text')],
    }], hasMoreOlder: false, prevCursor: null, hasMoreNewer: false, nextNewerCursor: null, reachedStoredEnd: true };
  };
  Object.assign(window.electronAPI, { localDb: { messages: {} } });
  Object.assign(window.electronAPI.deviceLink, {
    invoke: remoteInvoke,
    onPeerLinkReset: (callback: typeof reset) => { reset = callback; return released; },
    onPeerLinkReopened: (callback: typeof reopened) => { reopened = callback; return released; },
  });
  try {
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [firstSession, sameDeviceSession].map((id) => ({ id }) as Session));
    remoteProjectsStore.setDeviceSessions(otherDevice, 'Mac B', [{ id: otherDeviceSession } as Session]);
    makerChatStore.initGlobalListeners({ ownsRemoteAuthRetry: false, ownsRemoteListCache: false });
    const sessions = [firstSession, sameDeviceSession, otherDeviceSession];
    for (const session of sessions) makerChatStore.ensureInitialMessages(session);
    await vi.waitFor(() => {
      expect(sessions.every((session) => getRemoteHistoryView(session)?.getSnapshot().ready)).toBe(true);
    });
    const probe = (session: string) => getRemoteHistoryView(session)!.openReadingWindowFrom(
      { anchorId: 'target', inclusive: true }, (row) => row.id === 'target', () => true,
    );
    await expect(probe(firstSession)).rejects.toThrow('[DEVICE_LINK_CHANNEL_NOT_ALLOWED]');
    unsupported.delete(DEVICE_ID);
    now += 5 * 60_000 - 1;
    await expect(probe(sameDeviceSession)).rejects.toThrow('[CHANNEL_NOT_ALLOWED]');
    await expect(probe(otherDeviceSession)).resolves.toMatchObject({ reachedStoredEnd: true });
    expect(forwardReads).toEqual([DEVICE_ID, otherDevice]);
    now++;
    await expect(probe(sameDeviceSession)).resolves.toMatchObject({ reachedStoredEnd: true });
    expect(forwardReads).toEqual([DEVICE_ID, otherDevice, DEVICE_ID]);
    expect(reset).toBeTypeOf('function');
    expect(reopened).toBeTypeOf('function');
    for (const lifecycle of [reset!, reopened!]) {
      unsupported.add(DEVICE_ID);
      await expect(probe(firstSession)).rejects.toThrow('[DEVICE_LINK_CHANNEL_NOT_ALLOWED]');
      unsupported.delete(DEVICE_ID);
      lifecycle({ deviceId: otherDevice });
      await expect(probe(sameDeviceSession)).rejects.toThrow('[CHANNEL_NOT_ALLOWED]');
      lifecycle({ deviceId: DEVICE_ID });
      await expect(probe(sameDeviceSession)).resolves.toMatchObject({ reachedStoredEnd: true });
    }
    expect(forwardReads).toEqual([DEVICE_ID, otherDevice, DEVICE_ID, DEVICE_ID, DEVICE_ID, DEVICE_ID, DEVICE_ID]);
  } finally {
    makerChatStore.__teardownGlobalListeners();
    for (const session of [firstSession, sameDeviceSession, otherDeviceSession]) makerChatStore.purgeSession(session);
    time.mockRestore();
  }
  expect(released).toHaveBeenCalledTimes(2);
});
