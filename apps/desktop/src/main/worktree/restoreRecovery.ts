import { extractRecoveryArchive, inventoryWorktree, verifyRecoveryArchive } from './recoveryArchive';
import { withLegacyWorktreeRuntimeGuard } from './legacyRuntimeGuard';
import { restoreRecordedWorktreeWith } from './restoreRecoveryCore';

export { hasRecordedRecovery } from './recycleRecordCore';

export function restoreRecordedWorktreeOutcome(sessionId: string, worktreePath: string) {
  return restoreRecordedWorktreeWith(sessionId, worktreePath, {
    extractRecoveryArchive, inventoryWorktree, verifyRecoveryArchive, withRuntimeGuard: withLegacyWorktreeRuntimeGuard,
  });
}

export async function restoreRecordedWorktree(sessionId: string, worktreePath: string): Promise<boolean | null> {
  const result = await restoreRecordedWorktreeOutcome(sessionId, worktreePath);
  return result === 'references-unverified' ? false : result;
}
