import path from 'node:path';
import type Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { createBetterSqliteDatabase } from '../betterSqliteFactory';
import { listMigrations, runMigrationReplay } from '../migrationRunner';
import { BOT_CANONICAL_ROTATION_STATS_SQL } from '../ipc/botCanonicalRotationCore';
import { BOT_ACTIVE_PREFIX_COMPACTION_CANDIDATES_SQL } from '../ipc/botSessionSlimmingCore';
import { loadSqliteVec, supportsBundledSqliteVec } from './sqliteVecTestUtils';

const PARTIAL_BOUNDARY_VISIBLE_INDEX_SEQ = 182;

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
  return rows.map(row => row.detail);
}

const describeWithDb = supportsBundledSqliteVec ? describe : describe.skip;

describeWithDb('0182 partial boundary and visible message indexes migration', () => {
  it('creates partial indexes idempotently and accelerates 50,000-row boundary and visible message queries', () => {
    const { db, drizzleDir, cleanup } = createTempDb();
    try {
      const allMigrations = listMigrations(drizzleDir);
      const before = allMigrations.filter(m => m.seq < PARTIAL_BOUNDARY_VISIBLE_INDEX_SEQ);
      const targetAndAfter = allMigrations.filter(m => m.seq >= PARTIAL_BOUNDARY_VISIBLE_INDEX_SEQ);
      expect(targetAndAfter.some(m => m.seq === PARTIAL_BOUNDARY_VISIBLE_INDEX_SEQ)).toBe(true);

      runMigrationReplay(db, { drizzleDir, pending: before });

      db.prepare(
        `INSERT INTO sessions (id, title, status, source, agent_kind, sdk_session_id, created_at, updated_at)
         VALUES ('s-big', 'Big Companion', 'active', 'bot', 'cc', 'sdk-1', 1, 100000)`,
      ).run();
      db.prepare(
        `INSERT INTO bot_profiles (id, display_name, status, current_version, canonical_session_id, created_at, updated_at)
         VALUES ('bot-big', 'Big Bot', 'active', 1, 's-big', 1, 100000)`,
      ).run();
      db.prepare(
        `INSERT INTO bot_session_links (id, session_id, bot_id, role, profile_version, created_at)
         VALUES ('bsl-big', 's-big', 'bot-big', 'canonical', 1, 1)`,
      ).run();

      const insertMsg = db.prepare(
        `INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
         VALUES (?, ?, 's-big', ?, ?, ?, ?)`,
      );
      db.transaction(() => {
        for (let i = 1; i <= 50_000; i += 1) {
          let role: string;
          let rewindAt: number | null = null;
          if (i % 10_000 === 0) {
            role = 'context_rebuild';
          } else if (i % 10 === 0) {
            role = i % 20 === 0 ? 'assistant' : 'user';
            if (i % 500 === 0) rewindAt = i + 1;
          } else {
            role = i % 2 === 0 ? 'tool_result' : 'tool_use';
          }
          insertMsg.run(`m-${i}`, `c-${i}`, role, role === 'tool_result' ? '{"ok":true}' : '"text"', i * 10, rewindAt);
        }
      })();

      runMigrationReplay(db, {
        drizzleDir,
        currentVersion: PARTIAL_BOUNDARY_VISIBLE_INDEX_SEQ - 1,
        pending: targetAndAfter,
      });

      const boundaryIdx = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_messages_session_boundary'")
        .get() as { sql: string } | undefined;
      const visibleIdx = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_messages_session_visible'")
        .get() as { sql: string } | undefined;
      expect(boundaryIdx?.sql).toMatch(/WHERE[\s\S]*context_rebuild[\s\S]*agent_switch/i);
      expect(visibleIdx?.sql).toMatch(/WHERE[\s\S]*user[\s\S]*assistant[\s\S]*rewind_at[\s\S]*IS NULL/i);

      runMigrationReplay(db, {
        drizzleDir,
        currentVersion: PARTIAL_BOUNDARY_VISIBLE_INDEX_SEQ,
        pending: [],
      });
      expect((db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n).toBe(50_000);

      db.exec('ANALYZE');

      const rotationPlan = explainDetails(db, BOT_CANONICAL_ROTATION_STATS_SQL, ['s-big']);
      expect(rotationPlan.some(d => /idx_messages_session_boundary/i.test(d))).toBe(true);
      expect(rotationPlan.join('\n')).not.toMatch(/\bSCAN (?:messages|m)\b|USE TEMP B-TREE/i);

      const prefixCandidatesPlan = explainDetails(db, BOT_ACTIVE_PREFIX_COMPACTION_CANDIDATES_SQL);
      expect(prefixCandidatesPlan.some(d => /idx_messages_session_boundary/i.test(d))).toBe(true);

      const visibleTailSql = `
        SELECT id, role, created_at
          FROM messages
         WHERE session_id = ?
           AND role IN ('user', 'assistant')
           AND rewind_at IS NULL
         ORDER BY created_at DESC
         LIMIT 1
      `;
      const visiblePlan = explainDetails(db, visibleTailSql, ['s-big']);
      expect(visiblePlan.some(d => /idx_messages_session_visible/i.test(d))).toBe(true);
      expect(visiblePlan.join('\n')).not.toMatch(/\bSCAN messages\b|USE TEMP B-TREE/i);

      const startBoundary = performance.now();
      const stats = db.prepare(BOT_CANONICAL_ROTATION_STATS_SQL).get('s-big') as { boundaryAt: number } | undefined;
      const boundaryMs = performance.now() - startBoundary;
      expect(stats?.boundaryAt).toBe(500_000);
      expect(boundaryMs).toBeLessThan(100);

      const startVisible = performance.now();
      const tail = db.prepare(visibleTailSql).get('s-big') as { id: string } | undefined;
      const visibleMs = performance.now() - startVisible;
      expect(tail?.id).toBe('m-49990');
      expect(visibleMs).toBeLessThan(50);
    } finally {
      cleanup();
    }
  });
});
