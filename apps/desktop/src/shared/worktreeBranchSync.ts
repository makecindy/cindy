export interface BranchSyncRequest {
  baseRepo: string;
  branch: string;
  strategy?: 'ff-only' | 'rebase';
  waitForResult?: boolean;
  operationId?: string;
}
export interface BranchSyncStatus {
  branch: string;
  remote?: string;
  remoteBranch?: string;
  remoteRef?: string;
  remoteOnly: boolean;
  ahead: number;
  behind: number;
  dirtyFiles: number;
  checkoutPath?: string;
  blocked?:
    | 'no-remote'
    | 'missing-remote'
    | 'diverged'
    | 'conflict'
    | 'not-local'
    | 'multiple-checkouts'
    | 'changed';
  divergedConflict?: boolean;
  divergedConflictFiles?: string[];
  inProgressOp?: boolean;
}
export interface BranchSyncResult {
  status: BranchSyncStatus;
  updated: number;
  syncedMode?: 'ff-only' | 'rebase';
}

export type BranchSyncReply = BranchSyncResult | { pending: true; operationId: string };

export const BRANCH_SYNC_ERROR_PREFIX = 'branch-sync:';
export type BranchSyncFailureReason =
  'git' | 'unsupportedGit' | 'timeout' | 'auth' | 'network' | 'missing' | 'busy' | 'changed';
