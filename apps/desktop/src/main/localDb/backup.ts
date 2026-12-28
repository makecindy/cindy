import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type Database from 'better-sqlite3';

import { createBetterSqliteDatabase, restrictDbFilePermissions } from './betterSqliteFactory';
import { betaBackupPinEnabled, findPinnedBetaBackup, parseBackupTimestamp } from './betaBackupPin';
import { listMigrations } from './migrationRunner';
import { createLogger } from '../logger';
import { renameSyncWithRetry } from '../utils/atomicWriteFile';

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

function backupTime(backupPath: string): number | null {
  return parseBackupTimestamp(backupPath.slice(backupPath.lastIndexOf('.bak.') + '.bak.'.length));
}

function backupDestination(dbFilePath: string): string {
  const format = (time: number) => `${dbFilePath}.bak.${new Date(time).toISOString().replace(/[:.]/g, '-')}`;
  const now = Date.now();
  const candidate = format(now);
  if (!fs.existsSync(candidate)) return candidate;
  const { backups, pinned } = readIsoBackupInventory(dbFilePath);
  if (!pinned && !betaBackupPinEnabled()) return candidate;
  let latest = now;
  for (const backup of backups) latest = Math.max(latest, backupTime(backup) ?? now);
  let destination = format(++latest);
  while (fs.existsSync(destination)) destination = format(++latest);
  return destination;
}

export async function backupDb(
  db: Database.Database,
  dbFilePath: string,
  options?: BackupDbOptions,
): Promise<string | 'NO_DB_TO_BACKUP' | null> {
  if (!fs.existsSync(dbFilePath)) return 'NO_DB_TO_BACKUP';
  const backupPath = backupDestination(dbFilePath);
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
  return readIsoBackupInventory(dbFilePath).backups;
}

function readIsoBackupInventory(dbFilePath: string): { backups: string[]; pinned: string | null } {
  const dir = path.dirname(dbFilePath);
  const base = path.basename(dbFilePath);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return { backups: [], pinned: null };
  }
  const backups = entries
    .filter((f) => f.startsWith(`${base}.bak.`) && ISO_BACKUP_PATTERN.test(f))
    .map((f) => path.join(dir, f))
    .sort();
  return { backups, pinned: findPinnedBetaBackup(dbFilePath, entries) };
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
      total += Number(fs.statSync(p, { bigint: true }).size);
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
  const { backups: all, pinned } = readIsoBackupInventory(dbFilePath);
  const newest = pinned ? all.findLast(p => backupTime(p) !== null) : all.at(-1);
  if (pinned) {
    all.splice(all.indexOf(pinned), 1);
    all.push(pinned);
  }
  const removed: string[] = [];
  let keptCount = 0;
  let keptBytes = 0;
  for (let i = all.length - 1; i >= 0; i--) {
    const p = all[i];
    let size = 0;
    try {
      size = Number(fs.statSync(p, { bigint: true }).size);
    } catch {
    }
    const isNewest = p === newest;
    const withinBudget =
      keptCount < opts.maxCount && keptBytes + size <= opts.maxTotalBytes;
    if (p === pinned || (isNewest && keepNewest) || withinBudget) {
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

export function tryRestoreWithFallback(dbFilePath: string, drizzleDir?: string): RestoreResult | null {
  let maxSchema: number | undefined;
  if (drizzleDir !== undefined) {
    try {
      maxSchema = listMigrations(drizzleDir).at(-1)?.seq;
      if (maxSchema === undefined) return null;
    } catch {
      return null;
    }
  }
  const cleanPath = getCleanBackupPath(dbFilePath);
  if (fs.existsSync(cleanPath)) {
    if (tryRestoreFrom(cleanPath, dbFilePath, maxSchema)) {
      return { source: 'clean', mtime: fs.statSync(cleanPath, { bigint: true }).mtime };
    }
  }

  const isoBackups = listIsoBackups(dbFilePath);
  for (let i = isoBackups.length - 1; i >= 0; i--) {
    const candidate = isoBackups[i];
    if (tryRestoreFrom(candidate, dbFilePath, maxSchema)) {
      return { source: 'iso', mtime: fs.statSync(candidate, { bigint: true }).mtime };
    }
  }

  return null;
}

function compatibleSnapshot(file: string, maxSchema: number): boolean {
  const before = fs.lstatSync(file, { bigint: true });
  const cold = () => !['-wal', '-shm', '-journal'].some(suffix =>
    fs.lstatSync(file + suffix, { bigint: true, throwIfNoEntry: false }));
  if (!before.isFile() || before.nlink !== 1n || !before.ino || !before.size || !cold()) return false;
  const probe = new DatabaseSync(pathToFileURL(file).href + '?mode=ro&immutable=1', {
    readOnly: true, allowExtension: false,
  });
  try {
    probe.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
    const core = probe.prepare(`SELECT count(*) AS n FROM sqlite_schema
      WHERE type='table' AND rootpage>0 AND name IN ('migration_meta','sessions','messages')`).get();
    if (core?.n !== 3) return false;
    const raw = probe.prepare("SELECT value FROM migration_meta WHERE key='schema_version'").get()?.value;
    if (typeof raw !== 'string' || !/^(0|[1-9]\d*)$/.test(raw) || Number(raw) > maxSchema) return false;
    const history = probe.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='migration_history'").get();
    if (!history && Number(raw) >= 26) return false;
    if (history && probe.prepare('SELECT 1 FROM migration_history WHERE seq > ? LIMIT 1').get(Number(raw))) return false;
    if (probe.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') return false;
  } finally {
    probe.close();
  }
  const after = fs.lstatSync(file, { bigint: true });
  return after.isFile() && after.nlink === 1n && before.dev === after.dev && before.ino === after.ino &&
    before.size === after.size && before.mtimeNs === after.mtimeNs && cold();
}

function removeRestoreSidecars(dstDb: string): void {
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const sidecar = `${dstDb}${suffix}`;
    try {
      fs.rmSync(sidecar, { force: true, maxRetries: 3, retryDelay: 20 });
    } catch (err) {
      log.warn('[localDb] tryRestoreFrom sidecar cleanup failed', sidecar, err);
      throw err;
    }
  }
}

function tryRestoreFrom(srcBackup: string, dstDb: string, maxSchema?: number): boolean {
  const staged = `${dstDb}.restore-${process.pid}-${crypto.randomUUID()}.tmp`;
  try {
    if (maxSchema !== undefined && !compatibleSnapshot(srcBackup, maxSchema)) return false;
    fs.copyFileSync(srcBackup, staged);
  } catch (err) {
    log.warn('[localDb] tryRestoreFrom copy failed', srcBackup, err);
    cleanupFailedBackupArtifacts(staged);
    return false;
  }
  let probe: Database.Database | null = null;
  let probeOk = false;
  try {
    probe = createBetterSqliteDatabase(staged, { readonly: true });
    const row = probe.prepare('PRAGMA quick_check').get() as
      | { quick_check?: string }
      | undefined;
    const value = row ? Object.values(row)[0] : undefined;
    probeOk = value === 'ok';
  } catch (err) {
    log.warn('[localDb] tryRestoreFrom probe failed', srcBackup, err);
    probeOk = false;
  } finally {
    try {
      probe?.close();
    } catch {
    }
  }
  if (!probeOk) {
    cleanupFailedBackupArtifacts(staged);
    return false;
  }
  try {
    removeRestoreSidecars(dstDb);
    renameSyncWithRetry(staged, dstDb, true);
    restrictDbFilePermissions(dstDb);
    return true;
  } catch (err) {
    log.warn('[localDb] tryRestoreFrom replace failed', srcBackup, err);
    return false;
  } finally {
    cleanupFailedBackupArtifacts(staged);
  }
}
