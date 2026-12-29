import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../schema';
import { flattenSessionReadRow, projectSessionReadResult, selectOrdinarySessionListRows } from '../sessionQueries';
import { describe, expect, it } from 'vitest';

import { createBetterSqliteDatabase } from '../betterSqliteFactory';
import { runMigrationReplay } from '../migrationRunner';
import { loadSqliteVec, supportsBundledSqliteVec } from './sqliteVecTestUtils';

function desktopRoot(): string {
  return path.resolve(__dirname, '../../../..');
}

function createMigratedDb(): { db: Database.Database; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'cindy-session-list-count-'));
  const db = createBetterSqliteDatabase(path.join(dir, 'list.db'));
  loadSqliteVec(db);
  runMigrationReplay(db, { drizzleDir: path.join(desktopRoot(), 'drizzle') });
  return {
    db,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function insertSession(db: Database.Database, id: string, updatedAt: number): void {
  db.prepare(
    `INSERT INTO sessions (id, title, status, source, agent_kind, created_at, updated_at)
     VALUES (?, ?, 'active', 'desktop', 'cc', ?, ?)`,
  ).run(id, id, updatedAt, updatedAt);
}

function insertMessage(db: Database.Database, sessionId: string, seq: number): void {
  db.prepare(
    `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
     VALUES (?, ?, ?, 'user', '"hi"', ?)`,
  ).run(`${sessionId}-m${seq}`, `${sessionId}-c${seq}`, sessionId, seq);
}

function listSql(countExpr: string, limit = 1000): string {
  return `
    SELECT s.id AS id, count(${countExpr}) AS message_count
    FROM sessions s LEFT JOIN messages m ON m.session_id = s.id
    WHERE s.status != 'deleted'
    GROUP BY s.id
    ORDER BY s.updated_at DESC
    LIMIT ${limit}
  `;
}

function twoPhaseSql(limit = 1000): string {
  return `
    WITH picked AS (
      SELECT id FROM sessions
      WHERE status != 'deleted'
      ORDER BY updated_at DESC
      LIMIT ${limit}
    )
    SELECT s.id AS id,
           (SELECT count(*) FROM messages m WHERE m.session_id = s.id) AS message_count
    FROM sessions s INNER JOIN picked p ON p.id = s.id
    ORDER BY s.updated_at DESC
  `;
}

function queryPlan(db: Database.Database, sql: string): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
  return rows.map((row) => row.detail).join('\n');
}

const describeWithDb = supportsBundledSqliteVec ? describe : describe.skip;

describeWithDb('sessions:list messageCount', () => {
  it('projects page ownership in the native list and leaves existing plugin tasks unchanged', async () => {
    const { db, cleanup } = createMigratedDb();
    try {
      db.prepare('INSERT INTO sessions(id,title,source,list_message_count,created_at,updated_at) VALUES(?,?,?,?,?,?)')
        .run('page', 'Work', 'plugin-page', 0, 10, 10);
      insertSession(db, 'old', 10);
      db.prepare("UPDATE sessions SET source = 'plugin' WHERE id = ?").run('old');
      db.prepare('INSERT INTO plugin_task_requests(id,plugin_id,operation,target_id,request_key,fingerprint,payload,created_at) VALUES(?,?,?,?,?,?,?,?)')
        .run('page', 'plugin-a', 'createPage', '', 'page-1', 'hash',
          JSON.stringify({ name: 'Provider A', viewId: 'editor', sourceKey: 'local' }), 10);
      const rows = await selectOrdinarySessionListRows(drizzle(db, { schema }), { cap: 10, statusFilter: 'active', includePluginSession: true });
      const projected = rows.map(row => projectSessionReadResult(flattenSessionReadRow(row)));
      expect(projected).toEqual([
        expect.objectContaining({ id: 'page', source: 'plugin-page',
          pluginSession: { instanceId: 'plugin-a', name: 'Provider A' }, _count: { messages: 0 } }),
        expect.objectContaining({ id: 'old', source: 'plugin', _count: { messages: 0 } }),
      ]);
      expect(projected[1]).not.toHaveProperty('pluginSession');
    } finally {
      cleanup();
    }
  });

  it('counts 0 for a session with no messages, and rejects the count(*) shape', () => {
    const { db, cleanup } = createMigratedDb();
    try {
      insertSession(db, 'empty-session', 100);
      insertSession(db, 'chatty-session', 200);
      insertMessage(db, 'chatty-session', 1);
      insertMessage(db, 'chatty-session', 2);
      insertMessage(db, 'chatty-session', 3);

      const counts = (sql: string): Record<string, number> => {
        const rows = db.prepare(sql).all() as { id: string; message_count: number }[];
        return Object.fromEntries(rows.map((row) => [row.id, row.message_count]));
      };

      expect(counts(listSql('m.session_id'))).toEqual({
        'empty-session': 0,
        'chatty-session': 3,
      });

      expect(counts(listSql('*'))['empty-session']).toBe(1);
    } finally {
      cleanup();
    }
  });

  it('two-phase CTE returns the same rows and counts as the one-phase shape', () => {
    const { db, cleanup } = createMigratedDb();
    try {
      insertSession(db, 'newest', 500);
      insertSession(db, 'middle-empty', 400);
      insertSession(db, 'oldest', 300);
      insertSession(db, 'out-of-window', 200);
      for (let i = 1; i <= 4; i += 1) insertMessage(db, 'newest', i);
      insertMessage(db, 'oldest', 1);
      insertMessage(db, 'out-of-window', 1);

      const rows = (sql: string): unknown[] => db.prepare(sql).all();

      expect(rows(twoPhaseSql())).toEqual(rows(listSql('m.session_id')));

      expect(rows(twoPhaseSql(3))).toEqual(rows(listSql('m.session_id', 3)));

      expect(rows(twoPhaseSql(3))).toEqual([
        { id: 'newest', message_count: 4 },
        { id: 'middle-empty', message_count: 0 },
        { id: 'oldest', message_count: 1 },
      ]);
    } finally {
      cleanup();
    }
  });

  it('uses a covering index for the count, unlike the count(messages.id) shape', () => {
    const { db, cleanup } = createMigratedDb();
    try {
      insertSession(db, 's1', 100);
      insertMessage(db, 's1', 1);
      db.exec('ANALYZE');

      const plan = queryPlan(db, listSql('m.session_id'));
      expect(plan).toMatch(/COVERING INDEX idx_messages_session_created/);

      expect(queryPlan(db, listSql('m.id'))).not.toMatch(/COVERING INDEX/);
    } finally {
      cleanup();
    }
  });

  it('keeps archived preview lookups off idx_messages_rewind_at when its statistics look selective', async () => {
    const { db, cleanup } = createMigratedDb();
    try {
      insertSession(db, 'slimmed', 100);
      db.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run('slimmed');
      db.exec(`
        ANALYZE;
        DELETE FROM sqlite_stat1;
        INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES
          ('messages', 'idx_messages_session_created', '200000 400 1'),
          ('messages', 'uniq_messages_session_client', '200000 400 1'),
          ('messages', 'idx_messages_created_at', '200000 1 1'),
          ('messages', 'idx_messages_rewind_at', '200000 70');
        ANALYZE sqlite_schema;
      `);
      const statements: Array<{ sql: string; params: unknown[] }> = [];
      const logger = { logQuery: (sql: string, params: unknown[]) => { statements.push({ sql, params }); } };

      const rows = await selectOrdinarySessionListRows(drizzle(db, { schema, logger }), { cap: 10, statusFilter: 'archived' });
      const plan = statements.flatMap(({ sql, params }) =>
        (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((row) => row.detail));

      expect(rows.map((row) => row.session.id)).toEqual(['slimmed']);
      expect(plan.filter((detail) => detail.includes('idx_messages_rewind_at'))).toEqual([]);
    } finally {
      cleanup();
    }
  });

});

describe('sessions:list messageCount source', () => {
  it('keeps the production query pinned to the covering-index column', () => {
    const source = readFileSync(path.join(__dirname, '..', 'sessionQueries.ts'), 'utf-8');

    expect(source).toMatch(/messageCount: SESSION_MESSAGE_COUNT_SQL,/);
    expect(source).not.toMatch(/leftJoin\(messages/);
    expect(source).not.toMatch(/MESSAGE_COUNT_COL/);
    expect(source).toMatch(
      /SESSION_MESSAGE_COUNT_SQL = sql<number>`\(\s*CASE/,
    );
    expect(source).toMatch(
      /WHEN \$\{sessions\.listMessageCount\} IS NOT NULL THEN \$\{sessions\.listMessageCount\}/,
    );
    expect(source).toMatch(
      /SELECT count\(\*\) FROM messages m WHERE m\.session_id = \$\{OUTER_SESSION_ID_SQL\}/,
    );
    expect(source).toMatch(/ORDER BY m\.created_at DESC, m\.rowid DESC LIMIT 1/);

    expect(source).not.toMatch(/messageCount: count\(messages\./);
  });
});
