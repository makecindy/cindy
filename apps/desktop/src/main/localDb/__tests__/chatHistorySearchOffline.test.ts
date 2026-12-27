import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EmbeddingClient } from '@cindy/embedding-client';

const state = vi.hoisted(() => ({
  service: null as unknown,
  query: vi.fn(),
  queryOne: vi.fn(),
  select: vi.fn(),
}));

vi.mock('../client/current', () => {
  const client = {
    vecAvailable: true,
    query: state.query,
    queryOne: state.queryOne,
    drizzle: { select: state.select },
  };
  return { getDbClient: () => client };
});

vi.mock('../../embedding-host', () => ({
  getEmbeddingService: () => state.service,
}));

vi.mock('../../maker-host/model-route-availability.js', () => ({
  isProviderModelRouteDisabled: () => false,
  isProviderRouteSuspended: () => false,
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { EmbeddingService } from '../../embedding-host/EmbeddingService';
import { setChatEmbeddingEnabled } from '../../embedders/chat-history-embedder';
import { getDbClient } from '../client/current';
import { prepareChatHistorySearch } from '../chatHistorySearch';

const SEARCH_TIMEOUT_MS = 3_000;
const FULL_RETRY_BACKOFF_MS = 21_000;

const rejectedFetch = async (): Promise<Response> => {
  throw new TypeError('fetch failed');
};

const hangingFetch = (_url: string | URL | Request, init?: RequestInit): Promise<Response> =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });

const successfulFetch = async (): Promise<Response> =>
  new Response(
    JSON.stringify({
      object: 'list',
      data: [{ object: 'embedding', embedding: [0.1, 0.2], index: 0 }],
      model: 'voyage-4-lite',
    }),
  );

function installFetch(fetchImpl: typeof fetch) {
  const fetchSpy = vi.fn(fetchImpl);
  const client = new EmbeddingClient({
    baseUrl: 'https://gateway.invalid',
    getApiKey: () => 'test-key',
    fetchImpl: fetchSpy,
  });
  state.service = new EmbeddingService({
    getDbClient,
    getClient: () => client,
    isVecAvailable: () => true,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
  });
  return fetchSpy;
}

function startSearch() {
  return prepareChatHistorySearch({
    query: 'billing',
    sessionIds: null,
    workdir: null,
    fromMs: null,
    toMs: null,
    agentKind: null,
    roles: null,
    contextRadius: 0,
  });
}

function mockResultRows() {
  const rows = [
    [
      {
        id: 'm1',
        clientId: null,
        sessionId: 's1',
        role: 'user',
        content: JSON.stringify('billing'),
        toolUseId: null,
        agentMeta: null,
        agentKind: null,
        createdAt: 1_000,
        rewindAt: null,
      },
    ],
    [
      {
        id: 's1',
        workingDir: '/work',
        agentKind: 'cc',
        title: 'Billing',
        source: 'local',
        companionJson: null,
      },
    ],
  ];
  state.select.mockImplementation(() => ({
    from: () => ({ where: async () => rows.shift() ?? [] }),
  }));
}

describe('远端检索受限时的聊天记录搜索', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    const ftsRow = {
      messageId: 'm1',
      sessionId: 's1',
      role: 'user',
      createdAt: 1_000,
      content: JSON.stringify('billing'),
    };
    state.query.mockReset().mockImplementation(async (sql: string) => {
      if (sql.includes('json_group_array(messages_fts.rowid')) {
        return [{ rowids: '[1]' }];
      }
      if (sql.includes('json_each(?)')) {
        return [{ ...ftsRow, hitIndex: 0 }];
      }
      return sql.includes('messages_fts MATCH') ? [ftsRow] : [];
    });
    state.queryOne.mockReset().mockResolvedValue({ rowid: 1 });
    state.select.mockReset();
    setChatEmbeddingEnabled(true);
  });

  afterEach(() => {
    setChatEmbeddingEnabled(false);
    state.service = null;
    vi.useRealTimers();
  });

  it.each([
    ['连接立即失败', rejectedFetch],
    ['连接一直挂起', hangingFetch],
  ])('%s时在 3 秒内回退到关键词结果', async (_scenario, fetchImpl) => {
    const fetchSpy = installFetch(fetchImpl);
    const startedAt = Date.now();
    let fallbackWaitMs = Number.POSITIVE_INFINITY;
    const search = startSearch().then((fetchPage) => {
      fallbackWaitMs = Date.now() - startedAt;
      return fetchPage;
    });

    await vi.advanceTimersByTimeAsync(FULL_RETRY_BACKOFF_MS);

    expect(state.query).toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalled();
    expect(fallbackWaitMs).toBeLessThanOrEqual(SEARCH_TIMEOUT_MS);

    const fetchPage = await search;
    const result = await fetchPage({ limit: 0, offset: 0 });
    expect(result.poolSize).toBe(1);
    expect(result.vectorUsed).toBe(false);
  });

  it('超时后中断远端请求并返回关键词命中，下一次搜索重新请求', async () => {
    let fetchImpl: typeof fetch = hangingFetch;
    const fetchSpy = installFetch((url, init) => fetchImpl(url, init));
    mockResultRows();
    const settled = vi.fn();
    const search = startSearch();
    void search.then(settled, settled);

    await vi.advanceTimersByTimeAsync(SEARCH_TIMEOUT_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    const result = await (await search)({ limit: 10, offset: 0 });
    expect(result.hits).toEqual([
      expect.objectContaining({
        messageId: 'm1',
        snippet: expect.stringContaining('billing'),
        ftsRank: expect.any(Number),
        vectorRank: null,
      }),
    ]);
    expect(result.vectorUsed).toBe(false);
    expect(result.vectorSkipReason).toContain('仅用 FTS');

    fetchImpl = successfulFetch;
    const retried = await (await startSearch())({ limit: 0, offset: 0 });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(retried.vectorUsed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
