export type {
  ListSparseProfilesResp,
  WorktreeSparseProfileOption,
} from '../../shared/worktreeSparseProfile';

export interface WorktreeMeta {
  sessionId: string;
  name: string;
  path: string;
  baseRepo: string;
  branch: string;
  managedBranch?: string;
  sourceBranch: string;
  createdAt: string;
  pendingCommit?: string;
  quarantinePath?: string;
  sparseProfile?: string;
  multiboxEnv?: Record<string, string>;
  multiboxWarnings?: string[];
}

export type WorktreeErrorKind =
  | 'permission-denied'
  | 'git-crypt-locked'
  | 'dubious-ownership'
  | 'lfs-error'
  | 'not-a-git-repo'
  | 'git-not-installed'
  | 'unknown';

export interface WorktreeError {
  kind: WorktreeErrorKind;
  message: string;
  hint?: string;
  rawStderr?: string;
}

export interface CreateWorktreeReq {
  expectedBranch?: string;
  onDemand?: boolean;
  agentKind?: string;
  sessionId: string;
  baseRepo: string;
  name: string;
  sourceBranch: string;
  sparseProfile?: string;
}

export type CreateWorktreeResp =
  | {
    ok: true;
    meta: WorktreeMeta;
    temporaryLocation?: true;
  }
  | { ok: false; error: WorktreeError; recoverable?: true; meta?: WorktreeMeta };

export interface DetectCwdResp {
  isGitRepo: boolean;
  isInsideWorktree: boolean;
  gitInstalled: boolean;
  currentBranch?: string;
  repoRoot?: string;
  supportsRecoveryKeyDiscard?: boolean;
  supportsOnDemand?: boolean;
  recommendOnDemand?: boolean;
  supportsCheckout?: boolean;
}

export interface ListBranchesResp {
  remoteDefaultBranch?: string;
  branches: string[];
  current: string;
}

export interface SuggestNameResp {
  name: string;
}

export interface RevealResp {
  ok: boolean;
  error?: WorktreeError;
}
