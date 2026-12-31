import type { WorktreeCreationState } from '@/lib/worktreeCreationStore';

export type CreationStatusFooterMode = 'worktree-progress' | 'preview-status' | 'none';

export function resolveCreationStatusFooterMode(input: {
  showCreationStatusFooter: boolean;
  localCreationPreviewKind?: 'task' | 'worktree';
  worktreeCreation?: WorktreeCreationState;
}): CreationStatusFooterMode {
  if (input.worktreeCreation?.status === 'creating') {
    if (!input.showCreationStatusFooter || input.localCreationPreviewKind === 'worktree') {
      return 'worktree-progress';
    }
  }
  if (input.showCreationStatusFooter) {
    return 'preview-status';
  }
  return 'none';
}
