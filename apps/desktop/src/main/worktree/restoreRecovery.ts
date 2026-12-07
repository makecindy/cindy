import { extractRecoveryArchive, inventoryWorktree, verifyRecoveryArchive } from './recoveryArchive';
import { readRecycleRecord } from './recycleJournal';
import { withLegacyWorktreeRuntimeGuard } from './legacyRuntimeGuard';
import { restoreRecordedWorktreeCore } from './restoreRecoveryCore';

export { hasRecordedRecovery } from './recycleRecordCore';

export function restoreRecordedWorktree(sessionId: string, worktreePath: string): Promise<boolean | null> {
  return restoreRecordedWorktreeCore(sessionId, worktreePath, {
    readRecord: (directory, id) => readRecycleRecord(directory, id),
    withRuntimeGuard: task => withLegacyWorktreeRuntimeGuard(task),
    archive: {
      inventory: root => inventoryWorktree(root),
      verify: record => verifyRecoveryArchive(record),
      extract: (record, root) => extractRecoveryArchive(record, root, true),
    },
  });
}
