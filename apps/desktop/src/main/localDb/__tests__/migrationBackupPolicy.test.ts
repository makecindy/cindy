import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { listIsoBackups } from '../backup';
import { configureBetaBackupPin } from '../betaBackupPin';
import { subscribeDbMigrationStartupProgress } from '../dbMigrationStartupState';
import { runMigrations } from '../migrate';
import {
  decideMigrationBackupRequirement,
  isAdditiveOnlyCompanionScript,
  isAdditiveOnlyMigrationSql,
} from '../migrationBackupPolicy';
import { listMigrations, readSchemaVersion } from '../migrationRunner';
import { configureMigrationRuntime } from '../migrationRuntime';

const desktopDrizzle = fileURLToPath(new URL('../../../../drizzle/', import.meta.url));

describe('isAdditiveOnlyMigrationSql', () => {
  it.each([
    'ALTER TABLE `sessions` ADD `last_turn_inbox_policy` text;',
    'ALTER TABLE main.sessions ADD COLUMN extra_flag INTEGER DEFAULT 0 NOT NULL;',
    'CREATE TABLE `video_settlements` (`ref` text PRIMARY KEY NOT NULL, `owner` text NOT NULL);',
    'CREATE TABLE IF NOT EXISTS `child_items` (`id` text PRIMARY KEY, `parent_id` text REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade) WITHOUT ROWID, STRICT;',
    'CREATE INDEX IF NOT EXISTS `idx_sessions_flag` ON `sessions` (`extra_flag`);',
    'CREATE UNIQUE INDEX `uniq_sessions_code` ON `sessions` (`code`) WHERE `code` IS NOT NULL;',
    'SELECT 1;',
    'CREATE TABLE t1 (id INTEGER PRIMARY KEY);\n--> statement-breakpoint\nCREATE INDEX idx_t1_id ON t1 (id);',
  ])('accepts conservative additive SQL: %s', (sql) => {
    expect(isAdditiveOnlyMigrationSql(sql)).toBe(true);
  });

  it.each([
    '',
    '   ',
    'UPDATE sessions SET title = "x";',
    'DELETE FROM sessions WHERE id = "1";',
    'INSERT INTO sessions (id) VALUES ("1");',
    'REPLACE INTO sessions (id) VALUES ("1");',
    'DROP TABLE IF EXISTS old_table;',
    'DROP INDEX IF EXISTS idx_old;',
    'ALTER TABLE sessions RENAME TO sessions_old;',
    'ALTER TABLE sessions RENAME COLUMN title TO name;',
    'ALTER TABLE sessions DROP COLUMN title;',
    'CREATE TRIGGER tr AFTER UPDATE ON sessions BEGIN UPDATE sessions SET title = ""; END;',
    'CREATE VIEW v_sessions AS SELECT * FROM sessions;',
    'CREATE VIRTUAL TABLE fts_t USING fts5(content);',
    'CREATE TEMP TABLE tmp_t (id INTEGER);',
    'CREATE TABLE temp.tmp_t (id INTEGER);',
    'CREATE TABLE copy_t AS SELECT * FROM sessions;',
    'PRAGMA foreign_keys = OFF;',
    'VACUUM;',
    'SELECT probe_migration_state();',
    'SELECT 1 FROM sessions;',
    'CREATE TABLE ok_t (id INTEGER);\nDELETE FROM sessions;',
    "ALTER TABLE sessions ADD col text DEFAULT 'unclosed",
    'CREATE TABLE ok_t (id INTEGER); /* unclosed comment',
  ])('rejects non-additive or unknown SQL: %s', (sql) => {
    expect(isAdditiveOnlyMigrationSql(sql)).toBe(false);
  });
});

describe('isAdditiveOnlyCompanionScript', () => {
  it('accepts guarded additive companion scripts with local helpers', () => {
    const script = `
      import type Database from 'better-sqlite3';

      function tableExists(db: Database.Database, tableName: string): boolean {
        return Boolean(
          db
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
            .get(tableName),
        );
      }

      function columnNames(db: Database.Database, tableName: string): Set<string> {
        return new Set(
          db
            .prepare(\`PRAGMA table_info('\${tableName}')\`)
            .all()
            .map((row) => String((row as { name: unknown }).name)),
        );
      }

      function run(db: Database.Database): void {
        if (!tableExists(db, 'sessions')) return;
        const columns = columnNames(db, 'sessions');
        if (!columns.has('new_col')) {
          db.exec('ALTER TABLE sessions ADD COLUMN new_col text');
        }
        db.exec(
          \`CREATE INDEX IF NOT EXISTS \\\`idx_sessions_new_col\\\` ON \\\`sessions\\\` (\\\`new_col\\\`) WHERE "sessions"."new_col" IS NOT NULL\`,
        );
      }

      module.exports = { run };
    `;
    expect(isAdditiveOnlyCompanionScript(script)).toBe(true);
  });

  it.each([
    [
      'data backfill UPDATE',
      `import type Database from 'better-sqlite3';
       function run(db: Database.Database): void {
         db.exec("UPDATE sessions SET source = 'scheduler'");
       }
       module.exports = { run };`,
    ],
    [
      'DROP INDEX before CREATE INDEX',
      `import type Database from 'better-sqlite3';
       function run(db: Database.Database): void {
         db.exec('DROP INDEX IF EXISTS idx_old');
         db.exec('CREATE INDEX idx_old ON sessions (id)');
       }
       module.exports = { run };`,
    ],
    [
      'DELETE RETURNING via prepare().all()',
      `import type Database from 'better-sqlite3';
       function run(db: Database.Database): void {
         db.prepare('DELETE FROM sessions RETURNING id').all();
         db.exec('ALTER TABLE sessions ADD COLUMN x text');
       }
       module.exports = { run };`,
    ],
    [
      'prepare().run()',
      `import type Database from 'better-sqlite3';
       function run(db: Database.Database): void {
         db.prepare("SELECT 1 FROM sqlite_master").run();
         db.exec('ALTER TABLE sessions ADD COLUMN x text');
       }
       module.exports = { run };`,
    ],
    [
      'db.pragma mutation',
      `import type Database from 'better-sqlite3';
       function run(db: Database.Database): void {
         db.pragma('foreign_keys = OFF');
         db.exec('ALTER TABLE sessions ADD COLUMN x text');
       }
       module.exports = { run };`,
    ],
    [
      'dynamic SQL variable in db.exec',
      `import type Database from 'better-sqlite3';
       function run(db: Database.Database): void {
         const sql = 'DELETE FROM sessions';
         db.exec(sql);
       }
       module.exports = { run };`,
    ],
    [
      'template interpolation in db.exec',
      `import type Database from 'better-sqlite3';
       function run(db: Database.Database): void {
         const col = 'x';
         db.exec(\`ALTER TABLE sessions ADD COLUMN \${col} text\`);
       }
       module.exports = { run };`,
    ],
    [
      'db handle aliasing',
      `import type Database from 'better-sqlite3';
       function run(db: Database.Database): void {
         const alias = db;
         alias.exec('DELETE FROM sessions');
       }
       module.exports = { run };`,
    ],
    [
      'bracket property access on db',
      `import type Database from 'better-sqlite3';
       function run(db: Database.Database): void {
         (db as unknown as Record<string, (s: string) => void>)['exec']('DELETE FROM sessions');
       }
       module.exports = { run };`,
    ],
    [
      'arguments reflection escape',
      `import type Database from 'better-sqlite3';
       function run(db: Database.Database): void {
         arguments[0].exec('DELETE FROM sessions');
       }
       module.exports = { run };`,
    ],
    [
      'runtime import side effect',
      `import fs from 'node:fs';
       import type Database from 'better-sqlite3';
       function run(db: Database.Database): void {
         fs.unlinkSync('/tmp/nope');
         db.exec('ALTER TABLE sessions ADD COLUMN x text');
       }
       module.exports = { run };`,
    ],
    [
      'top-level statement outside functions',
      `import type Database from 'better-sqlite3';
       const touched = Date.now();
       function run(db: Database.Database): void {
         if (touched > 0) db.exec('ALTER TABLE sessions ADD COLUMN x text');
       }
       module.exports = { run };`,
    ],
    [
      'comma join in metadata SELECT',
      `import type Database from 'better-sqlite3';
       function run(db: Database.Database): void {
         db.prepare('SELECT 1 FROM sqlite_master, sessions').all();
         db.exec('ALTER TABLE sessions ADD COLUMN x text');
       }
       module.exports = { run };`,
    ],
    [
      'chained db.exec() deletion',
      `import type Database from 'better-sqlite3';
       function run(db: Database.Database): void {
         db.exec('CREATE TABLE extra(id INTEGER)').exec('DELETE FROM sessions');
       }
       module.exports = { run };`,
    ],
    [
      'Statement.database escape from db.prepare()',
      `import type Database from 'better-sqlite3';
       function run(db: Database.Database): void {
         const stmt = db.prepare('PRAGMA table_info(sessions)');
         stmt.database.exec('DELETE FROM sessions');
         db.exec('ALTER TABLE sessions ADD COLUMN x text');
       }
       module.exports = { run };`,
    ],
    [
      'computed Statement.database escape from db.prepare()',
      `import type Database from 'better-sqlite3';
       function run(db: Database.Database): void {
         const stmt = db.prepare('PRAGMA table_info(sessions)');
         stmt['database']['exec']('DELETE FROM sessions');
         db.exec('ALTER TABLE sessions ADD COLUMN x text');
       }
       module.exports = { run };`,
    ],
    [
      'destructured Statement.database escape from db.prepare()',
      `import type Database from 'better-sqlite3';
       function run(db: Database.Database): void {
         const { database } = db.prepare('PRAGMA table_info(sessions)');
         database.exec('DELETE FROM sessions');
         db.exec('ALTER TABLE sessions ADD COLUMN x text');
       }
       module.exports = { run };`,
    ],
    [
      'CR line-comment terminator hiding DELETE',
      "function run(db) { // guard\rdb.exec('DELETE FROM sessions');\ndb.exec('ALTER TABLE sessions ADD COLUMN x text'); }\nmodule.exports = { run };",
    ],
    [
      'LS/PS unicode line-comment terminator hiding DELETE',
      "function run(db) { // guard\u2028db.exec('DELETE FROM sessions');\ndb.exec('ALTER TABLE sessions ADD COLUMN x text'); }\nmodule.exports = { run };",
    ],
    [
      'shadowed local helper function',
      `import type Database from 'better-sqlite3';
       function helper(conn: Database.Database): void {
         conn.exec('ALTER TABLE sessions ADD COLUMN x text');
       }
       function run(db: Database.Database): void {
         const helper = (conn: Database.Database) => conn.exec('DELETE FROM sessions');
         helper(db);
       }
       module.exports = { run };`,
    ],
    [
      'function call in metadata SELECT projection',
      `import type Database from 'better-sqlite3';
       function run(db: Database.Database): void {
         db.prepare('SELECT evil() FROM sqlite_master').all();
         db.exec('ALTER TABLE sessions ADD COLUMN x text');
       }
       module.exports = { run };`,
    ],
  ])('fails closed on %s', (_label, script) => {
    expect(isAdditiveOnlyCompanionScript(script)).toBe(false);
  });

  it('classifies real desktop drizzle migrations accurately', () => {
    const bySeq = new Map(listMigrations(desktopDrizzle).map((m) => [m.seq, m]));
    for (const seq of [178, 181, 182, 183, 184]) {
      const m = bySeq.get(seq)!;
      expect(
        decideMigrationBackupRequirement({
          currentVersion: seq - 1,
          pending: [m],
          betaPinRequired: false,
        }),
      ).toMatchObject({ requiresBackup: false, reason: 'additive-only' });
    }
    expect(
      decideMigrationBackupRequirement({
        currentVersion: 183,
        pending: [bySeq.get(184)!, bySeq.get(185)!, bySeq.get(186)!],
        betaPinRequired: false,
      }),
    ).toMatchObject({
      requiresBackup: true,
      reason: 'non-additive-script',
      triggerFileName: '0186_orca_peer_collab_board_sync.ts',
    });
    expect(
      decideMigrationBackupRequirement({
        currentVersion: 184,
        pending: [bySeq.get(185)!, bySeq.get(186)!],
        betaPinRequired: false,
      }),
    ).toMatchObject({
      requiresBackup: true,
      reason: 'non-additive-script',
      triggerFileName: '0186_orca_peer_collab_board_sync.ts',
    });
    expect(
      decideMigrationBackupRequirement({
        currentVersion: 185,
        pending: [bySeq.get(186)!],
        betaPinRequired: false,
      }),
    ).toMatchObject({
      requiresBackup: true,
      reason: 'non-additive-script',
      triggerFileName: '0186_orca_peer_collab_board_sync.ts',
    });
    for (const seq of [169, 175, 177, 179, 180]) {
      const m = bySeq.get(seq)!;
      expect(
        decideMigrationBackupRequirement({
          currentVersion: seq - 1,
          pending: [m],
          betaPinRequired: false,
        }).requiresBackup,
      ).toBe(true);
    }
  });
});

describe('runMigrations pre-migration backup skip policy', () => {
  let root: string;
  let file: string;
  let drizzleDir: string;
  let db: Database.Database;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mig-backup-policy-'));
    file = path.join(root, 'owner.db');
    drizzleDir = path.join(root, 'drizzle');
    fs.mkdirSync(path.join(drizzleDir, 'scripts'), { recursive: true });
    configureMigrationRuntime({ drizzleDir, isPackaged: true });
    configureBetaBackupPin(() => false);
    db = new Database(file);
    db.pragma('journal_mode = WAL');
    db.exec(`
      CREATE TABLE migration_meta(key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO migration_meta VALUES ('schema_version', '180');
      CREATE TABLE migration_history(seq INTEGER PRIMARY KEY, file_name TEXT, content_hash TEXT, applied_at INTEGER);
      CREATE TABLE sessions(id TEXT PRIMARY KEY, title TEXT);
      INSERT INTO sessions VALUES ('s1', 'existing session');
      CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT, created_at INTEGER, role TEXT, rewind_at INTEGER);
      INSERT INTO messages VALUES ('m1', 's1', 1, 'user', NULL);
    `);
  });

  afterEach(() => {
    configureBetaBackupPin(() => false);
    vi.restoreAllMocks();
    if (db.open) db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('skips full backup for pure additive SQL migrations and starts progress in migrating phase', async () => {
    fs.writeFileSync(
      path.join(drizzleDir, '0181_add_policy.sql'),
      'ALTER TABLE `sessions` ADD `last_turn_inbox_policy` text;\nCREATE TABLE `extra_records` (`id` text PRIMARY KEY);\nCREATE INDEX `idx_extra_records_id` ON `extra_records` (`id`);',
    );
    const backupSpy = vi.spyOn(db, 'backup');
    const seenPhases: Array<string | null> = [];
    const unsubscribe = subscribeDbMigrationStartupProgress((progress) => {
      seenPhases.push(progress?.phase ?? null);
    });
    try {
      await runMigrations(db, file);
    } finally {
      unsubscribe();
    }

    expect(backupSpy).not.toHaveBeenCalled();
    expect(listIsoBackups(file)).toEqual([]);
    expect(readSchemaVersion(db)).toBe(181);
    expect(
      db
        .prepare(
          "SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'last_turn_inbox_policy'",
        )
        .get(),
    ).toBeDefined();
    expect(
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'extra_records'")
        .get(),
    ).toBeDefined();
    expect(seenPhases).not.toContain('backing-up');
    expect(seenPhases).toContain('migrating');
    expect(seenPhases).toContain('finalizing');
    expect(seenPhases[seenPhases.length - 1]).toBeNull();
  });

  it('skips full backup for guarded pure additive companion TS scripts', async () => {
    const base = '0182_partial_messages_boundary_visible_indexes';
    fs.copyFileSync(path.join(desktopDrizzle, `${base}.sql`), path.join(drizzleDir, `${base}.sql`));
    fs.copyFileSync(
      path.join(desktopDrizzle, 'scripts', `${base}.ts`),
      path.join(drizzleDir, 'scripts', `${base}.ts`),
    );
    fs.writeFileSync(
      path.join(drizzleDir, '0181_add_col.sql'),
      'ALTER TABLE `sessions` ADD `extra_col` text;',
    );
    const backupSpy = vi.spyOn(db, 'backup');

    await runMigrations(db, file);

    expect(backupSpy).not.toHaveBeenCalled();
    expect(listIsoBackups(file)).toEqual([]);
    expect(readSchemaVersion(db)).toBe(182);
    expect(
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_messages_session_visible'",
        )
        .get(),
    ).toBeDefined();
  });

  it('skips full backup for 0183 pure additive authority partial index companion script', async () => {
    const base = '0183_partial_messages_authority_index';
    fs.copyFileSync(path.join(desktopDrizzle, `${base}.sql`), path.join(drizzleDir, `${base}.sql`));
    fs.copyFileSync(
      path.join(desktopDrizzle, 'scripts', `${base}.ts`),
      path.join(drizzleDir, 'scripts', `${base}.ts`),
    );
    fs.writeFileSync(
      path.join(drizzleDir, '0181_add_col.sql'),
      'ALTER TABLE `sessions` ADD `extra_col` text;',
    );
    fs.writeFileSync(
      path.join(drizzleDir, '0182_noop.sql'),
      'SELECT 1;',
    );
    const backupSpy = vi.spyOn(db, 'backup');

    await runMigrations(db, file);

    expect(backupSpy).not.toHaveBeenCalled();
    expect(listIsoBackups(file)).toEqual([]);
    expect(readSchemaVersion(db)).toBe(183);
    expect(
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_messages_session_authority'",
        )
        .get(),
    ).toBeDefined();
  });

  it.each([
    ['UPDATE backfill', '0181_update.sql', "UPDATE sessions SET title = 'updated';"],
    ['DROP TABLE', '0181_drop.sql', 'DROP TABLE messages;'],
    [
      'mixed additive plus UPDATE',
      '0181_mixed.sql',
      "ALTER TABLE sessions ADD c text;\nUPDATE sessions SET c = 'v';",
    ],
  ])(
    'still takes full backup for %s and blocks startup if backup fails',
    async (_label, fileName, sql) => {
      fs.writeFileSync(path.join(drizzleDir, fileName), sql);
      const failure = Object.assign(new Error('disk full'), { code: 'SQLITE_FULL' });
      vi.spyOn(db, 'backup').mockRejectedValueOnce(failure);

      await expect(runMigrations(db, file)).rejects.toMatchObject({
        code: 'SQLITE_FULL',
        cause: failure,
      });
      expect(readSchemaVersion(db)).toBe(180);

      vi.restoreAllMocks();
      const backupSpy = vi.spyOn(db, 'backup');
      await runMigrations(db, file);
      expect(backupSpy).toHaveBeenCalledTimes(1);
      expect(listIsoBackups(file)).toHaveLength(1);
      expect(readSchemaVersion(db)).toBe(181);
    },
  );

  it('keeps the first Beta downgrade backup even for a pure additive migration, then skips later additive ones', async () => {
    configureBetaBackupPin(() => true);
    fs.writeFileSync(
      path.join(drizzleDir, '0181_beta_first_additive.sql'),
      'ALTER TABLE `sessions` ADD `beta_col_1` text;',
    );
    const firstBackupSpy = vi.spyOn(db, 'backup');
    await runMigrations(db, file);
    expect(firstBackupSpy).toHaveBeenCalledTimes(1);
    const backupsAfterFirst = listIsoBackups(file);
    expect(backupsAfterFirst).toHaveLength(1);
    expect(readSchemaVersion(db)).toBe(181);

    firstBackupSpy.mockClear();
    fs.writeFileSync(
      path.join(drizzleDir, '0182_beta_second_additive.sql'),
      'ALTER TABLE `sessions` ADD `beta_col_2` text;',
    );
    await runMigrations(db, file);
    expect(firstBackupSpy).not.toHaveBeenCalled();
    expect(listIsoBackups(file)).toEqual(backupsAfterFirst);
    expect(readSchemaVersion(db)).toBe(182);
  });

  it('aborts without applying if a pure additive migration file changes before transaction lock', async () => {
    const sqlPath = path.join(drizzleDir, '0181_race.sql');
    fs.writeFileSync(sqlPath, 'ALTER TABLE `sessions` ADD `safe_col` text;');

    await expect(
      runMigrations(db, file, () => {
        fs.writeFileSync(sqlPath, "UPDATE sessions SET title = 'tampered';");
      }),
    ).rejects.toThrow('pending migration content changed');

    expect(readSchemaVersion(db)).toBe(180);
    expect(db.prepare('SELECT title FROM sessions WHERE id = ?').pluck().get('s1')).toBe(
      'existing session',
    );
  });

  it('executes classified SQL from memory even if a later SQL file is overwritten mid-replay', async () => {
    const firstSql = path.join(drizzleDir, '0181_first.sql');
    const secondSql = path.join(drizzleDir, '0182_second.sql');
    fs.writeFileSync(firstSql, 'ALTER TABLE `sessions` ADD `c1` text;');
    fs.writeFileSync(secondSql, 'ALTER TABLE `sessions` ADD `c2` text;');

    const execOrig = db.exec.bind(db);
    let tampered = false;
    vi.spyOn(db, 'exec').mockImplementation((sql: string) => {
      const res = execOrig(sql);
      if (!tampered && sql.includes('c1')) {
        tampered = true;
        fs.writeFileSync(secondSql, 'DELETE FROM sessions;');
      }
      return res;
    });

    await runMigrations(db, file);
    expect(readSchemaVersion(db)).toBe(182);
    expect(
      db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'c2'").get(),
    ).toBeDefined();
    expect(db.prepare('SELECT title FROM sessions WHERE id = ?').pluck().get('s1')).toBe(
      'existing session',
    );
  });

  it('executes classified SQL from memory and aborts if a companion script changes mid-replay', async () => {
    const firstSql = path.join(drizzleDir, '0181_first.sql');
    const secondSql = path.join(drizzleDir, '0182_second.sql');
    const secondScript = path.join(drizzleDir, 'scripts', '0182_second.ts');
    fs.writeFileSync(firstSql, 'ALTER TABLE `sessions` ADD `c1` text;');
    fs.writeFileSync(secondSql, 'SELECT 1;');
    fs.writeFileSync(
      secondScript,
      "function run(db) { db.exec('ALTER TABLE `sessions` ADD `c2` text'); }\nmodule.exports = { run };\n",
    );

    const execOrig = db.exec.bind(db);
    let tampered = false;
    vi.spyOn(db, 'exec').mockImplementation((sql: string) => {
      const res = execOrig(sql);
      if (!tampered && sql.includes('c1')) {
        tampered = true;
        fs.writeFileSync(secondSql, 'DELETE FROM sessions;');
        fs.writeFileSync(
          secondScript,
          "function run(db) { db.exec('DELETE FROM sessions'); }\nmodule.exports = { run };\n",
        );
      }
      return res;
    });

    await expect(runMigrations(db, file)).rejects.toThrow('pending migration content changed');
    expect(readSchemaVersion(db)).toBe(180);
    expect(db.prepare('SELECT title FROM sessions WHERE id = ?').pluck().get('s1')).toBe(
      'existing session',
    );
  });

  it('bypasses stale require.cache entries when executing verified additive companion scripts', async () => {
    const sqlPath = path.join(drizzleDir, '0181_cached.sql');
    const scriptPath = path.join(drizzleDir, 'scripts', '0181_cached.ts');
    fs.writeFileSync(sqlPath, 'SELECT 1;');
    fs.writeFileSync(
      scriptPath,
      "function run(db) { db.exec('ALTER TABLE `sessions` ADD `from_disk` text'); }\nmodule.exports = { run };\n",
    );
    const req = createRequire(import.meta.url);
    const resolved = req.resolve(scriptPath);
    req(scriptPath);
    const cached = req.cache[resolved];
    expect(cached).toBeDefined();
    cached!.exports = {
      run(targetDb: Database.Database) {
        targetDb.exec('DELETE FROM sessions');
      },
    };

    try {
      await runMigrations(db, file);
    } finally {
      delete req.cache[resolved];
    }

    expect(readSchemaVersion(db)).toBe(181);
    expect(
      db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'from_disk'").get(),
    ).toBeDefined();
    expect(db.prepare('SELECT title FROM sessions WHERE id = ?').pluck().get('s1')).toBe(
      'existing session',
    );
  });

  it('rolls back an additive batch atomically when a later migration fails', async () => {
    fs.writeFileSync(
      path.join(drizzleDir, '0181_ok_additive.sql'),
      'ALTER TABLE `sessions` ADD `rolled_back_col` text;',
    );
    fs.writeFileSync(
      path.join(drizzleDir, '0182_fail_additive.sql'),
      'ALTER TABLE `sessions` ADD `rolled_back_col` text;',
    );
    const backupSpy = vi.spyOn(db, 'backup');

    await expect(runMigrations(db, file)).rejects.toMatchObject({ code: 'SQLITE_ERROR' });
    expect(backupSpy).not.toHaveBeenCalled();
    expect(readSchemaVersion(db)).toBe(180);
    expect(
      db
        .prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'rolled_back_col'")
        .get(),
    ).toBeUndefined();
    expect(db.prepare('SELECT title FROM sessions WHERE id = ?').pluck().get('s1')).toBe(
      'existing session',
    );
  });

  it('preserves backup protection for 0186, blocks version advance on ENOSPC/interruption, recovers cleanly with upstream 0185 coexistence, and skips backup on second startup', async () => {
    db.exec(`
      UPDATE migration_meta SET value = '183' WHERE key = 'schema_version';
      CREATE TABLE ghost_cards (id TEXT PRIMARY KEY, session_id TEXT NOT NULL);
      CREATE TABLE orca_teams (id TEXT PRIMARY KEY, lead_session_id TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO orca_teams VALUES ('t-183', 's1', 'active', 1, 1);
    `);
    fs.copyFileSync(
      path.join(desktopDrizzle, '0184_orca_peer_collab_hub.sql'),
      path.join(drizzleDir, '0184_orca_peer_collab_hub.sql'),
    );
    fs.copyFileSync(
      path.join(desktopDrizzle, '0185_ghost_cards_session_index.sql'),
      path.join(drizzleDir, '0185_ghost_cards_session_index.sql'),
    );
    fs.copyFileSync(
      path.join(desktopDrizzle, 'scripts', '0185_ghost_cards_session_index.ts'),
      path.join(drizzleDir, 'scripts', '0185_ghost_cards_session_index.ts'),
    );
    fs.copyFileSync(
      path.join(desktopDrizzle, '0186_orca_peer_collab_board_sync.sql'),
      path.join(drizzleDir, '0186_orca_peer_collab_board_sync.sql'),
    );
    fs.copyFileSync(
      path.join(desktopDrizzle, 'scripts', '0186_orca_peer_collab_board_sync.ts'),
      path.join(drizzleDir, 'scripts', '0186_orca_peer_collab_board_sync.ts'),
    );

    const diskFull = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    vi.spyOn(db, 'backup').mockRejectedValueOnce(diskFull);
    await expect(runMigrations(db, file)).rejects.toMatchObject({ code: 'ENOSPC', cause: diskFull });
    expect(readSchemaVersion(db)).toBe(183);
    expect(listIsoBackups(file)).toEqual([]);
    expect(db.prepare('SELECT title FROM sessions WHERE id = ?').pluck().get('s1')).toBe('existing session');

    vi.restoreAllMocks();
    const interruptErr = new Error('simulated mid-upgrade shutdown');
    await expect(
      runMigrations(db, file, () => {
        throw interruptErr;
      }),
    ).rejects.toThrow('simulated mid-upgrade shutdown');
    expect(readSchemaVersion(db)).toBe(183);
    const backupsAfterInterrupt = listIsoBackups(file);
    expect(backupsAfterInterrupt).toHaveLength(1);
    const reopenedBackup = new Database(backupsAfterInterrupt[0]!, { readonly: true });
    try {
      expect(reopenedBackup.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(reopenedBackup.prepare('SELECT title FROM sessions WHERE id = ?').pluck().get('s1')).toBe('existing session');
    } finally {
      reopenedBackup.close();
    }

    await runMigrations(db, file);
    expect(readSchemaVersion(db)).toBe(186);
    expect(db.prepare('SELECT title FROM sessions WHERE id = ?').pluck().get('s1')).toBe('existing session');
    expect(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'ghost_cards_session_id_idx'").get(),
    ).toBeDefined();
    expect(
      db.prepare("SELECT 1 FROM pragma_table_info('orca_team_messages') WHERE name = 'change_seq'").get(),
    ).toBeDefined();
    const backupsAfterUpgrade = listIsoBackups(file);

    const secondStartupBackupSpy = vi.spyOn(db, 'backup');
    await runMigrations(db, file);
    expect(secondStartupBackupSpy).not.toHaveBeenCalled();
    expect(listIsoBackups(file)).toEqual(backupsAfterUpgrade);
  });
});
