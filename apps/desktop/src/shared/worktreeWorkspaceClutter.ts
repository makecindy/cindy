export type WorkspaceClutterTier = 'healthy' | 'suggest' | 'urgent';

export interface WorkspaceClutterRequest {
  baseRepo: string;
}

export interface WorkspaceClutterSummary {
  sizeMeasuredAt?: number;
  countsPartial?: boolean;
  measuredCount?: number;
  localBranchCount: number;
  cindyBranchCount: number;
  worktreeCount: number;
  idleWorktreeCount: number;
  activeWorktreeCount: number;
  failedCleanupCount: number;
  protectedWorktreePaths: string[];
  estimatedIdleBytes?: number;
  tier: WorkspaceClutterTier;
}

export type WorktreeCleanupCategory = 'safe' | 'caution' | 'protected';

export interface WorktreeCleanupCandidate {
  path: string;
  name: string;
  branch?: string;
  unchecked?: boolean;
  managed: boolean;
  category: WorktreeCleanupCategory;
  sizeBytes?: number;
  sizeMeasuredAt?: number;
  sizeApproximate?: boolean;
  dirtyFiles: number;
  unpushedCommits: number;
  merged: boolean;
  hasKeepSentinel: boolean;
  failedRecycle: boolean;
  idleDays: number;
  protectedReason?: 'running-session' | 'active-session' | 'keep-sentinel' | 'locked' | 'check-unavailable';
}

export interface WorktreeCandidateSizeRequest {
  viewId: string;
  path: string;
  refresh?: boolean;
}

export interface WorktreeCandidateSize {
  bytes: number;
  approximate: boolean;
  measuredAt: number;
}

export type WorktreeCurrentSize = Omit<WorktreeCandidateSize, 'approximate'> & { approximate?: boolean };

export interface WorktreeCleanupCandidatesRequest {
  baseRepo: string;
}

export interface WorktreeCleanupCandidatesResponse {
  probesPending?: boolean;
  measuredCount?: number;
  candidateCount?: number;
  nextCursor?: string;
  retryLater?: boolean;
  sizeMeasuredAt?: number;
  baseRepo: string;
  items: WorktreeCleanupCandidate[];
  totalIdleBytes: number;
  safeReclaimableBytes: number;
  isMacOs: boolean;
  usesMultibox?: boolean;
  diskFreeBytes?: number;
  diskTotalBytes?: number;
  mainBranch?: string;
  defaultBranch?: string;
}

export const WORKTREE_DIRECT_CLEANUP_MAX_PATHS = 200;

export interface WorktreeDirectCleanupRequest {
  baseRepo: string;
  paths: string[];
  allowUnpushed?: boolean;
  force?: boolean;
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
  | 'busy'
  | 'file-locked'
  | 'failed';

export interface WorktreeDirectCleanupItemResult {
  path: string;
  name: string;
  ok: boolean;
  reclaimedBytes: number | null;
  skippedReason?: WorktreeDirectCleanupSkipReason;
  branchDeleted?: boolean;
}

export interface WorktreeDirectCleanupResult {
  removedCount: number;
  reclaimedBytes: number | null;
  results: WorktreeDirectCleanupItemResult[];
}

export function addReclaimedWorktreeBytes(total: number | null, bytes: number | null): number | null {
  return total === null || bytes === null ? null : total + bytes;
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
  measuredCount?: number;
  candidateCount?: number;
  nextCursor?: string;
  retryLater?: boolean;
}

export interface WorktreeStorageOverviewResponse {
  probesPending?: boolean;
  sizeMeasuredAt?: number;
  repos: WorktreeRepoStorageOverview[];
  totalIdleBytes: number;
  safeReclaimableBytes: number;
  unavailableCount?: number;
  isMacOs: boolean;
}

export interface WorktreeOpenMultiboxUiRequest {
  baseRepo: string;
}

export type WorktreeOpenMultiboxUiFailureReason =
  | 'invalid-repo'
  | 'unavailable'
  | 'missing-ui'
  | 'failed';

export interface WorktreeOpenMultiboxUiResult {
  ok: boolean;
  reason?: WorktreeOpenMultiboxUiFailureReason;
}

export interface WorkspaceClutterCounts {
  localBranchCount: number;
  cindyBranchCount: number;
  idleWorktreeCount: number;
  failedCleanupCount: number;
}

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

export interface WorktreeStoragePageRequest {
  cursor?: string;
  currentPath?: string;
  forceRefresh?: boolean;
}
