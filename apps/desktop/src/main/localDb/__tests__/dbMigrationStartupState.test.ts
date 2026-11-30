/**
 * 测试价值
 * - 生产入口与可观察结果：验证 `beginDbMigrationStartupProgress`、`backupDb` 与 `runMigrations`
 *   在启动迁移期间向 Splash 发布的真实阶段与进度快照（backing-up → migrating → finalizing → null），
 *   以及失败时必然清理状态避免遮挡致命错误页。
 * - Bug／规则依据：大库升级迁移前全量备份阻塞启动超过 20s 却无 UI 进度反馈；小库快速迁移不得闪烁。
 * - 现有覆盖缺口：相邻 `dbSlimmingStartupState.test.ts` 仅覆盖数据库瘦身进度，`backup.test.ts`
 *   与 `migrationReplay.test.ts` 未覆盖迁移启动进度发布与 `backupDb` 进度回调。
 * - 最小失败输入：1 条待执行迁移（含成功与失败 SQL）及小库/大库字节数边界。
 * - tier：unit（临时目录内真实 SQLite + 进程内状态订阅）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DbMigrationStartupProgress } from '../../../shared/localDbMigration';
import { backupDb } from '../backup';
import {
  beginDbMigrationStartupProgress,
  DB_MIGRATION_IMMEDIATE_REVEAL_BYTES,
  getDbMigrationStartupProgress,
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
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('database migration startup progress', () => {
  it('reveals immediately for large databases, stays monotonic, and clears on finish', () => {
    let now = 1_000;
    const events: Array<DbMigrationStartupProgress | null> = [];
    const unsubscribe = subscribeDbMigrationStartupProgress((progress) => events.push(progress));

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
  });

  it('suppresses UI flicker when a small database finishes before the reveal delay', () => {
    vi.useFakeTimers();
    const listener = vi.fn();
    const unsubscribe = subscribeDbMigrationStartupProgress(listener);

    activeJob = beginDbMigrationStartupProgress({
      totalBytes: 1024 * 1024,
      totalMigrations: 1,
    });
    expect(getDbMigrationStartupProgress()).toBeNull();
    expect(listener).not.toHaveBeenCalled();

    activeJob.update({ phase: 'migrating', progress: 90, completedMigrations: 1 });
    vi.advanceTimersByTime(100);
    activeJob.finish();
    activeJob = null;

    vi.advanceTimersByTime(500);
    expect(listener).not.toHaveBeenCalled();
    expect(getDbMigrationStartupProgress()).toBeNull();
    unsubscribe();
  });

  it('reveals a small database migration once it exceeds the reveal delay', () => {
    vi.useFakeTimers();
    const listener = vi.fn();
    const unsubscribe = subscribeDbMigrationStartupProgress(listener);

    activeJob = beginDbMigrationStartupProgress({
      totalBytes: 1024 * 1024,
      totalMigrations: 2,
      revealDelayMs: 300,
    });
    activeJob.update({ phase: 'migrating', progress: 86, completedMigrations: 1 });
    expect(listener).not.toHaveBeenCalled();

    vi.advanceTimersByTime(300);
    expect(getDbMigrationStartupProgress()).toMatchObject({
      phase: 'migrating',
      progress: 86,
      completedMigrations: 1,
      totalMigrations: 2,
    });
    expect(listener).toHaveBeenCalledTimes(1);

    activeJob.finish();
    activeJob = null;
    expect(listener).toHaveBeenLastCalledWith(null);
    unsubscribe();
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
