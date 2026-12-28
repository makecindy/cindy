import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  cleanupFailedBackupArtifacts,
  estimateDbSizeBytes,
  getCleanBackupPath,
  getFreeDiskBytes,
  isoBackupTotalBudgetBytes,
  listIsoBackups,
  pruneIsoBackupsToBudget,
  tryRestoreWithFallback,
} from '../backup';

const GB = 1024 ** 3;

let tmpDir: string;
let dbFilePath: string;

function makeBackup(iso: string, sizeBytes: number): string {
  const p = `${dbFilePath}.bak.${iso}`;
  fs.writeFileSync(p, Buffer.alloc(sizeBytes));
  return p;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-backup-test-'));
  dbFilePath = path.join(tmpDir, 'xdt-maker-test.db');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('pruneIsoBackupsToBudget', () => {
  it('小库场景：3 份小备份都在预算内 → 全保留', () => {
    makeBackup('2026-07-01T00-00-00-000Z', 100);
    makeBackup('2026-07-02T00-00-00-000Z', 100);
    makeBackup('2026-07-03T00-00-00-000Z', 100);
    const removed = pruneIsoBackupsToBudget(dbFilePath, {
      maxCount: 3,
      maxTotalBytes: 3 * GB,
    });
    expect(removed).toEqual([]);
    expect(listIsoBackups(dbFilePath)).toHaveLength(3);
  });

  it('份数超上限 → 删最旧的', () => {
    const oldest = makeBackup('2026-07-01T00-00-00-000Z', 100);
    makeBackup('2026-07-02T00-00-00-000Z', 100);
    makeBackup('2026-07-03T00-00-00-000Z', 100);
    makeBackup('2026-07-04T00-00-00-000Z', 100);
    const removed = pruneIsoBackupsToBudget(dbFilePath, {
      maxCount: 3,
      maxTotalBytes: 3 * GB,
    });
    expect(removed).toEqual([oldest]);
    expect(listIsoBackups(dbFilePath)).toHaveLength(3);
  });

  it('大库场景（事故回归）：总体积超预算 → 只留最新一份', () => {
    const b1 = makeBackup('2026-06-29T00-00-00-000Z', 4);
    const b2 = makeBackup('2026-07-01T00-00-00-000Z', 4);
    const b3 = makeBackup('2026-07-06T00-00-00-000Z', 4);
    const removed = pruneIsoBackupsToBudget(dbFilePath, {
      maxCount: 3,
      maxTotalBytes: isoBackupTotalBudgetBytes(4 * GB) / GB,
    });
    expect(removed.sort()).toEqual([b1, b2].sort());
    expect(listIsoBackups(dbFilePath)).toEqual([b3]);
  });

  it('keepNewest 默认 true：最新一份即使单份超预算也保留', () => {
    const only = makeBackup('2026-07-06T00-00-00-000Z', 13);
    const removed = pruneIsoBackupsToBudget(dbFilePath, {
      maxCount: 3,
      maxTotalBytes: 1,
    });
    expect(removed).toEqual([]);
    expect(listIsoBackups(dbFilePath)).toEqual([only]);
  });

  it('keepNewest=false（备份前腾预算）：预算为 0 时可清空全部旧备份', () => {
    makeBackup('2026-07-01T00-00-00-000Z', 13);
    makeBackup('2026-07-06T00-00-00-000Z', 13);
    const removed = pruneIsoBackupsToBudget(dbFilePath, {
      maxCount: 0,
      maxTotalBytes: 0,
      keepNewest: false,
    });
    expect(removed).toHaveLength(2);
    expect(listIsoBackups(dbFilePath)).toEqual([]);
  });

  it('不触碰 .bak.clean（ADR-FE9 配额隔离）', () => {
    const clean = `${dbFilePath}.bak.clean`;
    fs.writeFileSync(clean, 'clean');
    makeBackup('2026-07-01T00-00-00-000Z', 100);
    pruneIsoBackupsToBudget(dbFilePath, {
      maxCount: 0,
      maxTotalBytes: 0,
      keepNewest: false,
    });
    expect(fs.existsSync(clean)).toBe(true);
  });

  it('不识别或清理数据库瘦身备份', () => {
    const slimming = `${dbFilePath}.slimming-backup`;
    fs.writeFileSync(slimming, 'slimming');
    makeBackup('2026-07-01T00-00-00-000Z', 100);

    expect(listIsoBackups(dbFilePath)).toHaveLength(1);
    pruneIsoBackupsToBudget(dbFilePath, {
      maxCount: 0,
      maxTotalBytes: 0,
      keepNewest: false,
    });

    expect(fs.readFileSync(slimming, 'utf8')).toBe('slimming');
  });
});

describe('isoBackupTotalBudgetBytes', () => {
  it('小库走 3GB 保底', () => {
    expect(isoBackupTotalBudgetBytes(100 * 1024 * 1024)).toBe(3 * GB);
  });
  it('大库按 1.5 倍 db 大小', () => {
    expect(isoBackupTotalBudgetBytes(13 * GB)).toBe(Math.floor(13 * GB * 1.5));
  });
});

describe('tryRestoreWithFallback', () => {
  it('自动损坏恢复不会读取数据库瘦身备份', () => {
    fs.writeFileSync(`${dbFilePath}.slimming-backup`, 'not an automatic recovery source');

    expect(tryRestoreWithFallback(dbFilePath)).toBeNull();
    expect(fs.existsSync(dbFilePath)).toBe(false);
  });

  it('恢复损坏的 WAL 数据库时清理残留 sidecar 并防止脏 WAL 重放抹除备份数据', async () => {
    const db = new Database(dbFilePath);
    db.pragma('journal_mode = WAL');
    db.exec(`
      CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE migration_history (seq INTEGER PRIMARY KEY, file_name TEXT NOT NULL, content_hash TEXT NOT NULL, applied_at INTEGER NOT NULL);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL);
      CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, content TEXT NOT NULL);
      INSERT INTO migration_meta VALUES ('schema_version', '0');
      INSERT INTO sessions VALUES ('s1', 'kept-session');
      INSERT INTO messages VALUES ('m1', 's1', 'kept-message');
    `);
    const cleanPath = getCleanBackupPath(dbFilePath);
    await db.backup(cleanPath);
    db.pragma('wal_autocheckpoint = 0');
    db.exec("DELETE FROM messages; INSERT INTO messages VALUES ('m-dirty', 's1', 'stale-wal');");
    const staleWal = fs.readFileSync(`${dbFilePath}-wal`);
    const staleShm = fs.readFileSync(`${dbFilePath}-shm`);
    db.close();

    fs.writeFileSync(dbFilePath, Buffer.alloc(4096, 0xff));
    fs.writeFileSync(`${dbFilePath}-wal`, staleWal);
    fs.writeFileSync(`${dbFilePath}-shm`, staleShm);

    const drizzleDir = path.join(tmpDir, 'drizzle');
    fs.mkdirSync(drizzleDir);
    fs.writeFileSync(path.join(drizzleDir, '0000_init.sql'), 'SELECT 1;\n');

    const restored = tryRestoreWithFallback(dbFilePath, drizzleDir);
    expect(restored?.source).toBe('clean');
    expect(fs.existsSync(`${dbFilePath}-wal`)).toBe(false);
    expect(fs.existsSync(`${dbFilePath}-shm`)).toBe(false);

    const verified = new Database(dbFilePath, { readonly: true });
    try {
      expect((verified.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok');
      expect(verified.prepare('SELECT id FROM messages ORDER BY id').all()).toEqual([{ id: 'm1' }]);
    } finally {
      verified.close();
    }
  });

  it('损坏的候选备份不会覆盖目标数据库', () => {
    fs.writeFileSync(dbFilePath, 'original-corrupt-bytes');
    fs.writeFileSync(getCleanBackupPath(dbFilePath), Buffer.alloc(2048, 0xee));

    expect(tryRestoreWithFallback(dbFilePath)).toBeNull();
    expect(fs.readFileSync(dbFilePath, 'utf8')).toBe('original-corrupt-bytes');
  });
});

describe('cleanupFailedBackupArtifacts', () => {
  it('本体 + -journal/-wal/-shm 残留一并删除', () => {
    const backupPath = `${dbFilePath}.bak.2026-07-06T00-00-00-000Z`;
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      fs.writeFileSync(`${backupPath}${suffix}`, 'x');
    }
    cleanupFailedBackupArtifacts(backupPath);
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      expect(fs.existsSync(`${backupPath}${suffix}`)).toBe(false);
    }
  });

  it('文件不存在时静默通过', () => {
    expect(() => cleanupFailedBackupArtifacts(`${dbFilePath}.bak.none`)).not.toThrow();
  });
});

describe('estimateDbSizeBytes', () => {
  it('db 主文件 + WAL 求和；缺失文件计 0', () => {
    fs.writeFileSync(dbFilePath, Buffer.alloc(1000));
    expect(estimateDbSizeBytes(dbFilePath)).toBe(1000);
    fs.writeFileSync(`${dbFilePath}-wal`, Buffer.alloc(500));
    expect(estimateDbSizeBytes(dbFilePath)).toBe(1500);
    expect(estimateDbSizeBytes(path.join(tmpDir, 'missing.db'))).toBe(0);
  });
});

describe('getFreeDiskBytes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('正常返回 bsize * bavail', () => {
    vi.spyOn(fs, 'statfsSync').mockReturnValue({
      bsize: 4096,
      bavail: 1000,
    } as any);
    expect(getFreeDiskBytes(tmpDir)).toBe(4096 * 1000);
  });

  it('statfsSync 不可用时返回 null', () => {
    const original = fs.statfsSync;
    Object.defineProperty(fs, 'statfsSync', { value: 'not-a-function', configurable: true });
    try {
      expect(getFreeDiskBytes(tmpDir)).toBeNull();
    } finally {
      Object.defineProperty(fs, 'statfsSync', { value: original, configurable: true });
    }
  });

  it('statfsSync 抛出异常时返回 null', () => {
    vi.spyOn(fs, 'statfsSync').mockImplementation(() => {
      throw new Error('ENOENT');
    });
    expect(getFreeDiskBytes(tmpDir)).toBeNull();
  });
});
