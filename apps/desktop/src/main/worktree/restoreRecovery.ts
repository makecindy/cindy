import { extractRecoveryArchive, inventoryWorktree, verifyRecoveryArchive } from './recoveryArchive';
import { withLegacyWorktreeRuntimeGuard } from './legacyRuntimeGuard';
import { restoreRecordedWorktreeWith } from './restoreRecoveryCore';

export { hasRecordedRecovery } from './recycleRecordCore';

export function restoreRecordedWorktree(sessionId: string, worktreePath: string): Promise<boolean | null> {
  return restoreRecordedWorktreeWith(sessionId, worktreePath, {
    extractRecoveryArchive, inventoryWorktree, verifyRecoveryArchive, withRuntimeGuard: withLegacyWorktreeRuntimeGuard,
  });
}
