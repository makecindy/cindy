import { managedWorktreeBaseRepo } from '@cindy/maker-shared/worktree-paths';

export {
  isManagedWorktreeDirectoryName,
  LEGACY_MANAGED_WORKTREE_DIR_NAME,
  MANAGED_WORKTREE_DIR_NAME,
  MANAGED_WORKTREE_DIR_NAMES,
} from '@cindy/maker-shared/worktree-paths';

export function getManagedWorktreeBasePath(normalizedPath: string): string | null {
  return managedWorktreeBaseRepo(normalizedPath);
}

export function recoveredProjectKey(generation: string): string {
  return 'recovered-project-' + generation;
}

export function isRecoveredProjectReservation(meta: {
  pendingCommit?: string; generation?: string; recoveryKey?: string;
} | null): meta is { pendingCommit: string; generation: string; recoveryKey: string } {
  return !!meta?.pendingCommit && !!meta.generation && meta.recoveryKey === recoveredProjectKey(meta.generation);
}
