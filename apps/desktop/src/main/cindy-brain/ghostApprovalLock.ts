import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { acquireSqliteWriteLock, acquireSqliteWriteLockAsync } from '../plugin-market/ledgerWriteLock.js';

// The market path takes this lock before entering the ledger transaction. Only
// its own nested receipt operations may borrow it, until the transaction returns.
const held = new AsyncLocalStorage<{ key: string; active: boolean }>();

function lockPath(root: string, id: string) {
  const physicalRoot = fs.existsSync(root) ? fs.realpathSync.native(root) : path.join(fs.realpathSync.native(path.dirname(root)), path.basename(root));
  const filename = createHash('sha256').update(path.basename(physicalRoot) + '\0' + id).digest('hex') + '.sqlite';
  return path.join(path.dirname(physicalRoot), '.plugin-approval-locks', filename);
}

export function acquireApprovalLockSync(root: string, id: string): Disposable {
  const key = lockPath(root, id);
  const lease = held.getStore();
  if (lease?.active && lease.key === key) return { [Symbol.dispose]() {} };
  return acquireSqliteWriteLock(key, false);
}

export async function withApprovalLock<T>(root: string, id: string, run: () => Promise<T>): Promise<T> {
  const key = lockPath(root, id);
  const parent = held.getStore();
  if (parent?.active && parent.key === key) return run();
  using lock = await acquireSqliteWriteLockAsync(key, () => {});
  const lease = { key, active: true };
  try { return await held.run(lease, run); }
  finally { lease.active = false; }
}
