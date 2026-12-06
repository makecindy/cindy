/** Local device storage controls; not a remote-workspace filesystem API. */
export interface WorktreeRecycleStatus {
  id: string;
  generation: string;
  name: string;
  path: string;
  state: 'retrying' | 'waiting' | 'paused' | 'kept';
  failures: number;
  reason: 'in-use' | 'pi-subagent-reference' | 'changed' | 'kept' | 'integrity' | 'storage' | 'identity' | 'conflict' | 'submodule' | 'missing' | 'failed' | 'pending';
}
export interface WorktreeRecycleAction {
  id: string;
  generation: string;
  action: 'retry' | 'keep';
}

export type WorktreeRemovalPreviewState =
  | 'clean'
  | 'dirty'
  | 'git-operation'
  | 'timed-out'
  | 'check-failed';

export interface WorktreeRemovalPreview {
  hasWorktree: boolean;
  /**
   * Backward-compatible fail-closed flag for older remote/mobile peers:
   * true whenever the worktree is not confirmed clean. Updated callers should
   * inspect `state` first to distinguish file changes, active Git operations,
   * and bounded check failures without misreporting unknown states as dirty.
   */
  dirty: boolean;
  state?: WorktreeRemovalPreviewState;
  /** Informational marker when an orphan REBASE_HEAD was observed on a clean worktree. */
  orphanRebaseHead?: true;
  unmerged?: true;
  canDiscardChanges?: true;
}
