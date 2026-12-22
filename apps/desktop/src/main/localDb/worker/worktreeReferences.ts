import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';

import type { DatabaseConstructor } from './runtime.js';
import { isSqliteCorruption } from '../client/sqliteCorruption.js';

export interface LocalWorktreeReference {
  id: string;
  status: string | null;
  source: string | null;
  workingDir: string | null;
  worktreePath: string | null;
  currentDatabase: boolean;
}

function referenceQuery(db: Database.Database): string {
  const info = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
  const columns = new Set(info.map((column) => column.name));
  const hasWorktree = columns.has('worktree_path');
  const hasSource = columns.has('source');
  const hasRemote = columns.has('remote_host_id');
  if (!['id', 'status', 'working_dir'].every((name) => columns.has(name))
    || (hasSource && !hasWorktree) || (hasRemote && !hasSource)) {
    throw new Error('unsupported task reference schema');
  }
  const status = hasRemote ? 'status' : 'NULL';
  return `SELECT id, ${status} AS status, ${hasSource ? 'source' : 'NULL'} AS source, `
    + `working_dir AS workingDir, ${hasWorktree ? 'worktree_path' : 'NULL'} AS worktreePath `
    + `FROM sessions${hasRemote ? ' WHERE remote_host_id IS NULL' : ''}`;
}

export function isHostLeaseDatabaseName(name: string): boolean {
  return name === 'cindy-host-service.lock.db'
    || (name.startsWith('cindy-host-runtime-') && name.endsWith('.lock.db'));
}

export function isVerifiedHostLeaseSchema(db: { prepare(sql: string): { get(): unknown } }): boolean {
  return !db.prepare("SELECT 1 FROM sqlite_schema WHERE NOT (type = 'table' AND name = 'ownership_lock') LIMIT 1").get();
}

export function scanWorktreeReferenceFiles(
  filesystem: typeof fs,
  paths: typeof path,
  currentPath: string,
  read: (file: string, isCurrent: boolean) => void,
): void {
  const root = paths.dirname(currentPath);
  const currentName = paths.basename(currentPath);
  const list = () => filesystem.readdirSync(root).filter((name) => /^(?:cindy|xdt)-.+\.db$/.test(name));
  const names = list();
  if (!names.includes(currentName)) throw new Error('unknown task database layout');
  const sources = new Map<string, fs.BigIntStats>();
  const isEmptyHostLeaseFile = (name: string, stat: fs.BigIntStats) =>
    name !== currentName && stat.size === 0n && isHostLeaseDatabaseName(name);
  const checkEmpty = (file: string, stat: fs.BigIntStats) => {
    filesystem.accessSync(file, filesystem.constants.R_OK);
    if (file === currentPath || !stat.ino || stat.nlink !== 1n
      || ['-wal', '-shm', '-journal'].some((suffix) => filesystem.lstatSync(file + suffix, { throwIfNoEntry: false }))) {
      throw new Error('cannot verify empty task database');
    }
  };
  for (const name of names) {
    const file = paths.join(root, name);
    const stat = filesystem.lstatSync(file, { bigint: true });
    if (!stat.isFile()) throw new Error('task database is not a regular file');
    if (isEmptyHostLeaseFile(name, stat)) continue;
    sources.set(file, stat);
    if (stat.size === 0n) checkEmpty(file, stat);
  }
  for (const [file, stat] of sources) {
    if (stat.size !== 0n) read(file, file === currentPath);
  }
  const after = list();
  const isExpectedScanEntry = (name: string) => {
    if (sources.has(paths.join(root, name))) return true;
    if (!isHostLeaseDatabaseName(name) || name === currentName) return false;
    const stat = filesystem.lstatSync(paths.join(root, name), { bigint: true, throwIfNoEntry: false });
    return !stat || stat.size === 0n;
  };
  if (after.some((name) => !isExpectedScanEntry(name))
    || [...sources.keys()].some((file) => !after.includes(paths.basename(file)))) {
    throw new Error('task database catalog changed during scan');
  }
  for (const [file, before] of sources) {
    const stat = filesystem.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino
      || stat.birthtimeNs !== before.birthtimeNs || (stat.size === 0n && before.size !== 0n)) {
      throw new Error('task database replaced during scan');
    }
    if (before.size === 0n) {
      checkEmpty(file, stat);
      if (stat.size !== 0n || stat.ctimeNs !== before.ctimeNs || stat.mtimeNs !== before.mtimeNs) {
        throw new Error('empty task database changed during scan');
      }
    }
  }
}

export function readLocalWorktreeReferences(
  current: Database.Database,
  DatabaseCtor: DatabaseConstructor,
  nativeBinding?: string,
): LocalWorktreeReference[] {
  const location = current.prepare('PRAGMA database_list').all() as Array<{ name: string; file: string }>;
  const databasePath = location.find((entry) => entry.name === 'main')?.file;
  if (!databasePath || !path.isAbsolute(databasePath)) throw new Error('task database path unavailable');
  const currentPath = path.resolve(databasePath);
  const root = path.dirname(currentPath);
  if (fs.existsSync(path.join(root, 'profiles')) && fs.readdirSync(path.join(root, 'profiles')).length) {
    throw new Error('profile database catalog requires a compatible reader');
  }
  const rows: LocalWorktreeReference[] = [];
  scanWorktreeReferenceFiles(fs, path, currentPath, (file, isCurrent) => {
    let db: Database.Database | undefined;
    try {
      db = isCurrent ? current : new DatabaseCtor(file, {
        readonly: true, fileMustExist: true, ...(nativeBinding ? { nativeBinding } : {}),
      });
      const source = db;
      if (!isCurrent && isHostLeaseDatabaseName(path.basename(file)) && isVerifiedHostLeaseSchema(source)) return;
      const references = source.transaction(() => source.prepare(referenceQuery(source)).all())() as Omit<LocalWorktreeReference, 'currentDatabase'>[];
      rows.push(...references.map((row) => ({ ...row, currentDatabase: isCurrent })));
    } catch (error) {
      if (!isCurrent && isSqliteCorruption(error)) {
        throw Object.assign(new Error('Task reference source is corrupt'), { code: 'DB_REFERENCE_SOURCE_CORRUPT', cause: error });
      }
      throw error;
    } finally {
      if (!isCurrent) db?.close();
    }
  });
  return rows;
}
