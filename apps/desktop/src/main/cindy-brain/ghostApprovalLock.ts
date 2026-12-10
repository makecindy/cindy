import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { acquireSqliteWriteLock, acquireSqliteWriteLockAsync } from '../plugin-market/ledgerWriteLock.js';

const held = new AsyncLocalStorage<{ key: string; active: boolean }>();

function physicalPath(pathname: string): string {
  const missing: string[] = [];
  let current = pathname;
  while (!fs.existsSync(current)) {
    missing.push(path.basename(current));
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.join(fs.realpathSync.native(current), ...missing.reverse());
}

function lockPath(root: string, id: string) {
  const physicalRoot = physicalPath(root);
  const lockDir = path.join(path.dirname(physicalRoot), '.plugin-approval-locks');
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const canonicalLockDir = fs.realpathSync.native(lockDir);
  const filename = createHash('sha256')
    .update(path.basename(physicalRoot).toLowerCase() + '\0' + id)
    .digest('hex') + '.sqlite';
  return path.join(canonicalLockDir, filename);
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
