export interface WorktreeRecycleStatus {
  id: string;
  generation: string;
  name: string;
  path: string;
  state: 'retrying' | 'waiting' | 'paused' | 'kept';
  failures: number;
  reason: 'in-use' | 'pi-subagent-reference' | 'changed' | 'kept' | 'integrity' | 'storage' | 'identity' | 'conflict' | 'submodule' | 'missing' | 'locked' | 'failed' | 'pending';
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
  dirty: boolean;
  state?: WorktreeRemovalPreviewState;
  orphanRebaseHead?: true;
  unmerged?: true;
  canDiscardChanges?: true;
}
