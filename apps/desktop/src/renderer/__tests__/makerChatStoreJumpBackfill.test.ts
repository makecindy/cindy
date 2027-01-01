import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/makerTransport', () => ({
  getSessionFor: vi.fn(async () => ({
    agentKind: 'cc',
    remoteHostId: null,
    sdkSessionId: null,
    contextTokens: 0,
    contextWindow: 0,
    totalCostUsd: 0,
  })),
  listMessagesFor: vi.fn(async () => []),
  aroundMessagesByClientIdFor: vi.fn(async () => []),
  makerApiFor: vi.fn(() => ({
    input: {
      getProjection: vi.fn(async () => Promise.reject(new Error('n/a in test'))),
      clearSession: vi.fn(async () => ({ text: '', images: [], files: [] })),
    },
    closeSession: vi.fn(async () => {}),
    getPendingInteractions: vi.fn(async () => []),
  })),
  isRemoteSession: vi.fn(() => false),
}));

vi.mock('@/lib/sessionService', () => ({
  update: vi.fn(async () => {}),
  get: vi.fn(async () => null),
}));

vi.mock('@/lib/sessionsBus', () => ({
  emitRefresh: vi.fn(),
  emitPatch: vi.fn(),
  onRefresh: vi.fn(() => () => {}),
  onPatch: vi.fn(() => () => {}),
}));

vi.mock('@/lib/userPromptStore', () => ({
  getUserPrompt: () => '',
  getUserPromptRevision: () => undefined,
}));

vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((c: string) => ({ text: c, images: [], files: [] })),
  stringifyUserContent: vi.fn((text: string) => text),
}));

vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (s: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }],
  }),
}));

import { makerChatStore } from '@/lib/makerChatStore';
import { canFocusWithoutJumpLoad } from '@/lib/searchJumpTargeting';
import { aroundMessagesByClientIdFor, isRemoteSession, listMessagesFor } from '@/lib/makerTransport';
import {
  markSessionAutomaticHistoryLoadCompleted,
  restoreSessionAutomaticHistoryLoadAttempts,
} from '@/lib/sessionScrollStore';
import type { Message } from '@/lib/ccAgent.types';

const SID = 'sess-jump-backfill';

let messageCreatedListener: ((raw: unknown) => void) | undefined;

function makeElectronApiStub() {
  const fanOut = () => () => () => {};
  return {
    maker: {
      onEvent: fanOut(),
      onStatusChanged: fanOut(),
      onInputProjection: fanOut(),
      onInteractionRequest: fanOut(),
      onInteractionDismissed: fanOut(),
      input: {
        getProjection: vi.fn(async () => Promise.reject(new Error('n/a in test'))),
      },
    },
    localDb: {
      messages: {
        onCreated: (cb: (raw: unknown) => void) => {
          messageCreatedListener = cb;
          return () => {
            messageCreatedListener = undefined;
          };
        },
      },
    },
    onUsageMessageTurnCost: fanOut(),
  };
}

function serverMessage(over: Partial<Message>): Message {
  return {
    id: over.id ?? over.clientId ?? 'id',
    clientId: over.clientId ?? 'client',
    sessionId: over.sessionId ?? SID,
    role: over.role ?? 'user',
    content: over.content ?? 'hello',
    toolUseId: null,
    agentMeta: null,
    createdAt: over.createdAt ?? '2026-07-25T00:00:00.000Z',
    ...over,
  } as Message;
}

function planToolMessage(over: Partial<Message>): Message {
  const toolUseId = over.toolUseId ?? over.id ?? over.clientId ?? 'plan-tool';
  return serverMessage({
    role: 'tool_use',
    content: {
      toolName: 'update_plan',
      toolUseId,
      input: {
        plan: [{ content: 'Preserve current plan after trim', status: 'in_progress' }],
      },
    },
    toolUseId,
    ...over,
  } as Partial<Message>);
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

function fullPageNewestFirst(): Message[] {
  return Array.from({ length: 100 }, (_, i) =>
    serverMessage({
      id: `mid-${i}`,
      clientId: `mid-${i}`,
      createdAt: new Date(Date.UTC(2026, 6, 25, 12, 0, 0) - i * 60_000).toISOString(),
    }),
  );
}

describe('跳转补齐 — 窗口连续,不留历史空洞', () => {
  beforeEach(() => {
    vi.mocked(listMessagesFor).mockReset();
    vi.mocked(listMessagesFor).mockResolvedValue([]);
    vi.mocked(aroundMessagesByClientIdFor).mockReset();
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValue([]);
    (globalThis as { window?: unknown }).window = { electronAPI: makeElectronApiStub() };
    makerChatStore.initGlobalListeners();
  });

  afterEach(() => {
    makerChatStore.purgeSession(SID);
    makerChatStore.__teardownGlobalListeners();
    delete (globalThis as { window?: unknown }).window;
    vi.clearAllMocks();
  });

  it('certifies raw history for the current visit, not a late previous read', async () => {
    vi.mocked(isRemoteSession).mockReturnValue(true);
    const cached = serverMessage({ clientId: 'cached-tail' });
    const newer = serverMessage({ clientId: 'new-tail', createdAt: '2026-07-25T00:00:01.000Z' });
    const request = () => {
      let resolve!: (rows: Message[]) => void;
      const promise = new Promise<Message[]>(done => { resolve = done; });
      return { promise, resolve };
    };
    const previous = request();
    const current = request();
    const list = vi.mocked(listMessagesFor);
    list.mockResolvedValueOnce([cached]).mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);
    let leave = makerChatStore.enterView(SID);
    try {
      makerChatStore.ensureInitialMessages(SID);
      await vi.waitFor(() => expect(makerChatStore.getSnapshot(SID).historyReadSource).toBe('raw'));
      const reconcile = makerChatStore.reconcileRemoteMessages(SID);
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
      leave();
      expect(makerChatStore.getSnapshot(SID).historyReadSource).toMatchObject({ kind: 'retained' });
      leave = makerChatStore.enterView(SID);
      void makerChatStore.reconcileRemoteMessages(SID);
      previous.resolve([cached]);
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(3));
      expect(makerChatStore.getSnapshot(SID).historyReadSource).toMatchObject({ kind: 'retained' });
      current.resolve([newer, cached]);
      await reconcile;
      expect(makerChatStore.getSnapshot(SID).historyReadSource).toBe('raw');
      expect(makerChatStore.getSnapshot(SID).messages.at(-1)?.clientId).toBe(newer.clientId);
    } finally {
      previous.resolve([cached]);
      current.resolve([newer, cached]);
      leave();
      vi.mocked(isRemoteSession).mockReturnValue(false);
    }
  });

  it('A. 跳转到更早的消息时连续向上翻页,中间历史全部进入窗口', async () => {
    const target = serverMessage({
      id: 'old-target',
      clientId: 'old-target',
      createdAt: '2026-07-23T16:28:30.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    vi.mocked(listMessagesFor)
      .mockResolvedValueOnce(fullPageNewestFirst())
      .mockResolvedValueOnce([target]);

    const result = await makerChatStore.loadAroundMessageClientId(SID, 'old-target', {
      radius: 60,
    });

    expect(result?.clientId).toBe('old-target');

    const ids = makerChatStore.getSnapshot(SID).messages.map((m) => m.clientId);
    expect(ids).toContain('old-target');
    expect(ids).toContain('mid-0');
    expect(ids).toContain('mid-99');
    expect(ids).toHaveLength(101);
    expect(ids[0]).toBe('old-target');

    expect(vi.mocked(listMessagesFor).mock.calls).toHaveLength(2);
    const secondCallOpts = vi.mocked(listMessagesFor).mock.calls[1][1] as { before?: string };
    expect(secondCallOpts.before).toBeTruthy();
  });

  it('B. 目标已在窗口里时不额外翻页', async () => {
    const target = serverMessage({
      id: 'already',
      clientId: 'already',
      createdAt: '2026-07-25T11:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValue([target]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce([target]);

    await makerChatStore.loadAroundMessageClientId(SID, 'already', { radius: 60 });
    expect(vi.mocked(listMessagesFor).mock.calls).toHaveLength(1);

    await makerChatStore.loadAroundMessageClientId(SID, 'already', { radius: 60 });
    expect(vi.mocked(listMessagesFor).mock.calls).toHaveLength(1);
    expect(makerChatStore.getSnapshot(SID).messages.map((m) => m.clientId)).toEqual(['already']);
  });

  it('D. 补齐期间切片被 clear/rewind 重置时,跳转整体作废,不把 around 行 merge 回来', async () => {
    const target = serverMessage({
      id: 'gone',
      clientId: 'gone',
      createdAt: '2026-07-20T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    vi.mocked(listMessagesFor).mockImplementationOnce(async () => {
      const page = fullPageNewestFirst();
      makerChatStore.purgeSession(SID);
      return page;
    });

    const result = await makerChatStore.loadAroundMessageClientId(SID, 'gone', { radius: 60 });

    expect(result).toBeNull();
    expect(makerChatStore.getSnapshot(SID).messages.map((m) => m.clientId)).not.toContain('gone');
    expect(makerChatStore.getSnapshot(SID).isLoadingMore).toBe(false);
  });

  it('E. 已有向上分页在飞行中时让位,不并发抢同一个游标', async () => {
    const seeded = fullPageNewestFirst();
    const inWindow = seeded[50];

    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([inWindow]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce(seeded);
    await makerChatStore.loadAroundMessageClientId(SID, inWindow.clientId, { radius: 60 });
    expect(makerChatStore.getSnapshot(SID).hasMoreMessages).toBe(true);
    expect(makerChatStore.getSnapshot(SID).isLoadingMore).toBe(false);

    let releasePage: (rows: Message[]) => void = () => {};
    vi.mocked(listMessagesFor).mockImplementationOnce(
      () =>
        new Promise<Message[]>((resolve) => {
          releasePage = resolve;
        }),
    );
    makerChatStore.loadOlderMessages(SID);
    await flushMicrotasks();
    expect(makerChatStore.getSnapshot(SID).isLoadingMore).toBe(true);

    const older = serverMessage({
      id: 'older-target',
      clientId: 'older-target',
      createdAt: '2026-07-20T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([older]);
    const callsBefore = vi.mocked(listMessagesFor).mock.calls.length;
    const result = await makerChatStore.loadAroundMessageClientId(SID, 'older-target', {
      radius: 60,
    });

    expect(vi.mocked(listMessagesFor).mock.calls).toHaveLength(callsBefore);
    expect(result?.clientId).toBe('older-target');

    releasePage([]);
    await flushMicrotasks();
  });

  it('C. 翻完历史仍没命中时退回 around 窗口,跳转不失败,且仍允许继续向上翻页', async () => {
    const target = serverMessage({
      id: 'orphan',
      clientId: 'orphan',
      createdAt: '2026-07-20T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce([
      serverMessage({ id: 'tail', clientId: 'tail', createdAt: '2026-07-25T12:00:00.000Z' }),
    ]);

    const result = await makerChatStore.loadAroundMessageClientId(SID, 'orphan', { radius: 60 });

    expect(result?.clientId).toBe('orphan');
    expect(makerChatStore.getSnapshot(SID).messages.map((m) => m.clientId)).toContain('orphan');
    expect(makerChatStore.getSnapshot(SID).isLoadingMore).toBe(false);
    expect(makerChatStore.getSnapshot(SID).hasMoreMessages).toBe(true);
  });

  it('H. covered 时游标推进到 around 窗口更早的边界', async () => {
    const page = fullPageNewestFirst();
    const target = page[page.length - 1];
    const olderNeighbour = serverMessage({
      id: 'older-neighbour',
      clientId: 'older-neighbour',
      createdAt: '2026-07-25T09:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([olderNeighbour, target]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce(page);

    await makerChatStore.loadAroundMessageClientId(SID, target.clientId, { radius: 60 });

    expect(makerChatStore.getSnapshot(SID).oldestMessageId).toBe('older-neighbour');
  });

  it('I. edit-last 本地截断也作废 in-flight 补齐(dropMessagesFromClientId bump epoch)', async () => {
    const target = serverMessage({
      id: 'rewound',
      clientId: 'rewound',
      createdAt: '2026-07-20T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    markSessionAutomaticHistoryLoadCompleted(SID);
    vi.mocked(listMessagesFor).mockImplementationOnce(async () => {
      const page = fullPageNewestFirst();
      makerChatStore.dropMessagesFromClientId(SID, page[page.length - 1].clientId);
      return page;
    });

    const result = await makerChatStore.loadAroundMessageClientId(SID, 'rewound', { radius: 60 });

    expect(result).toBeNull();
    expect(makerChatStore.getSnapshot(SID).messages.map((m) => m.clientId)).not.toContain('rewound');
    expect(restoreSessionAutomaticHistoryLoadAttempts(SID, 5)).toBe(0);
  });

  it('J. 纯文本会话在预算内停手,不会无限翻到几千行', async () => {
    const target = serverMessage({
      id: 'way-back',
      clientId: 'way-back',
      createdAt: '2026-07-01T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    let page = 0;
    vi.mocked(listMessagesFor).mockImplementation(async () => {
      const base = page++;
      return Array.from({ length: 100 }, (_, i) =>
        serverMessage({
          id: `txt-${base}-${i}`,
          clientId: `txt-${base}-${i}`,
          role: i % 2 === 0 ? 'user' : 'assistant',
          createdAt: new Date(
            Date.UTC(2026, 6, 25, 12, 0, 0) - (base * 100 + i) * 60_000,
          ).toISOString(),
        }),
      );
    });

    await makerChatStore.loadAroundMessageClientId(SID, 'way-back', { radius: 60 });

    const calls = vi.mocked(listMessagesFor).mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThanOrEqual(7);
  });

  it('J2. 预算是硬上限:最后一页把 limit 夹到剩余额度,窗口不会被顶出上限', async () => {
    const target = serverMessage({
      id: 'never-reached',
      clientId: 'never-reached',
      createdAt: '2026-07-01T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    let page = 0;
    const requestedLimits: number[] = [];
    vi.mocked(listMessagesFor).mockImplementation(async (_sid, opts) => {
      const limit = (opts as { limit: number }).limit;
      requestedLimits.push(limit);
      const base = page++;
      const trimmed = base === 0;
      const count = trimmed ? Math.min(55, limit) : limit;
      return Array.from({ length: count }, (_, i) =>
        serverMessage({
          id: `cap-${base}-${i}`,
          clientId: `cap-${base}-${i}`,
          createdAt: new Date(
            Date.UTC(2026, 6, 25, 12, 0, 0) - (base * 100 + i) * 60_000,
          ).toISOString(),
          ...(trimmed && i === 0 ? { agentMeta: { remoteRowsTrimmed: true } } : {}),
        }),
      );
    });

    await makerChatStore.loadAroundMessageClientId(SID, 'never-reached', { radius: 60 });

    expect(makerChatStore.getSnapshot(SID).messages.length).toBeLessThanOrEqual(600 + 1);
    expect(requestedLimits.at(-1)).toBeLessThan(100);
  });

  it('K. Agent/Task 类调用按 1:1 计入 item 预算,不按普通工具的 4:1 折算', async () => {
    const target = serverMessage({
      id: 'far-away',
      clientId: 'far-away',
      createdAt: '2026-07-01T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    let page = 0;
    vi.mocked(listMessagesFor).mockImplementation(async () => {
      const base = page++;
      return Array.from({ length: 100 }, (_, i) =>
        serverMessage({
          id: `task-${base}-${i}`,
          clientId: `task-${base}-${i}`,
          role: 'tool_use',
          content: JSON.stringify({ toolName: 'Task', input: { description: '子任务' } }),
          createdAt: new Date(
            Date.UTC(2026, 6, 25, 12, 0, 0) - (base * 100 + i) * 60_000,
          ).toISOString(),
        }),
      );
    });

    await makerChatStore.loadAroundMessageClientId(SID, 'far-away', { radius: 60 });

    const calls = vi.mocked(listMessagesFor).mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThanOrEqual(7);
  });

  it('L. 补齐请求 reject 且切片已被重置时,跳转作废而不是当成可重试失败', async () => {
    const target = serverMessage({
      id: 'stale-on-error',
      clientId: 'stale-on-error',
      createdAt: '2026-07-20T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    vi.mocked(listMessagesFor).mockImplementationOnce(async () => {
      makerChatStore.purgeSession(SID);
      throw new Error('[REMOTE] relay down');
    });

    const result = await makerChatStore.loadAroundMessageClientId(SID, 'stale-on-error', {
      radius: 60,
    });

    expect(result).toBeNull();
    expect(makerChatStore.getSnapshot(SID).messages.map((m) => m.clientId)).not.toContain(
      'stale-on-error',
    );
  });

  it('M. 被间隔切开的孤立工具调用按 1:1 计入预算,不按 4:1 折算', async () => {
    const target = serverMessage({
      id: 'deep',
      clientId: 'deep',
      createdAt: '2026-07-01T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    let page = 0;
    vi.mocked(listMessagesFor).mockImplementation(async () => {
      const base = page++;
      return Array.from({ length: 100 }, (_, i) =>
        serverMessage({
          id: `far-${base}-${i}`,
          clientId: `far-${base}-${i}`,
          role: 'tool_use',
          content: JSON.stringify({ toolName: 'Bash', input: { command: 'ls' } }),
          createdAt: new Date(
            Date.UTC(2026, 6, 25, 12, 0, 0) - (base * 100 + i) * 3600_000,
          ).toISOString(),
        }),
      );
    });

    await makerChatStore.loadAroundMessageClientId(SID, 'deep', { radius: 60 });

    const calls = vi.mocked(listMessagesFor).mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThanOrEqual(7);
  });

  it('N. 任何 role 的行都按 1:1 计入预算,预算是渲染量的上界', async () => {
    const target = serverMessage({
      id: 'dense',
      clientId: 'dense',
      createdAt: '2026-07-01T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    let page = 0;
    vi.mocked(listMessagesFor).mockImplementation(async () => {
      const base = page++;
      return Array.from({ length: 100 }, (_, i) =>
        serverMessage({
          id: `dense-${base}-${i}`,
          clientId: `dense-${base}-${i}`,
          role: 'tool_use',
          content: JSON.stringify({ toolName: 'Bash', input: { command: 'ls' } }),
          createdAt: new Date(
            Date.UTC(2026, 6, 25, 12, 0, 0) - (base * 100 + i) * 10_000,
          ).toISOString(),
        }),
      );
    });

    await makerChatStore.loadAroundMessageClientId(SID, 'dense', { radius: 60 });

    const calls = vi.mocked(listMessagesFor).mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThanOrEqual(7);
  });

  it('O. edit-last 截断与 /clear 都自己释放分页锁,不把翻页永久卡死', async () => {
    const seeded = fullPageNewestFirst();
    const inWindow = seeded[50];
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([inWindow]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce(seeded);
    await makerChatStore.loadAroundMessageClientId(SID, inWindow.clientId, { radius: 60 });

    let releasePage: (rows: Message[]) => void = () => {};
    vi.mocked(listMessagesFor).mockImplementationOnce(
      () =>
        new Promise<Message[]>((resolve) => {
          releasePage = resolve;
        }),
    );
    makerChatStore.loadOlderMessages(SID);
    await flushMicrotasks();
    expect(makerChatStore.getSnapshot(SID).isLoadingMore).toBe(true);

    makerChatStore.dropMessagesFromClientId(SID, seeded[10].clientId);
    expect(makerChatStore.getSnapshot(SID).isLoadingMore).toBe(false);

    releasePage([]);
    await flushMicrotasks();
    expect(makerChatStore.getSnapshot(SID).isLoadingMore).toBe(false);
  });

  it('P. ghost_call 与未知工具名都按 1:1 计入预算(白名单口径)', async () => {
    const target = serverMessage({
      id: 'cards-deep',
      clientId: 'cards-deep',
      createdAt: '2026-07-01T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    let page = 0;
    vi.mocked(listMessagesFor).mockImplementation(async () => {
      const base = page++;
      return Array.from({ length: 100 }, (_, i) =>
        serverMessage({
          id: `gc-${base}-${i}`,
          clientId: `gc-${base}-${i}`,
          role: 'tool_use',
          content: JSON.stringify({
            toolName: 'mcp__cindy__ghost_call',
            input: { ghostId: 'g1' },
          }),
          createdAt: new Date(
            Date.UTC(2026, 6, 25, 12, 0, 0) - (base * 100 + i) * 10_000,
          ).toISOString(),
        }),
      );
    });

    await makerChatStore.loadAroundMessageClientId(SID, 'cards-deep', { radius: 60 });

    const calls = vi.mocked(listMessagesFor).mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThanOrEqual(7);
  });

  it('Q. 锁被占用时即便目标已在窗口内也让位,不写游标', async () => {
    const seeded = fullPageNewestFirst();
    const inWindow = seeded[50];
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([inWindow]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce(seeded);
    await makerChatStore.loadAroundMessageClientId(SID, inWindow.clientId, { radius: 60 });

    let releasePage: (rows: Message[]) => void = () => {};
    vi.mocked(listMessagesFor).mockImplementationOnce(
      () =>
        new Promise<Message[]>((resolve) => {
          releasePage = resolve;
        }),
    );
    makerChatStore.loadOlderMessages(SID);
    await flushMicrotasks();
    expect(makerChatStore.getSnapshot(SID).isLoadingMore).toBe(true);

    const cursorBefore = makerChatStore.getSnapshot(SID).oldestMessageId;
    const olderNeighbour = serverMessage({
      id: 'q-older',
      clientId: 'q-older',
      createdAt: '2026-07-19T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([olderNeighbour, inWindow]);
    await makerChatStore.loadAroundMessageClientId(SID, inWindow.clientId, { radius: 60 });

    expect(makerChatStore.getSnapshot(SID).oldestMessageId).toBe(cursorBefore);
    expect(makerChatStore.getSnapshot(SID).isLoadingMore).toBe(true);

    releasePage([]);
    await flushMicrotasks();
  });

  it('R. 补齐 await 期间被重置,跳转作废(命中 backfill 内部的代际检查)', async () => {
    const target = serverMessage({
      id: 'gap-victim',
      clientId: 'gap-victim',
      createdAt: '2026-07-20T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    vi.mocked(listMessagesFor).mockImplementationOnce(async () => {
      void Promise.resolve().then(() => makerChatStore.purgeSession(SID));
      return [target];
    });

    const result = await makerChatStore.loadAroundMessageClientId(SID, 'gap-victim', {
      radius: 60,
    });

    expect(result).toBeNull();
    expect(makerChatStore.getSnapshot(SID).messages.map((m) => m.clientId)).not.toContain(
      'gap-victim',
    );
  });

  it('S. 删除推送只涉及窗口外的行时也要放锁,不把翻页永久卡死', async () => {
    const seeded = fullPageNewestFirst();
    const inWindow = seeded[50];
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([inWindow]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce(seeded);
    await makerChatStore.loadAroundMessageClientId(SID, inWindow.clientId, { radius: 60 });

    let releasePage: (rows: Message[]) => void = () => {};
    vi.mocked(listMessagesFor).mockImplementationOnce(
      () =>
        new Promise<Message[]>((resolve) => {
          releasePage = resolve;
        }),
    );
    makerChatStore.loadOlderMessages(SID);
    await flushMicrotasks();
    expect(makerChatStore.getSnapshot(SID).isLoadingMore).toBe(true);

    makerChatStore.removeMessagesByClientIds(SID, ['not-in-this-window']);
    expect(makerChatStore.getSnapshot(SID).isLoadingMore).toBe(false);

    releasePage([]);
    await flushMicrotasks();
    expect(makerChatStore.getSnapshot(SID).isLoadingMore).toBe(false);
  });

  it('T. 退回 around 窗口后再跳同一目标会重新补齐,不被成员判定短路', async () => {
    const target = serverMessage({
      id: 'island',
      clientId: 'island',
      createdAt: '2026-07-20T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce([
      serverMessage({ id: 'tail', clientId: 'tail', createdAt: '2026-07-25T12:00:00.000Z' }),
    ]);
    await makerChatStore.loadAroundMessageClientId(SID, 'island', { radius: 60 });
    expect(makerChatStore.getSnapshot(SID).messages.map((m) => m.clientId)).toContain('island');

    expect(makerChatStore.getSnapshot(SID).historyWindowIslands).toHaveLength(1);

    const callsBefore = vi.mocked(listMessagesFor).mock.calls.length;
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce([
      serverMessage({ id: 'noise', clientId: 'noise', createdAt: '2026-07-24T00:00:00.000Z' }),
    ]);
    await makerChatStore.loadAroundMessageClientId(SID, 'island', { radius: 60 });

    expect(vi.mocked(listMessagesFor).mock.calls.length).toBeGreaterThan(callsBefore);
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands).toHaveLength(1);

    const callsBefore3 = vi.mocked(listMessagesFor).mock.calls.length;
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce([target]);
    const found = await makerChatStore.loadAroundMessageClientId(SID, 'island', { radius: 60 });
    expect(found?.clientId).toBe('island');
    expect(vi.mocked(listMessagesFor).mock.calls.length).toBeGreaterThan(callsBefore3);
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands).toHaveLength(0);
    expect(makerChatStore.getSnapshot(SID).messages.map((m) => m.clientId)).toEqual([
      'island',
      'noise',
      'tail',
    ]);
    makerChatStore.reloadMessages(SID);
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands).toHaveLength(0);
  });

  it('U. 预算对照窗口总量,连续多次跳转不会各自重新起算', async () => {
    const target = serverMessage({
      id: 'never-found',
      clientId: 'never-found',
      createdAt: '2026-07-01T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValue([target]);
    let page = 0;
    vi.mocked(listMessagesFor).mockImplementation(async () => {
      const base = page++;
      return Array.from({ length: 100 }, (_, i) =>
        serverMessage({
          id: `u-${base}-${i}`,
          clientId: `u-${base}-${i}`,
          createdAt: new Date(
            Date.UTC(2026, 6, 25, 12, 0, 0) - (base * 100 + i) * 60_000,
          ).toISOString(),
        }),
      );
    });

    await makerChatStore.loadAroundMessageClientId(SID, 'never-found', { radius: 60 });
    const sizeAfterFirst = makerChatStore.getSnapshot(SID).messages.length;
    expect(sizeAfterFirst).toBeGreaterThan(0);

    const callsBefore = vi.mocked(listMessagesFor).mock.calls.length;
    await makerChatStore.loadAroundMessageClientId(SID, 'never-found', { radius: 60 });
    const extraCalls = vi.mocked(listMessagesFor).mock.calls.length - callsBefore;

    expect(extraCalls).toBe(0);
    expect(makerChatStore.getSnapshot(SID).messages.length).toBeLessThanOrEqual(650);
  });

  it('V. edit-last 的目标已不在切片里时也放锁', async () => {
    const seeded = fullPageNewestFirst();
    const inWindow = seeded[50];
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([inWindow]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce(seeded);
    await makerChatStore.loadAroundMessageClientId(SID, inWindow.clientId, { radius: 60 });

    let releasePage: (rows: Message[]) => void = () => {};
    vi.mocked(listMessagesFor).mockImplementationOnce(
      () =>
        new Promise<Message[]>((resolve) => {
          releasePage = resolve;
        }),
    );
    makerChatStore.loadOlderMessages(SID);
    await flushMicrotasks();
    expect(makerChatStore.getSnapshot(SID).isLoadingMore).toBe(true);

    makerChatStore.dropMessagesFromClientId(SID, 'never-existed');
    expect(makerChatStore.getSnapshot(SID).isLoadingMore).toBe(false);

    releasePage([]);
    await flushMicrotasks();
  });

  it('W. 已有连续窗口时,退回孤岛不推进游标(否则缺失区间再也拉不回来)', async () => {
    const seeded = fullPageNewestFirst();
    const inWindow = seeded[50];
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([inWindow]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce(seeded);
    await makerChatStore.loadAroundMessageClientId(SID, inWindow.clientId, { radius: 60 });
    const contiguousCursor = makerChatStore.getSnapshot(SID).oldestMessageId;
    expect(contiguousCursor).toBeTruthy();

    const farTarget = serverMessage({
      id: 'far-island',
      clientId: 'far-island',
      createdAt: '2026-07-01T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([farTarget]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce([
      serverMessage({ id: 'one', clientId: 'one', createdAt: '2026-07-24T00:00:00.000Z' }),
    ]);
    await makerChatStore.loadAroundMessageClientId(SID, 'far-island', { radius: 60 });

    expect(makerChatStore.getSnapshot(SID).messages.map((m) => m.clientId)).toContain('far-island');
    expect(makerChatStore.getSnapshot(SID).oldestMessageId).not.toBe('far-island');
  });

  it('F. 让位时不释放别人的分页锁', async () => {
    const seeded = fullPageNewestFirst();
    const inWindow = seeded[50];
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([inWindow]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce(seeded);
    await makerChatStore.loadAroundMessageClientId(SID, inWindow.clientId, { radius: 60 });

    let releasePage: (rows: Message[]) => void = () => {};
    vi.mocked(listMessagesFor).mockImplementationOnce(
      () =>
        new Promise<Message[]>((resolve) => {
          releasePage = resolve;
        }),
    );
    makerChatStore.loadOlderMessages(SID);
    await flushMicrotasks();
    expect(makerChatStore.getSnapshot(SID).isLoadingMore).toBe(true);

    const cursorBefore = makerChatStore.getSnapshot(SID).oldestMessageId;
    const hasMoreBefore = makerChatStore.getSnapshot(SID).hasMoreMessages;
    const older = serverMessage({
      id: 'older2',
      clientId: 'older2',
      createdAt: '2026-07-20T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([older]);
    await makerChatStore.loadAroundMessageClientId(SID, 'older2', { radius: 60 });

    expect(makerChatStore.getSnapshot(SID).isLoadingMore).toBe(true);
    expect(makerChatStore.getSnapshot(SID).oldestMessageId).toBe(cursorBefore);
    expect(makerChatStore.getSnapshot(SID).hasMoreMessages).toBe(hasMoreBefore);
    expect(makerChatStore.getSnapshot(SID).messages.map((m) => m.clientId)).toContain('older2');

    releasePage([]);
    await flushMicrotasks();
    expect(makerChatStore.getSnapshot(SID).isLoadingMore).toBe(false);
  });

  it('G. around 请求飞行期间切片被重置时,跳转作废(epoch 在请求前快照)', async () => {
    const target = serverMessage({
      id: 'stale',
      clientId: 'stale',
      createdAt: '2026-07-20T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockImplementationOnce(async () => {
      makerChatStore.purgeSession(SID);
      return [target];
    });

    const result = await makerChatStore.loadAroundMessageClientId(SID, 'stale', { radius: 60 });

    expect(result).toBeNull();
    expect(makerChatStore.getSnapshot(SID).messages.map((m) => m.clientId)).not.toContain('stale');
  });

  it('Z. busy 让位时 around 一行没新增,不得凭空记上孤岛', async () => {
    const seeded = fullPageNewestFirst();
    const inWindow = seeded[50];

    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([inWindow]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce(seeded);
    await makerChatStore.loadAroundMessageClientId(SID, inWindow.clientId, { radius: 60 });
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands.length).toBe(0);
    const windowSize = makerChatStore.getSnapshot(SID).messages.length;

    let releasePage: (rows: Message[]) => void = () => {};
    vi.mocked(listMessagesFor).mockImplementationOnce(
      () =>
        new Promise<Message[]>((resolve) => {
          releasePage = resolve;
        }),
    );
    makerChatStore.loadOlderMessages(SID);
    await flushMicrotasks();
    expect(makerChatStore.getSnapshot(SID).isLoadingMore).toBe(true);

    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([seeded[49], inWindow]);
    await makerChatStore.loadAroundMessageClientId(SID, inWindow.clientId, { radius: 60 });

    expect(makerChatStore.getSnapshot(SID).messages).toHaveLength(windowSize);
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands.length).toBe(0);

    releasePage([]);
    await flushMicrotasks();
    expect(makerChatStore.getSnapshot(SID).isLoadingMore).toBe(false);
  });

  it('J6. 补齐页只补缺行,不用旧快照 hydrate 已有的行(不盖掉飞行期间的 live 更新)', async () => {
    const liveRow = serverMessage({
      id: 'tool-row',
      clientId: 'tool-row',
      role: 'tool_result',
      content: 'live final content',
      createdAt: '2026-07-25T12:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([liveRow]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce([liveRow]);
    await makerChatStore.loadAroundMessageClientId(SID, 'tool-row', { radius: 60 });
    expect(
      makerChatStore.getSnapshot(SID).messages.find((m) => m.clientId === 'tool-row')?.content,
    ).toBe('live final content');

    const target = serverMessage({
      id: 'deep-target',
      clientId: 'deep-target',
      createdAt: '2026-07-20T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce([
      { ...liveRow, content: 'stale snapshot content' },
    ]);
    await makerChatStore.loadAroundMessageClientId(SID, 'deep-target', { radius: 60 });

    expect(
      makerChatStore.getSnapshot(SID).messages.find((m) => m.clientId === 'tool-row')?.content,
    ).toBe('live final content');
    expect(makerChatStore.getSnapshot(SID).messages.map((m) => m.clientId)).toContain(
      'deep-target',
    );
  });

  it('J7. around 提交只 hydrate 跳转目标,不用陈旧快照盖掉窗口里其它行', async () => {
    const other = serverMessage({
      id: 'other-row',
      clientId: 'other-row',
      role: 'tool_result',
      content: 'live final content',
      createdAt: '2026-07-25T12:00:00.000Z',
    });
    const target = serverMessage({
      id: 'jump-target',
      clientId: 'jump-target',
      role: 'tool_result',
      content: 'stale local content',
      createdAt: '2026-07-25T11:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target, other]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce([target, other]);
    await makerChatStore.loadAroundMessageClientId(SID, 'other-row', { radius: 60 });
    expect(
      makerChatStore.getSnapshot(SID).messages.find((m) => m.clientId === 'other-row')?.content,
    ).toBe('live final content');

    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([
      { ...target, content: 'authoritative target content' },
      { ...other, content: 'stale other content' },
    ]);
    await makerChatStore.loadAroundMessageClientId(SID, 'jump-target', { radius: 60 });

    const snap = makerChatStore.getSnapshot(SID);
    expect(snap.messages.find((m) => m.clientId === 'jump-target')?.content).toBe(
      'authoritative target content',
    );
    expect(snap.messages.find((m) => m.clientId === 'other-row')?.content).toBe(
      'live final content',
    );
  });

  it('J8. 跳转期间目标行被 live 更新过时,around 快照也不许 hydrate 它', async () => {
    const target = serverMessage({
      id: 'live-target',
      clientId: 'live-target',
      role: 'assistant',
      content: 'content when around was fetched',
      createdAt: '2026-07-25T11:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce([target]);
    await makerChatStore.loadAroundMessageClientId(SID, 'live-target', { radius: 60 });

    const island = serverMessage({
      id: 'island-row',
      clientId: 'island-row',
      createdAt: '2026-07-01T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([island]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce([]);
    await makerChatStore.loadAroundMessageClientId(SID, 'island-row', { radius: 60 });
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands.length).toBeGreaterThan(0);

    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    let releasePage: (rows: Message[]) => void = () => {};
    vi.mocked(listMessagesFor).mockImplementationOnce(
      () =>
        new Promise<Message[]>((resolve) => {
          releasePage = resolve;
        }),
    );
    const jump = makerChatStore.loadAroundMessageClientId(SID, 'live-target', { radius: 60 });
    await flushMicrotasks();

    messageCreatedListener?.({
      sessionId: SID,
      message: { ...target, content: 'live newer content' },
    });
    expect(
      makerChatStore.getSnapshot(SID).messages.find((m) => m.clientId === 'live-target')?.content,
    ).toBe('live newer content');

    releasePage([]);
    await jump;
    await flushMicrotasks();

    expect(
      makerChatStore.getSnapshot(SID).messages.find((m) => m.clientId === 'live-target')?.content,
    ).toBe('live newer content');
  });

  it('J9. 跳转期间目标行才被 push 补进来时,同样不许用陈旧 around 快照 hydrate 它', async () => {
    const target = serverMessage({
      id: 'arrived-target',
      clientId: 'arrived-target',
      role: 'assistant',
      content: 'content in the around snapshot',
      createdAt: '2026-07-25T11:00:00.000Z',
    });
    const island = serverMessage({
      id: 'island-row',
      clientId: 'island-row',
      createdAt: '2026-07-01T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([island]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce([]);
    await makerChatStore.loadAroundMessageClientId(SID, 'island-row', { radius: 60 });
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands.length).toBeGreaterThan(0);
    expect(
      makerChatStore.getSnapshot(SID).messages.some((m) => m.clientId === 'arrived-target'),
    ).toBe(false);

    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    let releasePage: (rows: Message[]) => void = () => {};
    vi.mocked(listMessagesFor).mockImplementationOnce(
      () =>
        new Promise<Message[]>((resolve) => {
          releasePage = resolve;
        }),
    );
    const jump = makerChatStore.loadAroundMessageClientId(SID, 'arrived-target', { radius: 60 });
    await flushMicrotasks();

    messageCreatedListener?.({
      sessionId: SID,
      message: { ...target, content: 'live newer content' },
    });
    releasePage([]);
    await jump;
    await flushMicrotasks();

    expect(
      makerChatStore.getSnapshot(SID).messages.find((m) => m.clientId === 'arrived-target')?.content,
    ).toBe('live newer content');
  });

  it('J6b. addOnly 只影响"已有的行",缺行照补(merge 契约直测)', () => {
    const existing = [
      { clientId: 'a', role: 'assistant' as const, content: 'live', createdAt: '2026-07-25T12:00:00.000Z' },
    ];
    const server = [
      { clientId: 'a', role: 'assistant' as const, content: 'stale', createdAt: '2026-07-25T12:00:00.000Z' },
      { clientId: 'b', role: 'assistant' as const, content: 'new row', createdAt: '2026-07-25T11:00:00.000Z' },
    ];
    const addOnly = makerChatStore.__mergeMessagesForTest(server, existing, { addOnly: true }, 'newest-first');
    expect(addOnly.find((m) => m.clientId === 'a')?.content).toBe('live');
    expect(addOnly.map((m) => m.clientId)).toContain('b');
    const hydrated = makerChatStore.__mergeMessagesForTest(server, existing, {}, 'newest-first');
    expect(hydrated.find((m) => m.clientId === 'a')?.content).toBe('stale');
  });

  it('J5. 成员快速通道不写分页状态(它没有置过锁,游标 / hasMore / 锁都不归它)', async () => {
    const seeded = fullPageNewestFirst();
    const inWindow = seeded[50];

    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([inWindow]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce(seeded);
    await makerChatStore.loadAroundMessageClientId(SID, inWindow.clientId, { radius: 60 });
    const before = makerChatStore.getSnapshot(SID);
    expect(before.historyWindowIslands.length).toBe(0);
    const cursorBefore = before.oldestMessageId;
    const hasMoreBefore = before.hasMoreMessages;
    const callsBefore = vi.mocked(listMessagesFor).mock.calls.length;

    const olderNeighbour = serverMessage({
      id: 'older-neighbour',
      clientId: 'older-neighbour',
      createdAt: '2026-07-01T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([olderNeighbour, inWindow]);
    await makerChatStore.loadAroundMessageClientId(SID, inWindow.clientId, { radius: 60 });

    expect(vi.mocked(listMessagesFor).mock.calls).toHaveLength(callsBefore);
    expect(makerChatStore.getSnapshot(SID).messages.map((m) => m.clientId)).toContain(
      'older-neighbour',
    );
    expect(makerChatStore.getSnapshot(SID).oldestMessageId).toBe(cursorBefore);
    expect(makerChatStore.getSnapshot(SID).hasMoreMessages).toBe(hasMoreBefore);
  });

  it('J4. 分页锁一路持有到 around 提交,中途不出现"锁已开但窗口未提交"的空档', async () => {
    const target = serverMessage({
      id: 'held-lock',
      clientId: 'held-lock',
      createdAt: '2026-07-20T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce([]);

    const seen: { loading: boolean; hasTarget: boolean }[] = [];
    const unsubscribe = makerChatStore.subscribe(SID, () => {
      const snap = makerChatStore.getSnapshot(SID);
      seen.push({
        loading: snap.isLoadingMore,
        hasTarget: snap.messages.some((m) => m.clientId === 'held-lock'),
      });
    });

    await makerChatStore.loadAroundMessageClientId(SID, 'held-lock', { radius: 60 });
    unsubscribe();

    expect(seen.some((entry) => entry.loading)).toBe(true);
    const firstReleased = seen.find((entry) => !entry.loading);
    expect(firstReleased).toBeDefined();
    expect(firstReleased?.hasTarget).toBe(true);
    expect(makerChatStore.getSnapshot(SID).isLoadingMore).toBe(false);
  });

  it('J3. fallback 一行都没加进来时,不把已确证的 hasMoreMessages 翻回 true', async () => {
    const target = serverMessage({
      id: 'only-row',
      clientId: 'only-row',
      createdAt: '2026-07-20T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValue([target]);
    vi.mocked(listMessagesFor).mockResolvedValue([]);
    await makerChatStore.loadAroundMessageClientId(SID, 'only-row', { radius: 60 });
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands.length).toBeGreaterThan(0);
    expect(makerChatStore.getSnapshot(SID).hasMoreMessages).toBe(true);

    await makerChatStore.loadAroundMessageClientId(SID, 'only-row', { radius: 60 });

    expect(makerChatStore.getSnapshot(SID).messages).toHaveLength(1);
    expect(makerChatStore.getSnapshot(SID).hasMoreMessages).toBe(false);
  });

  it('Y. 超长裁剪:整座被裁掉的孤岛随洞消失,保留的连续尾段恢复主段', async () => {
    const target = serverMessage({
      id: 'island-trim',
      clientId: 'island-trim',
      createdAt: '2026-07-01T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    let page = 0;
    vi.mocked(listMessagesFor).mockImplementation(async () => {
      const base = page++;
      return Array.from({ length: 100 }, (_, i) =>
        serverMessage({
          id: `trim-${base}-${i}`,
          clientId: `trim-${base}-${i}`,
          createdAt: new Date(Date.UTC(2026, 6, 20) - (base * 100 + i) * 60_000).toISOString(),
        }),
      );
    });
    await makerChatStore.loadAroundMessageClientId(SID, 'island-trim', { radius: 60 });
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands.length).toBeGreaterThan(0);
    expect(makerChatStore.getSnapshot(SID).messages.length).toBeGreaterThan(300);
    markSessionAutomaticHistoryLoadCompleted(SID);

    const leave = makerChatStore.enterView(SID);
    leave();

    expect(makerChatStore.getSnapshot(SID).messages).toHaveLength(200);
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands).toHaveLength(0);
    const retained = makerChatStore.getSnapshot(SID).messages;
    expect(canFocusWithoutJumpLoad(makerChatStore.getSnapshot(SID), retained[0].clientId)).toBe(
      true,
    );
    expect(restoreSessionAutomaticHistoryLoadAttempts(SID, 5)).toBe(5);
  });

  it('Y2. 超长裁剪丢掉当前计划边界时,仍保留 historyLoaded,不把打开路径打回全量首拉', async () => {
    const oldPlan = planToolMessage({
      id: 'trimmed-plan',
      clientId: 'trimmed-plan',
      createdAt: '2026-07-24T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([oldPlan]);
    let page = 0;
    vi.mocked(listMessagesFor).mockImplementation(async () => {
      const base = page++;
      return Array.from({ length: 100 }, (_, i) =>
        serverMessage({
          id: `post-plan-${base}-${i}`,
          clientId: `post-plan-${base}-${i}`,
          createdAt: new Date(
            Date.UTC(2026, 6, 25, 12, 0, 0) - (base * 100 + i) * 60_000,
          ).toISOString(),
        }),
      );
    });
    await makerChatStore.loadAroundMessageClientId(SID, 'trimmed-plan', { radius: 60 });
    expect(makerChatStore.getSnapshot(SID).messages.length).toBeGreaterThan(300);
    expect(makerChatStore.getSnapshot(SID).historyLoaded).toBe(true);

    const leave = makerChatStore.enterView(SID);
    leave();

    const snapshot = makerChatStore.getSnapshot(SID);
    expect(snapshot.messages).toHaveLength(200);
    expect(snapshot.messages.some((message) => message.clientId === 'trimmed-plan')).toBe(false);
    expect(snapshot.historyLoaded).toBe(true);
  });

  it('Y3. 裁剪后窗口仍含孤岛时,空闲补页从最新连续尾段下沿填缺口,不从孤岛往更老处翻', async () => {
    const island = Array.from({ length: 260 }, (_, i) =>
      serverMessage({
        id: `island-${String(i).padStart(3, '0')}`,
        clientId: `island-${String(i).padStart(3, '0')}`,
        createdAt: new Date(Date.UTC(2026, 6, 1, 0, 0, 0) + i * 1000).toISOString(),
      }),
    );
    const newestTail = Array.from({ length: 50 }, (_, i) =>
      serverMessage({
        id: `tail-${String(i).padStart(2, '0')}`,
        clientId: `tail-${String(i).padStart(2, '0')}`,
        createdAt: new Date(Date.UTC(2026, 6, 25, 12, 0, 0) - i * 60_000).toISOString(),
      }),
    );
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce(island);
    vi.mocked(listMessagesFor).mockResolvedValueOnce(newestTail);

    await makerChatStore.loadAroundMessageClientId(SID, 'island-000', { radius: 60 });
    expect(makerChatStore.getSnapshot(SID).messages.length).toBeGreaterThan(300);
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands.length).toBeGreaterThan(0);
    const contiguousCursor = makerChatStore.getSnapshot(SID).oldestMessageId;
    expect(contiguousCursor).toBe('tail-49');
    markSessionAutomaticHistoryLoadCompleted(SID);

    const leave = makerChatStore.enterView(SID);
    leave();

    const trimmed = makerChatStore.getSnapshot(SID);
    expect(trimmed.messages).toHaveLength(200);
    expect(trimmed.historyWindowIslands.length).toBeGreaterThan(0);
    expect(trimmed.historyLoaded).toBe(true);
    expect(trimmed.messages[0]?.clientId.startsWith('island-')).toBe(true);
    expect(trimmed.messages.some((message) => message.clientId === 'tail-49')).toBe(true);
    expect(trimmed.oldestMessageId).toBe(contiguousCursor);

    vi.mocked(listMessagesFor).mockClear();
    vi.mocked(listMessagesFor).mockResolvedValueOnce([
      planToolMessage({
        id: 'gap-plan',
        clientId: 'gap-plan',
        createdAt: '2026-07-10T12:00:00.000Z',
      }),
    ]);
    await makerChatStore.loadOlderMessages(SID, false, 1);

    expect(listMessagesFor).toHaveBeenCalledWith(SID, { limit: 50, before: 'tail-49' });
    expect(listMessagesFor).not.toHaveBeenCalledWith(
      SID,
      expect.objectContaining({ beforeTs: expect.any(Number) }),
    );
    expect(
      makerChatStore.getSnapshot(SID).messages.some((message) => message.clientId === 'gap-plan'),
    ).toBe(true);
  });

  it('Y4. 孤岛与尾段间隔不足 HISTORY_GAP_SPLIT_MS 时,裁剪仍保留结构化游标', async () => {
    const island = Array.from({ length: 260 }, (_, i) =>
      serverMessage({
        id: `near-island-${String(i).padStart(3, '0')}`,
        clientId: `near-island-${String(i).padStart(3, '0')}`,
        createdAt: new Date(Date.UTC(2026, 6, 25, 11, 40, 0) + i * 1000).toISOString(),
      }),
    );
    const newestTail = Array.from({ length: 50 }, (_, i) =>
      serverMessage({
        id: `near-tail-${String(i).padStart(2, '0')}`,
        clientId: `near-tail-${String(i).padStart(2, '0')}`,
        createdAt: new Date(Date.UTC(2026, 6, 25, 12, 0, 0) - i * 5_000).toISOString(),
      }),
    );
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce(island);
    vi.mocked(listMessagesFor).mockResolvedValueOnce(newestTail);

    await makerChatStore.loadAroundMessageClientId(SID, 'near-island-000', { radius: 60 });
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands.length).toBeGreaterThan(0);
    const contiguousCursor = makerChatStore.getSnapshot(SID).oldestMessageId;
    expect(contiguousCursor).toBe('near-tail-49');
    markSessionAutomaticHistoryLoadCompleted(SID);

    const leave = makerChatStore.enterView(SID);
    leave();

    const trimmed = makerChatStore.getSnapshot(SID);
    expect(trimmed.messages).toHaveLength(200);
    expect(trimmed.oldestMessageId).toBe(contiguousCursor);
    expect(trimmed.messages[0]?.clientId.startsWith('near-island-')).toBe(true);
  });

  it('X. /clear 清空窗口时一并清掉孤岛标记,不把会话永久钉在"不连续"', async () => {
    const target = serverMessage({
      id: 'island-clear',
      clientId: 'island-clear',
      createdAt: '2026-07-20T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce([
      serverMessage({ id: 'tail-c', clientId: 'tail-c', createdAt: '2026-07-25T12:00:00.000Z' }),
    ]);
    await makerChatStore.loadAroundMessageClientId(SID, 'island-clear', { radius: 60 });
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands.length).toBeGreaterThan(0);

    makerChatStore.clearSession(SID);
    await flushMicrotasks();

    expect(makerChatStore.getSnapshot(SID).messages).toHaveLength(0);
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands.length).toBe(0);
  });

  it('T2. 两孤岛序列:补齐只收口被跨过的那座,更早的孤岛保留;再跳它仍走补齐', async () => {
    const seeded = fullPageNewestFirst();
    const inWindow = seeded[50];
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([inWindow]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce(seeded);
    await makerChatStore.loadAroundMessageClientId(SID, inWindow.clientId, { radius: 60 });
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands).toHaveLength(0);

    const near = serverMessage({
      id: 'near-island-2',
      clientId: 'near-island-2',
      createdAt: '2026-07-20T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([near]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce([
      serverMessage({
        id: 'noise-near-2',
        clientId: 'noise-near-2',
        createdAt: '2026-07-24T00:00:00.000Z',
      }),
    ]);
    await makerChatStore.loadAroundMessageClientId(SID, near.clientId, { radius: 60 });
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands).toHaveLength(1);

    const far = serverMessage({
      id: 'far-island-2',
      clientId: 'far-island-2',
      createdAt: '2026-07-01T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([far]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce([]);
    await makerChatStore.loadAroundMessageClientId(SID, far.clientId, { radius: 60 });
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands).toHaveLength(2);
    expect(
      makerChatStore.getSnapshot(SID).historyWindowIslands.map((i) => i.oldestClientId),
    ).toEqual(['far-island-2', 'near-island-2']);

    const callsBeforeNear = vi.mocked(listMessagesFor).mock.calls.length;
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([near]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce([near]);
    const foundNear = await makerChatStore.loadAroundMessageClientId(SID, near.clientId, {
      radius: 60,
    });
    expect(foundNear?.clientId).toBe(near.clientId);
    expect(vi.mocked(listMessagesFor).mock.calls.length).toBeGreaterThan(callsBeforeNear);
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands).toHaveLength(1);
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands[0].oldestClientId).toBe(
      far.clientId,
    );

    const callsBeforeFar = vi.mocked(listMessagesFor).mock.calls.length;
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([far]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce([far]);
    const foundFar = await makerChatStore.loadAroundMessageClientId(SID, far.clientId, {
      radius: 60,
    });
    expect(foundFar?.clientId).toBe(far.clientId);
    expect(vi.mocked(listMessagesFor).mock.calls.length).toBeGreaterThan(callsBeforeFar);
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands).toHaveLength(0);
  });

  it('T3. 翻页把缺口填上、孤岛收口后,同一目标零成本直跳(不再白打探测)', async () => {
    const seeded = fullPageNewestFirst();
    const inWindow = seeded[50];
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([inWindow]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce(seeded);
    await makerChatStore.loadAroundMessageClientId(SID, inWindow.clientId, { radius: 60 });

    const target = serverMessage({
      id: 'gap-fill-target',
      clientId: 'gap-fill-target',
      createdAt: '2026-07-01T00:00:00.000Z',
    });
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    vi.mocked(listMessagesFor).mockResolvedValueOnce([
      serverMessage({
        id: 'gap-noise',
        clientId: 'gap-noise',
        createdAt: '2026-07-24T00:00:00.000Z',
      }),
    ]);
    await makerChatStore.loadAroundMessageClientId(SID, target.clientId, { radius: 60 });
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands).toHaveLength(1);
    expect(canFocusWithoutJumpLoad(makerChatStore.getSnapshot(SID), target.clientId)).toBe(false);

    vi.mocked(listMessagesFor).mockResolvedValueOnce([target]);
    const didAdvance = await makerChatStore.loadOlderMessages(SID);
    expect(didAdvance).toBe(true);
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands).toHaveLength(0);

    expect(canFocusWithoutJumpLoad(makerChatStore.getSnapshot(SID), target.clientId)).toBe(true);

    const listCallsAfterFill = vi.mocked(listMessagesFor).mock.calls.length;
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([target]);
    const found = await makerChatStore.loadAroundMessageClientId(SID, target.clientId, {
      radius: 60,
    });
    expect(found?.clientId).toBe(target.clientId);
    expect(vi.mocked(listMessagesFor).mock.calls.length).toBe(listCallsAfterFill);
    expect(makerChatStore.getSnapshot(SID).historyWindowIslands).toHaveLength(0);
  });
});
