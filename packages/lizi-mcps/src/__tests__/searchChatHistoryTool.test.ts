import { describe, expect, it, vi } from 'vitest';

import { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { XdtHelperToolResult } from '../lizi_xdtHelperToolRegistry.js';
import { registerSearchChatHistoryTool } from '../xdt-helper/search_chat_history.js';
import type {
  XdtHelperHistoryDeps,
  SearchChatHistoryArgs,
  SearchChatHistoryResult,
} from '../xdt-helper/_history_types.js';

function makeResult(over: Partial<SearchChatHistoryResult> = {}): SearchChatHistoryResult {
  return {
    hits: [],
    sessions: {},
    vectorUsed: false,
    vectorSkipReason: null,
    nextOffset: null,
    hasMore: false,
    poolSize: 0,
    poolCapped: false,
    ...over,
  };
}

function setup(result: SearchChatHistoryResult | { ok: false; errorCode: string; message: string }) {
  const searchChatHistory = vi.fn(async (_args: SearchChatHistoryArgs) => {
    if ('ok' in result && result.ok === false) return result as never;
    return { ok: true as const, result: result as SearchChatHistoryResult };
  });
  const history = {
    listWorkdirs: vi.fn(),
    listSessions: vi.fn(),
    getMessages: vi.fn(),
    searchChatHistory,
  } as unknown as XdtHelperHistoryDeps;
  const registry = new XdtHelperToolRegistry();
  registerSearchChatHistoryTool(registry, { history });
  return { registry, searchChatHistory };
}

function parse(result: XdtHelperToolResult) {
  const [block] = result.content;
  if (!block || block.type !== 'text') {
    throw new Error('Expected first MCP content block to be text');
  }
  return JSON.parse(block.text);
}

describe('search_chat_history tool', () => {
  it.each([
    ['cindy-media', 'cindy-media://blobs/' + 'b'.repeat(64) + '.jpg'],
    ['xdt-image', 'xdt-image://s1/legacy-cache.jpg'],
  ])('adds one image viewing hint when a hit context contains a %s image address', async (_scheme, content) => {
    const { registry } = setup(makeResult({
      hits: [{ messageId: 'm1', sessionId: 's1', role: 'user', createdAt: 1000, snippet: null,
        score: 1, ftsRank: null, vectorRank: null, vectorDistance: null, context: [{
          id: 'm1', sessionId: 's1', role: 'user', content,
          toolUseId: null, agentMeta: null, createdAt: 1000, rewindAt: null, isHit: true,
        }] }],
    }));
    const result = parse(await registry.call('search_chat_history', { query: 'image' }));
    expect(result.image_view_hint).toContain('resolve_local_path');
    expect(result.image_view_hint).toContain('重发');
  });

  it('超长 query → INVALID_ARGS (zod)', async () => {
    const { registry, searchChatHistory } = setup(makeResult());
    const res = await registry.call('search_chat_history', { query: '边'.repeat(257) });
    expect(res.isError).toBe(true);
    expect(parse(res)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(searchChatHistory).not.toHaveBeenCalled();
  });

  it('缺 query → INVALID_ARGS (zod)', async () => {
    const { registry, searchChatHistory } = setup(makeResult());
    const res = await registry.call('search_chat_history', {});
    expect(res.isError).toBe(true);
    expect(parse(res)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(searchChatHistory).not.toHaveBeenCalled();
  });

  it('默认值: roles 缺省=问答四类, contextRadius=2, limit=10, offset=0', async () => {
    const { registry, searchChatHistory } = setup(makeResult());
    await registry.call('search_chat_history', { query: '  登录报错  ' });
    expect(searchChatHistory).toHaveBeenCalledTimes(1);
    const args = searchChatHistory.mock.calls[0][0];
    expect(args.query).toBe('登录报错');
    expect(args.roles).toEqual(['user', 'assistant', 'ask_user', 'plan_review']);
    expect(args.contextRadius).toBe(2);
    expect(args.limit).toBe(10);
    expect(args.offset).toBe(0);
    expect(args.sessionIds).toBeNull();
    expect(args.fromMs).toBeNull();
  });

  it('unwraps XML-style {item:[...]} folded session_ids and roles arrays', async () => {
    const { registry, searchChatHistory } = setup(makeResult());
    const res = await registry.call('search_chat_history', {
      query: '登录报错',
      session_ids: { item: ['s-1', 's-2'] },
      roles: { item: ['user'] },
    });
    expect(res.isError).toBeFalsy();
    const args = searchChatHistory.mock.calls[0][0];
    expect(args.sessionIds).toEqual(['s-1', 's-2']);
    expect(args.roles).toEqual(['user']);
  });

  it('非法 from ISO → INVALID_ARGS, 不调 host', async () => {
    const { registry, searchChatHistory } = setup(makeResult());
    const res = await registry.call('search_chat_history', { query: 'x', from: 'not-a-date' });
    expect(parse(res)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(searchChatHistory).not.toHaveBeenCalled();
  });

  it('日历上不存在的日期 → INVALID_ARGS, 不静默滚到下个月; 合法闰日照常查询', async () => {
    const { registry, searchChatHistory } = setup(makeResult());
    for (const from of ['2024-02-30', ' 2024-02-30']) {
      const res = await registry.call('search_chat_history', { query: 'x', from });
      expect(parse(res)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    }
    expect(searchChatHistory).not.toHaveBeenCalled();

    await registry.call('search_chat_history', { query: 'x', to: '2024-02-29T23:59:59Z' });
    expect(searchChatHistory).toHaveBeenCalledWith(
      expect.objectContaining({ toMs: Date.parse('2024-02-29T23:59:59Z') }),
    );
  });

  it('payload 整形: createdAt→ISO, snippet/技术字段 omit-when-null, isHit, 诊断字段', async () => {
    const ts = Date.parse('2026-05-01T08:00:00.000Z');
    const result = makeResult({
      hits: [
        {
          messageId: 'm1',
          sessionId: 's1',
          role: 'assistant',
          createdAt: ts,
          snippet: null,
          score: 0.5,
          ftsRank: null,
          vectorRank: 1,
          vectorDistance: 0.12,
          context: [
            {
              id: 'm0',
              sessionId: 's1',
              role: 'user',
              content: { text: 'hi' },
              toolUseId: null,
              agentMeta: null,
              createdAt: ts - 1000,
              rewindAt: null,
              isHit: false,
            },
            {
              id: 'm1',
              sessionId: 's1',
              role: 'assistant',
              content: 'answer',
              toolUseId: 'tool-123',
              agentMeta: { foo: 1 },
              createdAt: ts,
              rewindAt: null,
              isHit: true,
            },
          ],
        },
      ],
      sessions: { s1: { workingDir: '/repo', agentKind: 'cc', title: 'T' } },
      vectorUsed: true,
      poolSize: 1,
    });
    const { registry } = setup(result);
    const out = parse(await registry.call('search_chat_history', { query: 'x' }));

    expect(out.ok).toBe(true);
    const hit = out.hits[0];
    expect(hit.createdAt).toBe('2026-05-01T08:00:00.000Z');
    expect('snippet' in hit).toBe(false);
    expect('ftsRank' in hit).toBe(false);
    expect(hit.vectorRank).toBe(1);
    expect(hit.vectorDistance).toBe(0.12);
    expect(hit.score).toBe(0.5);

    const c0 = hit.context[0];
    expect(c0).toEqual({
      id: 'm0',
      sessionId: 's1',
      role: 'user',
      content: { text: 'hi' },
      createdAt: '2026-05-01T07:59:59.000Z',
      isHit: false,
    });
    const c1 = hit.context[1];
    expect(c1.isHit).toBe(true);
    expect(c1.toolUseId).toBe('tool-123');
    expect(c1.agentMeta).toEqual({ foo: 1 });

    expect(out.sessions).toEqual({ s1: { workingDir: '/repo', agentKind: 'cc', title: 'T' } });
    expect(out.vector_used).toBe(true);
    expect('vector_skip_reason' in out).toBe(false);
    expect(out.pool_size).toBe(1);
    expect(out.pool_capped).toBe(false);
    expect(out.nextCursor).toBeNull();
    expect(out.hasMore).toBe(false);
  });

  it('vector_skip_reason 在退化时透传', async () => {
    const { registry } = setup(
      makeResult({ vectorUsed: false, vectorSkipReason: 'sqlite-vec 扩展未加载, 本次仅用 FTS 全文检索。' }),
    );
    const out = parse(await registry.call('search_chat_history', { query: 'x' }));
    expect(out.vector_used).toBe(false);
    expect(out.vector_skip_reason).toContain('FTS');
  });

  it('游标往返: 有 nextOffset → 返回 nextCursor; 回传该 cursor → host 收到对应 offset', async () => {
    const { registry, searchChatHistory } = setup(makeResult({ nextOffset: 10, hasMore: true }));
    const first = parse(await registry.call('search_chat_history', { query: 'x' }));
    expect(first.hasMore).toBe(true);
    expect(typeof first.nextCursor).toBe('string');

    await registry.call('search_chat_history', { query: 'x', cursor: first.nextCursor });
    const secondArgs = searchChatHistory.mock.calls[1][0];
    expect(secondArgs.offset).toBe(10);
  });

  it('坏 cursor → offset 回 0 + warning', async () => {
    const { registry, searchChatHistory } = setup(makeResult());
    const out = parse(await registry.call('search_chat_history', { query: 'x', cursor: '!!!garbage!!!' }));
    expect(searchChatHistory.mock.calls[0][0].offset).toBe(0);
    expect(out.warning).toBe('INVALID_CURSOR_FALLBACK_TO_FIRST_PAGE');
  });

  it('host HOST_NOT_READY → 工具返 HOST_NOT_READY', async () => {
    const { registry } = setup({ ok: false, errorCode: 'HOST_NOT_READY', message: 'db not ready' });
    const res = await registry.call('search_chat_history', { query: 'x' });
    expect(res.isError).toBe(true);
    expect(parse(res)).toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
  });

  it('host 其它错 → 归 INTERNAL', async () => {
    const { registry } = setup({ ok: false, errorCode: 'INTERNAL', message: 'boom' });
    const res = await registry.call('search_chat_history', { query: 'x' });
    expect(parse(res)).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
  });
});

describe('search_chat_history cloud companion rooms', () => {
  const room = { teammateId: 'bot_a', teammateName: 'Cindy', messageId: 'm1', role: 'assistant' as const, text: 'brew', createdAt: 2_000 };
  const call = async (input: Record<string, unknown>, opts: { session?: string; memoryScopeKey?: string; scoped?: boolean | string[]; hits?: Array<typeof room & { sessionId?: string }>; localResult?: Partial<SearchChatHistoryResult> } = {}) => {
    const searchCompanionRooms = vi.fn(async () => ({ hits: opts.hits ?? [room], failed: [{ teammateId: 'bot_b', teammateName: 'Vela', code: 'TIMEOUT' }], incomplete: true }));
    const registry = new XdtHelperToolRegistry();
    registerSearchChatHistoryTool(registry, {
      history: {
        searchChatHistory: async () => ({ ok: true, result: makeResult(opts.localResult) }),
        searchCompanionRooms,
        ...(opts.scoped !== undefined
          ? { resolveSessionScope: async () => ({ ok: true as const, sessionIds: Array.isArray(opts.scoped) ? opts.scoped : ['own'] }) }
          : {}),
      } as unknown as XdtHelperHistoryDeps,
      getSessionContext: () => (opts.session === undefined ? undefined : {
        sessionId: opts.session,
        ...(opts.memoryScopeKey ? { memoryScopeKey: opts.memoryScopeKey } : {}),
      } as never),
    });
    const result = await registry.call('search_chat_history', { query: ' brew ', ...input });
    return { payload: JSON.parse((result.content[0] as { text: string }).text), searchCompanionRooms };
  };

  it('adds what companions on other computers said, and says which rooms it could not read', async () => {
    const { payload, searchCompanionRooms } = await call({ teammate_id: 'bot_a', from: '1970-01-01T00:00:01.000Z' }, { session: 's1' });
    expect(searchCompanionRooms).toHaveBeenCalledWith({
      query: 'brew',
      localCandidateIds: [],
      callerSessionId: 's1',
      teammateId: 'bot_a',
      requestedSessionIds: null,
      scopedSessionIds: null,
      scopeUnrestricted: true,
      roles: ['user', 'assistant'],
      fromMs: 1_000,
      toMs: null,
    });
    expect(payload.cloud_incomplete).toBe(true);
    expect(payload.cloud_hits.map((hit: { messageId: string }) => hit.messageId)).toEqual(['m1']);
    expect(payload.cloud_hits[0].createdAt).toBe('1970-01-01T00:00:02.000Z');
    expect(payload.cloud_failed).toEqual([{ teammateId: 'bot_b', teammateName: 'Vela', code: 'TIMEOUT' }]);
  });

  it('forwards scoped companion identity so a companion can search its own cloud room', async () => {
    const ownHit = { ...room, sessionId: 'own' };
    const { payload, searchCompanionRooms } = await call(
      { session_ids: ['own'], limit: 1 },
      { session: 'own', memoryScopeKey: 'bot:bot_a', scoped: ['own'], hits: [ownHit], localResult: {
        hits: [{
          messageId: 'local-1', sessionId: 'own', role: 'user', createdAt: 1_000, snippet: null,
          score: 1, ftsRank: 1, vectorRank: null, vectorDistance: null, context: [],
        }],
        candidateMessageIds: ['local-1', 'off-page'],
      } },
    );
    expect(searchCompanionRooms).toHaveBeenCalledWith({
      query: 'brew',
      localCandidateIds: ['local-1', 'off-page'],
      callerSessionId: 'own',
      callerMemoryScopeKey: 'bot:bot_a',
      requestedSessionIds: ['own'],
      scopedSessionIds: ['own'],
      scopeUnrestricted: false,
      roles: ['user', 'assistant'],
      fromMs: null,
      toMs: null,
    });
    expect(payload.cloud_hits).toEqual([
      expect.objectContaining({ messageId: 'm1', sessionId: 'own', teammateId: 'bot_a' }),
    ]);
    expect(payload).not.toHaveProperty('candidateMessageIds');
  });

  it('adds the image viewing hint when only a cloud companion hit has a managed image', async () => {
    const hits = [{ ...room, text: 'see cindy-media://blobs/' + 'c'.repeat(64) + '.png' }];
    const { payload } = await call({}, { session: 's1', hits });
    expect(payload.hits).toEqual([]);
    expect(payload.image_view_hint).toContain('resolve_local_path');
    const { payload: plain } = await call({}, { session: 's1' });
    expect(plain).not.toHaveProperty('image_view_hint');
  });

  it('searches both cloud roles for an explicit empty role filter', async () => {
    const { payload, searchCompanionRooms } = await call({ roles: [] }, { session: 'own', scoped: ['own'] });
    expect(searchCompanionRooms).toHaveBeenCalledWith(expect.objectContaining({ roles: ['user', 'assistant'] }));
    expect(payload.query.roles).toEqual([]);
    expect(payload.cloud_hits).toEqual([expect.objectContaining({ messageId: 'm1' })]);
  });

  it('keeps long room messages to one page and says where to continue', async () => {
    const long = (id: string, createdAt: number) => ({ ...room, messageId: id, text: 'x'.repeat(30_000), createdAt });
    let parts = [long('a', 9_000), long('b', 8_000), long('c', 7_000), long('d', 6_000)];
    const registry = new XdtHelperToolRegistry();
    registerSearchChatHistoryTool(registry, {
      history: {
        searchChatHistory: async () => ({ ok: true, result: makeResult() }),
        searchCompanionRooms: async () => ({ hits: parts, failed: [], incomplete: false }),
      } as unknown as XdtHelperHistoryDeps,
      getSessionContext: () => ({ sessionId: 's1' }) as never,
    });
    const result = await registry.call('search_chat_history', { query: 'brew' });
    const payload = JSON.parse((result.content[0] as { text: string }).text);
    expect(payload.cloud_hits.map((hit: { messageId: string }) => hit.messageId)).toEqual(['a', 'b']);
    expect(payload.cloud_incomplete).toBe(true);
    expect(payload.cloud_continue_to).toBe(new Date(8_000).toISOString());

    parts = [long('p1', 9_000), long('p2', 9_000), long('p3', 9_000), long('later', 8_000)];
    const split = JSON.parse(((await registry.call('search_chat_history', { query: 'brew' })).content[0] as { text: string }).text);
    expect(split.cloud_hits.map((hit: { messageId: string }) => hit.messageId)).toEqual(['p1', 'p2', 'p3']);
    expect(split.cloud_continue_to).toBe(new Date(9_000).toISOString());

    const short = (id: string, createdAt: number) => ({ ...room, messageId: id, createdAt });
    parts = [short('n1', 9_000), short('n2', 9_000), short('n3', 9_000), short('older', 8_000)];
    const counted = JSON.parse(((await registry.call('search_chat_history', { query: 'brew', limit: 2 })).content[0] as { text: string }).text);
    expect(counted.cloud_hits.map((hit: { messageId: string }) => hit.messageId)).toEqual(['n1', 'n2', 'n3']);
    expect(counted.cloud_continue_to).toBe(new Date(9_000).toISOString());
  });

  it('stays local for an unattributed query, a denied empty scope, later pages and filters the room cannot honor', async () => {
    for (const [input, opts] of [
      [{}, {}],
      [{}, { session: 's1', scoped: [] as string[] }],
      [{ session_ids: [] }, { session: 's1' }],
      [{ cursor: Buffer.from(JSON.stringify({ o: 10 }), 'utf8').toString('base64url') }, { session: 's1' }],
      [{ workdir: '/w' }, { session: 's1' }],
      [{ agent_kind: 'pi' }, { session: 's1' }],
      [{ source: 'bot' }, { session: 's1' }],
      [{ roles: ['tool_use'] }, { session: 's1' }],
    ] as const) {
      const { payload, searchCompanionRooms } = await call(input, opts);
      expect(searchCompanionRooms).not.toHaveBeenCalled();
      expect(payload.cloud_hits).toBeUndefined();
    }
  });
});
