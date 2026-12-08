import fs from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from '@cindy/maker-scheduler';

import { readRecycleRecord } from '../worktree/recycleJournal.js';
import { physicalWorktreeKey } from '../worktree/resourceLock.js';
import {
  acquireWorktreeRuntimeLease,
  managedWorktreeRoot,
  recordWorktreeRuntimeLeaseChild,
  releaseWorktreeRuntimeLease,
  type WorktreeRuntimeLease,
} from '../worktree/runtimeLeases.js';

export { type WorktreeRuntimeLease } from '../worktree/runtimeLeases.js';

export function scheduledManagedWorktreeRoot(cwd: string | undefined): string | null {
  if (!cwd?.trim() || !path.isAbsolute(cwd)) return null;
  return managedWorktreeRoot(cwd);
}

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await fs.stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function hasRemovedRecycleRecord(worktreeRoot: string): Promise<boolean> {
  try {
    const record = await readRecycleRecord(worktreeRoot);
    return record?.phase === 'removed' || record?.phase === 'removing';
  } catch {
    return false;
  }
}

export async function acquireScheduledWorktreeLease(
  ownerId: string,
  cwd: string | undefined,
): Promise<WorktreeRuntimeLease | null> {
  if (!scheduledManagedWorktreeRoot(cwd)) return null;
  return acquireWorktreeRuntimeLease(ownerId, cwd!);
}

export async function acquireLeasedWorktreeAfterRestore(
  ownerId: string,
  cwd: string | undefined,
  retryRestore: () => Promise<boolean | void>,
  logger?: Logger,
): Promise<WorktreeRuntimeLease | null> {
  const root = scheduledManagedWorktreeRoot(cwd);
  if (!root || !cwd) return null;
  const lease = await acquireWorktreeRuntimeLease(ownerId, cwd);
  if (!lease) return null;
  if (await isDirectory(root)) return lease;
  if (!(await hasRemovedRecycleRecord(root))) return lease;
  await releaseScheduledWorktreeLease(lease, logger);
  const shouldContinue = await retryRestore();
  if (shouldContinue === false) return null;
  const retried = await acquireWorktreeRuntimeLease(ownerId, cwd);
  if (!retried) return null;
  if (!(await isDirectory(root))) {
    await releaseScheduledWorktreeLease(retried, logger);
    throw new Error('Scheduled task worktree could not be restored');
  }
  return retried;
}

export async function leaseCoversWorkingDir(
  lease: WorktreeRuntimeLease | null,
  cwd: string | undefined,
): Promise<boolean> {
  if (!lease) return false;
  const root = scheduledManagedWorktreeRoot(cwd);
  if (!root) return false;
  return (await physicalWorktreeKey(root)) === lease.physicalPath;
}

export function recordScheduledWorktreeChild(
  lease: WorktreeRuntimeLease | null,
  pid: number | undefined,
): void {
  if (!lease || !pid || pid <= 0) return;
  recordWorktreeRuntimeLeaseChild(lease, pid);
}

export async function releaseScheduledWorktreeLease(
  lease: WorktreeRuntimeLease | null,
  logger?: Logger,
): Promise<void> {
  if (!lease) return;
  await releaseWorktreeRuntimeLease(lease).catch((error) => {
    logger?.warn?.('[scheduler] failed to release worktree runtime lease', {
      path: lease.physicalPath,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}
