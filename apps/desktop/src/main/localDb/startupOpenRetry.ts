import fs, { type BigIntStats } from 'node:fs';
import { workspaceEntryIdentity } from '../workspace-migration/tree.js';

const retryDelaysMs = [250, 750];

const retryableCreateCodes = new Set(['EAGAIN', 'EBUSY', 'EINTR', 'EIO', 'ESTALE', 'ETIMEDOUT']);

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

export function startupCreateFailure(error: unknown, attempt: number) {
  const fsCode = errorCode(error) ?? 'UNKNOWN';
  const retryDelayMs = retryableCreateCodes.has(fsCode) ? retryDelaysMs[attempt - 1] : undefined;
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

export function startupOpenTargetFromStat(file: BigIntStats): string | null {
  if (!file.isFile() || !file.ino) return null;
  return process.platform === 'linux' ? `${file.dev}:${file.ino}` : workspaceEntryIdentity(file);
}

export function startupOpenTarget(filePath: string): string | null {
  try {
    const file = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (!file) return 'missing';
    return startupOpenTargetFromStat(file);
  } catch {
    return null;
  }
}
