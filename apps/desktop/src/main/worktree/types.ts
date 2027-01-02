import type {
  ListSparseProfilesResp,
  WorktreeSparseProfileOption,
} from '../../shared/worktreeSparseProfile.js';
import type { WorktreeBaseStaleInfo } from '../../shared/worktreeBaseRefresh.js';

export type { ListSparseProfilesResp, WorktreeBaseStaleInfo, WorktreeSparseProfileOption };

export interface WorktreeMeta {
  pendingCommit?: string;
  projectSubdir?: string;
  activatingBranch?: boolean;
  creationMs?: number;
  pendingSessionTransfer?: { sessionId: string; delegationId: string; requestingBotId: string };
  generation?: string;
  sessionId: string;
  name: string;
  path: string;
  baseRepo: string;
  branch: string;
  sourceBranch: string;
  createdAt: string;
  recoveryKey?: string;
  quarantinePath?: string;
  backgroundCheckoutPending?: boolean;
  longPathRecovery?: { generation: string; head: string };
  checkoutTimeoutRecovery?: { generation: string; head?: string; checkoutFlag?: '0' | '1'; retryBlocked?: true };
  ephemeral?: boolean;
  sparseProfile?: string;
  multibox?: boolean;
  multiboxEnv?: Record<string, string>;
  multiboxWarnings?: string[];
  baseStale?: WorktreeBaseStaleInfo;

  ownerStamp?: { dataOwnerId: string };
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
  onDemand?: boolean;
  agentKind?: string;
  sessionId: string;
  baseRepo: string;
  name: string;
  sourceBranch: string;
  recoveryKey?: string;
  ephemeral?: boolean;
  sparseProfile?: string;
  projectDir?: string;
  baseStale?: WorktreeBaseStaleInfo;
}

export type CreateWorktreeResp =
  | {
    ok: true;
    meta: WorktreeMeta;
    temporaryLocation?: true;
  }
  | { ok: false; error: WorktreeError; recoverable?: true; meta?: WorktreeMeta };

export interface DetectCwdReq {
  cwd: string;
}

export interface DetectCwdResp {
  supportsOnDemand?: boolean;
  recommendOnDemand?: boolean;
  isGitRepo: boolean;
  isInsideWorktree: boolean;
  gitInstalled: boolean;
  currentBranch?: string;
  repoRoot?: string;
  supportsRecoveryKeyDiscard?: boolean;
  supportsCheckout?: boolean;
}

export interface DetectCwdResult extends DetectCwdResp {
  dubiousOwnership?: true;
}

export interface ListBranchesReq {
  baseRepo: string;
}

export interface ListSparseProfilesReq {
  baseRepo: string;
}

export interface ListBranchesResp {
  remoteDefaultBranch?: string;
  branches: string[];
  current: string;
}

export interface SuggestNameReq {
  baseRepo: string;
}

export interface SuggestNameResp {
  name: string;
}

export interface RevealReq {
  path: string;
}

export interface RevealResp {
  ok: boolean;
  error?: WorktreeError;
}
