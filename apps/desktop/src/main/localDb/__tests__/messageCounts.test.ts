import path from 'node:path';

import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createBetterSqliteDatabase } from '../betterSqliteFactory';
import { createDrizzleProxy } from '../client/drizzleProxy';
import { fetchMessageCounts } from '../messageCounts';
import { runMigrationReplay } from '../migrationRunner';
import * as schema from '../schema';
import { loadSqliteVec, supportsBundledSqliteVec } from './sqliteVecTestUtils';

type PlannerStats = 'none' | 'analyzed' | 'analyzedWithoutRewindIndexStats';
type Strategy = 'rewoundIndex' | 'perSession';
type Statement = { sql: string; params: unknown[]; plan: string };

const BULK_SESSIONS = Array.from({ length: 200 }, (_, index) => `bulk-${index}`);
const HEAVY_SESSIONS = ['heavy-0', 'heavy-1', 'heavy-2'];
const SESSION_INDEX_SEARCH = /SEARCH messages USING (COVERING )?INDEX (idx_messages_session_created|uniq_messages_session_client) \(session_id=\?\)/;

let sqlite: Database.Database;

function seed(db: Database.Database): void {
  const addSession = db.prepare(
    `INSERT INTO sessions (id, title, status, source, agent_kind, created_at, updated_at)
     VALUES (?, ?, 'active', 'desktop', 'cc', 1, 1)`,
  );
  const addMessage = db.prepare(
    `INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
     VALUES (?, ?, ?, ?, '""', ?, ?)`,
  );
  let createdAt = 0;
  const add = (sessionId: string, role: string, rewindAt: number | null) => {
    createdAt += 1;
    addMessage.run(`m-${createdAt}`, `c-${createdAt}`, sessionId, role, createdAt, rewindAt);
  };
  db.transaction(() => {
    for (const id of ['first', 'second', 'rewound', 'empty', 'archive', 'long', ...BULK_SESSIONS, ...HEAVY_SESSIONS]) {
      addSession.run(id, id);
    }
    add('first', 'user', null);
    add('first', 'tool_result', null);
    add('first', 'assistant', 0);
    add('second', 'error', null);
    add('rewound', 'user', 1);
    add('rewound', 'assistant', 2);
    BULK_SESSIONS.forEach((id, index) => {
      for (let row = 0; row <= index % 5; row++) add(id, row % 2 ? 'assistant' : 'user', index % 10 === 0 && row === 0 ? 5_000 + index : null);
    });
    HEAVY_SESSIONS.forEach((id, index) => {
      for (let row = 0; row < 300; row++) add(id, 'tool_result', row >= 280 + index ? 9_000 + row : null);
    });
    for (let row = 0; row < 400; row++) add('archive', 'tool_result', 20_000);
    for (let row = 0; row < 3_000; row++) add('long', 'tool_result', row >= 2_990 ? 30_000 : null);
  })();
}

function setPlannerStats(db: Database.Database, stats: PlannerStats): void {
  const statTables = (db.prepare("SELECT name FROM sqlite_master WHERE name IN ('sqlite_stat1', 'sqlite_stat4')")
    .all() as Array<{ name: string }>).map(row => row.name);
  if (stats === 'none') {
    for (const table of statTables) db.exec(`DELETE FROM ${table}`);
  } else {
    db.exec('ANALYZE');
    if (stats === 'analyzedWithoutRewindIndexStats') {
      for (const table of ['sqlite_stat1', 'sqlite_stat4']) {
        if (db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(table)) {
          db.exec(`DELETE FROM ${table} WHERE idx = 'idx_messages_rewind_at'`);
        }
      }
    }
  }
  db.exec('ANALYZE sqlite_schema');
}

function activeCounts(db: Database.Database, sessionIds: string[]): Map<string, number> {
  const wanted = new Set(sessionIds);
  const rows = db.prepare(
    'SELECT session_id AS sessionId, count(*) AS total FROM messages WHERE rewind_at IS NULL GROUP BY session_id',
  ).all() as Array<{ sessionId: string; total: number }>;
  return new Map(rows.filter(row => wanted.has(row.sessionId)).map(row => [row.sessionId, row.total]));
}

function storedRows(db: Database.Database, sessionIds: string[]): number {
  const wanted = new Set(sessionIds);
  const rows = db.prepare('SELECT session_id AS sessionId, count(*) AS total FROM messages GROUP BY session_id')
    .all() as Array<{ sessionId: string; total: number }>;
  return rows.filter(row => wanted.has(row.sessionId)).reduce((sum, row) => sum + row.total, 0);
}

function rewoundRows(db: Database.Database): number {
  return (db.prepare('SELECT count(*) AS total FROM messages WHERE rewind_at IS NOT NULL').get() as { total: number }).total;
}

function recordingDb(statements: Statement[], target: Database.Database = sqlite) {
  return drizzle(target, { schema, logger: { logQuery(query, params) {
    statements.push({
      sql: query,
      params,
      plan: target.prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
        .all(...params).map(row => row.detail).join('\n'),
    });
  } } });
}

function migratedDb(): Database.Database {
  const db = createBetterSqliteDatabase(':memory:');
  loadSqliteVec(db);
  runMigrationReplay(db, { drizzleDir: path.resolve(__dirname, '../../../../drizzle') });
  return db;
}

function seedSessions(db: Database.Database, sessions: Array<[id: string, rewindFlags: boolean[]]>): void {
  const addSession = db.prepare(
    `INSERT INTO sessions (id, title, status, source, agent_kind, created_at, updated_at)
     VALUES (?, ?, 'active', 'desktop', 'cc', 1, 1)`,
  );
  const addMessage = db.prepare(
    `INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
     VALUES (?, ?, ?, 'tool_result', '""', ?, ?)`,
  );
  let createdAt = 0;
  db.transaction(() => {
    for (const [id, rewindFlags] of sessions) {
      addSession.run(id, id);
      for (const rewound of rewindFlags) {
        createdAt += 1;
        addMessage.run(`${id}-m-${createdAt}`, `${id}-c-${createdAt}`, id, createdAt, rewound ? createdAt : null);
      }
    }
  })();
}

const describeWithDb = supportsBundledSqliteVec ? describe : describe.skip;

describeWithDb('fetchMessageCounts', () => {
  beforeAll(() => {
    sqlite = migratedDb();
    seed(sqlite);
  });

  afterAll(() => {
    sqlite?.close();
  });

  it('keeps the production rewind index partial', () => {
    const index = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_messages_rewind_at'")
      .get() as { sql: string } | undefined;
    expect(index?.sql).toMatch(/WHERE[\s\S]*rewind_at[\s\S]*IS NOT NULL/i);
  });

  it.each<PlannerStats>(['none', 'analyzed', 'analyzedWithoutRewindIndexStats'])(
    'never pays more row lookups than the requested sessions hold, whichever side has fewer rewound rows (stats: %s)',
    async (stats) => {
      setPlannerStats(sqlite, stats);
      const statements: Statement[] = [];
      const db = recordingDb(statements);

      expect(await fetchMessageCounts(db, [])).toEqual(new Map());
      expect(statements).toHaveLength(0);

      expect(await fetchMessageCounts(db, ['empty', 'missing'])).toEqual(new Map());
      expect(statements).toHaveLength(1);

      const requests: Array<[string[], Strategy]> = [
        [['second', 'first', 'empty', 'rewound', 'first', 'missing'], 'perSession'],
        [['heavy-1'], 'perSession'],
        [['archive'], 'perSession'],
        [BULK_SESSIONS.slice(0, 20), 'perSession'],
        [['long'], 'rewoundIndex'],
        [BULK_SESSIONS, 'rewoundIndex'],
        [[...HEAVY_SESSIONS, ...BULK_SESSIONS.slice(0, 47)], 'rewoundIndex'],
        [[...BULK_SESSIONS, ...HEAVY_SESSIONS, 'first', 'second', 'rewound', 'archive', 'long'], 'rewoundIndex'],
      ];
      for (const [sessionIds, strategy] of requests) {
        statements.length = 0;
        const requested = storedRows(sqlite, sessionIds);
        expect(rewoundRows(sqlite) > requested).toBe(strategy === 'perSession');
        expect(await fetchMessageCounts(db, sessionIds)).toEqual(activeCounts(sqlite, sessionIds));
        expect(statements).toHaveLength(3);
        const [totals, probe, counted] = statements;

        expect(totals.plan).toMatch(/SEARCH messages USING COVERING INDEX (idx_messages_session_created|uniq_messages_session_client) \(session_id=\?\)/);
        expect(totals.plan).not.toMatch(/SCAN messages|idx_messages_rewind_at/);

        expect(probe.plan).toMatch(/SEARCH messages USING COVERING INDEX idx_messages_rewind_at/);
        expect(probe.plan).not.toMatch(/SCAN messages|idx_messages_session_created|uniq_messages_session_client/);
        expect(probe.sql).toMatch(/limit \?/i);
        expect(probe.params.at(-1)).toBe(requested + 1);

        expect(counted.plan).not.toMatch(/SCAN messages/);
        if (strategy === 'rewoundIndex') {
          expect(counted.plan).toMatch(/SEARCH messages USING INDEX idx_messages_rewind_at/);
          expect(counted.plan).not.toMatch(/idx_messages_session_created|uniq_messages_session_client/);
        } else {
          expect(counted.plan).toMatch(SESSION_INDEX_SEARCH);
          expect(counted.plan).not.toMatch(/idx_messages_rewind_at/);
        }
      }

      expect(await fetchMessageCounts(db, ['second', 'first', 'empty', 'rewound', 'first', 'missing']))
        .toEqual(new Map([['first', 2], ['second', 1]]));
      expect(await fetchMessageCounts(db, ['heavy-0', 'heavy-2', 'archive']))
        .toEqual(new Map([['heavy-0', 280], ['heavy-2', 282]]));
      expect(await fetchMessageCounts(db, ['long', 'archive', 'heavy-1']))
        .toEqual(new Map([['long', 2_990], ['heavy-1', 281]]));
    },
  );

  it('returns the same counts through the worker RPC drizzle proxy on both strategies', async () => {
    setPlannerStats(sqlite, 'analyzed');
    const sent: string[] = [];
    const proxied = createDrizzleProxy({
      async send<R>(op: string, args: unknown): Promise<R> {
        const { sql, params = [] } = args as { sql: string; params?: unknown[] };
        sent.push(op);
        const statement = sqlite.prepare(sql).raw(true);
        return (op === 'rawGet' ? statement.get(...params) : statement.all(...params)) as R;
      },
    });
    for (const sessionIds of [['first', 'archive', 'missing'], ['long', ...HEAVY_SESSIONS, 'rewound']]) {
      expect(await fetchMessageCounts(proxied, sessionIds)).toEqual(activeCounts(sqlite, sessionIds));
    }
    expect(sent).toEqual(Array(6).fill('rawAll'));
  });

  it('keeps a small session lookup off the rewound backlog left by another long session', async () => {
    setPlannerStats(sqlite, 'analyzed');
    const statements: Statement[] = [];
    const db = recordingDb(statements);

    expect(await fetchMessageCounts(db, ['first'])).toEqual(new Map([['first', 2]]));
    expect(statements.filter(statement => /SEARCH messages USING INDEX idx_messages_rewind_at/.test(statement.plan)))
      .toEqual([]);
    expect(statements.map(statement => statement.params.at(-1))).toContain(4);
  });

  it('stays on the rewind index when statistics were gathered while most rows were rewound and the rewound rows were deleted since', async () => {
    const stale = migratedDb();
    try {
      const sessionIds = Array.from({ length: 100 }, (_, index) => `stale-${index}`);
      seedSessions(stale, sessionIds.map(id => [id, Array.from({ length: 100 }, (_, row) => row % 10 !== 0)]));
      stale.exec('ANALYZE');
      stale.exec("DELETE FROM messages WHERE rewind_at IS NOT NULL AND id <> 'stale-0-m-2'");
      stale.exec('ANALYZE sqlite_schema');
      expect(rewoundRows(stale)).toBe(1);

      const statements: Statement[] = [];
      expect(await fetchMessageCounts(recordingDb(statements, stale), sessionIds)).toEqual(activeCounts(stale, sessionIds));
      expect(statements).toHaveLength(3);
      for (const statement of statements) expect(statement.plan).not.toMatch(/SCAN messages/);
      const [, probe, counted] = statements;
      expect(probe.plan).toMatch(/SEARCH messages USING COVERING INDEX idx_messages_rewind_at/);
      expect(counted.plan).toMatch(/SEARCH messages USING INDEX idx_messages_rewind_at/);
    } finally {
      stale.close();
    }
  });

  it.each<[number, Strategy]>([[3, 'rewoundIndex'], [4, 'perSession']])(
    'switches strategy exactly when the database holds more rewound rows than the request (rewound rows: %i)',
    async (totalRewound, strategy) => {
      const boundary = migratedDb();
      try {
        seedSessions(boundary, [
          ['target', [false, true, false]],
          ['backlog', Array.from({ length: totalRewound - 1 }, () => true)],
        ]);
        const statements: Statement[] = [];
        expect(await fetchMessageCounts(recordingDb(statements, boundary), ['target'])).toEqual(new Map([['target', 2]]));
        expect(statements).toHaveLength(3);
        expect(statements[1].params.at(-1)).toBe(4);
        expect(statements[2].plan).toMatch(strategy === 'rewoundIndex'
          ? /SEARCH messages USING INDEX idx_messages_rewind_at/
          : SESSION_INDEX_SEARCH);
      } finally {
        boundary.close();
      }
    },
  );
});
