import path from 'node:path';

import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it } from 'vitest';

import { createBetterSqliteDatabase } from '../betterSqliteFactory';
import { listMigrations, runMigrationReplay } from '../migrationRunner';
import * as schema from '../schema';
import { selectOrdinarySessionListRows } from '../sessionQueries';
import { loadSqliteVec, supportsBundledSqliteVec } from './sqliteVecTestUtils';

const PARTIAL_REWIND_INDEX_SEQ = 180;

function desktopRoot(): string {
  return path.resolve(__dirname, '../../../..');
}

function createTempDb(): { db: Database.Database; drizzleDir: string; cleanup: () => void } {
  const db = createBetterSqliteDatabase(':memory:');
  loadSqliteVec(db);
  return {
    db,
    drizzleDir: path.join(desktopRoot(), 'drizzle'),
    cleanup: () => {
      db.close();
    },
  };
}

function explainDetails(db: Database.Database, sqlText: string, params: unknown[] = []): string[] {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sqlText}`).all(...params) as Array<{ detail: string }>;
  return rows.map((row) => row.detail);
}

function seedSkewedStats(db: Database.Database, rewindIndexStat: string): void {
  db.exec('ANALYZE');
  const hasStat4 = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_stat4'").get() !== undefined;
  if (hasStat4) db.exec("DELETE FROM sqlite_stat4 WHERE tbl IN ('messages', 'sessions')");
  db.exec(`
    DELETE FROM sqlite_stat1 WHERE tbl IN ('messages', 'sessions');
    INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES
      ('messages', 'idx_messages_session_created', '400000 2000 1'),
      ('messages', 'uniq_messages_session_client', '400000 2000 1'),
      ('messages', 'idx_messages_created_at', '400000 2 1'),
      ('messages', 'idx_messages_rewind_at', '${rewindIndexStat}'),
      ('sessions', 'idx_sessions_updated_at', '200 1'),
      ('sessions', 'sqlite_autoindex_sessions_1', '200 1');
    ANALYZE sqlite_schema;
  `);
}

const describeWithDb = supportsBundledSqliteVec ? describe : describe.skip;

describeWithDb('0180 partial idx_messages_rewind_at migration', () => {
  it('converts idx_messages_rewind_at to a partial non-null index and keeps live queries off it', async () => {
    const { db, drizzleDir, cleanup } = createTempDb();
    try {
      const allMigrations = listMigrations(drizzleDir);
      const beforePartial = allMigrations.filter((migration) => migration.seq < PARTIAL_REWIND_INDEX_SEQ);
      const partialAndAfter = allMigrations.filter((migration) => migration.seq >= PARTIAL_REWIND_INDEX_SEQ);
      expect(partialAndAfter.some((migration) => migration.seq === PARTIAL_REWIND_INDEX_SEQ)).toBe(true);

      runMigrationReplay(db, { drizzleDir, pending: beforePartial });

      db.prepare(
        `INSERT INTO sessions (id, title, status, source, agent_kind, created_at, updated_at)
         VALUES ('s1', 's1', 'active', 'desktop', 'cc', 100, 100)`,
      ).run();
      db.prepare(
        `INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
         VALUES
           ('m1', 'c1', 's1', 'user', '"live"', 10, NULL),
           ('m2', 'c2', 's1', 'assistant', '"rewound"', 20, 999)`,
      ).run();

      seedSkewedStats(db, '400000 70');

      const messageViewSql =
        'SELECT id, rowid FROM messages WHERE session_id = ? AND rewind_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 50';
      const cursorViewSql =
        'SELECT id, rowid FROM messages WHERE session_id = ? AND rewind_at IS NULL AND (created_at < ? OR (created_at = ? AND rowid < ?)) ORDER BY created_at DESC, rowid DESC LIMIT 50';
      const historyJoinSql =
        'SELECT m.id, m.rowid, s.working_dir FROM messages m INNER JOIN sessions s ON m.session_id = s.id WHERE m.rewind_at IS NULL AND m.session_id IN (?, ?) ORDER BY m.created_at DESC, m.rowid DESC LIMIT 51';
      const rewindScanSql =
        'SELECT id, client_id, role, content, created_at, agent_meta, tool_use_id FROM messages WHERE session_id = ? AND rewind_at IS NULL';
      const priorUserRoundSql =
        "SELECT created_at, rowid, agent_meta FROM messages WHERE session_id = ? AND role = 'user' AND rewind_at IS NULL AND (created_at < ? OR (created_at = ? AND rowid < ?)) ORDER BY created_at DESC, rowid DESC";

      const beforeStatements: Array<{ sql: string; params: unknown[] }> = [];
      await selectOrdinarySessionListRows(
        drizzle(db, { schema, logger: { logQuery: (sqlText, params) => beforeStatements.push({ sql: sqlText, params }) } }),
        { cap: 10, statusFilter: 'active' },
      );
      const beforeListPlans = beforeStatements.flatMap(({ sql: sqlText, params }) => explainDetails(db, sqlText, params));
      const sqliteVersion = (db.prepare('SELECT sqlite_version() AS v').get() as { v: string }).v;
      const describePlan = (label: string, plan: string[]) => `${label} (sqlite ${sqliteVersion}):\n${plan.join('\n')}`;
      expect(
        beforeListPlans.some((d) => d.includes('idx_messages_rewind_at')),
        describePlan('session list', beforeListPlans),
      ).toBe(true);
      const beforeHistoryPlan = explainDetails(db, historyJoinSql, ['s1', 's2']);
      expect(
        beforeHistoryPlan.some((d) => d.includes('idx_messages_rewind_at')),
        describePlan('history join', beforeHistoryPlan),
      ).toBe(true);
      const beforeRewindScanPlan = explainDetails(db, rewindScanSql, ['s1']);
      expect(
        beforeRewindScanPlan.some((d) => d.includes('idx_messages_rewind_at')),
        describePlan('rewind scan', beforeRewindScanPlan),
      ).toBe(true);

      runMigrationReplay(db, {
        drizzleDir,
        currentVersion: PARTIAL_REWIND_INDEX_SEQ - 1,
        pending: partialAndAfter,
      });

      const indexRow = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_messages_rewind_at'")
        .get() as { sql: string } | undefined;
      expect(indexRow?.sql).toMatch(/WHERE[\s\S]*rewind_at[\s\S]*IS NOT NULL/i);

      const remainingStat = db
        .prepare("SELECT stat FROM sqlite_stat1 WHERE tbl = 'messages' AND idx = 'idx_messages_rewind_at'")
        .get();
      expect(remainingStat).toBeUndefined();

      seedSkewedStats(db, '5000 1');

      const liveQueries: Array<{ sql: string; params: unknown[] }> = [
        { sql: messageViewSql, params: ['s1'] },
        { sql: cursorViewSql, params: ['s1', 100, 100, 50] },
        { sql: historyJoinSql, params: ['s1', 's2'] },
        { sql: rewindScanSql, params: ['s1'] },
        { sql: priorUserRoundSql, params: ['s1', 100, 100, 50] },
      ];
      for (const query of liveQueries) {
        const plan = explainDetails(db, query.sql, query.params);
        expect(plan.filter((detail) => detail.includes('idx_messages_rewind_at'))).toEqual([]);
      }

      const statements: Array<{ sql: string; params: unknown[] }> = [];
      const logger = { logQuery: (sqlText: string, params: unknown[]) => statements.push({ sql: sqlText, params }) };
      const listRows = await selectOrdinarySessionListRows(drizzle(db, { schema, logger }), {
        cap: 10,
        statusFilter: 'active',
      });
      expect(listRows.map((row) => row.session.id)).toEqual(['s1']);
      const listPlans = statements.flatMap(({ sql: sqlText, params }) => explainDetails(db, sqlText, params));
      expect(listPlans.filter((detail) => detail.includes('idx_messages_rewind_at'))).toEqual([]);

      const purgeWindowSql =
        'SELECT rewind_at AS rewindAt FROM messages WHERE rewind_at > ? ORDER BY rewind_at LIMIT ?';
      expect(explainDetails(db, purgeWindowSql, [0, 100])).toEqual([
        expect.stringMatching(/USING COVERING INDEX idx_messages_rewind_at \(rewind_at>\?\)/),
      ]);
      expect(db.prepare(purgeWindowSql).all(0, 100)).toEqual([{ rewindAt: 999 }]);
    } finally {
      cleanup();
    }
  });

  it('recreates idx_messages_rewind_at cleanly even when the legacy index is absent', () => {
    const { db, drizzleDir, cleanup } = createTempDb();
    try {
      const allMigrations = listMigrations(drizzleDir);
      const beforePartial = allMigrations.filter((migration) => migration.seq < PARTIAL_REWIND_INDEX_SEQ);
      const partialAndAfter = allMigrations.filter((migration) => migration.seq >= PARTIAL_REWIND_INDEX_SEQ);

      runMigrationReplay(db, { drizzleDir, pending: beforePartial });
      db.exec('DROP INDEX idx_messages_rewind_at');

      runMigrationReplay(db, {
        drizzleDir,
        currentVersion: PARTIAL_REWIND_INDEX_SEQ - 1,
        pending: partialAndAfter,
      });

      const indexRow = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_messages_rewind_at'")
        .get() as { sql: string } | undefined;
      expect(indexRow?.sql).toMatch(/WHERE[\s\S]*rewind_at[\s\S]*IS NOT NULL/i);
    } finally {
      cleanup();
    }
  });
});
