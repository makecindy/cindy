import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

import {
  cleanupFailedBackupArtifacts,
  recoverInterruptedRestore,
  estimateDbSizeBytes,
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

  it.each(['invalid', 'empty', 'rename'])('恢复失败时保留原库和配套日志 (%s)', (failure) => {
    const backup = `${dbFilePath}.bak.clean`;
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      fs.writeFileSync(dbFilePath + suffix, 'original' + suffix);
    }
    if (failure === 'rename') {
      const snapshot = new Database(backup);
      snapshot.exec('CREATE TABLE t(id INTEGER PRIMARY KEY)');
      snapshot.close();
    } else {
      fs.writeFileSync(backup, failure === 'invalid' ? 'invalid snapshot' : '');
    }
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (target === dbFilePath) throw new Error('destination locked');
      rename(source, target);
    });
    try {
      expect(tryRestoreWithFallback(dbFilePath)).toBeNull();
      if (failure === 'rename') expect(spy).toHaveBeenCalledWith(expect.any(String), dbFilePath);
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        expect(fs.readFileSync(dbFilePath + suffix, 'utf8')).toBe('original' + suffix);
      }
      expect(fs.readdirSync(tmpDir).some((file) => file.includes('.restore-pending'))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([false, true])('重启时按主库是否已替换处理暂存日志 (committed=%s)', (committed) => {
    const staging = `${dbFilePath}.restore-pending`;
    fs.mkdirSync(staging);
    const db = new Database(dbFilePath);
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY)');
    db.pragma('wal_checkpoint(TRUNCATE)');
    const candidate = path.join(staging, 'candidate.db');
    fs.copyFileSync(dbFilePath, candidate);
    db.exec('INSERT INTO t VALUES (1)');
    fs.copyFileSync(dbFilePath + '-wal', path.join(staging, 'previous-wal'));
    db.close();
    fs.copyFileSync(candidate, dbFilePath);
    if (committed) fs.renameSync(candidate, dbFilePath);
    expect(() => recoverInterruptedRestore(dbFilePath, false)).toThrow('exclusive');
    expect(fs.existsSync(path.join(staging, 'previous-wal'))).toBe(true);
    recoverInterruptedRestore(dbFilePath, true);
    recoverInterruptedRestore(dbFilePath, true);
    expect(fs.existsSync(staging)).toBe(false);
    const restored = new Database(dbFilePath);
    try {
      expect(restored.prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: committed ? 0 : 1 });
    } finally {
      restored.close();
    }
  });

  it('恢复前清掉旧库遗留的 -wal/-shm，残留 WAL 帧不会叠加到备份上', () => {
    const old = new Database(dbFilePath);
    old.pragma('journal_mode = WAL');
    old.exec('CREATE TABLE t(id INTEGER PRIMARY KEY)');
    old.pragma('wal_checkpoint(TRUNCATE)');
    fs.copyFileSync(dbFilePath, `${dbFilePath}.bak.clean`);
    old.exec('INSERT INTO t VALUES (1)');
    const staleWal = fs.readFileSync(`${dbFilePath}-wal`);
    old.close();
    fs.writeFileSync(`${dbFilePath}-wal`, staleWal);

    expect(tryRestoreWithFallback(dbFilePath)).toMatchObject({ source: 'clean' });

    const restored = new Database(dbFilePath);
    try {
      expect(restored.prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: 0 });
    } finally {
      restored.close();
    }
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
