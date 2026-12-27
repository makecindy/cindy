export const WORKTREE_PROVISIONING_LOCK_ID = 'worktree-provisioning';

export const WORKTREE_PROVISIONING_CHANNELS = {
  LIST: 'worktree:provisioning:list',
  RETRY: 'worktree:provisioning:retry',
  RECORD_FAILURE: 'worktree:provisioning:record-failure',
  DISMISS: 'worktree:provisioning:dismiss',
  CHANGED: 'worktree:provisioning:changed',
  CREATE_PROGRESS: 'worktree:create-progress',
} as const;

export type WorktreeProvisioningStage = 'queued' | 'creating';

export type WorktreeProvisioningProgressPhase = 'cloning' | 'checkout' | 'refreshing';

export interface WorktreeProvisioningProgress {
  phase: WorktreeProvisioningProgressPhase;
  percent?: number;
  filesDone?: number;
  filesTotal?: number;
  bytesText?: string;
}

export interface WorktreeProvisioningFailureInput {
  sessionId: string;
  baseRepo: string;
  sourceBranch: string;
  name?: string;
  onDemand?: boolean;
  agentKind?: string;
  sparseProfile?: string;
  error: string;
}

export interface WorktreeProvisioningActionResult {
  ok: boolean;
  snapshot?: WorktreeProvisioningSnapshot;
  errorCode?: string;
  message?: string;
}

export interface WorktreeProvisioningSnapshot {
  sessionId: string;
  status: 'provisioning' | 'failed';
  stage?: WorktreeProvisioningStage;
  name?: string;
  startedAt: number;
  progress?: WorktreeProvisioningProgress;
  error?: string;
  interruptedOnRestart?: boolean;
}
