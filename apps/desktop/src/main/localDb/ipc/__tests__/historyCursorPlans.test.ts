import path from 'node:path';

import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createBetterSqliteDatabase } from '../../betterSqliteFactory';
import { runMigrationReplay } from '../../migrationRunner';
import * as schema from '../../schema';
import { loadSqliteVec, supportsBundledSqliteVec } from '../../__tests__/sqliteVecTestUtils';
import type { DbClient } from '../../client/DbClient';

const h = vi.hoisted(() => ({
  db: null as unknown,
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => { h.handlers.set(channel, handler); } },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../client/current', () => ({
  getDbClient: () => ({ drizzle: h.db }),
  getCurrentDbClientSnapshot: () => undefined,
}));
vi.mock('../../../cindy-media/generatedImageRecovery', () => ({
  recoverGeneratedImagesForHistory: async () => undefined,
}));
vi.mock('../../../cindy-media/taskImageDelivery', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../cindy-media/taskImageDelivery')>(),
  restoreTaskImageRows: async (_client: unknown, rows: unknown[]) => rows,
}));

vi.mock('../../../scheduler-host/cindyGroupDeliveryStore', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../scheduler-host/cindyGroupDeliveryStore')>(),
  readGroupRunDeliveries: () => () => ({ text: 'SILENT' }),
}));

import { createReadMessagesList, readPriorUserRoundCost } from '../localHistoryViewReader';
import { readMessagesAround } from '../../messagesAroundRead';
import { readSessionNavIndex } from '../../messageNavIndex';
import { registerMessageIpc } from '../messages';
import { regenerateTitleMaterial } from '../../latestMessageText';

type Row = { id: string; rowid: number; role: string; created_at: number; agent_meta: string | null };
type Listed = { id: string; role: string; agentMeta?: { userTurnCostUsd?: number } | null };
type Direction = 'before' | 'after';

const ROWS = 6_000;
const CLEARED_AT = 1_300;
const MAX_VISITS = 1_200;
const SILENT_ROWS = 2_000;
const TASKS = ['task', 'cleared'] as const;
const statements: Array<{ query: string; params: unknown[] }> = [];
let sqlite: Database.Database;
let client: DbClient;
let visits = 0;

function roleOf(index: number): string {
  if (index % 60 === 0 || index % 60 === 30) return 'user';
  if (index % 6 === 1) return 'assistant';
  return index % 2 ? 'tool_use' : 'tool_result';
}

function seed(): void {
  const addSession = sqlite.prepare(
    `INSERT INTO sessions (id, title, status, source, agent_kind, created_at, updated_at, cleared_at)
     VALUES (?, 'task', 'active', 'desktop', 'cc', 1, 1, ?)`,
  );
  const addMessage = sqlite.prepare(
    `INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at, agent_meta)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  sqlite.transaction(() => {
    for (const task of TASKS) {
      addSession.run(task, task === 'cleared' ? CLEARED_AT : null);
      for (let index = 0; index < ROWS; index++) {
        const role = roleOf(index);
        const meta = role === 'assistant' ? { turnCostUsd: 1 + (index % 5) }
          : role === 'user' && index % 60 === 30 ? { autoResume: true } : null;
        addMessage.run(`${task}-${index}`, `${task}-c-${index}`, task, role,
          role === 'tool_use' ? '{"toolName":"Bash","input":{"command":"pwd"}}' : `"text ${index}"`,
          1_000 + Math.floor(index / 7), index % 97 === 5 ? 1 : null, meta && JSON.stringify(meta));
      }
    }
    addSession.run('quiet', null);
    const silent = JSON.stringify({ origin: { kind: 'scheduler', runId: 'run' } });
    for (let index = 0; index < SILENT_ROWS + 20; index++) {
      const spoken = index < 10 || index >= SILENT_ROWS + 10;
      addMessage.run(`quiet-${index}`, `quiet-c-${index}`, 'quiet', 'assistant', spoken ? '"text"' : '"NO_REPLY"',
        1_000 + Math.floor(index / 7), null, spoken ? null : silent);
    }
    for (let task = 0; task < 200; task++) {
      addSession.run(`small-${task}`, null);
      for (let index = 0; index < 20; index++) {
        addMessage.run(`small-${task}-${index}`, `c-${index}`, `small-${task}`, roleOf(index), '""', 1_000 + index, null, null);
      }
    }
  })();
}

function setPlannerStats(stats: 'none' | 'collected'): void {
  if (sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_stat1'").get()) sqlite.exec('DELETE FROM sqlite_stat1');
  sqlite.pragma('analysis_limit = 1000');
  if (stats === 'collected') sqlite.exec('ANALYZE');
  sqlite.exec('ANALYZE sqlite_schema');
}

function referenceIds(task: string, direction: Direction, cursor: Row, limit: number): string[] {
  const op = direction === 'before' ? '<' : '>';
  const order = direction === 'before' ? 'DESC' : 'ASC';
  return (sqlite.prepare(
    `SELECT m.id FROM messages m JOIN sessions s ON s.id = m.session_id
     WHERE m.session_id = ? AND m.rewind_at IS NULL AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
       AND (m.created_at ${op} ? OR (m.created_at = ? AND m.rowid ${op} ?))
     ORDER BY m.created_at ${order}, m.rowid ${order} LIMIT ?`,
  ).all(task, cursor.created_at, cursor.created_at, cursor.rowid, limit) as Array<{ id: string }>).map((row) => row.id);
}

function row(id: string): Row {
  return sqlite.prepare('SELECT id, rowid, role, created_at, agent_meta FROM messages WHERE id = ?').get(id) as Row;
}

function referenceCosts(task: string): Map<string, number> {
  const rows = sqlite.prepare(
    `SELECT m.id, m.rowid, m.role, m.created_at, m.agent_meta FROM messages m JOIN sessions s ON s.id = m.session_id
     WHERE m.session_id = ? AND m.rewind_at IS NULL AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)`,
  ).all(task) as Row[];
  rows.sort((a, b) => a.created_at - b.created_at || a.rowid - b.rowid);
  const costs = new Map<string, number>();
  let total: number | null = null;
  for (const item of rows) {
    const meta = item.agent_meta ? JSON.parse(item.agent_meta) as { autoResume?: boolean; turnCostUsd?: number } : null;
    if (item.role === 'user' && !meta?.autoResume) total = 0;
    else if (item.role === 'assistant' && total !== null) costs.set(item.id, total += meta!.turnCostUsd!);
  }
  return costs;
}

function expectBoundedReads(maxVisits = MAX_VISITS): void {
  const reads = statements.filter(({ query }) => query.includes('from "messages"')
    && query.includes('order by') && !query.includes('rowid in ('));
  expect(reads.length).toBeGreaterThan(0);
  for (const { query, params } of reads) {
    const plan = sqlite.prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
      .all(...params).map(({ detail }) => detail).join('\n');
    expect(plan).not.toMatch(/MULTI-INDEX OR|TEMP B-TREE|SCAN messages/);
    expect(plan).toMatch(/session_id=\? AND \(?created_at(,rowid\))?[<>]/);
    visits = 0;
    sqlite.prepare(query.replace(' where ', ' where count_visit() and ')).all(...params);
    expect(visits, plan).toBeLessThan(maxVisits);
  }
}

const describeWithDb = supportsBundledSqliteVec ? describe : describe.skip;

describeWithDb.each(['none', 'collected'] as const)('history cursors in long tasks (planner stats: %s)', (stats) => {
  beforeAll(() => {
    sqlite = createBetterSqliteDatabase(':memory:');
    loadSqliteVec(sqlite);
    runMigrationReplay(sqlite, { drizzleDir: path.resolve(__dirname, '../../../../../drizzle') });
    seed();
    setPlannerStats(stats);
    sqlite.function('count_visit', { deterministic: false }, () => { visits++; return 1; });
    h.db = drizzle(sqlite, { schema, logger: { logQuery: (query, params) => { statements.push({ query, params }); } } });
    client = { drizzle: h.db } as DbClient;
    registerMessageIpc();
  });

  afterAll(() => { sqlite?.close(); });
  beforeEach(() => { statements.length = 0; });

  it('starts at the clear point when the forward cursor is older than it', async () => {
    for (const index of [0, 700, 2_099, 2_100, 2_106]) {
      statements.length = 0;
      const listed = await createReadMessagesList({})('cleared', { limit: 100, after: `cleared-${index}` }, true);
      expectBoundedReads(500);
      expect(listed.map((item) => item.id)).toEqual(referenceIds('cleared', 'after', row(`cleared-${index}`), 100).reverse());
    }
  });

  it.each([
    ['before', { before: `quiet-${SILENT_ROWS + 15}` }, [14, 13, 12, 11, 10].map((n) => SILENT_ROWS + n).concat([9, 8, 7, 6, 5])],
    ['beforeTs', { beforeTs: 1_000 + Math.floor((SILENT_ROWS + 19) / 7) }, [15, 14, 13, 12, 11, 10].map((n) => SILENT_ROWS + n).concat([9, 8, 7, 6])],
    ['after', { after: 'quiet-4' }, [14, 13, 12, 11, 10].map((n) => SILENT_ROWS + n).concat([9, 8, 7, 6, 5])],
  ] as const)('refills a page past silent runs without rereading them (%s)', async (_name, cursor, expected) => {
    const listed = await createReadMessagesList({})('quiet', { limit: 10, ...cursor }, true);
    expect(listed.map((item) => item.id)).toEqual(expected.map((index) => `quiet-${index}`));
    const batches = statements.filter(({ query }) => query.includes('"content"') && query.includes('order by'));
    expect(batches.length).toBeGreaterThan(5);
    statements.splice(0, statements.length, ...batches);
    expectBoundedReads(300);
  });

  describe.each(TASKS)('%s', (task) => {
    const middle = `${task}-3003`;

    it.each(['before', 'after'] as const)('pages %s a cursor without reading the rest of the task', async (direction) => {
      await createReadMessagesList({})(task, { limit: 100, [direction]: middle }, true);
      expectBoundedReads();
    });

    it.each(['before', 'after'] as const)('yields the DB between outline chunks %s a cursor without changing the page', async direction => {
      const listed = await createReadMessagesList({})(task, { [direction]: middle }, true, true);
      const expected = referenceIds(task, direction, row(middle), 1000);
      expect(listed.map(item => item.id)).toEqual(direction === 'before' ? expected : expected.reverse());
      expectBoundedReads();
      const chunks = statements.filter(({ query }) => query.includes('"content"') && query.includes('order by'));
      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) expect(chunk.params.at(-1)).toBeLessThanOrEqual(200);
    });

    it('returns the same rows and round costs as the expanded cursor comparison', async () => {
      const list = createReadMessagesList({});
      const costs = referenceCosts(task);
      for (const index of [...Array.from({ length: 21 }, (_, offset) => 3_000 + offset), 0, 1, 2_098, 2_106, 2_107, 2_108, 2_114, 2_120, ROWS - 1]) {
        const cursor = row(`${task}-${index}`);
        for (const direction of ['before', 'after'] as const) {
          for (const limit of [1, 9, 100]) {
            const listed = await list(task, { limit, [direction]: cursor.id }, true) as Listed[];
            const expected = referenceIds(task, direction, cursor, limit);
            expect(listed.map((item) => item.id)).toEqual(direction === 'before' ? expected : expected.reverse());
            for (const item of listed) {
              if (item.role === 'assistant') expect(item.agentMeta?.userTurnCostUsd, item.id).toBe(costs.get(item.id));
            }
          }
        }
      }
    });

    it.each(['id', 'client id'] as const)('reads the window around a message by %s', async (key) => {
      const read = async (index: number, radius: number) => (key === 'id'
        ? readMessagesAround(client, task, `${task}-${index}`, { radius })
        : h.handlers.get('local-db:messages:around-client-id')!({}, task, `${task}-c-${index}`, { radius })) as Promise<Listed[]>;
      await read(3_003, 20);
      expectBoundedReads();
      for (const index of [3_000, 3_001, 3_006, 3_007, 2_120, ROWS - 1]) {
        const anchor = row(`${task}-${index}`);
        expect((await read(index, 9)).map((item) => item.id)).toEqual([
          ...referenceIds(task, 'before', anchor, 9).reverse(), anchor.id, ...referenceIds(task, 'after', anchor, 9),
        ]);
      }
    });

    it('sums one user round without reading other rounds', async () => {
      const cost = await readPriorUserRoundCost(task, `${task}-c-3025`, client);
      expectBoundedReads();
      expect(cost.costUsd).toBe(referenceCosts(task).get(`${task}-3025`)! - JSON.parse(row(`${task}-3025`).agent_meta!).turnCostUsd);
    });

    it('pages the prompt index from its cursor', async () => {
      const cursor = row(middle);
      const page = await readSessionNavIndex(task, { limit: 3, before: { createdAt: cursor.created_at, rowid: cursor.rowid } }, client);
      expectBoundedReads();
      const prompts = referenceIds(task, 'before', cursor, ROWS).map(row)
        .filter(({ role, agent_meta }) => role === 'user' && !agent_meta?.includes('autoResume'));
      expect(page.hasMore).toBe(true);
      const last = prompts[2];
      expect(page.nextCursor).toEqual({ createdAt: last.created_at, rowid: last.rowid });
    });

    it('continues the recent conversation text from its cursor without gaps or repeats', async () => {
      const material = await regenerateTitleMaterial(task, 2_000);
      expect(material.recent.length).toBeGreaterThan(0);
      const pages = statements.filter(({ query }) => query.includes('"tool_use_id"') && query.includes('order by'));
      expect(pages.length).toBeGreaterThan(5);
      const read = pages.flatMap(({ query, params }) => (sqlite.prepare(query).raw().all(...params) as unknown[][]).map((values) => values.at(-1)));
      const newest = { ...row(`${task}-${ROWS - 1}`), rowid: Number.MAX_SAFE_INTEGER };
      expect(read).toEqual(referenceIds(task, 'before', newest, ROWS).map(row)
        .filter(({ role }) => role === 'user' || role === 'assistant').map(({ rowid }) => rowid));
      statements.splice(0, statements.length, ...pages.slice(1));
      expectBoundedReads();
    });
  });
});
