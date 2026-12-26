import originalFs from 'original-fs';
import { withLegacyWorktreeRuntimeGuard } from './legacyRuntimeGuard';
import { inventoryWorktree, sameRestoredWorktreeFiles, verifyRecoveryArchive } from './recoveryArchive';
import { configureResidualArchiveVerifier, type ResidualArchiveVerifier } from './residualRecovery';
import { createManagedRecycler } from './recycleMaintenanceCore';

export type { ManagedRecycleOptions } from './recycleMaintenanceCore';

const verifyResidualArchive: ResidualArchiveVerifier = async (worktreePath, archive) => {
  await verifyRecoveryArchive(archive);
  return sameRestoredWorktreeFiles(await inventoryWorktree(worktreePath), archive.files, true);
};
configureResidualArchiveVerifier(verifyResidualArchive);

export const { checkpointWorktreeForReuse, requestWorktreeRecycle, recycleManagedWorktree } = createManagedRecycler({
  fs: originalFs.promises, withLegacyWorktreeRuntimeGuard, verifyResidualArchive,
});

export function createScopedDesktopRecycler(check: () => void) {
  return createManagedRecycler({
    fs: originalFs.promises,
    withLegacyWorktreeRuntimeGuard,
    verifyResidualArchive,
    assertWritable: check,
  });
}
