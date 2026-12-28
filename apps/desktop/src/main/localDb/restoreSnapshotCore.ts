import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../logger';
import { renameSyncWithRetry } from '../utils/atomicWriteFile';

const log = createLogger('localDb/restore');
const sidecars = ['-journal', '-wal', '-shm'];

function entry(file: string) {
  return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
}

function requireState(condition: unknown): asserts condition {
  if (!condition) throw new Error('DB_RESTORE_UNVERIFIED');
}

function identity(file: string) {
  const stat = entry(file);
  requireState(stat && stat.isFile() && stat.ino !== 0n);
  return [stat.dev, stat.ino].join(':');
}

function syncPath(target: string, directory = true) {
  if (directory && process.platform === 'win32') return;
  const fd = fs.openSync(target, directory ? 'r' : 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function moveSidecars(from: string, to: string) {
  for (const suffix of sidecars) {
    const source = from + suffix;
    if (!entry(source)) continue;
    const expected = identity(source);
    renameSyncWithRetry(source, to + suffix, true, () => {
      requireState(identity(source) === expected && !entry(to + suffix));
    });
  }
}

export function recoverInterruptedRestore(file: string, writer: boolean): void {
  const dir = file + '.restore-pending';
  const pending = entry(dir);
  if (!pending) return;
  requireState(writer && pending.isDirectory());
  const saved = path.join(dir, 'original');
  if (entry(saved)) {
    if (identity(file) !== identity(saved)) {
      renameSyncWithRetry(dir, file + '.restore-archive-' + crypto.randomUUID(), true);
      return;
    }
    moveSidecars(saved, file);
    syncPath(path.dirname(file));
    fs.unlinkSync(saved);
  }
  fs.rmdirSync(dir);
}

export function installRestoreSnapshot(staged: string, file: string): () => void {
  const dir = file + '.restore-pending';
  const saved = path.join(dir, 'original');
  const original = identity(file);
  const replacement = identity(staged);
  syncPath(staged, false);
  fs.mkdirSync(dir, { mode: 0o700 });
  try {
    fs.linkSync(file, saved);
    requireState(identity(saved) === original);
    syncPath(dir);
    syncPath(path.dirname(file));
    moveSidecars(file, saved);
    syncPath(dir);
    syncPath(path.dirname(file));
    renameSyncWithRetry(staged, file, true, () => {
      requireState(identity(file) === original && identity(staged) === replacement);
      requireState(sidecars.every(suffix => !entry(file + suffix)));
    });
  } catch (error) {
    try {
      recoverInterruptedRestore(file, true);
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], 'DB_RESTORE_ROLLBACK_PENDING');
    }
    throw error;
  }
  return () => {
    try {
      requireState(entry(dir)?.isDirectory() && identity(saved) === original && identity(file) === replacement);
      syncPath(path.dirname(file));
      for (const suffix of sidecars) {
        if (entry(saved + suffix)) fs.unlinkSync(saved + suffix);
      }
      fs.unlinkSync(saved);
      fs.rmdirSync(dir);
    } catch (error) {
      log.warn('restored database cleanup deferred', error);
    }
  };
}
