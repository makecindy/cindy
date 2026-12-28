import fs, { type BigIntStats } from 'node:fs';
import type Database from 'better-sqlite3';
import type { createLogger } from '../logger';
import { createBetterSqliteDatabase } from './betterSqliteFactory';
import { ensureCjkFtsTempTriggersInstalled } from './registerCjkSeg';
import { workspaceEntryIdentity } from '../workspace-migration/tree.js';

const retryDelaysMs = [250, 750];

const retryableFilesystemCodes = new Set(['EAGAIN', 'EBUSY', 'EINTR', 'EIO', 'ESTALE', 'ETIMEDOUT']);

const retryableCodes = new Set([
  'SQLITE_IOERR_READ',
  'SQLITE_IOERR_TRUNCATE',
  'SQLITE_IOERR_RDLOCK',
  'SQLITE_IOERR_LOCK',
  'SQLITE_IOERR_SHMOPEN',
  'SQLITE_IOERR_SHMMAP',
]);

const otherOpenCodes = new Set([
  'SQLITE_ERROR', 'SQLITE_PERM', 'SQLITE_AUTH', 'SQLITE_NOMEM', 'SQLITE_FULL', 'SQLITE_NOTADB',
  'SQLITE_BUSY', 'SQLITE_BUSY_RECOVERY', 'SQLITE_BUSY_SNAPSHOT', 'SQLITE_BUSY_TIMEOUT',
  'SQLITE_LOCKED', 'SQLITE_LOCKED_SHAREDCACHE', 'SQLITE_LOCKED_VTAB',
  'SQLITE_CORRUPT', 'SQLITE_CORRUPT_VTAB', 'SQLITE_CORRUPT_SEQUENCE', 'SQLITE_CORRUPT_INDEX',
  'SQLITE_CANTOPEN', 'SQLITE_CANTOPEN_NOTEMPDIR', 'SQLITE_CANTOPEN_ISDIR', 'SQLITE_CANTOPEN_FULLPATH',
  'SQLITE_CANTOPEN_CONVPATH', 'SQLITE_CANTOPEN_DIRTYWAL', 'SQLITE_CANTOPEN_SYMLINK',
  'SQLITE_READONLY', 'SQLITE_READONLY_RECOVERY', 'SQLITE_READONLY_CANTLOCK', 'SQLITE_READONLY_ROLLBACK',
  'SQLITE_READONLY_DBMOVED', 'SQLITE_READONLY_CANTINIT', 'SQLITE_READONLY_DIRECTORY',
  'SQLITE_IOERR', 'SQLITE_IOERR_SHORT_READ', 'SQLITE_IOERR_WRITE', 'SQLITE_IOERR_FSYNC',
  'SQLITE_IOERR_DIR_FSYNC', 'SQLITE_IOERR_FSTAT', 'SQLITE_IOERR_UNLOCK', 'SQLITE_IOERR_DELETE',
  'SQLITE_IOERR_BLOCKED', 'SQLITE_IOERR_NOMEM', 'SQLITE_IOERR_ACCESS', 'SQLITE_IOERR_CHECKRESERVEDLOCK',
  'SQLITE_IOERR_CLOSE', 'SQLITE_IOERR_DIR_CLOSE', 'SQLITE_IOERR_SHMSIZE', 'SQLITE_IOERR_SHMLOCK',
  'SQLITE_IOERR_SEEK', 'SQLITE_IOERR_DELETE_NOENT', 'SQLITE_IOERR_MMAP', 'SQLITE_IOERR_GETTEMPPATH',
  'SQLITE_IOERR_CONVPATH', 'SQLITE_IOERR_VNODE', 'SQLITE_IOERR_AUTH', 'SQLITE_IOERR_BEGIN_ATOMIC',
  'SQLITE_IOERR_COMMIT_ATOMIC', 'SQLITE_IOERR_ROLLBACK_ATOMIC', 'SQLITE_IOERR_DATA',
  'SQLITE_IOERR_CORRUPTFS', 'SQLITE_IOERR_IN_PAGE',
]);

function errorCode(error: unknown): string | undefined {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return typeof code === 'string' ? code : undefined;
}

function startupFilesystemFailure(error: unknown, attempt: number) {
  const fsCode = errorCode(error) ?? 'UNKNOWN';
  const retryDelayMs = retryableFilesystemCodes.has(fsCode) ? retryDelaysMs[attempt - 1] : undefined;
  return { fsCode, retryDelayMs };
}

export function startupOpenFailure(error: unknown, attempt: number) {
  const code = errorCode(error);
  if (code !== undefined && retryableCodes.has(code)) {
    return { sqliteCode: code, retryDelayMs: retryDelaysMs[attempt - 1] };
  }
  return {
    sqliteCode: code !== undefined && otherOpenCodes.has(code) ? code : 'UNKNOWN',
    retryDelayMs: undefined,
  };
}

function applyPragmas(db: Database.Database): void {
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = NORMAL');
  db.pragma('temp_store = FILE');
  db.pragma('journal_size_limit = 67108864');
  db.pragma('wal_autocheckpoint = 4000');
  db.pragma('mmap_size = 268435456');
  db.pragma('cache_size = -65536');
  db.pragma('busy_timeout = 5000');
  db.pragma('analysis_limit = 1000');
}

const LINUX_O_PATH = 0x200000;

export class StartupOpenTargetError extends Error {
  constructor(readonly event: 'targetChanged' | 'unverifiedTarget', cause?: unknown) {
    super(event === 'targetChanged'
      ? 'Database target changed during startup'
      : cause instanceof Error ? cause.message : 'Database target could not be verified', { cause });
  }
}

type StartupTarget = { file: BigIntStats; identity: string };

function startupOpenTargetFromStat(file: BigIntStats): StartupTarget {
  if (!file.isFile() || !file.ino) throw new StartupOpenTargetError('unverifiedTarget');
  return { file, identity: workspaceEntryIdentity(file) };
}

function startupOpenTarget(filePath: string): StartupTarget | 'missing' {
  const file = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
  return file ? startupOpenTargetFromStat(file) : 'missing';
}

function readStartupDescriptor(fd: number): StartupTarget {
  return startupOpenTargetFromStat(fs.fstatSync(fd, { bigint: true }));
}

function matchesStartupTarget(filePath: string, target: StartupTarget, fd?: number): boolean {
  try {
    const current = startupOpenTarget(filePath);
    if (current === 'missing') return false;
    if (fd === undefined) return current.identity === target.identity;
    const pinned = readStartupDescriptor(fd);
    if (current.identity !== pinned.identity) return false;
    return pinned.identity === target.identity || (
      target.file.dev === pinned.file.dev && target.file.ino === pinned.file.ino
      && target.file.birthtimeNs === target.file.ctimeNs && pinned.file.birthtimeNs === pinned.file.ctimeNs
    );
  } catch {
    return false;
  }
}

function openExclusiveStartupFile(filePath: string): number {
  try {
    return fs.openSync(filePath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600);
  } catch (error) {
    if (errorCode(error) === 'EEXIST') throw new StartupOpenTargetError('targetChanged');
    throw error;
  }
}

function verifyStartupTarget(filePath: string, target: StartupTarget, fd?: number): void {
  if (!matchesStartupTarget(filePath, target, fd)) throw new StartupOpenTargetError('targetChanged');
}

function openWithPragmas(filePath: string, target: StartupTarget, fd?: number): Database.Database {
  verifyStartupTarget(filePath, target, fd);
  const db = createBetterSqliteDatabase(filePath, { fileMustExist: true });
  try {
    verifyStartupTarget(filePath, target, fd);
    applyPragmas(db);
    ensureCjkFtsTempTriggersInstalled(db);
    verifyStartupTarget(filePath, target, fd);
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
    }
    throw error;
  }
}

export async function openWithStartupRetry(
  filePath: string,
  log: Pick<ReturnType<typeof createLogger>, 'error' | 'warn' | 'info'>,
  assertRetry?: () => void,
): Promise<Database.Database> {
  let target: StartupTarget | undefined;
  let pinnedFd: number | undefined;
  let confirmedMissing = false;
  try {
    for (let attempt = 1; ; attempt++) {
      let sampling = false;
      try {
        if (!target) {
          sampling = true;
          const sampled = startupOpenTarget(filePath);
          sampling = false;
          if (confirmedMissing && sampled !== 'missing') throw new StartupOpenTargetError('targetChanged');
          confirmedMissing = sampled === 'missing';
          const createdFd = sampled === 'missing' ? openExclusiveStartupFile(filePath) : undefined;
          try {
            target = sampled === 'missing' ? readStartupDescriptor(createdFd!) : sampled;
            if (process.platform === 'linux') {
              pinnedFd = fs.openSync(filePath, LINUX_O_PATH);
              if (readStartupDescriptor(pinnedFd).identity !== target.identity) {
                throw new StartupOpenTargetError('targetChanged');
              }
            }
          } catch (error) {
            if (error instanceof StartupOpenTargetError) throw error;
            throw new StartupOpenTargetError(errorCode(error) === 'ENOENT' ? 'targetChanged' : 'unverifiedTarget', error);
          } finally {
            if (createdFd !== undefined) {
              try {
                fs.closeSync(createdFd);
              } catch (error) {
                throw new StartupOpenTargetError('unverifiedTarget', error);
              }
            }
          }
        }
        const db = openWithPragmas(filePath, target, pinnedFd);
        if (attempt > 1) log.info(JSON.stringify({ event: 'localDb.open.recovered', attempt }));
        return db;
      } catch (error) {
        if (error instanceof StartupOpenTargetError) {
          log.error(JSON.stringify({ event: `localDb.open.${error.event}`, attempt, sqliteCode: 'UNKNOWN' }));
          throw error;
        }
        const { retryDelayMs, ...failureCode } = target
          ? startupOpenFailure(error, attempt)
          : startupFilesystemFailure(error, attempt);
        if (!assertRetry || retryDelayMs === undefined) {
          const event = sampling ? 'localDb.open.unverifiedTarget' : 'localDb.open.failed';
          log.error(JSON.stringify({ event, attempt, ...failureCode }));
          throw sampling ? new StartupOpenTargetError('unverifiedTarget', error) : error;
        }
        log.warn(JSON.stringify({ event: 'localDb.open.retry', attempt, ...failureCode, retryDelayMs }));
        await new Promise<void>(resolve => setTimeout(resolve, retryDelayMs));
        try {
          assertRetry();
        } catch (error) {
          log.info(JSON.stringify({ event: 'localDb.open.cancelled', attempt }));
          throw error;
        }
        if (target && !matchesStartupTarget(filePath, target, pinnedFd)) {
          log.error(JSON.stringify({ event: 'localDb.open.targetChanged', attempt, ...failureCode }));
          throw error;
        }
      }
    }
  } finally {
    if (pinnedFd !== undefined) {
      try {
        fs.closeSync(pinnedFd);
      } catch (error) {
        log.warn(JSON.stringify({ event: 'localDb.open.pinCloseFailed', fsCode: errorCode(error) ?? 'UNKNOWN' }));
      }
    }
  }
}
