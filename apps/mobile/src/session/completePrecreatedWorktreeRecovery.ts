import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { isDurableCreationDraft, shouldDeferPrecreatedWorktreeRecovery } from './durableOutbox';
import { getCurrentMobileOutboxRecords, mobileDurableOutbox, persistCancelledCreationDraft } from './mobileDurableOutbox';
import { dismissRecoveredPrecreatedSession } from './newSessionCreation';
import { recoverPendingPrecreatedWorktrees, type PendingPrecreatedWorktree, type PrecreatedWorktreeRecoveryDeps } from './precreatedWorktreeRecovery';

/** Keep the recovery ledger until its matching draft is durably safe to resubmit. */
export async function completePrecreatedWorktreeRecovery(record: PendingPrecreatedWorktree): Promise<void> {
  await persistCancelledCreationDraft(record);
  dismissRecoveredPrecreatedSession(record);
}

export async function recoverUnownedPrecreatedWorktrees(
  accountId: string,
  deps: Omit<PrecreatedWorktreeRecoveryDeps, 'onDiscarded' | 'isLocallyReleased'>,
) {
  const owner = getMobileAuthOwner();
  const isCurrent = () => isMobileAuthOwnerCurrent(owner) && (deps.isCurrent?.() ?? true);
  await mobileDurableOutbox.activate(owner.accountKey);
  return recoverPendingPrecreatedWorktrees(accountId, {
    ...deps,
    isCurrent,
    onDiscarded: completePrecreatedWorktreeRecovery,
    isLocallyReleased: (record) => getCurrentMobileOutboxRecords().some((entry) =>
      entry.deviceId === record.deviceId && entry.item.sessionId === record.sessionId
      && isDurableCreationDraft(entry) && entry.creation?.editReady === true
      && !!record.recoveryKey && entry.creation.worktree?.recoveryKey === record.recoveryKey
      && !entry.creation.worktree.createStarted && !entry.creation.worktree.createdPath),
    shouldDefer: (record) => deps.shouldDefer?.(record)
      || shouldDeferPrecreatedWorktreeRecovery(getCurrentMobileOutboxRecords(), record),
  });
}
