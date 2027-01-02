export interface WorktreeRecycleStatus {
  id: string;
  generation: string;
  name: string;
  path: string;
  state: 'retrying' | 'waiting' | 'paused' | 'kept';
  failures: number;
  reason: 'in-use' | 'pi-subagent-reference' | 'changed' | 'kept' | 'integrity' | 'storage' | 'identity' | 'conflict' | 'submodule' | 'submodule-dirty' | 'submodule-unpushed' | 'missing' | 'locked' | 'failed' | 'pending';
}
export interface WorktreeRecycleAction {
  id: string;
  generation: string;
  action: 'retry' | 'keep' | 'discard';
}

export function isSubmoduleDiscardReason(reason: WorktreeRecycleStatus['reason']): boolean {
  return reason === 'submodule-dirty' || reason === 'submodule-unpushed';
}

export function isSubmoduleRecycleReason(reason: WorktreeRecycleStatus['reason']): boolean {
  return reason === 'submodule' || reason === 'submodule-dirty' || reason === 'submodule-unpushed';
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
