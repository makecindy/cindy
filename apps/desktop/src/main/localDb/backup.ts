import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';

import { createBetterSqliteDatabase, restrictDbFilePermissions } from './betterSqliteFactory';
import { createLogger } from '../logger';

const log = createLogger('backup');

const ISO_BACKUP_PATTERN = /\.bak\.\d{4}-\d{2}-\d{2}T/;
const CLEAN_BACKUP_SUFFIX = '.bak.clean';
const NUKE_BACKUP_INFIX = '.bak.nuke-';

const BACKUP_PAGES_PER_STEP = 4_096;

export interface BackupDbProgress {
  totalPages: number;
  remainingPages: number;
}

export interface BackupDbOptions {
  onProgress?: (progress: BackupDbProgress) => void;
  onFailure?: (error: unknown) => void;
}

export async function backupDb(
  db: Database.Database,
  dbFilePath: string,
  options?: BackupDbOptions,
): Promise<string | 'NO_DB_TO_BACKUP' | null> {
  if (!fs.existsSync(dbFilePath)) return 'NO_DB_TO_BACKUP';
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${dbFilePath}.bak.${ts}`;
  try {
    try {
      const fd = fs.openSync(backupPath, 'w', 0o600);
      fs.closeSync(fd);
    } catch {
    }
    const finalProgress = await db.backup(backupPath, {
      progress: (progress) => {
        options?.onProgress?.(progress);
        return BACKUP_PAGES_PER_STEP;
      },
    });
    if (finalProgress) {
      options?.onProgress?.(finalProgress);
    }
    restrictDbFilePermissions(backupPath);
    return backupPath;
  } catch (err) {
    log.error('[localDb] backupDb failed', err);
    cleanupFailedBackupArtifacts(backupPath);
    options?.onFailure?.(err);
    return null;
  }
}

export function cleanupFailedBackupArtifacts(backupPath: string): void {
  for (const p of [backupPath, `${backupPath}-journal`, `${backupPath}-wal`, `${backupPath}-shm`]) {
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
    }
  }
}

export function listIsoBackups(dbFilePath: string): string[] {
  const dir = path.dirname(dbFilePath);
  const base = path.basename(dbFilePath);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .filter((f) => f.startsWith(`${base}.bak.`) && ISO_BACKUP_PATTERN.test(f))
    .map((f) => path.join(dir, f))
    .sort();
}

const MIN_TOTAL_BACKUP_BUDGET_BYTES = 3 * 1024 ** 3;

export function restrictLegacyBackupPermissions(dbFilePath: string): void {
  const cleanPath = getCleanBackupPath(dbFilePath);
  if (fs.existsSync(cleanPath)) {
    restrictDbFilePermissions(cleanPath);
  }
  for (const p of listIsoBackups(dbFilePath)) {
    restrictDbFilePermissions(p);
  }
  for (const p of listNukeBackups(dbFilePath)) {
    restrictDbFilePermissions(p);
  }
}

export function listNukeBackups(dbFilePath: string): string[] {
  const dir = path.dirname(dbFilePath);
  const base = path.basename(dbFilePath);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .filter((f) => f.startsWith(`${base}${NUKE_BACKUP_INFIX}`))
    .map((f) => path.join(dir, f));
}

export function isoBackupTotalBudgetBytes(dbSizeBytes: number): number {
  return Math.max(Math.floor(dbSizeBytes * 1.5), MIN_TOTAL_BACKUP_BUDGET_BYTES);
}

export function estimateDbSizeBytes(dbFilePath: string): number {
  let total = 0;
  for (const p of [dbFilePath, `${dbFilePath}-wal`]) {
    try {
      total += fs.statSync(p).size;
    } catch {
    }
  }
  return total;
}

export function getFreeDiskBytes(dirPath: string): number | null {
  try {
    if (typeof fs.statfsSync !== 'function') return null;
    const st = fs.statfsSync(dirPath);
    return st.bsize * st.bavail;
  } catch (err) {
    log.warn('[localDb] getFreeDiskBytes failed', dirPath, err);
    return null;
  }
}

export function pruneIsoBackupsToBudget(
  dbFilePath: string,
  opts: { maxCount: number; maxTotalBytes: number; keepNewest?: boolean },
): string[] {
  const keepNewest = opts.keepNewest !== false;
  const all = listIsoBackups(dbFilePath);
  const removed: string[] = [];
  let keptCount = 0;
  let keptBytes = 0;
  for (let i = all.length - 1; i >= 0; i--) {
    const p = all[i];
    let size = 0;
    try {
      size = fs.statSync(p).size;
    } catch {
    }
    const isNewest = i === all.length - 1;
    const withinBudget =
      keptCount < opts.maxCount && keptBytes + size <= opts.maxTotalBytes;
    if ((isNewest && keepNewest) || withinBudget) {
      keptCount += 1;
      keptBytes += size;
      continue;
    }
    try {
      fs.unlinkSync(p);
      removed.push(p);
    } catch (err) {
      log.warn('[localDb] pruneIsoBackupsToBudget failed for', p, err);
    }
  }
  if (removed.length > 0) {
    log.info(
      JSON.stringify({
        event: 'localDb.backup.pruned',
        removedCount: removed.length,
        removed: removed.map((p) => path.basename(p)),
        keptCount,
        keptBytes,
      }),
    );
  }
  return removed;
}

export function getCleanBackupPath(dbFilePath: string): string {
  return `${dbFilePath}${CLEAN_BACKUP_SUFFIX}`;
}

export interface RestoreResult {
  source: 'clean' | 'iso';
  mtime: Date;
}

export function tryRestoreWithFallback(dbFilePath: string): RestoreResult | null {
  const cleanPath = getCleanBackupPath(dbFilePath);
  if (fs.existsSync(cleanPath)) {
    if (tryRestoreFrom(cleanPath, dbFilePath)) {
      return { source: 'clean', mtime: fs.statSync(cleanPath).mtime };
    }
  }

  const isoBackups = listIsoBackups(dbFilePath);
  for (let i = isoBackups.length - 1; i >= 0; i--) {
    const candidate = isoBackups[i];
    if (tryRestoreFrom(candidate, dbFilePath)) {
      return { source: 'iso', mtime: fs.statSync(candidate).mtime };
    }
  }

  return null;
}

const RESTORE_SIDECARS = ['-wal', '-journal', '-shm'] as const;

export function recoverInterruptedRestore(dstDb: string, exclusive: boolean): void {
  const staging = `${dstDb}.restore-pending`;
  const stat = fs.lstatSync(staging, { throwIfNoEntry: false });
  if (!stat) return;
  if (!exclusive || !stat.isDirectory()) throw new Error('Database restore requires exclusive startup');

  const candidate = path.join(staging, 'candidate.db');
  const uncommitted = fs.existsSync(candidate);
  for (const suffix of RESTORE_SIDECARS) {
    const parked = path.join(staging, 'previous' + suffix);
    const original = fs.lstatSync(parked, { throwIfNoEntry: false });
    if (!original) continue;
    if (!original.isFile()) throw new Error('Invalid database restore artifact');
    if (uncommitted) {
      if (fs.existsSync(dstDb + suffix)) throw new Error('Database sidecar already exists');
      fs.renameSync(parked, dstDb + suffix);
    } else {
      fs.unlinkSync(parked);
    }
  }
  for (const suffix of [...RESTORE_SIDECARS, '']) fs.rmSync(candidate + suffix, { force: true });
  fs.rmdirSync(staging);
}

function tryRestoreFrom(srcBackup: string, dstDb: string): boolean {
  const staging = `${dstDb}.restore-pending`;
  try {
    fs.mkdirSync(staging, { mode: 0o700 });
  } catch (err) {
    log.warn('[localDb] cannot start restore', err);
    return false;
  }
  try {
    const candidate = path.join(staging, 'candidate.db');
    fs.copyFileSync(srcBackup, candidate);
    if (!isUsableSnapshot(candidate)) return false;

    for (const suffix of RESTORE_SIDECARS) {
      const sidecar = dstDb + suffix;
      const stat = fs.lstatSync(sidecar, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isFile()) return false;
      fs.renameSync(sidecar, path.join(staging, 'previous' + suffix));
    }
    fs.renameSync(candidate, dstDb);
    return true;
  } catch (err) {
    log.warn('[localDb] tryRestoreFrom failed', srcBackup, err);
    return false;
  } finally {
    try {
      recoverInterruptedRestore(dstDb, true);
    } catch (err) {
      log.error('[localDb] restore cleanup needs exclusive recovery on restart', err);
    }
  }
}

function isUsableSnapshot(candidate: string): boolean {
  if (fs.statSync(candidate).size === 0) return false;
  const probe = createBetterSqliteDatabase(candidate, { readonly: true });
  try {
    return probe.pragma('quick_check', { simple: true }) === 'ok';
  } finally {
    probe.close();
  }
}
