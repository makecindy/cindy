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
  hasActiveAutomation?: boolean;
  currentDatabase: boolean;
}

export function isSessionWorktreeRecyclable(
  row: Pick<LocalWorktreeReference, 'status' | 'source' | 'hasActiveAutomation'>,
): boolean {
  if (row.source === 'bot') return false;
  if (row.status === 'deleted') return true;
  return row.status === 'archived' && row.hasActiveAutomation !== true;
}

export function isSessionWorktreeInactiveForRestore(
  row: Pick<LocalWorktreeReference, 'status' | 'source'>,
): boolean {
  return row.source !== 'bot' && (row.status === 'deleted' || row.status === 'archived');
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
  const scheduleInfo = db.prepare('PRAGMA table_info(schedules)').all() as Array<{ name: string }>;
  const scheduleColumns = new Set(scheduleInfo.map((column) => column.name));
  const hasActiveAutomation = scheduleColumns.has('target_session_id') && scheduleColumns.has('status')
    ? `EXISTS (SELECT 1 FROM schedules WHERE schedules.target_session_id = sessions.id AND schedules.status = 'active')`
    : '0';
  const status = hasRemote ? 'status' : 'NULL';
  return `SELECT id, ${status} AS status, ${hasSource ? 'source' : 'NULL'} AS source, `
    + `working_dir AS workingDir, ${hasWorktree ? 'worktree_path' : 'NULL'} AS worktreePath, `
    + `${hasActiveAutomation} AS hasActiveAutomation `
    + `FROM sessions${hasRemote ? ' WHERE remote_host_id IS NULL' : ''}`;
}

export function scanWorktreeReferenceFiles(
  filesystem: typeof fs,
  paths: typeof path,
  currentPath: string,
  read: (file: string, isCurrent: boolean) => void,
): void {
  const root = paths.dirname(currentPath);
  const list = () => filesystem.readdirSync(root).filter((name) => /^(?:cindy|xdt)-.+\.db$/.test(name));
  const names = list();
  if (!names.includes(paths.basename(currentPath))) throw new Error('unknown task database layout');
  const sources = new Map<string, fs.BigIntStats>();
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
    sources.set(file, stat);
    if (stat.size === 0n) checkEmpty(file, stat);
  }
  for (const [file, stat] of sources) {
    if (stat.size !== 0n) read(file, file === currentPath);
  }
  const after = list();
  if (after.length !== names.length || after.some((name) => !sources.has(paths.join(root, name)))) {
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
      const references = source.transaction(() => source.prepare(referenceQuery(source)).all())() as Array<{
        id: string;
        status: string | null;
        source: string | null;
        workingDir: string | null;
        worktreePath: string | null;
        hasActiveAutomation?: number | boolean | null;
      }>;
      rows.push(...references.map((row) => ({
        id: row.id,
        status: row.status,
        source: row.source,
        workingDir: row.workingDir,
        worktreePath: row.worktreePath,
        ...(Number(row.hasActiveAutomation) > 0 ? { hasActiveAutomation: true } : {}),
        currentDatabase: isCurrent,
      })));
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
