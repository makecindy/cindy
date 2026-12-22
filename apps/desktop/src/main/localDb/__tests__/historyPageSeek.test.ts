import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig, SQLiteSyncDialect, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { getMessagesForHistory, type HistoryCursor } from '../chatHistoryReader';
import { searchChatHistoryHybrid } from '../chatHistorySearch';
import { cjkSeg } from '../cjkSeg';
import { botProfiles, botSessionLinks, messages, sessions } from '../schema';

const state = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('../client/current', () => ({ getDbClient: () => state.client }));
vi.mock('../../embedding-host', () => ({ getEmbeddingService: () => null }));
vi.mock('../../logger', () => ({ createLogger: () => ({ info() {}, warn() {} }) }));

const LONG_TASK_ROWS = 3_000;
const ROWS_PER_TIMESTAMP = 3;
let db: Database.Database;
let statements: Array<{ sql: string; plan: string }>;

const timeOf = (n: number) => 1_000 + Math.floor(n / ROWS_PER_TIMESTAMP);
const idOf = (n: number) => `m${String(n).padStart(5, '0')}`;

beforeAll(() => {
  db = new Database(':memory:');
  const dialect = new SQLiteSyncDialect();
  for (const table of [sessions, messages, botProfiles, botSessionLinks] as SQLiteTable[]) {
    const { name, columns, indexes } = getTableConfig(table);
    db.exec(`CREATE TABLE ${name} (${columns.map(column =>
      `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`).join(', ')})`);
    if (table !== messages) continue;
    for (const { config } of indexes) {
      const indexed = config.columns.map(column => 'name' in column ? column.name : dialect.sqlToQuery(column).sql);
      db.exec(`CREATE ${config.unique ? 'UNIQUE ' : ''}INDEX ${config.name} ON ${name} (${indexed.join(', ')})`
        + (config.where ? ` WHERE ${dialect.sqlToQuery(config.where).sql}` : ''));
    }
  }
  db.exec('CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, session_id UNINDEXED, role UNINDEXED, content)');
  const session = db.prepare("INSERT INTO sessions (id, title, agent_kind, source, status, updated_at, created_at) VALUES (?, ?, 'cc', 'desktop', 'active', 1, 1)");
  const insert = db.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  db.transaction(() => {
    session.run('long', 'long');
    for (let n = 0; n < LONG_TASK_ROWS; n++) {
      insert.run(idOf(n), idOf(n), 'long', n % 2 ? 'assistant' : 'user', JSON.stringify(`text ${n}`), timeOf(n));
    }
    for (let s = 0; s < 300; s++) {
      session.run(`short-${s}`, 'short');
      for (let n = 0; n < 4; n++) insert.run(`s${s}-${n}`, `s${s}-${n}`, `short-${s}`, 'user', '"filler"', timeOf(n));
    }
    db.prepare('INSERT INTO messages_fts (message_id, session_id, role, content) VALUES (?, ?, ?, ?)')
      .run(idOf(1_501), 'long', 'assistant', cjkSeg('needle'));
  })();
  db.exec('ANALYZE');
  const explain = (sql: string, params: unknown[]) => statements.push({
    sql,
    plan: db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params).map(row => (row as { detail: string }).detail).join('\n'),
  });
  state.client = {
    vecAvailable: false,
    drizzle: drizzle(db, { logger: { logQuery: (sql, params) => { explain(sql, params); } } }),
    query: async (sql: string, params: unknown[] = []) => {
      explain(sql, params);
      return db.prepare(sql).all(...params);
    },
  };
});

beforeEach(() => { statements = []; });
afterAll(() => { state.client = null; db.close(); });

function expectSeek(plans: string[]) {
  expect(plans.length).toBeGreaterThan(0);
  for (const plan of plans) {
    expect(plan).not.toContain('MULTI-INDEX OR');
    expect(plan).toMatch(/session_id=\? AND created_at[<>]\?/);
  }
}

it.each([[null], [['user', 'assistant']]] as const)('reads only the neighbours of a search hit in a long task (roles %j)', async (roles) => {
  const { hits } = await searchChatHistoryHybrid({
    query: 'needle', sessionIds: null, workdir: null, fromMs: null, toMs: null, agentKind: null,
    roles: roles ? [...roles] : null, contextRadius: 4, limit: 5, offset: 0, skipVector: true,
  });
  expect(hits.map(hit => hit.context.map(message => message.id))).toEqual([
    Array.from({ length: 9 }, (_, i) => idOf(1_497 + i)),
  ]);
  expectSeek(statements.filter(({ sql }) => sql.includes('_anchorOrder')).map(({ plan }) => plan));
});

it.each(['asc', 'desc'] as const)('pages a long task by time and id without rereading it (%s)', async (order) => {
  const seen: string[] = [];
  let cursor: HistoryCursor | null = { createdAt: timeOf(1_501), id: idOf(1_501) };
  for (let page = 0; page < 3 && cursor; page++) {
    const result = await getMessagesForHistory({
      sessionIds: ['long'], workdir: null, fromMs: null, toMs: null, agentKind: null, roles: null,
      includeRewound: false, limit: 5, cursor, order, tieBreaker: 'id',
    });
    seen.push(...result.items.map(message => message.id));
    cursor = result.nextCursor;
  }
  expect(seen).toEqual(Array.from({ length: 15 }, (_, i) => idOf(order === 'asc' ? 1_502 + i : 1_500 - i)));
  expectSeek(statements.filter(({ sql }) => /"messages"\."created_at" [<>]=/.test(sql) || / or \(/.test(sql)).map(({ plan }) => plan));
});
