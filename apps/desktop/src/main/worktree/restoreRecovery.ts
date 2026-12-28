import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';
import { extractRecoveryArchive, inventoryWorktree, verifyRecoveryArchive } from './recoveryArchive';
import { withLegacyWorktreeRuntimeGuard } from './legacyRuntimeGuard';
import { restoreRecordedWorktreeWith } from './restoreRecoveryCore';

export { hasRecordedRecovery } from './recycleRecordCore';

export function restoreRecordedWorktreeOutcome(
  sessionId: string, worktreePath: string, task?: { owner: DataOwnerPushStamp; assertCurrent: () => void },
) {
  return restoreRecordedWorktreeWith(sessionId, worktreePath, {
    extractRecoveryArchive, inventoryWorktree, verifyRecoveryArchive,
    withRuntimeGuard: run => withLegacyWorktreeRuntimeGuard(held => run(() => {
      task?.assertCurrent();
      return held();
    })),
    ...(task && { write: { owner: task.owner, assertWriteAllowed: task.assertCurrent } }),
  });
}

export async function restoreRecordedWorktree(sessionId: string, worktreePath: string): Promise<boolean | null> {
  const result = await restoreRecordedWorktreeOutcome(sessionId, worktreePath);
  return typeof result === 'string' ? false : result;
}
