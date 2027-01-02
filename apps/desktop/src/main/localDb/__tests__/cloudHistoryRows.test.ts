import path from 'node:path';

import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createBetterSqliteDatabase } from '../betterSqliteFactory';
import { searchChatHistoryHybrid } from '../chatHistorySearch';
import type { DbClient } from '../client/DbClient';
import { runMigrationReplay } from '../migrationRunner';
import { registerCjkSeg } from '../registerCjkSeg';
import * as schema from '../schema';
import { loadSqliteVec, supportsBundledSqliteVec } from './sqliteVecTestUtils';

const h = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('../client/current', () => ({ getDbClient: () => h.client }));
vi.mock('../../embedding-host', () => ({ getEmbeddingService: () => null }));

type SearchArgs = Parameters<typeof searchChatHistoryHybrid>[0];
type Read = { sql: string; params: unknown[]; visits: number; rows: Array<Record<string, unknown>> };

const TASKS = 1_200;
const PLAIN_PER_TASK = 6;
const IMPORTED = 1_300;
const IMPORT_TASKS = ['task-0003', 'task-0700', 'task-1100'];
const LAST = 10_000_000;
const defaults: SearchArgs = {
  query: 'build', sessionIds: null, workdir: null, fromMs: null, toMs: null, agentKind: null,
  roles: ['user', 'assistant', 'ask_user', 'plan_review'], contextRadius: 0, limit: 50, offset: 0, skipVector: true,
};

const PREVIOUS_SCAN_SQL = (filter: string) => `
  SELECT m.id AS id
    FROM sessions s CROSS JOIN messages m
   WHERE m.session_id = s.id AND m.role = 'assistant'
     AND m.client_id >= 'cloud-history:' AND m.client_id < 'cloud-history;'
     AND m.content GLOB '[[]*{*}*,*{*' AND m.rewind_at IS NULL ${filter}
   ORDER BY m.created_at DESC, m.id DESC LIMIT ?`;

let sqlite: Database.Database;
let visits = 0;
const reads: Read[] = [];
const taskId = (index: number) => `task-${String(index).padStart(4, '0')}`;

function open(imported: boolean): Database.Database {
  const db = createBetterSqliteDatabase(':memory:');
  loadSqliteVec(db);
  runMigrationReplay(db, { drizzleDir: path.resolve(__dirname, '../../../../drizzle') });
  registerCjkSeg(db);
  const addSession = db.prepare(
    `INSERT INTO sessions (id, title, status, source, agent_kind, working_dir, created_at, updated_at)
     VALUES (?, 'task', 'active', ?, 'cc', ?, 1, 1)`,
  );
  const addMessage = db.prepare(
    `INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
     VALUES (?, ?, ?, 'assistant', ?, ?, ?)`,
  );
  db.transaction(() => {
    for (let task = 0; task < TASKS; task++) {
      addSession.run(taskId(task), task % 2 ? 'desktop' : 'telegram', `/work/${task % 3}`);
      for (let index = 0; index < PLAIN_PER_TASK; index++) {
        addMessage.run(`plain-${task}-${index}`, `client-${task}-${index}`, taskId(task), '"ordinary note"', 1_000 + task * 10 + index, null);
      }
    }
    if (!imported) return;
    for (let index = 0; index < IMPORTED; index++) {
      const text = index % 4 ? ['run bui', `ld ${index}`] : ['unrelated ', `note ${index}`];
      const content = index % 50 === 7
        ? JSON.stringify([{ type: 'text', text: 'build alone' }])
        : JSON.stringify(text.map((part) => ({ type: 'text', text: part })));
      addMessage.run(
        `import-${(index * 7_919) % IMPORTED}`, `cloud-history:${index}`, IMPORT_TASKS[index % 3]!,
        content, 5_000_000 + Math.floor(index / 3), index % 60 === 11 ? 1 : null,
      );
    }
  })();
  return db;
}

function use(db: Database.Database): void {
  sqlite = db;
  db.function('count_visit', { deterministic: false, varargs: true }, () => { visits++; return 1; });
  h.client = {
    drizzle: drizzle(db, { schema }),
    vecAvailable: false,
    query: async (sql: string, params: unknown[] = []) => {
      visits = 0;
      const counted = sql.replace(/m\.rewind_at IS NULL/g, 'count_visit(m.id) AND m.rewind_at IS NULL');
      const rows = db.prepare(counted).all(...params) as Array<Record<string, unknown>>;
      reads.push({ sql, params, visits, rows });
      return rows;
    },
  } as unknown as DbClient;
}

const cloudReads = () => reads.filter(({ sql }) => sql.includes('m.client_id >='));
const describeWithDb = supportsBundledSqliteVec ? describe : describe.skip;

describeWithDb('cloud history rows', () => {
  let plain: Database.Database;
  let imported: Database.Database;

  beforeAll(() => {
    plain = open(false);
    imported = open(true);
    for (const db of [plain, imported]) {
      db.pragma('analysis_limit = 1000');
      db.exec('ANALYZE');
    }
  });
  afterAll(() => {
    plain?.close();
    imported?.close();
  });
  beforeEach(() => { reads.length = 0; });

  it.each([
    ['no time range', {}],
    ['a start and an end', { fromMs: 1, toMs: LAST }],
  ] as Array<[string, Partial<SearchArgs>]>)('reads no message rows when nothing was imported (%s)', async (_name, filter) => {
    use(plain);
    for (const query of ['build', '登录失败 build_target']) {
      reads.length = 0;
      const result = await searchChatHistoryHybrid({ ...defaults, ...filter, query });
      expect(result.hits).toEqual([]);
      expect(result.poolCapped).toBe(false);
      expect(cloudReads().length).toBeGreaterThan(0);
      for (const read of cloudReads()) {
        const plan = plain.prepare(`EXPLAIN QUERY PLAN ${read.sql}`).all(...read.params)
          .map((row) => (row as { detail: string }).detail);
        expect(plan).toContainEqual(
          expect.stringMatching(/^SEARCH m USING COVERING INDEX uniq_messages_session_client \(session_id=\? AND client_id>\? AND client_id<\?\)/),
        );
        expect(read.visits, read.sql).toBe(0);
      }
    }
  });

  const filters: Array<[string, Partial<SearchArgs>, string, unknown[]]> = [
    ['no filter', {}, '', []],
    ['a start and an end', { fromMs: 5_000_050, toMs: 5_000_300 }, 'AND m.created_at >= ? AND m.created_at < ?', [5_000_050, 5_000_300]],
    ['a start', { fromMs: 5_000_200 }, 'AND m.created_at >= ?', [5_000_200]],
    ['one source', { source: 'telegram' }, 'AND s.source = ?', ['telegram']],
    ['selected tasks', { sessionIds: ['task-0003', 'task-0005'] }, 'AND s.id IN (?, ?)', ['task-0003', 'task-0005']],
    ['a source and a range', { source: 'desktop', fromMs: 1, toMs: 5_000_200 }, 'AND s.source = ? AND m.created_at >= ? AND m.created_at < ?', ['desktop', 1, 5_000_200]],
    ['no eligible rows', { fromMs: LAST, toMs: LAST + 1 }, 'AND m.created_at >= ? AND m.created_at < ?', [LAST, LAST + 1]],
  ];

  it.each(filters)('reads the same replies in the same order as one scan for %s', async (_name, filter, where, params) => {
    use(imported);
    const pool = 40;
    const result = await searchChatHistoryHybrid({
      ...defaults, ...filter, query: 'zzzabsent', ftsPoolLimit: pool, filterVisibleConversationHits: true,
    });
    const expected = imported.prepare(PREVIOUS_SCAN_SQL(where)).all(...params, pool * 4 + 1)
      .map((row) => (row as { id: string }).id);
    const pages = reads.filter(({ sql }) => sql.includes('AS contentLength') && sql.includes('json_each'));
    const read = pages.flatMap(({ rows }) => rows.map((row) => row.messageId));
    expect(read).toEqual(expected.slice(0, pool * 4));
    expect(result.poolCapped).toBe(expected.length > pool * 4);
    for (const entry of cloudReads()) expect(entry.visits, entry.sql).toBeLessThanOrEqual(500);
  });

  it('returns the same hits across pages as scanning every imported reply', async () => {
    use(imported);
    const range = { fromMs: 5_000_000, toMs: LAST };
    const scanned = imported.prepare(PREVIOUS_SCAN_SQL('AND m.created_at >= ? AND m.created_at < ?'))
      .all(range.fromMs, range.toMs, 200) as Array<{ id: string }>;
    const text = imported.prepare('SELECT content FROM messages WHERE id = ?').pluck();
    const matching = scanned.map((row) => row.id).filter((id) => String(text.get(id)).includes('run bui')).slice(0, 50);
    const first = await searchChatHistoryHybrid({ ...defaults, ...range, limit: 20 });
    const second = await searchChatHistoryHybrid({ ...defaults, ...range, limit: 20, offset: 20 });
    const imports = [...first.hits, ...second.hits].map((hit) => hit.messageId)
      .filter((id) => String(text.get(id)).includes('run bui'));
    expect(imports.length).toBeGreaterThan(10);
    expect(imports).toEqual(matching.slice(0, imports.length));
  });

  it('leaves out a reply removed between finding it and reading it', async () => {
    use(imported);
    const client = h.client as DbClient;
    const [newest] = imported.prepare(PREVIOUS_SCAN_SQL("AND m.content LIKE '%run bui%'")).all(1) as Array<{ id: string }>;
    imported.exec('SAVEPOINT removed');
    try {
      h.client = {
        ...client,
        query: async (sql: string, params: unknown[] = []) => {
          const rows = await client.query(sql, params);
          if (sql.includes('m.rowid = hit.value')) imported.prepare('UPDATE messages SET rewind_at = 1 WHERE id = ?').run(newest!.id);
          return rows;
        },
      };
      const result = await searchChatHistoryHybrid(defaults);
      expect(result.hits.length).toBeGreaterThan(0);
      expect(result.hits.map((hit) => hit.messageId)).not.toContain(newest!.id);
    } finally {
      imported.exec('ROLLBACK TO removed; RELEASE removed');
    }
  });
});
