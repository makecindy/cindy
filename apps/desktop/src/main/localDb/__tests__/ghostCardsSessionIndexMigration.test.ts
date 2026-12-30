import path from 'node:path';
import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GhostCardDb } from '../../cindy-brain/cardStoreDb';
import { createBetterSqliteDatabase } from '../betterSqliteFactory';
import { decideMigrationBackupRequirement } from '../migrationBackupPolicy';
import { listMigrations, runMigrationReplay } from '../migrationRunner';
import * as schema from '../schema';
import { loadSqliteVec, supportsBundledSqliteVec } from './sqliteVecTestUtils';

vi.mock('electron', () => ({ app: { getPath: () => '/unused' } }));

const store = await import('../../cindy-brain/cardStoreDb');

const INDEX_MIGRATION_SEQ = 185;
const VERSION_BEFORE_INDEX = INDEX_MIGRATION_SEQ - 1;
const STATS_STATES = ['no-stats', 'stats-from-before-upgrade', 'fresh-stats'];
const TASKS = 60;
const CARDS_PER_TASK = 20;
const TARGET = 'task-7';
const ARCHIVE_HTML = '<button data-ghost-task-archive-auto>Archive</button>';
const SHORTCUT_HTML = '<button data-ghost-task-shortcut="globe">Open</button>';
const drizzleDir = path.resolve(__dirname, '../../../../drizzle');
const describeWithDb = supportsBundledSqliteVec ? describe : describe.skip;

describeWithDb('ghost_cards session index migration', () => {
  let sqlite: Database.Database;
  let db: GhostCardDb;
  let captured: Array<{ sql: string; params: unknown[] }>;

  const pending = () => listMigrations(drizzleDir).filter(m => m.seq === INDEX_MIGRATION_SEQ);
  const upgrade = () => runMigrationReplay(sqlite, {
    drizzleDir, currentVersion: VERSION_BEFORE_INDEX, pending: pending(),
  });
  const upgradeWithStats = (stats: string) => {
    if (stats === 'stats-from-before-upgrade') sqlite.exec('ANALYZE');
    upgrade();
    if (stats === 'fresh-stats') sqlite.exec('ANALYZE');
  };
  const reads = {
    listGhostCardsBySession: () => store.listGhostCardsBySession(TARGET, db),
    listTaskShortcutCards: () => store.listTaskShortcutCards(TARGET, db),
    listTaskArchiveCards: () => store.listTaskArchiveCards(TARGET, db),
    listGhostSpawnCallIds: () => store.listGhostSpawnCallIds(TARGET, 'root-7', 'g1', undefined, 50, db),
    listGhostSpawnCallIdsAfterCursor: () => store.listGhostSpawnCallIds(TARGET, 'root-7', 'g1', 'root-7::sp05', 50, db),
  };
  const readAll = async () => ({
    listGhostCardsBySession: await reads.listGhostCardsBySession(),
    listTaskShortcutCards: await reads.listTaskShortcutCards(),
    listTaskArchiveCards: await reads.listTaskArchiveCards(),
    listGhostSpawnCallIds: await reads.listGhostSpawnCallIds(),
    listGhostSpawnCallIdsAfterCursor: await reads.listGhostSpawnCallIdsAfterCursor(),
  });
  const plans = async () => {
    const result: Record<string, string> = {};
    for (const [name, read] of Object.entries(reads)) {
      captured.length = 0;
      await read();
      expect(captured).toHaveLength(1);
      const [{ sql, params }] = captured;
      result[name] = (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
        .map(row => row.detail).join('\n');
    }
    return result;
  };

  beforeEach(() => {
    sqlite = createBetterSqliteDatabase(':memory:');
    loadSqliteVec(sqlite);
    runMigrationReplay(sqlite, {
      drizzleDir, pending: listMigrations(drizzleDir).filter(m => m.seq <= VERSION_BEFORE_INDEX),
    });
    captured = [];
    db = drizzle(sqlite, {
      schema, logger: { logQuery: (sql, params) => { captured.push({ sql, params }); } },
    }) as unknown as GhostCardDb;
    const insert = sqlite.prepare(
      'INSERT INTO ghost_cards (call_id, ghost_id, session_id, html, height, v, updated_at) VALUES (?, ?, ?, ?, 100, 1, ?)',
    );
    sqlite.transaction(() => {
      for (let card = 0; card < CARDS_PER_TASK; card += 1) {
        for (let task = 0; task < TASKS; task += 1) {
          const html = card % 3 === 0 ? ARCHIVE_HTML : card % 3 === 1 ? SHORTCUT_HTML : '<p>card</p>';
          insert.run(`root-${task}::sp${String(card).padStart(2, '0')}`, 'g1', `task-${task}`, html, 1_000 - card);
        }
      }
    })();
  });

  afterEach(() => sqlite.close());

  it('upgrades without a full database backup and keeps every read result and its order', async () => {
    expect(pending()).toEqual([expect.objectContaining({
      fileName: '0185_ghost_cards_session_index.sql',
      tsScriptPath: expect.stringMatching(/0185_ghost_cards_session_index\.ts$/),
    })]);
    expect(decideMigrationBackupRequirement({
      currentVersion: VERSION_BEFORE_INDEX, pending: pending(), betaPinRequired: false,
    })).toMatchObject({ requiresBackup: false, reason: 'additive-only' });

    const before = await readAll();
    expect(before.listGhostCardsBySession).toHaveLength(CARDS_PER_TASK);
    expect(before.listTaskArchiveCards).toHaveLength(7);
    expect(before.listTaskShortcutCards).toHaveLength(7);
    expect(before.listGhostSpawnCallIdsAfterCursor).toHaveLength(14);
    upgrade();
    expect(await readAll()).toEqual(before);
    expect(sqlite.prepare('SELECT count(*) FROM ghost_cards').pluck().get()).toBe(TASKS * CARDS_PER_TASK);
  });

  it.each(STATS_STATES)('reads one task without scanning every card: %s', async (stats) => {
    upgradeWithStats(stats);
    for (const [name, plan] of Object.entries(await plans())) {
      expect(plan, name).not.toMatch(/\bSCAN ghost_cards\b/);
      expect(plan, name).toContain('USING INDEX ghost_cards_session_id_idx (session_id=?)');
    }
  });

  it.each(STATS_STATES)('keeps the later of two same-millisecond cards as the last shortcut candidate: %s', async (stats) => {
    const insert = sqlite.prepare(
      "INSERT INTO ghost_cards (call_id, ghost_id, session_id, html, height, v, updated_at) VALUES (?, 'g1', 'boundary', ?, 100, 1, ?)",
    );
    sqlite.transaction(() => {
      insert.run('c0', '<p>card</p>', 5_000);
      insert.run('c1', SHORTCUT_HTML, 5_000);
      for (let card = 0; card < 255; card += 1) insert.run(`newer-${card}`, '<p>card</p>', 6_000 + card);
    })();
    const shortcuts = async () => (await store.listTaskShortcutCards('boundary', db)).map(card => card.callId);
    expect(await shortcuts()).toEqual(['c1']);
    upgradeWithStats(stats);
    expect(await shortcuts()).toEqual(['c1']);
  });
});
