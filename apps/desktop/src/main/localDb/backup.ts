import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';

import { createBetterSqliteDatabase, restrictDbFilePermissions } from './betterSqliteFactory';
import { createLogger } from '../logger';

const log = createLogger('backup');

const ISO_BACKUP_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3})?Z?$/;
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

function isNonEmptyBackupFile(filePath: string): boolean {
  try {
    const stat = fs.lstatSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

export function listIsoBackups(dbFilePath: string): string[] {
  const dir = path.dirname(dbFilePath);
  const prefix = `${path.basename(dbFilePath)}.bak.`;
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .filter((f) => f.startsWith(prefix) && ISO_BACKUP_TIMESTAMP.test(f.slice(prefix.length)))
    .map((f) => path.join(dir, f))
    .filter(isNonEmptyBackupFile)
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
  if (isNonEmptyBackupFile(cleanPath)) {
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

function tryRestoreFrom(srcBackup: string, dstDb: string): boolean {
  try {
    fs.copyFileSync(srcBackup, dstDb);
  } catch (err) {
    log.warn('[localDb] tryRestoreFrom copy failed', srcBackup, err);
    return false;
  }
  let probe: Database.Database | null = null;
  try {
    probe = createBetterSqliteDatabase(dstDb, { readonly: true });
    const row = probe.prepare('PRAGMA quick_check').get() as
      | { quick_check?: string }
      | undefined;
    const value = row ? Object.values(row)[0] : undefined;
    return value === 'ok';
  } catch (err) {
    log.warn('[localDb] tryRestoreFrom probe failed', srcBackup, err);
    return false;
  } finally {
    try {
      probe?.close();
    } catch {
    }
  }
}
