/** Zero-token local branch & worktree clutter summary for progressive cleanup hints. */
export type WorkspaceClutterTier = 'healthy' | 'suggest' | 'urgent';

export interface WorkspaceClutterRequest {
  baseRepo: string;
}

export interface WorkspaceClutterSummary {
  localBranchCount: number;
  cindyBranchCount: number;
  worktreeCount: number;
  idleWorktreeCount: number;
  activeWorktreeCount: number;
  failedCleanupCount: number;
  /** Physical paths of active/unarchived Cindy task worktrees to protect during AI audit. */
  protectedWorktreePaths: string[];
  /** Best-effort estimated bytes occupied by idle linked worktrees (omitted when unavailable). */
  estimatedIdleBytes?: number;
  tier: WorkspaceClutterTier;
}

export type WorktreeCleanupCategory = 'safe' | 'caution' | 'protected';

export interface WorktreeCleanupCandidate {
  /** Physical directory path of the linked worktree. */
  path: string;
  /** Branch short name when attached, otherwise folder basename. */
  name: string;
  /** Attached local branch short name, if not detached HEAD. */
  branch?: string;
  /** True when strictly inside Cindy's managed `.cindy-worktrees` / `.xdt-worktrees`. */
  managed: boolean;
  category: WorktreeCleanupCategory;
  /** Estimated bytes on disk (best-effort). */
  sizeBytes?: number;
  /** True when the disk walk hit an entry or time cap. */
  sizeApproximate?: boolean;
  dirtyFiles: number;
  unpushedCommits: number;
  merged: boolean;
  hasKeepSentinel: boolean;
  failedRecycle: boolean;
  idleDays: number;
  protectedReason?: 'running-session' | 'active-session' | 'keep-sentinel' | 'locked' | 'check-unavailable';
}

export interface WorktreeCleanupCandidatesRequest {
  baseRepo: string;
}

export interface WorktreeCleanupCandidatesResponse {
  baseRepo: string;
  items: WorktreeCleanupCandidate[];
  totalIdleBytes: number;
  safeReclaimableBytes: number;
  isMacOs: boolean;
}

export const WORKTREE_DIRECT_CLEANUP_MAX_PATHS = 200;

export interface WorktreeDirectCleanupRequest {
  baseRepo: string;
  /** Physical paths chosen by the user; strictly re-validated in main process. */
  paths: string[];
  /** Allow removing managed worktrees with unpushed commits (takes Git recovery snapshot first). */
  allowUnpushed?: boolean;
  /** Also delete merged managed local branches (`cindy/*` or `xdt/*`). Default true. */
  deleteMergedBranches?: boolean;
}

export type WorktreeDirectCleanupSkipReason =
  | 'not-managed'
  | 'active-session'
  | 'keep-sentinel'
  | 'locked'
  | 'dirty'
  | 'unpushed'
  | 'missing'
  | 'failed';

export interface WorktreeDirectCleanupItemResult {
  path: string;
  name: string;
  ok: boolean;
  reclaimedBytes: number;
  skippedReason?: WorktreeDirectCleanupSkipReason;
  branchDeleted?: boolean;
}

export interface WorktreeDirectCleanupResult {
  removedCount: number;
  reclaimedBytes: number;
  results: WorktreeDirectCleanupItemResult[];
}

export type WorktreeAutoCleanupDays = 7 | 14 | 30;

export const WORKTREE_AUTO_CLEANUP_DAYS_OPTIONS: readonly WorktreeAutoCleanupDays[] = [7, 14, 30];

export const DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY: Readonly<{
  enabled: boolean;
  idleDays: WorktreeAutoCleanupDays;
  deleteMergedBranches: boolean;
}> = {
  enabled: false,
  idleDays: 14,
  deleteMergedBranches: true,
};

export interface WorktreeAutoCleanupPolicy {
  enabled: boolean;
  idleDays: WorktreeAutoCleanupDays;
  deleteMergedBranches: boolean;
  customized: boolean;
}

export interface WorktreeAutoCleanupPolicyPatch {
  enabled?: boolean;
  idleDays?: WorktreeAutoCleanupDays;
  deleteMergedBranches?: boolean;
}

export interface WorktreeRepoStorageOverview {
  baseRepo: string;
  name: string;
  idleCount: number;
  safeCount: number;
  activeCount: number;
  totalIdleBytes: number;
  safeReclaimableBytes: number;
  safePaths: string[];
}

export interface WorktreeStorageOverviewResponse {
  repos: WorktreeRepoStorageOverview[];
  totalIdleBytes: number;
  safeReclaimableBytes: number;
  unavailableCount?: number;
  isMacOs: boolean;
}

export interface WorkspaceClutterCounts {
  localBranchCount: number;
  cindyBranchCount: number;
  idleWorktreeCount: number;
  failedCleanupCount: number;
}

/**
 * Three-tier progressive cleanup trigger:
 * - L0 'healthy': hidden (zero noise)
 * - L1 'suggest': quiet entry inside the branch popover
 * - L2 'urgent': subtle red dot on the top-right edge of the single capsule (snoozable for 7 days)
 */
export function computeWorkspaceClutterTier(counts: WorkspaceClutterCounts): WorkspaceClutterTier {
  if (
    counts.localBranchCount >= 20 ||
    counts.cindyBranchCount >= 12 ||
    counts.idleWorktreeCount >= 5 ||
    counts.failedCleanupCount >= 1
  ) {
    return 'urgent';
  }
  if (
    counts.localBranchCount >= 8 ||
    counts.cindyBranchCount >= 5 ||
    counts.idleWorktreeCount >= 2
  ) {
    return 'suggest';
  }
  return 'healthy';
}
