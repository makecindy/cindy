import { beforeEach, describe, expect, it, vi } from 'vitest';

const dbMocks = vi.hoisted(() => ({
  query: vi.fn(),
  queryOne: vi.fn(),
  select: vi.fn(),
}));

const embeddingMocks = vi.hoisted(() => ({
  embedSync: vi.fn(),
}));

vi.mock('../client/current', () => {
  const client = {
    vecAvailable: true,
    query: dbMocks.query,
    queryOne: dbMocks.queryOne,
    drizzle: {
      select: dbMocks.select,
    },
  };
  return { getDbClient: () => client };
});

vi.mock('../../embedding-host', () => ({
  getEmbeddingService: () => embeddingMocks,
}));

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '/tmp/xdt-test-user-data'),
  },
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
  }),
}));

import { prepareChatHistorySearch, searchChatHistoryHybrid } from '../chatHistorySearch';
import { setChatEmbeddingEnabled } from '../../embedders/chat-history-embedder';

type SearchRow = Record<string, unknown>;

function answerRankedRead(rows: readonly SearchRow[], sql: string, params: unknown[]): unknown[] | null {
  if (sql.includes(' AS rowids')) return [{ rowids: JSON.stringify(rows.map((_, index) => index + 1)) }];
  if (!sql.includes('json_each(?) hit')) return null;
  const rowids = params.map((param) => {
    try { return JSON.parse(String(param)) as unknown; } catch { return null; }
  }).find(Array.isArray) as number[];
  return rowids
    .map((rowid, hitIndex) => ({ ...rows[rowid - 1]!, hitIndex }))
    .slice(0, Number(params.at(-1)));
}

const CLOUD_HISTORY_TASKS_SQL = 'SELECT s.id AS id FROM sessions s';

function mockSearchRows(rows: readonly SearchRow[]): void {
  dbMocks.query.mockImplementation(async (sql: string, params: unknown[]) =>
    sql.startsWith(CLOUD_HISTORY_TASKS_SQL) ? [] : answerRankedRead(rows, sql, params) ?? rows);
}

describe('searchChatHistoryHybrid', () => {
  beforeEach(() => {
    dbMocks.query.mockReset();
    dbMocks.queryOne.mockReset();
    dbMocks.select.mockReset();
    embeddingMocks.embedSync.mockReset();
    setChatEmbeddingEnabled(true);
  });

  it('skips vector probing and embedding when requested', async () => {
    dbMocks.query.mockResolvedValue([]);

    const result = await searchChatHistoryHybrid({
      query: 'billing',
      sessionIds: null,
      workdir: null,
      fromMs: null,
      toMs: null,
      agentKind: null,
      roles: null,
      contextRadius: 0,
      limit: 10,
      offset: 0,
      skipVector: true,
    });

    expect(dbMocks.query).toHaveBeenCalledTimes(2);
    expect(dbMocks.query.mock.calls[0][0]).toContain('messages_fts');
    expect(dbMocks.query.mock.calls[1][0]).toBe(CLOUD_HISTORY_TASKS_SQL);
    expect(dbMocks.queryOne).not.toHaveBeenCalled();
    expect(embeddingMocks.embedSync).not.toHaveBeenCalled();
    expect(result.vectorUsed).toBe(false);
    expect(result.vectorSkipReason).toBe('本次请求已禁用语义检索, 仅用 FTS。');
  });

  it('skips chat vector search when its runtime consumer is disabled', async () => {
    setChatEmbeddingEnabled(false);
    dbMocks.query.mockResolvedValue([]);
    dbMocks.queryOne.mockResolvedValue({ rowid: 1 });

    const result = await searchChatHistoryHybrid({
      query: 'billing',
      sessionIds: null,
      workdir: null,
      fromMs: null,
      toMs: null,
      agentKind: null,
      roles: null,
      contextRadius: 0,
      limit: 10,
      offset: 0,
    });

    expect(dbMocks.query).toHaveBeenCalledTimes(2);
    expect(dbMocks.query.mock.calls[0][0]).toContain('messages_fts');
    expect(dbMocks.query.mock.calls[1][0]).toBe(CLOUD_HISTORY_TASKS_SQL);
    expect(dbMocks.queryOne).not.toHaveBeenCalled();
    expect(embeddingMocks.embedSync).not.toHaveBeenCalled();
    expect(result.vectorUsed).toBe(false);
    expect(result.vectorSkipReason).toBe('聊天记录语义索引未启用, 本次仅用 FTS 全文检索。');
  });

  it('short-circuits before both arms when the workdir filter matches no stored directory', async () => {
    dbMocks.query.mockResolvedValue([]);

    const result = await searchChatHistoryHybrid({
      query: 'billing',
      sessionIds: null,
      workdir: 'D:/absent-project',
      fromMs: null,
      toMs: null,
      agentKind: null,
      roles: null,
      contextRadius: 0,
      limit: 10,
      offset: 0,
    });

    expect(dbMocks.query).toHaveBeenCalledTimes(1);
    expect(dbMocks.queryOne).not.toHaveBeenCalled();
    expect(embeddingMocks.embedSync).not.toHaveBeenCalled();
    expect(result.hits).toEqual([]);
    expect(result.hasMore).toBe(false);
    expect(result.vectorUsed).toBe(false);
    expect(result.vectorSkipReason).toBe('workdir 过滤在历史库中无匹配目录, 已短路跳过检索。');
  });

  it('hydrates every radius-zero anchor with one batch query', async () => {
    mockSearchRows([
      { messageId: 'm1', sessionId: 's1', role: 'user', createdAt: 1_000, snippet: 'first' },
      { messageId: 'm2', sessionId: 's1', role: 'assistant', createdAt: 2_000, snippet: 'second' },
    ]);
    const anchorRows = [
      {
        id: 'm1',
        clientId: 'c1',
        sessionId: 's1',
        role: 'user',
        content: JSON.stringify('first'),
        toolUseId: null,
        agentMeta: null,
        createdAt: 1_000,
        rewindAt: null,
      },
      {
        id: 'm2',
        clientId: 'c2',
        sessionId: 's1',
        role: 'assistant',
        content: JSON.stringify('second'),
        toolUseId: null,
        agentMeta: null,
        createdAt: 2_000,
        rewindAt: null,
      },
    ];
    dbMocks.select.mockImplementation((selection?: unknown) => ({
      from: () => ({
        where: () => Promise.resolve(selection ? [] : anchorRows),
      }),
    }));

    const result = await searchChatHistoryHybrid({
      query: 'message',
      sessionIds: null,
      workdir: null,
      fromMs: null,
      toMs: null,
      agentKind: null,
      roles: null,
      contextRadius: 0,
      limit: 10,
      offset: 0,
      skipVector: true,
    });

    expect(dbMocks.select.mock.calls.filter(([selection]) => selection === undefined)).toHaveLength(
      1,
    );
    expect(result.hits.map((hit) => hit.context.map((item) => item.id))).toEqual([['m1'], ['m2']]);
  });

  it('keeps a radius-zero hit when its anchor row is missing', async () => {
    mockSearchRows([
      { messageId: 'm1', sessionId: 's1', role: 'user', createdAt: 1_000, snippet: 'first' },
      { messageId: 'm2', sessionId: 's1', role: 'assistant', createdAt: 2_000, snippet: 'second' },
    ]);
    dbMocks.select.mockImplementation((selection?: unknown) => ({
      from: () => ({
        where: () =>
          Promise.resolve(
            selection
              ? []
              : [
                  {
                    id: 'm1',
                    clientId: 'c1',
                    sessionId: 's1',
                    role: 'user',
                    content: JSON.stringify('first'),
                    toolUseId: null,
                    agentMeta: null,
                    createdAt: 1_000,
                    rewindAt: null,
                  },
                ],
          ),
      }),
    }));

    const result = await searchChatHistoryHybrid({
      query: 'message',
      sessionIds: null,
      workdir: null,
      fromMs: null,
      toMs: null,
      agentKind: null,
      roles: null,
      contextRadius: 0,
      limit: 10,
      offset: 0,
      skipVector: true,
    });

    expect(result.hits.map((hit) => [hit.messageId, hit.context.length])).toEqual([
      ['m1', 1],
      ['m2', 0],
    ]);
  });

  it('hydrates a positive-radius context window through the production batch query', async () => {
    const rows = {
      before: {
        id: 'm1',
        clientId: 'c1',
        sessionId: 's1',
        role: 'user',
        content: JSON.stringify('before'),
        toolUseId: null,
        agentMeta: null,
        createdAt: 1_000,
        rewindAt: null,
      },
      anchor: {
        id: 'm2',
        clientId: 'c2',
        sessionId: 's1',
        role: 'assistant',
        content: JSON.stringify('anchor'),
        toolUseId: null,
        agentMeta: null,
        createdAt: 2_000,
        rewindAt: null,
      },
      after: {
        id: 'm3',
        clientId: 'c3',
        sessionId: 's1',
        role: 'user',
        content: JSON.stringify('after'),
        toolUseId: null,
        agentMeta: null,
        createdAt: 3_000,
        rewindAt: null,
      },
    };
    dbMocks.query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('messages_fts')) {
        return answerRankedRead([
          {
            messageId: 'm2',
            sessionId: 's1',
            role: 'assistant',
            createdAt: 2_000,
            snippet: 'anchor',
          },
        ], sql, params);
      }
      if (sql.startsWith(CLOUD_HISTORY_TASKS_SQL)) {
        return [];
      }
      return [
        { ...rows.before, _anchorOrder: 0, _side: 0 },
        { ...rows.anchor, _anchorOrder: 0, _side: 1 },
        { ...rows.after, _anchorOrder: 0, _side: 2 },
      ];
    });
    dbMocks.select.mockImplementation(() => ({
      from: () => ({ where: () => Promise.resolve([]) }),
    }));

    const result = await searchChatHistoryHybrid({
      query: 'anchor',
      sessionIds: null,
      workdir: null,
      fromMs: null,
      toMs: null,
      agentKind: null,
      roles: null,
      contextRadius: 1,
      limit: 10,
      offset: 0,
      skipVector: true,
    });

    expect(dbMocks.query).toHaveBeenCalledTimes(4);
    expect(result.hits[0].context.map((item) => item.id)).toEqual(['m1', 'm2', 'm3']);
  });

  it('keeps another batched context intact when an anchor disappears before hydration', async () => {
    dbMocks.query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('messages_fts')) {
        return answerRankedRead([
          {
            messageId: 'missing',
            sessionId: 's1',
            role: 'user',
            createdAt: 1_000,
            snippet: 'missing',
          },
          {
            messageId: 'present',
            sessionId: 's2',
            role: 'assistant',
            createdAt: 2_000,
            snippet: 'present',
          },
        ], sql, params);
      }
      if (sql.includes('CROSS JOIN messages m')) {
        return [];
      }
      return [
        {
          _anchorOrder: 1,
          _side: 1,
          id: 'present',
          clientId: 'c-present',
          sessionId: 's2',
          role: 'assistant',
          content: JSON.stringify('present'),
          toolUseId: null,
          agentMeta: null,
          agentKind: null,
          createdAt: 2_000,
          rewindAt: null,
        },
      ];
    });
    dbMocks.select.mockImplementation(() => ({
      from: () => ({ where: () => Promise.resolve([]) }),
    }));

    const result = await searchChatHistoryHybrid({
      query: 'anchor',
      sessionIds: null,
      workdir: null,
      fromMs: null,
      toMs: null,
      agentKind: null,
      roles: null,
      contextRadius: 2,
      limit: 10,
      offset: 0,
      skipVector: true,
    });

    expect(result.hits.map((hit) => [hit.messageId, hit.context.map((row) => row.id)])).toEqual([
      ['missing', []],
      ['present', ['present']],
    ]);
  });

  it('can page beyond the default FTS pool for conversation search', async () => {
    const ftsRows = Array.from({ length: 51 }, (_, index) => ({
      messageId: `m${index + 1}`,
      sessionId: index < 50 ? 's1' : 's2',
      role: 'user',
      createdAt: 1_000 + index,
      snippet: `billing ${index + 1}`,
    }));
    dbMocks.query.mockImplementation(async (sql: string, params: unknown[]) => {
      return answerRankedRead(ftsRows, sql, params) ?? [];
    });
    dbMocks.select.mockImplementation((selection?: unknown) => ({
      from: () => ({
        where: () => {
          if (selection) return Promise.resolve([]);
          return Promise.resolve([
            {
              id: 'm51',
              clientId: 'c51',
              sessionId: 's2',
              role: 'user',
              content: JSON.stringify('billing 51'),
              toolUseId: null,
              agentMeta: null,
              createdAt: 1_050,
              rewindAt: null,
            },
          ]);
        },
      }),
    }));

    const result = await searchChatHistoryHybrid({
      query: 'billing',
      sessionIds: null,
      workdir: null,
      fromMs: null,
      toMs: null,
      agentKind: null,
      roles: null,
      contextRadius: 0,
      limit: 50,
      offset: 50,
      skipVector: true,
      ftsPoolLimit: 51,
      fusePoolLimit: 51,
    });

    expect(dbMocks.query).toHaveBeenCalledTimes(3);
    expect(dbMocks.query.mock.calls[0][0]).toContain(' AS rowids');
    expect(dbMocks.query.mock.calls[1][0]).toContain('substr(m.content, 1, ?)');
    expect(dbMocks.query.mock.calls[1][1][0]).toBe(16_384);
    expect(dbMocks.query.mock.calls[1][1].at(-1)).toBe(51);
    expect(dbMocks.query.mock.calls[2][0]).toBe(CLOUD_HISTORY_TASKS_SQL);
    expect(result.hits.map((hit) => hit.sessionId)).toEqual(['s2']);
    expect(result.nextOffset).toBeNull();
  });

  it('can page beyond the default vector pool for conversation search', async () => {
    const vectorRows = Array.from({ length: 51 }, (_, index) => ({
      messageId: `m${index + 1}`,
      sessionId: index < 50 ? 's1' : 's2',
      role: 'user',
      createdAt: 1_000 + index,
      distance: index,
    }));
    dbMocks.query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('messages_fts') || sql.includes('CROSS JOIN messages m')) return [];
      const limit = Number(params.at(-1));
      return vectorRows.slice(0, limit);
    });
    dbMocks.queryOne.mockResolvedValue({ rowid: 1 });
    embeddingMocks.embedSync.mockResolvedValue({ embeddings: [[0.1, 0.2]] });
    dbMocks.select.mockImplementation((selection?: unknown) => ({
      from: () => ({
        where: () => {
          if (selection) return Promise.resolve([]);
          return Promise.resolve([
            {
              id: 'm51',
              clientId: 'c51',
              sessionId: 's2',
              role: 'user',
              content: JSON.stringify('semantic 51'),
              toolUseId: null,
              agentMeta: null,
              createdAt: 1_050,
              rewindAt: null,
            },
          ]);
        },
      }),
    }));

    const result = await searchChatHistoryHybrid({
      query: 'semantic',
      sessionIds: null,
      workdir: null,
      fromMs: null,
      toMs: null,
      agentKind: null,
      roles: null,
      contextRadius: 0,
      limit: 50,
      offset: 50,
      vectorPoolLimit: 51,
      fusePoolLimit: 51,
    });

    expect(dbMocks.query).toHaveBeenCalledTimes(3);
    expect(dbMocks.query.mock.calls[2][1].at(-1)).toBe(51);
    expect(result.hits.map((hit) => hit.sessionId)).toEqual(['s2']);
    expect(result.nextOffset).toBeNull();
  });

  it('reuses query embeddings across paged conversation search calls', async () => {
    const vectorRows = [
      {
        messageId: 'm1',
        sessionId: 's1',
        role: 'user',
        createdAt: 1_000,
        distance: 1,
      },
      {
        messageId: 'm2',
        sessionId: 's2',
        role: 'user',
        createdAt: 2_000,
        distance: 2,
      },
    ];
    dbMocks.query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('messages_fts') || sql.includes('CROSS JOIN messages m')) return [];
      const limit = Number(params.at(-1));
      return vectorRows.slice(0, limit);
    });
    dbMocks.queryOne.mockResolvedValue({ rowid: 1 });
    embeddingMocks.embedSync.mockResolvedValue({ embeddings: [[0.1, 0.2]] });
    dbMocks.select.mockImplementation((selection?: unknown) => ({
      from: () => ({
        where: () => {
          if (selection) return Promise.resolve([]);
          return Promise.resolve([
            {
              id: 'm1',
              clientId: 'c1',
              sessionId: 's1',
              role: 'user',
              content: JSON.stringify('semantic'),
              toolUseId: null,
              agentMeta: null,
              createdAt: 1_000,
              rewindAt: null,
            },
          ]);
        },
      }),
    }));
    const queryEmbeddingCache = new Map<string, number[]>();
    const baseArgs = {
      query: 'semantic',
      sessionIds: null,
      workdir: null,
      fromMs: null,
      toMs: null,
      agentKind: null,
      roles: null,
      contextRadius: 0,
      limit: 1,
      vectorPoolLimit: 2,
      fusePoolLimit: 2,
      queryEmbeddingCache,
    } as const;

    await searchChatHistoryHybrid({ ...baseArgs, offset: 0 });
    await searchChatHistoryHybrid({ ...baseArgs, offset: 1 });

    expect(embeddingMocks.embedSync).toHaveBeenCalledTimes(1);
    expect(dbMocks.query).toHaveBeenCalledTimes(6);
  });

  it.each([false, true])('reuses retrieval without changing pages (embedding failure: %s)', async (embeddingFails) => {
    const rows = Array.from({ length: 4 }, (_, index) => ({
      messageId: `m${index + 1}`,
      sessionId: index < 2 ? 's1' : 's2',
      role: 'user',
      createdAt: 1_000 + index,
      content: `billing ${index + 1}`,
      distance: index,
    }));
    mockSearchRows(rows);
    dbMocks.queryOne.mockResolvedValue({ rowid: 1 });
    if (embeddingFails) embeddingMocks.embedSync.mockRejectedValue(new Error('offline'));
    else embeddingMocks.embedSync.mockResolvedValue({ embeddings: [[0.1, 0.2]] });
    dbMocks.select.mockImplementation((selection?: unknown) => ({
      from: () => ({
        where: () => Promise.resolve(selection ? [] : rows.map(row => ({
          id: row.messageId,
          clientId: `c-${row.messageId}`,
          sessionId: row.sessionId,
          role: row.role,
          content: JSON.stringify(row.content),
          toolUseId: null,
          agentMeta: null,
          createdAt: row.createdAt,
          rewindAt: null,
        }))),
      }),
    }));
    const args = {
      query: 'billing', sessionIds: null, workdir: null, fromMs: null, toMs: null,
      agentKind: null, roles: null, contextRadius: 0,
      ftsPoolLimit: 4, vectorPoolLimit: 4, fusePoolLimit: 3,
    } as const;
    const pages = [{ limit: 2, offset: 0 }, { limit: 2, offset: 2 }];
    const independent = [];
    for (const page of pages) independent.push(await searchChatHistoryHybrid({ ...args, ...page }));
    dbMocks.query.mockClear();
    dbMocks.queryOne.mockClear();
    embeddingMocks.embedSync.mockClear();

    const fetchPage = await prepareChatHistorySearch(args);
    const prepared = [];
    for (const page of pages) prepared.push(await fetchPage(page));

    expect(prepared).toEqual(independent);
    expect(prepared.map(page => page.hits.map(hit => hit.messageId))).toEqual([['m1', 'm2'], ['m3']]);
    expect(prepared.map(page => page.nextOffset)).toEqual([2, null]);
    expect(prepared.every(page => page.poolCapped && page.poolSize === 3)).toBe(true);
    expect(prepared.every(page => page.vectorUsed === !embeddingFails)).toBe(true);
    expect(prepared[0].hits[0].context[0].content).toBe('billing 1');
    expect(dbMocks.query).toHaveBeenCalledTimes(embeddingFails ? 3 : 4);
    expect(dbMocks.queryOne).toHaveBeenCalledTimes(1);
    expect(embeddingMocks.embedSync).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('reuses the local embedding and preserves valid hits when refilling (pool full: %s)', async (full) => {
    const hit = { messageId: 'm1', sessionId: 's1', role: 'user', createdAt: 1_000, distance: 1 };
    dbMocks.query.mockResolvedValueOnce([]).mockResolvedValueOnce([hit]).mockRejectedValueOnce(new Error('unavailable'));
    dbMocks.queryOne.mockResolvedValue({ rowid: 1 });
    embeddingMocks.embedSync.mockResolvedValue({ embeddings: [[0.1, 0.2]] });
    dbMocks.select.mockImplementation(() => ({
      from: () => ({ where: () => Promise.resolve([]) }),
    }));

    const result = await searchChatHistoryHybrid({
      query: 'billing', sessionIds: ['s1'], workdir: null, fromMs: null, toMs: null,
      agentKind: null, roles: null, contextRadius: 0, limit: 1, offset: 0, vectorPoolLimit: full ? 1 : 2,
    });

    expect(result.hits.map(entry => entry.messageId)).toEqual(['m1']);
    expect(dbMocks.query).toHaveBeenCalledTimes(full ? 2 : 3);
    expect(dbMocks.queryOne).toHaveBeenCalledTimes(1);
    expect(embeddingMocks.embedSync).toHaveBeenCalledTimes(1);
  });

  it('refreshes retrieval for each prepared search, including the same query', async () => {
    dbMocks.select.mockImplementation(() => ({
      from: () => ({ where: () => Promise.resolve([]) }),
    }));
    const args = {
      query: 'billing', sessionIds: null, workdir: null, fromMs: null, toMs: null,
      agentKind: null, roles: null, contextRadius: 0, skipVector: true,
    } as const;
    const page = { limit: 2, offset: 0 };
    const setHit = (messageId: string) => mockSearchRows([
      { messageId, sessionId: 's1', role: 'user', createdAt: 1_000, content: messageId },
    ]);
    setHit('old');
    const oldSearch = await prepareChatHistorySearch(args);
    setHit('new');
    const refreshedSearch = await prepareChatHistorySearch(args);
    setHit('other-query');
    const otherSearch = await prepareChatHistorySearch({ ...args, query: 'other' });

    expect((await oldSearch(page)).hits.map(hit => hit.messageId)).toEqual(['old']);
    expect((await refreshedSearch(page)).hits.map(hit => hit.messageId)).toEqual(['new']);
    expect((await otherSearch(page)).hits.map(hit => hit.messageId)).toEqual(['other-query']);
    expect(dbMocks.query).toHaveBeenCalledTimes(9);
  });
});
