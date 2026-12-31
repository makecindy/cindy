import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const TRANSIENT_RENAME_CODES = new Set(['EBUSY', 'EACCES', 'ENOTEMPTY']);

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function renameSyncWithRetry(from: string, to: string, retryWindowsPermission = false, beforeRename?: () => void): void {
  for (let attempt = 0; ; attempt += 1) {
    beforeRename?.();
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      const windowsPermission = retryWindowsPermission && process.platform === 'win32' && code === 'EPERM';
      if (attempt >= 3 || !code || (!windowsPermission && !TRANSIENT_RENAME_CODES.has(code))) throw error;
      sleepSync(20 * (attempt + 1));
    }
  }
}

export function stageExclusiveFileSync(file: string, content: string, mode: number, suffix = '.tmp'): string {
  const temporary = path.join(path.dirname(file), '.cindy-' + crypto.randomUUID() + suffix);
  const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
    | (fs.constants.O_NOFOLLOW ?? 0), mode);
  try {
    try { fs.writeFileSync(fd, content, 'utf8'); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    return temporary;
  } catch (error) {
    rmSyncQuiet(temporary);
    throw error;
  }
}

export function writeExclusiveFilesSync(
  entries: ReadonlyArray<{ filePath: string; contents: string | Buffer }>,
  mode = 0o600,
): void {
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  const created: Array<{ filePath: string; identity: fs.BigIntStats | null }> = [];
  try {
    for (const { filePath, contents } of entries) {
      const fd = fs.openSync(filePath, flags, mode);
      const record: { filePath: string; identity: fs.BigIntStats | null } = { filePath, identity: null };
      created.push(record);
      try {
        record.identity = fs.fstatSync(fd, { bigint: true });
        fs.writeFileSync(fd, contents);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch (error) {
    for (const { filePath, identity } of created) {
      if (!identity || sameFile(filePath, identity)) rmSyncQuiet(filePath);
    }
    throw error;
  }
}

function rmSyncQuiet(target: string): void {
  try {
    fs.rmSync(target, { force: true, maxRetries: 3, retryDelay: 20 });
  } catch {
  }
}

export class AtomicBackupUnrecoverableError extends Error {
  readonly code = 'ATOMIC_BACKUP_UNRECOVERABLE' as const;

  constructor(readonly filePath: string, cause?: unknown) {
    super(`Cannot restore ${filePath} from its .bak backup`);
    this.name = 'AtomicBackupUnrecoverableError';
    if (cause !== undefined) this.cause = cause;
  }
}

export function isAtomicBackupUnrecoverable(error: unknown): boolean {
  return error instanceof AtomicBackupUnrecoverableError;
}

function restoreBackupIfMainMissing(filePath: string, retryWindowsPermission: boolean): 'restored' | 'not-needed' {
  const backupPath = `${filePath}.bak`;
  if (fs.existsSync(filePath) || !fs.existsSync(backupPath)) return 'not-needed';
  try {
    renameSyncWithRetry(backupPath, filePath, retryWindowsPermission);
  } catch (error) {
    throw new AtomicBackupUnrecoverableError(filePath, error);
  }
  return 'restored';
}

export function readAtomicFileSync(
  filePath: string,
  { repair = true, retryWindowsPermission = false }: { repair?: boolean; retryWindowsPermission?: boolean } = {},
): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    if (!repair) {
      try {
        return fs.readFileSync(`${filePath}.bak`, 'utf8');
      } catch (backupError) {
        if ((backupError as NodeJS.ErrnoException)?.code !== 'ENOENT') throw backupError;
        return null;
      }
    }
    if (!fs.existsSync(`${filePath}.bak`)) return null;
    restoreBackupIfMainMissing(filePath, retryWindowsPermission);
    try {
      return fs.readFileSync(filePath, 'utf8');
    } catch (retryError) {
      if ((retryError as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw retryError;
    }
  }
}

export function atomicWriteFileSync(
  filePath: string,
  contents: string,
  { preserveExistingBackup = false, durable = false, retryWindowsPermission = false, beforeWrite }:
    { preserveExistingBackup?: boolean; durable?: boolean; retryWindowsPermission?: boolean; beforeWrite?: () => void } = {},
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  const backupPath = `${filePath}.bak`;
  beforeWrite?.();
  if (preserveExistingBackup) {
    fs.statSync(backupPath, { bigint: true });
  } else if (restoreBackupIfMainMissing(filePath, retryWindowsPermission) === 'not-needed') {
    rmSyncQuiet(backupPath);
  }
  let created: fs.BigIntStats | null = null;
  try {
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(tempPath, flags, 0o600);
    try {
      created = fs.fstatSync(fd, { bigint: true });
      beforeWrite?.();
      fs.writeFileSync(fd, contents);
      if (durable) fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      renameSyncWithRetry(tempPath, filePath, retryWindowsPermission, beforeWrite);
      if (preserveExistingBackup) rmSyncQuiet(backupPath);
      return;
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? (error as NodeJS.ErrnoException).code
          : undefined;
      if (code !== 'EPERM' && code !== 'EEXIST') {
        throw error;
      }
      if (preserveExistingBackup) {
        beforeWrite?.();
        fs.rmSync(filePath, { force: true });
      } else {
        renameSyncWithRetry(filePath, backupPath, retryWindowsPermission, beforeWrite);
      }
      try {
        renameSyncWithRetry(tempPath, filePath, retryWindowsPermission && code === 'EEXIST', beforeWrite);
      } catch (swapError) {
        try {
          renameSyncWithRetry(backupPath, filePath, retryWindowsPermission);
        } catch {
        }
        throw swapError;
      }
      rmSyncQuiet(backupPath);
    }
  } finally {
    if (created && sameFile(tempPath, created)) rmSyncQuiet(tempPath);
  }
}

function sameFile(target: string, identity: fs.BigIntStats): boolean {
  try {
    const current = fs.lstatSync(target, { bigint: true });
    return current.dev === identity.dev && current.ino === identity.ino;
  } catch {
    return false;
  }
}
