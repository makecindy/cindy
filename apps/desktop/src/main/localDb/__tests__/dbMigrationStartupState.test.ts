/**
 * 测试价值
 * - 生产入口与可观察结果：验证 `beginDbMigrationStartupProgress`、`backupDb` 与 `runMigrations`
 *   在启动迁移期间向 Splash 发布的真实阶段与进度快照（backing-up → migrating → finalizing → null），
 *   小库快速备份后进入同步 SQL 迁移前也必然先冲刷 `migrating` 事件循环，以及失败时必然清理状态避免遮挡致命错误页。
 * - Bug／规则依据：大库升级迁移前全量备份阻塞启动超过 20s 却无 UI 进度反馈；小库快速备份后若同步 SQL 慢迁移
 *   阻塞主线程，也不能因主线程定时器被饿死而漏显进度（小库防闪烁延迟由渲染进程独立计时）。
 * - 现有覆盖缺口：相邻 `dbSlimmingStartupState.test.ts` 仅覆盖数据库瘦身进度，`backup.test.ts`
 *   与 `migrationReplay.test.ts` 未覆盖迁移启动进度发布、`backupDb` 进度回调及同步 SQL 前的事件循环冲刷。
 * - 最小失败输入：1 条待执行迁移（含同步 SQL 探针与非法 SQL）及小库/大库字节数边界。
 * - tier：unit（临时目录内真实 SQLite + 进程内状态订阅）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DB_MIGRATION_IMMEDIATE_REVEAL_BYTES,
  type DbMigrationStartupProgress,
} from '../../../shared/localDbMigration';
import { backupDb } from '../backup';
import {
  beginDbMigrationStartupProgress,
  getDbMigrationStartupProgress,
  hasDbMigrationStartupProgressListeners,
  subscribeDbMigrationStartupProgress,
  type DbMigrationStartupProgressJob,
} from '../dbMigrationStartupState';
import { runMigrations } from '../migrate';
import { configureMigrationRuntime } from '../migrationRuntime';

let activeJob: DbMigrationStartupProgressJob | null = null;
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-db-mig-progress-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  activeJob?.finish();
  activeJob = null;
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('database migration startup progress', () => {
  it('publishes immediately, keeps progress monotonic, tracks listeners, and clears on finish', () => {
    let now = 1_000;
    const events: Array<DbMigrationStartupProgress | null> = [];
    expect(hasDbMigrationStartupProgressListeners()).toBe(false);
    const unsubscribe = subscribeDbMigrationStartupProgress((progress) => events.push(progress));
    expect(hasDbMigrationStartupProgressListeners()).toBe(true);

    activeJob = beginDbMigrationStartupProgress({
      totalBytes: DB_MIGRATION_IMMEDIATE_REVEAL_BYTES,
      totalMigrations: 5,
      now: () => now,
    });

    expect(getDbMigrationStartupProgress()).toMatchObject({
      phase: 'backing-up',
      progress: 0,
      totalBytes: DB_MIGRATION_IMMEDIATE_REVEAL_BYTES,
      totalMigrations: 5,
    });

    now = 1_200;
    activeJob.update({ phase: 'backing-up', progress: 42, copiedBytes: 14 * 1024 * 1024 });
    activeJob.update({ phase: 'backing-up', progress: 30, copiedBytes: 10 * 1024 * 1024 });
    expect(getDbMigrationStartupProgress()).toMatchObject({
      phase: 'backing-up',
      progress: 42,
      copiedBytes: 14 * 1024 * 1024,
    });

    now = 1_500;
    activeJob.update({ phase: 'migrating', progress: 90, completedMigrations: 2 });
    expect(getDbMigrationStartupProgress()).toMatchObject({
      phase: 'migrating',
      progress: 90,
      completedMigrations: 2,
      totalMigrations: 5,
    });

    activeJob.finish();
    activeJob = null;
    expect(getDbMigrationStartupProgress()).toBeNull();
    expect(events[events.length - 1]).toBeNull();
    unsubscribe();
    expect(hasDbMigrationStartupProgressListeners()).toBe(false);
  });

  it('publishes and flushes migrating progress before synchronous SQL runs even for a small database', async () => {
    const dir = makeTempDir();
    const drizzleDir = path.join(dir, 'drizzle');
    fs.mkdirSync(drizzleDir);
    fs.writeFileSync(
      path.join(drizzleDir, '0111_slow_small_db.sql'),
      'CREATE TABLE slow_small_db_probe (id INTEGER PRIMARY KEY);\nSELECT probe_migration_state();',
    );
    configureMigrationRuntime({ drizzleDir, isPackaged: true });

    const dbPath = path.join(dir, 'small.db');
    const db = new Database(dbPath);
    const seenPhases: Array<string | null> = [];
    let migratingFlushedOnEventLoop = false;
    let snapshotAtSqlStart: DbMigrationStartupProgress | null = null;
    let flushedBeforeSqlStart = false;

    const unsubscribe = subscribeDbMigrationStartupProgress((progress) => {
      seenPhases.push(progress?.phase ?? null);
      if (progress?.phase === 'migrating' && progress.completedMigrations === 0) {
        setImmediate(() => {
          migratingFlushedOnEventLoop = true;
        });
      }
    });

    try {
      db.exec(
        "CREATE TABLE migration_meta(key TEXT PRIMARY KEY, value TEXT); INSERT INTO migration_meta VALUES('schema_version', '110'); CREATE TABLE migration_history(seq INTEGER PRIMARY KEY, file_name TEXT, content_hash TEXT, applied_at INTEGER);",
      );
      db.function('probe_migration_state', () => {
        snapshotAtSqlStart = getDbMigrationStartupProgress();
        flushedBeforeSqlStart = migratingFlushedOnEventLoop;
        return 1;
      });

      await runMigrations(db, dbPath);

      expect(snapshotAtSqlStart).toMatchObject({
        phase: 'migrating',
        progress: 86,
        completedMigrations: 0,
        totalMigrations: 1,
      });
      expect(snapshotAtSqlStart!.totalBytes).toBeLessThan(DB_MIGRATION_IMMEDIATE_REVEAL_BYTES);
      expect(flushedBeforeSqlStart).toBe(true);
      expect(seenPhases).toContain('backing-up');
      expect(seenPhases).toContain('migrating');
      expect(seenPhases).toContain('finalizing');
      expect(seenPhases[seenPhases.length - 1]).toBeNull();
      expect(getDbMigrationStartupProgress()).toBeNull();
    } finally {
      unsubscribe();
      db.close();
    }
  });

  it('reports real backup page progress from backupDb', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'source.db');
    const db = new Database(dbPath);
    try {
      db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT);');
      db.prepare('INSERT INTO t (body) VALUES (?)').run('x'.repeat(32_768));

      const snapshots: Array<{ totalPages: number; remainingPages: number }> = [];
      const backupPath = await backupDb(db, dbPath, {
        onProgress: (info) => snapshots.push({ ...info }),
      });

      expect(typeof backupPath).toBe('string');
      expect(snapshots.length).toBeGreaterThan(0);
      expect(snapshots[0].totalPages).toBeGreaterThan(0);
      expect(snapshots[snapshots.length - 1].remainingPages).toBe(0);
    } finally {
      db.close();
    }
  });

  it('clears migration startup progress when runMigrations fails so fatal UI is never blocked', async () => {
    const dir = makeTempDir();
    const drizzleDir = path.join(dir, 'drizzle');
    fs.mkdirSync(drizzleDir);
    fs.writeFileSync(
      path.join(drizzleDir, '0111_broken.sql'),
      'THIS IS NOT VALID SQL;',
    );
    configureMigrationRuntime({ drizzleDir, isPackaged: true });

    const dbPath = path.join(dir, 'fail.db');
    const db = new Database(dbPath);
    try {
      db.exec(
        "CREATE TABLE migration_meta(key TEXT PRIMARY KEY, value TEXT); INSERT INTO migration_meta VALUES('schema_version', '110'); CREATE TABLE migration_history(seq INTEGER PRIMARY KEY, file_name TEXT, content_hash TEXT, applied_at INTEGER);",
      );
      await expect(runMigrations(db, dbPath)).rejects.toThrow();
      expect(getDbMigrationStartupProgress()).toBeNull();
    } finally {
      db.close();
    }
  });
});
