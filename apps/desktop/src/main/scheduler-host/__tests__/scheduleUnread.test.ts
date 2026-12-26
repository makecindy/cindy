import { DatabaseSync } from 'node:sqlite';
import { sql } from 'drizzle-orm';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import { recentUnreadRunIds } from '../scheduleUnread.js';

function createHistory() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE schedules (id TEXT PRIMARY KEY, source TEXT);
    CREATE TABLE schedule_runs (
      id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, fired_at INTEGER NOT NULL, status TEXT NOT NULL, read_at INTEGER
    );
    CREATE INDEX idx_schedule_runs_unread_terminal ON schedule_runs(schedule_id, status, fired_at)
      WHERE read_at IS NULL AND status IN ('success', 'failed', 'aborted', 'interrupted');
    INSERT INTO schedules VALUES ('a', 'user'), ('b', NULL), ('internal', 'bot');
  `);
  return db;
}

function readIds(db: DatabaseSync) {
  const query = new SQLiteSyncDialect().sqlToQuery(sql`SELECT id FROM ${recentUnreadRunIds}`);
  return db.prepare(query.sql).all().map((row) => row.id);
}

describe('recentUnreadRunIds', () => {
  it('handles empty and short histories and filters before choosing a cutoff', () => {
    const db = createHistory();
    try {
      expect(readIds(db)).toEqual([]);
      db.exec(`
        INSERT INTO schedule_runs VALUES
          ('orphan', 'missing', 12, 'success', NULL),
          ('bot', 'internal', 11, 'success', NULL),
          ('read', 'b', 10, 'success', 1),
          ('seen', 'a', 9, 'failed', 0),
          ('running', 'b', 8, 'running', NULL),
          ('skipped', 'a', 7, 'skipped', NULL),
          ('ok', 'a', 6, 'success', NULL),
          ('fail', 'b', 5, 'failed', NULL),
          ('stop', 'a', 4, 'aborted', NULL),
          ('break', 'b', 3, 'interrupted', NULL);
      `);
      expect(readIds(db)).toEqual(['ok', 'fail', 'stop', 'break']);
    } finally {
      db.close();
    }
  });

  it('orders all ties at the boundary without reading IDs for the older history', () => {
    const db = createHistory();
    try {
      let idReads = 0;
      db.function('observe_id', (id) => {
        idReads++;
        return id;
      });
      db.exec(`
        WITH RECURSIVE old(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM old WHERE i < 4096)
        INSERT INTO schedule_runs SELECT 'old-' || i, 'a', i, 'success', NULL FROM old;
        INSERT INTO schedule_runs VALUES
          ('tie-z', 'b', 5000, 'interrupted', NULL),
          ('tie-m', 'b', 5000, 'failed', NULL),
          ('tie-b', 'a', 5000, 'success', NULL),
          ('tie-a', 'a', 5000, 'aborted', NULL);
        WITH RECURSIVE fresh(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM fresh WHERE i < 198)
        INSERT INTO schedule_runs SELECT 'new-' || i, 'a', 5000 + i, 'success', NULL FROM fresh;
        WITH RECURSIVE hidden(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM hidden WHERE i < 201)
        INSERT INTO schedule_runs SELECT 'bot-' || i, 'internal', 6000 + i, 'success', NULL FROM hidden;
        CREATE TEMP VIEW schedule_runs AS
          SELECT observe_id(id) AS id, schedule_id, fired_at, status, read_at FROM main.schedule_runs;
      `);
      const newest = Array.from({ length: 198 }, (_, i) => `new-${198 - i}`);
      expect(readIds(db)).toEqual([...newest, 'tie-z', 'tie-m']);
      expect(idReads).toBeGreaterThan(0);
      expect(idReads).toBeLessThan(500);
    } finally {
      db.close();
    }
  });
});
