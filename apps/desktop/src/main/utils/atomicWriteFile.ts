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
  let hookError: unknown;
  let hookThrew = false;
  const invokeBeforeWrite = beforeWrite
    ? () => {
        try {
          beforeWrite();
        } catch (error) {
          hookError = error;
          hookThrew = true;
          throw error;
        }
      }
    : undefined;
  invokeBeforeWrite?.();
  let preservedBackupIdentity: fs.BigIntStats | null = null;
  if (preserveExistingBackup) {
    fs.statSync(backupPath, { bigint: true });
    preservedBackupIdentity = lstatIdentity(backupPath);
  } else if (restoreBackupIfMainMissing(filePath, retryWindowsPermission) === 'not-needed') {
    rmSyncQuiet(backupPath);
  }
  let created: fs.BigIntStats | null = null;
  try {
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(tempPath, flags, 0o600);
    try {
      created = fs.fstatSync(fd, { bigint: true });
      invokeBeforeWrite?.();
      fs.writeFileSync(fd, contents);
      if (durable) fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    hookThrew = false;
    hookError = undefined;
    try {
      renameSyncWithRetry(tempPath, filePath, retryWindowsPermission, invokeBeforeWrite);
      if (preserveExistingBackup && preservedBackupIdentity) rmIfSameIdentity(backupPath, preservedBackupIdentity);
      return;
    } catch (error) {
      if (hookThrew && Object.is(error, hookError)) {
        throw error;
      }
      const code = getErrnoCode(error);
      if (code !== 'EPERM' && code !== 'EEXIST') {
        throw error;
      }
      let rollbackPath: string | null = null;
      let rollbackIdentity: fs.BigIntStats | null = null;
      const inspectMainForMove = (allowMissing: boolean): fs.BigIntStats | null => {
        let current: fs.BigIntStats;
        try {
          current = fs.lstatSync(filePath, { bigint: true });
        } catch (statError) {
          if (allowMissing && getErrnoCode(statError) === 'ENOENT') return null;
          throw statError;
        }
        if (current.isDirectory()) {
          throw createDirectoryRenameError(filePath);
        }
        return current;
      };
      hookThrew = false;
      hookError = undefined;
      invokeBeforeWrite?.();
      rollbackIdentity = inspectMainForMove(preserveExistingBackup);
      if (rollbackIdentity) {
        const expectedIdentity = rollbackIdentity;
        const targetMovePath = preserveExistingBackup
          ? `${filePath}.${crypto.randomUUID()}.prev`
          : backupPath;
        let firstMoveAttempt = true;
        const beforeMoveAttempt = () => {
          if (firstMoveAttempt) {
            firstMoveAttempt = false;
            return;
          }
          invokeBeforeWrite?.();
          const current = inspectMainForMove(false);
          if (!current || current.dev !== expectedIdentity.dev || current.ino !== expectedIdentity.ino) {
            throw createIdentityChangedError(filePath);
          }
        };
        hookThrew = false;
        hookError = undefined;
        renameSyncWithRetry(filePath, targetMovePath, retryWindowsPermission, beforeMoveAttempt);
        rollbackPath = targetMovePath;
      }
      hookThrew = false;
      hookError = undefined;
      try {
        renameSyncWithRetry(tempPath, filePath, retryWindowsPermission && code === 'EEXIST', invokeBeforeWrite);
      } catch (swapError) {
        if (rollbackPath && rollbackIdentity) {
          try {
            restoreFileWithoutOverwrite(rollbackPath, filePath, rollbackIdentity, retryWindowsPermission);
          } catch {
          }
        }
        throw swapError;
      }
      if (rollbackPath && rollbackIdentity) {
        rmIfSameIdentity(rollbackPath, rollbackIdentity);
      }
      if (preserveExistingBackup && preservedBackupIdentity) {
        rmIfSameIdentity(backupPath, preservedBackupIdentity);
      }
    }
  } finally {
    if (created && sameFile(tempPath, created)) rmSyncQuiet(tempPath);
  }
}

function createDirectoryRenameError(filePath: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`EISDIR: illegal operation on a directory, rename '${filePath}'`), {
    code: 'EISDIR',
    syscall: 'rename',
    path: filePath,
  });
}

function createIdentityChangedError(filePath: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`EEXIST: target file changed before move, rename '${filePath}'`), {
    code: 'EEXIST',
    syscall: 'rename',
    path: filePath,
  });
}

function getErrnoCode(error: unknown): string | undefined {
  try {
    if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

function lstatIdentity(target: string): fs.BigIntStats | null {
  try {
    return fs.lstatSync(target, { bigint: true });
  } catch {
    return null;
  }
}

function rmIfSameIdentity(target: string, identity: fs.BigIntStats): void {
  if (sameFile(target, identity)) rmSyncQuiet(target);
}

function restoreFileWithoutOverwrite(
  sourcePath: string,
  filePath: string,
  sourceIdentity: fs.BigIntStats,
  retryWindowsPermission: boolean,
): void {
  for (let attempt = 0; ; attempt += 1) {
    if (!sameFile(sourcePath, sourceIdentity)) return;
    try {
      fs.linkSync(sourcePath, filePath);
      break;
    } catch (error) {
      const code = getErrnoCode(error);
      const windowsPermission = retryWindowsPermission && process.platform === 'win32' && code === 'EPERM';
      if (attempt >= 3 || !code || (!windowsPermission && !TRANSIENT_RENAME_CODES.has(code))) return;
      sleepSync(20 * (attempt + 1));
    }
  }
  if (sameFile(filePath, sourceIdentity) && sameFile(sourcePath, sourceIdentity)) {
    rmSyncQuiet(sourcePath);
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
