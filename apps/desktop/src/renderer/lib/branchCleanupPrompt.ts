import type { TFunction } from 'i18next';

export interface BranchCleanupFocusScopes {
  merged: boolean;
  worktrees: boolean;
  unpushed: boolean;
}

export interface BranchCleanupPromptParams {
  scopes: BranchCleanupFocusScopes;
  protectedWorktreePaths?: readonly string[];
}

export function buildBranchCleanupPrompt(
  t: TFunction,
  params: BranchCleanupPromptParams,
): string {
  const focusParts: string[] = [];
  if (params.scopes.merged) focusParts.push(t('newChat.workspaceCleanup.promptFocusMerged'));
  if (params.scopes.worktrees) focusParts.push(t('newChat.workspaceCleanup.promptFocusWorktrees'));
  if (params.scopes.unpushed) focusParts.push(t('newChat.workspaceCleanup.promptFocusUnpushed'));
  if (focusParts.length === 0) {
    focusParts.push(t('newChat.workspaceCleanup.promptFocusMerged'));
    focusParts.push(t('newChat.workspaceCleanup.promptFocusWorktrees'));
  }

  const lines = [
    t('newChat.workspaceCleanup.promptIntro'),
    t('newChat.workspaceCleanup.promptStepFocus', { focus: focusParts.join('; ') }),
    t('newChat.workspaceCleanup.promptStepProtect'),
    t('newChat.workspaceCleanup.promptStepOutput'),
  ];

  const protectedPaths = (params.protectedWorktreePaths ?? []).filter(Boolean);
  if (protectedPaths.length > 0) {
    lines.push(
      t('newChat.workspaceCleanup.promptProtectedList', {
        count: protectedPaths.length,
        paths: protectedPaths.join(', '),
      }),
    );
  }

  return lines.join('\n');
}
