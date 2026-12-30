import { DatabaseSync } from 'node:sqlite';
import { isSqliteLockContention } from '@cindy/maker-core/runtime-owner-lock';
import { recoveryFailure } from '../handoverFailureCore.js';

export function withServiceLeaseExclusiveCheck(
  serviceLockPath: string,
  size: bigint,
  operation: () => void,
): void {
  const db = new DatabaseSync(serviceLockPath);
  let locked = false;
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
    locked = true;
    if (size > 0n) {
      const foreign = db
        .prepare("SELECT 1 FROM sqlite_schema WHERE NOT (type = 'table' AND name = 'ownership_lock') LIMIT 1")
        .get();
      if (foreign) throw recoveryFailure('VERIFY');
    }
    operation();
  } catch (error) {
    if (isSqliteLockContention(error)) throw recoveryFailure('BUSY');
    throw error;
  } finally {
    if (locked) {
      try { db.exec('ROLLBACK'); } catch {}
    }
    db.close();
  }
}

export function assertHandoverReceiptHasNoCleanExitRows(receiptFile: string): void {
  const db = new DatabaseSync(receiptFile, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN');
    const mode = db.prepare('PRAGMA journal_mode').get()?.journal_mode;
    if (mode === 'wal') throw recoveryFailure('VERIFY');
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='clean_exit'").get();
    if (table) {
      const row = db.prepare('SELECT COUNT(*) AS count FROM clean_exit').get() as { count?: number } | undefined;
      if (!row || row.count !== 0) throw recoveryFailure('VERIFY');
    }
  } finally {
    db.close();
  }
}
