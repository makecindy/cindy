import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getMessagesForHistory, listSessionsForHistory } from '../chatHistoryReader';
import { XdtHelperToolRegistry, registerGetChatHistoryTool, registerSearchChatHistoryTool, historyPayload } from '@cindy/mcps';
import { searchChatHistoryHybrid } from '../chatHistorySearch';
import { HistoryPageBudget } from '../historyPageBudget';
import { readRemoteBotSessionAccessBatch } from '../ipc/botRemoteSessionAccess';
import { setChatEmbeddingEnabled } from '../../embedders/chat-history-embedder';
import { registerHistoryQueryIpc } from '../ipc/historyQuery';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context';
import {
  assertRemoteBotInvocationAllowed,
  projectRemoteSessionResult,
  setRemoteBotSessionLookup,
} from '../../device-link/remoteBotSessionBoundary';
import { loadSqliteVec, supportsBundledSqliteVec } from './sqliteVecTestUtils';

const state = vi.hoisted(() => ({ client: null as any }));
const handlers = vi.hoisted(() => new Map<string, (...args: any[]) => any>());
vi.mock('../client/current', () => ({ getDbClient: () => state.client }));
vi.mock('../../embedding-host', () => ({
  getEmbeddingService: () => ({ embedSync: async () => ({ embeddings: [[1]] }) }),
}));
vi.mock('../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => 1,
  isDataOwnerBroadcastScopeCurrent: () => true,
}));
vi.mock('electron', () => ({
  app: { getPath: () => '' },
  ipcMain: {
    handle: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler),
  },
}));
vi.mock('../../logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));

function trackSqliteReads(source: Database.Database, onSelect?: (selectIndex: number) => void) {
  const reads = {
    selects: 0, stringBytes: 0, largeValues: 0, queries: [] as Array<{ query: string; params: unknown[] }>,
  };
  const prepare = (query: string) => {
    const statement = source.prepare(query);
    if (!/^\s*select/i.test(query)) return statement;
    const all = statement.all.bind(statement);
    Object.defineProperty(statement, 'all', {
      value: (...params: unknown[]) => {
        const rows = all(...params) as unknown[];
        reads.selects++;
        reads.queries.push({ query, params });
        onSelect?.(reads.selects);
        for (const row of rows) {
          for (const value of Object.values(row as object)) {
            if (typeof value !== 'string') continue;
            reads.stringBytes += Buffer.byteLength(value, 'utf8');
            if (value.length >= 256 * 1024) reads.largeValues++;
          }
        }
        return rows;
      },
    });
    return statement;
  };
  const client = new Proxy(source, {
    get: (target, key) => {
      if (key === 'prepare') return prepare;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { reads, drizzle: drizzle(client) };
}

const modes = [
  'sql-fixture',
  ...(supportsBundledSqliteVec ? ['native-vec'] : []),
];
describe.each(modes)('%s remote history visibility', (mode) => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT DEFAULT '', working_dir TEXT, project_dir TEXT,
      agent_kind TEXT DEFAULT 'codex', workspace_kind TEXT DEFAULT 'project', model TEXT DEFAULT '',
      status TEXT DEFAULT 'active', source TEXT DEFAULT 'desktop', orca_role TEXT, orca_remote_lead TEXT, created_by_session TEXT,
      parent_session_id TEXT, created_at INTEGER, updated_at INTEGER, user_send_at INTEGER, hidden_at INTEGER, pinned_at INTEGER);
    CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT,
      content TEXT, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, created_at INTEGER, rewind_at INTEGER);
    CREATE INDEX idx_messages_rewind_at ON messages(rewind_at) WHERE rewind_at IS NOT NULL;
    CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, session_id UNINDEXED, role UNINDEXED, content);
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, hidden_at INTEGER, status TEXT, display_name TEXT DEFAULT 'Companion');
    CREATE TABLE bot_session_links (session_id TEXT PRIMARY KEY, bot_id TEXT, role TEXT DEFAULT 'canonical', route_key TEXT);
    CREATE TABLE embedding_jobs (source_id TEXT);
    CREATE TABLE chat_messages_vec_v1 (distance REAL);
    INSERT INTO bot_profiles(id, hidden_at, status) VALUES ('visible', NULL, 'active'), ('zero', 0, 'active'),
      ('hidden', 1, 'active'), ('archived', NULL, 'archived');
  `);
    const ids = [
      ...Array.from({ length: 300 }, (_, i) => `hidden-${i}`),
      'archived',
      'orphan',
      'ordinary',
      'visible',
      'zero',
    ];
    for (const [i, id] of ids.entries()) {
      const bot = id.startsWith('hidden-') ? 'hidden' : id;
      db.prepare(
        'INSERT INTO sessions (id, source, created_at, updated_at) VALUES (?, ?, ?, ?)',
      ).run(id, id === 'ordinary' ? 'desktop' : 'bot', i + 1, i + 1);
      if (id !== 'orphan' && id !== 'ordinary')
        db.prepare('INSERT INTO bot_session_links (session_id, bot_id) VALUES (?, ?)').run(id, bot);
      db.prepare(
        "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, 'user', ?, ?)",
      ).run(id, id, id, JSON.stringify('needle'), i + 1);
      db.prepare("INSERT INTO messages_fts VALUES (?, ?, 'user', ?)").run(id, id, 'needle');
      db.prepare('INSERT INTO embedding_jobs VALUES (?)').run(id);
      db.prepare('INSERT INTO chat_messages_vec_v1 VALUES (?)').run(i + 1);
    }
    if (mode === 'native-vec') {
      loadSqliteVec(db);
      db.exec(
        'DROP TABLE chat_messages_vec_v1; CREATE VIRTUAL TABLE chat_messages_vec_v1 USING vec0(embedding float[1])',
      );
      for (const [i] of ids.entries()) {
        db.prepare('INSERT INTO chat_messages_vec_v1(rowid, embedding) VALUES (?, ?)').run(
          BigInt(i + 1),
          JSON.stringify([i + 2]),
        );
      }
    }
    state.client = {
      drizzle: drizzle(db),
      vecAvailable: true,
      query: async (sql: string, params: unknown[] = []) =>
        db
          .prepare(mode === 'native-vec' ? sql : sql.replace('embedding MATCH ?', '? IS NOT NULL'))
          .all(...params),
      queryOne: async (sql: string, params: unknown[] = []) => db.prepare(sql).get(...params),
    };
    setChatEmbeddingEnabled(true);
    setRemoteBotSessionLookup(async (id, kind) =>
      (await readRemoteBotSessionAccessBatch([id], kind)).get(id) ?? 'hidden',
      readRemoteBotSessionAccessBatch,
    );
    registerHistoryQueryIpc();
  });
  afterEach(() => {
    setRemoteBotSessionLookup(null);
    handlers.clear();
    db.close();
    state.client = null;
  });

  it('paginates source-owned teammate metadata before the final visibility projection', async () => {
    const execute = (args: Record<string, unknown>) => runDeviceLinkInvokeContext(
      { controllerDeviceId: 'owner', channel: 'local-db:history:query' },
      () => handlers.get('local-db:history:query')!({}, { tool: 'list_teammates', args }),
    );
    const first = await execute({ limit: 1 });
    expect(first).toMatchObject({ ok: true, teammates: [{ id: 'visible' }], hasMore: true });
    expect(await projectRemoteSessionResult('local-db:history:query', first)).toEqual(first);
    const last = await execute({ limit: 1, cursor: first.nextCursor });
    expect(last).toMatchObject({ ok: true, teammates: [{ id: 'zero' }], hasMore: false });
  });

  const listArgs = {
    workdir: null,
    fromMs: null,
    toMs: null,
    agentKind: null,
    includeDeleted: false,
    limit: 1,
    cursor: null,
    order: 'asc' as const,
    remoteVisibleOnly: true,
  };
  const searchArgs = {
    query: 'needle',
    sessionIds: null,
    workdir: null,
    fromMs: null,
    toMs: null,
    agentKind: null,
    roles: null,
    contextRadius: 0,
    limit: 1,
    offset: 0,
    remoteVisibleOnly: true,
  };

  const invokeHistory = async (tool: string, args: Record<string, unknown>) => {
    const channel = 'local-db:history:query';
    const request = { tool, args };
    await assertRemoteBotInvocationAllowed([request], channel);
    const result = await runDeviceLinkInvokeContext(
      { controllerDeviceId: 'owner', channel },
      () => handlers.get(channel)!({}, request),
    );
    await assertRemoteBotInvocationAllowed([request], channel);
    return projectRemoteSessionResult(channel, result);
  };

  it.each(['asc', 'desc'] as const)('pages complete UTF-8 messages without losing rowid ties (%s)', async (order) => {
    const ids = ['budget-z', 'budget-a', 'budget-m', 'budget-b'];
    const texts = ['中'.repeat(18000), '文'.repeat(18000), '大'.repeat(30000), 'last'];
    for (let i = 0; i < ids.length; i++) {
      db.prepare("INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, 'ordinary', 'user', ?, 1000)")
        .run(ids[i], JSON.stringify(texts[i]));
    }
    const registry = new XdtHelperToolRegistry();
    registerGetChatHistoryTool(registry, { history: {
      listWorkdirs: vi.fn(), listSessions: vi.fn(), searchChatHistory: vi.fn(),
      getMessages: async args => ({ ok: true, page: await getMessagesForHistory(args) }),
    } });
    const collected: Array<{ id: string; content: unknown }> = [];
    let cursor: string | undefined;
    for (let i = 0; i < 5; i++) {
      const page = historyPayload(await registry.call('get_chat_history', {
        session_ids: ['ordinary'], from: '1970-01-01T00:00:01.000Z', limit: 100, order, ...(cursor ? { cursor } : {}),
      })) as any;
      expect(page.messages.length).toBeGreaterThan(0);
      if (Buffer.byteLength(JSON.stringify(page.messages), 'utf8') > 64 * 1024) {
        expect(page.messages).toHaveLength(1);
      }
      collected.push(...page.messages);
      if (!page.hasMore) { expect(page.nextCursor).toBeNull(); break; }
      expect(page.nextCursor).not.toBe(cursor);
      cursor = page.nextCursor;
    }
    const expected = ids.map((id, i) => ({ id, content: texts[i] }));
    if (order === 'desc') expected.reverse();
    expect(collected.map(({ id, content }) => ({ id, content }))).toEqual(expected);
  });

  const readTrackedMessagePages = async (
    args: { limit: number; order: 'asc' | 'desc'; roles: Array<'user' | 'assistant'> | null },
  ) => {
    const tracked = trackSqliteReads(db);
    state.client = { ...state.client, drizzle: tracked.drizzle };
    const pages: Array<{
      page: Awaited<ReturnType<typeof getMessagesForHistory>>; selects: number; bytesRead: number; largeValues: number;
    }> = [];
    let cursor: Awaited<ReturnType<typeof getMessagesForHistory>>['nextCursor'] = null;
    for (let i = 0; i < 100 && (i === 0 || cursor); i++) {
      const before = { ...tracked.reads };
      const page = await getMessagesForHistory({
        sessionIds: ['ordinary'], workdir: null, fromMs: null, toMs: null, agentKind: null,
        includeRewound: false, ...args, cursor,
      });
      pages.push({
        page,
        selects: tracked.reads.selects - before.selects,
        bytesRead: tracked.reads.stringBytes - before.stringBytes,
        largeValues: tracked.reads.largeValues - before.largeValues,
      });
      expect(page.hasMore).toBe(page.nextCursor !== null);
      cursor = page.nextCursor;
    }
    expect(cursor).toBeNull();
    return pages;
  };

  it.each(['asc', 'desc'] as const)('reads message bodies only up to the page byte budget (%s)', async (order) => {
    const body = JSON.stringify('x'.repeat(8 * 1024));
    const insert = db.prepare(
      "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, 'ordinary', 'user', ?, ?)",
    );
    const bulkIds = Array.from({ length: 40 }, (_, i) => `bulk-${i}`);
    bulkIds.forEach((id, i) => insert.run(id, id, body, 2000 + i));
    const pages = await readTrackedMessagePages({ limit: 100, order, roles: null });
    const expected = ['ordinary', ...bulkIds];
    expect(pages.flatMap(({ page }) => page.items.map((item) => item.id)))
      .toEqual(order === 'asc' ? expected : expected.reverse());
    expect(pages.length).toBeGreaterThan(4);
    for (const { page, selects, bytesRead } of pages) {
      const returnedBytes = Buffer.byteLength(JSON.stringify(page.items), 'utf8');
      expect(bytesRead).toBeLessThanOrEqual(returnedBytes + 2 * Buffer.byteLength(body, 'utf8'));
      expect(selects).toBeLessThanOrEqual(2);
    }
  });

  it.each([
    { order: 'asc' as const, limit: 100 },
    { order: 'desc' as const, limit: 100 },
    { order: 'asc' as const, limit: 5 },
    { order: 'desc' as const, limit: 5 },
  ])('keeps greedy budget pages, filters and tie order when stored sizes mislead ($order, limit=$limit)', async ({ order, limit }) => {
    const insert = db.prepare(
      'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at) VALUES (?, ?, \'ordinary\', ?, ?, ?, ?, ?)',
    );
    const escapedCjk = `"${'\\u4e2d'.repeat(3000)}"`;
    for (const id of ['tie-z', 'tie-a', 'tie-m', 'tie-b', 'tie-y', 'tie-c', 'tie-x', 'tie-d']) {
      insert.run(id, id, 'user', escapedCjk, null, 3000, null);
    }
    for (let i = 0; i < 6; i++) {
      insert.run(`meta-${i}`, `meta-${i}`, 'assistant', JSON.stringify('y'.repeat(5000)),
        JSON.stringify({ note: 'm'.repeat(4000) }), 3001 + i, null);
    }
    insert.run('oversize', 'oversize', 'user', JSON.stringify('z'.repeat(70 * 1024)), null, 3010, null);
    for (let i = 0; i < 3; i++) insert.run(`tool-${i}`, `tool-${i}`, 'tool_use', JSON.stringify('t'.repeat(9000)), null, 3011 + i, null);
    for (let i = 0; i < 2; i++) insert.run(`rewound-${i}`, `rewound-${i}`, 'user', JSON.stringify('r'.repeat(9000)), null, 3014 + i, 1);
    for (let i = 0; i < 20; i++) insert.run(`small-${i}`, `small-${i}`, 'assistant', JSON.stringify('ok'), null, 3020 + i, null);
    const expected = (db.prepare(
      "SELECT id FROM messages WHERE session_id = 'ordinary' AND rewind_at IS NULL AND role IN ('user', 'assistant') ORDER BY created_at, rowid",
    ).all() as Array<{ id: string }>).map((row) => row.id);
    const pages = await readTrackedMessagePages({ limit, order, roles: ['user', 'assistant'] });
    expect(pages.flatMap(({ page }) => page.items.map((item) => item.id)))
      .toEqual(order === 'asc' ? expected : expected.reverse());
    expect(pages.flatMap(({ page }) => page.items).find((item) => item.id === 'tie-z')?.content).toBe('中'.repeat(3000));
    expect(pages.flatMap(({ page }) => page.items).find((item) => item.id === 'meta-0')?.agentMeta)
      .toEqual({ note: 'm'.repeat(4000) });
    expect(pages.some(({ page }) => page.items.length === 1 && page.items[0].id === 'oversize')).toBe(true);
    pages.forEach(({ page, selects }, index) => {
      const budget = new HistoryPageBudget();
      expect(page.items.every((item) => budget.tryAdd(item))).toBe(true);
      const next = pages[index + 1]?.page.items[0];
      if (next && page.items.length < limit) expect(budget.tryAdd(next)).toBe(false);
      expect(page.items.length).toBeLessThanOrEqual(limit);
      expect(selects).toBeLessThanOrEqual(6);
    });
  });

  it('grows hydration batches when stored message sizes overstate the page', async () => {
    const insert = db.prepare(
      "INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, 'ordinary', 'user', ?, ?, ?)",
    );
    const paddedMeta = `{"k":1${' '.repeat(65 * 1024)}}`;
    const ids = Array.from({ length: 30 }, (_, i) => `padded-${i}`);
    ids.forEach((id, i) => insert.run(id, id, JSON.stringify('p'), paddedMeta, 4000 + i));
    const pages = await readTrackedMessagePages({ limit: 100, order: 'asc', roles: null });
    expect(pages).toHaveLength(1);
    expect(pages[0].page.items.map((item) => item.id)).toEqual(['ordinary', ...ids]);
    expect(pages[0].page.items[1].agentMeta).toEqual({ k: 1 });
    expect(pages[0].selects).toBeLessThanOrEqual(7);
  });

  it('caps body reads when large rows follow rows whose stored size overstates them', async () => {
    const insert = db.prepare(
      "INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, 'ordinary', 'user', ?, ?, ?)",
    );
    const paddedMeta = `{"k":1${' '.repeat(65 * 1024)}}`;
    const paddedIds = Array.from({ length: 30 }, (_, i) => `padded-${i}`);
    paddedIds.forEach((id, i) => insert.run(id, id, JSON.stringify('p'), paddedMeta, 4000 + i));
    const largeBody = JSON.stringify('L'.repeat(1024 * 1024));
    const largeIds = Array.from({ length: 12 }, (_, i) => `large-${i}`);
    largeIds.forEach((id, i) => insert.run(id, id, largeBody, null, 5000 + i));
    const pages = await readTrackedMessagePages({ limit: 100, order: 'asc', roles: null });
    expect(pages.map(({ page }) => page.items.map((item) => item.id)))
      .toEqual([['ordinary', ...paddedIds], ...largeIds.map((id) => [id])]);
    expect(pages[0].selects).toBeLessThanOrEqual(8);
    for (const { largeValues } of pages) expect(largeValues).toBeLessThanOrEqual(1);
  });

  it('sizes page candidates from stored lengths without loading message bodies', async () => {
    const tracked = trackSqliteReads(db);
    state.client = { ...state.client, drizzle: tracked.drizzle };
    await getMessagesForHistory({
      sessionIds: ['ordinary'], workdir: null, fromMs: null, toMs: null, agentKind: null, roles: null,
      includeRewound: false, limit: 10, cursor: null, order: 'asc',
    });
    const keys = tracked.reads.queries[0];
    const program = db.prepare(`EXPLAIN ${keys.query}`).all(...keys.params) as Array<{
      opcode: string; p1: number; p2: number; p5: number;
    }>;
    const { rootpage } = db.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'messages'").get() as { rootpage: number };
    const messageCursors = new Set(program.filter((op) => op.opcode === 'OpenRead' && op.p2 === rootpage).map((op) => op.p1));
    const bodyColumns = new Set((db.prepare('PRAGMA table_info(messages)').all() as Array<{ cid: number; name: string }>)
      .filter((column) => column.name === 'content' || column.name === 'agent_meta').map((column) => column.cid));
    const bodyReads = program.filter((op) => op.opcode === 'Column' && messageCursors.has(op.p1) && bodyColumns.has(op.p2));
    const sqliteByteLengthOnlyColumnRead = 0xc0;
    expect(bodyReads).toHaveLength(2);
    expect(bodyReads.map((op) => op.p5)).toEqual([sqliteByteLengthOnlyColumnRead, sqliteByteLengthOnlyColumnRead]);
  });

  it.each([false, true])('hydrates page bodies by message primary key even when filter indexes exist (analyzed=%s)', async (analyzed) => {
    db.exec(`
      CREATE INDEX test_messages_rewind_at_all ON messages (rewind_at);
      CREATE INDEX IF NOT EXISTS idx_messages_session_created ON messages (session_id, created_at);
    `);
    if (analyzed) db.exec('ANALYZE');
    const tracked = trackSqliteReads(db);
    state.client = { ...state.client, drizzle: tracked.drizzle };
    const hiddenIds = Array.from({ length: 150 }, (_, i) => `hidden-${i}`);
    const page = await getMessagesForHistory({
      sessionIds: [...hiddenIds, 'ordinary', 'visible'], workdir: null, fromMs: 1, toMs: null, agentKind: null,
      roles: ['user'], includeRewound: false, limit: 30, cursor: { createdAt: 1000, id: 'cursor', rowid: 1_000_000 },
      order: 'desc',
    });
    expect(page.items.map((item) => item.id))
      .toEqual(['visible', 'ordinary', ...hiddenIds.slice(122).reverse()]);
    expect(page.hasMore).toBe(true);
    expect(tracked.reads.queries).toHaveLength(2);
    const body = tracked.reads.queries[1];
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${body.query}`).all(...body.params) as Array<{ detail: string }>)
      .map((row) => row.detail);
    expect(plan.find((detail) => detail.includes(' messages '))).toMatch(/USING INDEX sqlite_autoindex_messages_1 \(id=\?\)/);
  });

  it.each([
    { change: 'deleted', sql: "DELETE FROM messages WHERE id = 'race-1'" },
    { change: 'rewound', sql: "UPDATE messages SET rewind_at = 1 WHERE id = 'race-1'" },
  ])('skips a candidate $change between the key and body reads without losing neighbours', async ({ sql }) => {
    const insert = db.prepare(
      "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, 'ordinary', 'user', ?, ?)",
    );
    for (let i = 0; i < 3; i++) insert.run(`race-${i}`, `race-${i}`, JSON.stringify(`race ${i}`), 5000 + i);
    const tracked = trackSqliteReads(db, (selectIndex) => { if (selectIndex === 1) db.exec(sql); });
    state.client = { ...state.client, drizzle: tracked.drizzle };
    const page = await getMessagesForHistory({
      sessionIds: ['ordinary'], workdir: null, fromMs: null, toMs: null, agentKind: null, roles: null,
      includeRewound: false, limit: 3, cursor: null, order: 'asc',
    });
    expect(page.items.map((item) => item.id)).toEqual(['ordinary', 'race-0']);
    expect(page).toMatchObject({ hasMore: true, nextCursor: { createdAt: 5001, id: 'race-1' } });
    const next = await getMessagesForHistory({
      sessionIds: ['ordinary'], workdir: null, fromMs: null, toMs: null, agentKind: null, roles: null,
      includeRewound: false, limit: 3, cursor: page.nextCursor, order: 'asc',
    });
    expect(next).toMatchObject({ items: [{ id: 'race-2' }], hasMore: false, nextCursor: null });
  });

  it.each([
    {
      change: 'marked as a failed sampling attempt',
      sql: "UPDATE messages SET agent_meta = json_set(agent_meta, '$.failedSamplingAttempt', json('true')) WHERE id = 'race-1'",
      args: { pluginProgressInputId: 'input-1', roles: null, includeRewound: false },
    },
    {
      change: 'reassigned to another progress input',
      sql: "UPDATE messages SET agent_meta = json_set(agent_meta, '$.pluginProgressInputId', 'input-2') WHERE id = 'race-1'",
      args: { pluginProgressInputId: 'input-1', roles: null, includeRewound: false },
    },
    {
      change: 'tombstoned while rewound rows are included',
      sql: "UPDATE messages SET role = 'message_tombstone', content = 'null', agent_meta = NULL, rewind_at = 1 WHERE id = 'race-1'",
      args: { roles: ['assistant' as const], includeRewound: true },
    },
    {
      change: 'rewritten past the time window',
      sql: "UPDATE messages SET created_at = 9000 WHERE id = 'race-1'",
      args: { toMs: 6000, roles: null, includeRewound: false },
    },
  ])('re-applies page filters to a candidate $change between the key and body reads', async ({ sql, args }) => {
    const insert = db.prepare(
      "INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, 'ordinary', 'assistant', ?, ?, ?)",
    );
    for (let i = 0; i < 3; i++) {
      insert.run(`race-${i}`, `race-${i}`, JSON.stringify(`race ${i}`), JSON.stringify({ pluginProgressInputId: 'input-1' }), 5000 + i);
    }
    const tracked = trackSqliteReads(db, (selectIndex) => { if (selectIndex === 1) db.exec(sql); });
    state.client = { ...state.client, drizzle: tracked.drizzle };
    const page = await getMessagesForHistory({
      sessionIds: ['ordinary'], workdir: null, fromMs: 4000, toMs: null, agentKind: null,
      limit: 3, cursor: null, order: 'asc', ...args,
    });
    expect(page).toMatchObject({ items: [{ id: 'race-0' }, { id: 'race-2' }], hasMore: false, nextCursor: null });
    expect(page.items).toHaveLength(2);
  });

  it('advances the activity cursor at the last byte-bounded session through the remote tool entry', async () => {
    db.prepare("UPDATE sessions SET title=?, updated_at=1000 WHERE id IN ('ordinary', 'visible', 'zero')")
      .run('标题'.repeat(6000));
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 3; i++) {
      const page = await invokeHistory('list_sessions', { limit: 100, time_field: 'activity', order: 'asc',
        ...(cursor ? { cursor } : {}) }) as any;
      expect(page.sessions).toHaveLength(1);
      ids.push(page.sessions[0].id);
      expect(page.sessions[0].title).toBe('标题'.repeat(6000));
      cursor = page.nextCursor;
      expect(page.hasMore).toBe(i < 2);
    }
    expect(ids).toEqual(['ordinary', 'visible', 'zero']);
  });

  it.each([0, 2])('continues tool search at the consumed candidate without hydrating the remaining page (radius=%s)', async (radius) => {
    setChatEmbeddingEnabled(false);
    const text = 'budgetneedle ' + '文'.repeat(18000);
    const ids = ['budget-z', 'budget-a', 'budget-m'];
    for (const id of ids) {
      db.prepare("INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, 'ordinary', 'user', ?, 1000)")
        .run(id, JSON.stringify(text));
      db.prepare("INSERT INTO messages_fts VALUES (?, 'ordinary', 'user', ?)").run(id, 'budgetneedle');
    }
    const found: string[] = [];
    const registry = new XdtHelperToolRegistry();
    const searchCompanionRooms = vi.fn(async () => null);
    registerSearchChatHistoryTool(registry, { getSessionContext: () => ({
      sessionId: 'ordinary', agentKind: 'pi', workingDir: '/work',
    }), history: {
      listWorkdirs: vi.fn(), listSessions: vi.fn(), getMessages: vi.fn(),
      searchChatHistory: async args => ({ ok: true, result: await searchChatHistoryHybrid(args) }),
      searchCompanionRooms,
    } });
    let cursor: string | undefined;
    for (let i = 0; i < 3; i++) {
      const queries = vi.spyOn(state.client, 'query');
      const page = historyPayload(await registry.call('search_chat_history', {
        query: 'budgetneedle', limit: 10, context_radius: radius, ...(cursor ? { cursor } : {}),
      })) as any;
      const contextQueries = queries.mock.calls.filter(([sql]) => String(sql).includes('_anchorOrder'));
      queries.mockRestore();
      expect(page.hits).toHaveLength(1);
      expect(page.hits[0].context.find((row: any) => row.isHit).content).toBe(text);
      if (radius === 2) {
        expect(contextQueries).toHaveLength(1);
        const contextParams = (contextQueries[0][1] ?? []) as unknown[];
        expect(new Set(contextParams.filter((value): value is string =>
          typeof value === 'string' && ids.includes(value),
        )).size).toBe(1);
      }
      found.push(page.hits[0].messageId);
      expect(page.hasMore).toBe(i < 2);
      if (page.nextCursor !== null) { expect(page.nextCursor).not.toBe(cursor); cursor = page.nextCursor; }
    }
    expect(found.sort()).toEqual(ids.sort());
    expect(searchCompanionRooms).toHaveBeenCalledTimes(1);
    expect(searchCompanionRooms).toHaveBeenCalledWith(expect.objectContaining({
      localCandidateIds: expect.arrayContaining(ids),
    }));
    const internal = await searchChatHistoryHybrid({ ...searchArgs, query: 'budgetneedle', limit: 10, contextRadius: radius });
    expect(internal.hits.map(hit => hit.messageId).sort()).toEqual(ids.sort());
    expect(internal.hasMore).toBe(false);
  });

  it('finds old active teammate conversations and keeps legacy source separate', async () => {
    db.exec(`
      UPDATE sessions SET created_at=1, updated_at=1000, status='archived' WHERE id='visible';
      UPDATE bot_session_links SET role='channel', route_key='im:telegram:123:g:456:t:789' WHERE session_id='visible';
      UPDATE sessions SET source='telegram', created_at=1, updated_at=1000 WHERE id='ordinary';
    `);
    const created = await invokeHistory('list_sessions', { teammate_id: 'visible', from: '1970-01-01T00:00:00.900Z' });
    expect(created).toMatchObject({ ok: true, sessions: [] });
    const active = await invokeHistory('list_sessions', {
      teammate_id: 'visible', time_field: 'activity', from: '1970-01-01T00:00:00.900Z', limit: 1,
    });
    expect(active).toMatchObject({ ok: true, sessions: [{ id: 'visible', status: 'archived',
      companion: { id: 'visible', role: 'channel', channel: 'telegram' } }] });
    const own = await invokeHistory('search_chat_history', { query: 'needle', teammate_id: 'visible' });
    expect(own).toMatchObject({ ok: true, hits: [{ sessionId: 'visible', context: [{ content: 'needle' }] }] });
    expect((own as any).hits).toHaveLength(1);
    const legacy = await invokeHistory('search_chat_history', { query: 'needle', source: 'telegram' });
    expect(legacy).toMatchObject({ ok: true, sessions: { ordinary: { source: 'telegram', companion: null } } });
    expect((legacy as any).hits.map((hit: any) => hit.sessionId)).toEqual(['ordinary']);
  });

  it.each([
    { teammateId: 'visible' },
    { source: 'telegram' },
    { sessionIds: ['visible'] },
    { workdir: 'E:/fixture/visible' },
  ])(
    'filters local vector candidates before limiting: %j', async (filter) => {
      db.prepare("UPDATE sessions SET source='telegram', working_dir='E:/fixture/visible' WHERE id='visible'").run();
      const result = await searchChatHistoryHybrid({
        ...searchArgs, remoteVisibleOnly: false, query: 'semantic-only', ...filter,
      });
      expect(result.vectorUsed).toBe(true);
      expect(result.hits.map(hit => hit.sessionId)).toEqual(['visible']);
      expect(result.hits[0]).toMatchObject({ vectorRank: 1, context: [{ content: 'needle' }] });
      expect(result.hits[0].ftsRank).toBeNull();
    },
  );

  it('fills the next page when another session crowds out later semantic hits', async () => {
    db.prepare("UPDATE messages SET session_id='visible' WHERE id='hidden-0'").run();
    const args = { ...searchArgs, remoteVisibleOnly: false, query: 'semantic-only', sessionIds: ['visible'] };
    const first = await searchChatHistoryHybrid(args);
    expect(first.hits.map(hit => hit.messageId)).toEqual(['hidden-0']);
    expect(first).toMatchObject({ poolSize: 2, hasMore: true, nextOffset: 1 });

    const second = await searchChatHistoryHybrid({ ...args, offset: 1 });
    expect(second.hits.map(hit => hit.messageId)).toEqual(['visible']);
    expect(second.hits[0]).toMatchObject({ vectorRank: 2, ftsRank: null });
    expect(second).toMatchObject({ hasMore: false, nextOffset: null });
  });

  it('paginates activity ties and preserves the existing scope intersection', async () => {
    db.exec(`
      UPDATE sessions SET created_at=1, updated_at=2, user_send_at=1000 WHERE id IN ('visible', 'zero');
      UPDATE bot_session_links SET bot_id='visible', role='thread' WHERE session_id='zero';
    `);
    const args = { teammate_id: 'visible', time_field: 'activity', limit: 1 };
    const first = await invokeHistory('list_sessions', args) as any;
    const second = await invokeHistory('list_sessions', { ...args, cursor: first.nextCursor }) as any;
    expect([first.sessions[0].id, second.sessions[0].id]).toEqual(['zero', 'visible']);
    expect(second.hasMore).toBe(false);
    expect(first.sessions[0]).toMatchObject({ lastActivityAt: '1970-01-01T00:00:01.000Z', companion: { role: 'thread' } });
    const restricted = await listSessionsForHistory({ ...listArgs, teammateId: 'visible', sessionIds: ['ordinary'] });
    expect(restricted.items).toEqual([]);
    const search = await searchChatHistoryHybrid({ ...searchArgs, teammateId: 'visible', sessionIds: ['ordinary'] });
    expect(search.hits).toEqual([]);
  });

  it('paginates the visible list without hidden rows consuming slots or cursors', async () => {
    const first = await listSessionsForHistory(listArgs);
    const second = await listSessionsForHistory({ ...listArgs, cursor: first.nextCursor });
    const last = await listSessionsForHistory({ ...listArgs, cursor: second.nextCursor });
    expect([first, second, last].map((page) => page.items.map((row) => row.id))).toEqual([
      ['ordinary'],
      ['visible'],
      ['zero'],
    ]);
    expect(first.nextCursor?.id).toBe('ordinary');
    expect(last).toMatchObject({ hasMore: false, nextCursor: null });
    expect(
      (await listSessionsForHistory({ ...listArgs, remoteVisibleOnly: false })).items[0].id,
    ).toBe('hidden-0');
    expect(
      Object.fromEntries(
        await readRemoteBotSessionAccessBatch([
          'ordinary',
          'visible',
          'zero',
          'hidden-0',
          'archived',
          'orphan',
        ]),
      ),
    ).toEqual({
      ordinary: 'ordinary',
      visible: 'visible',
      zero: 'visible',
      'hidden-0': 'background',
      archived: 'background',
      orphan: 'background',
    });
  });

  it.each([true, false])(
    'filters both retrieval arms before ranks, pool metadata and pagination (FTS only=%s)',
    async (skipVector) => {
      const pages = await Promise.all(
        [0, 1, 2].map((offset) => searchChatHistoryHybrid({ ...searchArgs, skipVector, offset })),
      );
      expect(pages.map((page) => page.hits.map((hit) => hit.sessionId))).toEqual([
        ['ordinary'],
        ['visible'],
        ['zero'],
      ]);
      expect(pages.map((page) => page.nextOffset)).toEqual([1, 2, null]);
      expect(pages.map((page) => page.hasMore)).toEqual([true, true, false]);
      expect(pages.every((page) => page.poolSize === 3 && !page.poolCapped)).toBe(true);
      expect(pages[0].hits[0]).toMatchObject({ ftsRank: 1, vectorRank: skipVector ? null : 1 });
      expect(pages[0].vectorUsed).toBe(!skipVector);
      db.exec("DELETE FROM messages_fts WHERE message_id NOT IN ('ordinary', 'visible', 'zero')");
      const withoutHidden = await searchChatHistoryHybrid({ ...searchArgs, skipVector });
      expect(withoutHidden).toEqual(pages[0]);
    },
  );

  it('returns a terminal empty page for an all-hidden scope', async () => {
    const page = await listSessionsForHistory({
      ...listArgs,
      sessionIds: ['hidden-0', 'archived', 'orphan'],
    });
    expect(page).toEqual({ items: [], nextCursor: null, hasMore: false });
    const result = await searchChatHistoryHybrid({
      ...searchArgs,
      sessionIds: ['hidden-0', 'archived', 'orphan'],
    });
    expect(result).toMatchObject({
      hits: [],
      sessions: {},
      nextOffset: null,
      hasMore: false,
      poolSize: 0,
      poolCapped: false,
      vectorUsed: false,
    });
  });

  it('retrieves semantic-only visible hits beyond 250 closer hidden vectors', async () => {
    db.exec('DELETE FROM messages_fts');
    const result = await searchChatHistoryHybrid({ ...searchArgs, limit: 10 });
    expect(result.vectorUsed).toBe(true);
    expect(result.hits.map((hit) => hit.sessionId)).toEqual(['ordinary', 'visible', 'zero']);
    expect(result.hits.every((hit) => hit.ftsRank === null)).toBe(true);
    expect(result).toMatchObject({
      poolSize: 3,
      poolCapped: false,
      hasMore: false,
      nextOffset: null,
    });
    const scoped = await searchChatHistoryHybrid({
      ...searchArgs,
      sessionIds: ['visible'],
      roles: ['user'],
      fromMs: 0,
    });
    expect(scoped.vectorUsed).toBe(true);
    expect(scoped.hits.map((hit) => hit.sessionId)).toEqual(['visible']);
  });

  it.each([true, false])('does not distinguish inaccessible IDs from missing IDs across the remote query (FTS only=%s)', async (ftsOnly) => {
    setChatEmbeddingEnabled(!ftsOnly);
    const invoke = (session_ids: string[]) => invokeHistory('search_chat_history', { query: 'needle', session_ids, limit: 1 });
    for (const ids of [['hidden-0'], ['archived'], ['orphan'], ['hidden-0', 'archived', 'orphan', 'missing']]) {
      const empty = await invoke(ids);
      expect(empty).toMatchObject({ ok: true, hits: [], sessions: {}, hasMore: false, nextCursor: null });
      const mixedIds = ['ordinary', 'visible', ...ids];
      const visible = await invoke(mixedIds);
      expect(visible).toMatchObject({ ok: true, hits: [{ sessionId: 'ordinary' }], hasMore: true });
      db.exec('SAVEPOINT inaccessible');
      try {
        for (const id of ids) db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
        expect(await invoke(ids)).toEqual(empty);
        expect(await invoke(mixedIds)).toEqual(visible);
      } finally {
        db.exec('ROLLBACK TO inaccessible; RELEASE inaccessible');
      }
    }
  });

  it('projects parent references using current source visibility without changing local history', async () => {
    for (const parent of ['visible', 'zero', 'hidden-0', 'archived', 'orphan', 'missing']) {
      db.prepare("UPDATE sessions SET parent_session_id = ? WHERE id = 'ordinary'").run(parent);
      const result = await invokeHistory('list_sessions', { order: 'asc', limit: 1 });
      expect(result).toMatchObject({
        ok: true,
        sessions: [{ id: 'ordinary' }],
        hasMore: true,
      });
      if (parent !== 'missing') {
        expect(result).toHaveProperty('sessions.0.parentSessionId', parent);
      } else {
        expect(result).not.toHaveProperty('sessions.0.parentSessionId');
      }
      const local = await listSessionsForHistory({ ...listArgs, sessionIds: ['ordinary'], remoteVisibleOnly: false });
      expect(local.items[0].parentSessionId).toBe(parent);
    }
  });

  it('keeps all diagnostics identical with hidden-only vectors and no vectors', async () => {
    db.exec(`DELETE FROM chat_messages_vec_v1 WHERE rowid IN (
      SELECT rowid FROM embedding_jobs WHERE source_id IN ('ordinary', 'visible', 'zero'))`);
    const before = await invokeHistory('search_chat_history', { query: 'needle' });
    expect(before).toMatchObject({ ok: true, vector_used: false });
    db.exec('DELETE FROM chat_messages_vec_v1');
    expect(await invokeHistory('search_chat_history', { query: 'needle' })).toEqual(before);
  });

  it('does not expose an invisible-only workdir through empty-scope diagnostics', async () => {
    const workdir = path.resolve('hidden-workdir');
    db.prepare("UPDATE sessions SET working_dir = ? WHERE id = 'hidden-0'").run(workdir);
    const before = await invokeHistory('search_chat_history', { query: 'needle', workdir });
    expect(before).toMatchObject({ ok: true, hits: [], vector_used: false });
    db.exec("DELETE FROM sessions WHERE id = 'hidden-0'");
    expect(await invokeHistory('search_chat_history', { query: 'needle', workdir })).toEqual(before);
  });
});
