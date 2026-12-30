import type { WorktreeStoragePageRequest } from '../../../desktop/src/shared/worktreeWorkspaceClutter.js';
import { readCandidateWorktreeSize } from '../../../desktop/src/main/worktree/idleWorktreeCleanup.js';
import { admitWorktreeViewPaths, CURRENT_WORKTREE_SIZE_BUDGET_MS, boundedWorktreeProbeSignal, beginWorktreeProbeDemand, cancelWorktreeProbeDemand, withWorktreeProbeEntry } from '../../../desktop/src/main/worktree/worktreeProbeDemand.js';
import { legacyWorktreeCandidates, legacyWorktreeOverview, readWorktreeDiskSnapshot } from '../../../desktop/src/main/worktree/idleWorktreeCleanup.js';
import { legacySessionWorktreeSize } from '../../../desktop/src/main/worktree/sessionWorktreeSizeCore.js';
import { UNMERGED_REQUEST_BUDGET_MS } from '../../../desktop/src/main/worktree/sessionUnmergedCore.js';
import type { WorktreeUnmergedStatusItem, WorktreeUnmergedStatusRequest, WorktreeUnmergedStatusResponse } from '../../../desktop/src/shared/worktreeUnmerged.js';
import { checkoutAdvice } from '../../../desktop/src/main/worktree/checkoutAdviceCore.js';
import { readProjectBinding } from '../../../desktop/src/main/worktree/recoveredProjectCore.js';
import { checkoutRecoveredProject } from '../../../desktop/src/main/worktree/projectCheckoutCore.js';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import {
  getCurrentDbClientSnapshot,
  type CurrentDbClientSnapshot,
} from '../../../desktop/src/main/localDb/client/current.js';
import { listRegisteredProjectPaths } from '../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import {
  hasReadableGitHead,
  readGitHead,
  resolveGitCommonDir,
  type GitHeadInfo,
} from '../../../desktop/src/main/git-context/headReader.js';
import {
  findLiveLinkedWorktreeLive,
  resolveSessionGitDirLive,
  type SessionGitDirResult,
} from '../../../desktop/src/main/git-context/sessionDirResolver.js';
import { isDeviceLinkInvoke } from '../../../desktop/src/main/device-link/invoke-context.js';
import { listAllPrRefs, listPrRefs, listRemoteListablePrRefs, type SessionPrRef } from '../../../desktop/src/main/git-context/prRefsStore.js';
import { GitExecError } from '../../../desktop/src/main/worktree/gitExec.js';
import { isConfirmedNonRepository, isDirectManagedWorktreeChild, isVanishedGitDir, logRepositoryCheckFailure } from '../../../desktop/src/main/worktree/idleWorktreeCleanup.js';
import { assertReadOnlyGitReady, createReadOnlyGitBudget, readOnlyGitExec, type ReadOnlyGitBudget } from '../../../desktop/src/main/worktree/readOnlyGit.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { workdirDiagnosticContext, workdirDiagnosticErrorCode } from '../../../desktop/src/main/workdirDiagnostics.js';
import { runBoundedWorkdirOperation } from '../../../desktop/src/main/workdir-probe-host/index.js';
import { MainProcessWorkdirProbeError } from '../../../desktop/src/main/workdir-probe-host/MainProcessWorkdirProbeClient.js';
import { detectHostWorktreeForRead, type HostBranchSyncReadOptions, type HostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { DetectCwdResp, ListBranchesResp, ListSparseProfilesResp, WorktreeSparseProfileOption } from '../../../desktop/src/main/worktree/types.js';
import type { WorktreeRemovalPreview } from '../../../desktop/src/shared/worktreeRecycle.js';
import type { WorktreeCandidateSize, WorktreeCleanupCandidate, WorktreeCleanupCandidatesResponse, WorktreeRepoStorageOverview, WorktreeStorageOverviewResponse, WorkspaceClutterSummary } from '../../../desktop/src/shared/worktreeWorkspaceClutter.js';
import type { WorktreeProvisioningProgress, WorktreeProvisioningSnapshot } from '../../../desktop/src/shared/worktreeProvisioning.js';
import type { WorktreeBrowseRepository } from '../agent/worktree-browse.js';
import type { BranchSyncRequest, BranchSyncStatus } from '../../../desktop/src/shared/worktreeBranchSync.js';
import type { WorktreeBaseRefreshResult, WorktreeBaseStaleInfo, WorktreeBaseStatus } from '../../../desktop/src/shared/worktreeBaseRefresh.js';
import { branchSyncFailureMessage, parseBranchSyncRequest } from '../../../desktop/src/main/worktree/branchSyncHandlers.js';
import { HostIpcOwnerScopeChangedError } from '../typed-error.mjs';
import {
  readOwnerWorktreeScope,
  resolveMissingOwnedLeaf,
  resolveOwnedDirectory,
  scopeAuthorizesDirectory,
  type HostWorktreeMeta,
  type OwnerStampLike,
} from '../agent/worktree-read-scope.js';

const log = createLogger('host-ipc-git-worktree');
const SESSION_GIT_SCOPE_WARN_INTERVAL_MS = 30_000;
const MAX_SESSION_GIT_SCOPE_WARN_KINDS = 16;
const sessionGitScopeWarnings = new Map<string, { lastAt: number; suppressed: number }>();
let sessionGitScopeWarnEpoch: number | undefined;

function isAlreadyLoggedProbeError(error: unknown): boolean {
  if (error instanceof MainProcessWorkdirProbeError) return true;
  try {
    const code = (error as { code?: unknown } | null)?.code;
    return code === 'WORKDIR_PROBE_TIMEOUT' || code === 'WORKDIR_PROBE_UNAVAILABLE';
  } catch {
    return false;
  }
}

function isAbortError(error: unknown): boolean {
  try {
    return (error as { name?: unknown } | null)?.name === 'AbortError';
  } catch {
    return false;
  }
}

function safeErrorName(error: unknown): string {
  if (error instanceof SyntaxError) return 'SyntaxError';
  if (error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name)) return error.name;
  return typeof error;
}

function logSessionGitScopeFailure(error: unknown, sessionId: string, worktreePath: string): void {
  if (isAbortError(error) || isAlreadyLoggedProbeError(error)) return;
  const epoch = getCurrentDbClientSnapshot()?.clientEpoch;
  if (epoch !== sessionGitScopeWarnEpoch) {
    sessionGitScopeWarnEpoch = epoch;
    sessionGitScopeWarnings.clear();
  }
  const code = isIpcError(error) ? error.code : workdirDiagnosticErrorCode(error);
  const errorName = safeErrorName(error);
  const kind = `${code}:${errorName}`;
  const now = Date.now();
  const state = sessionGitScopeWarnings.get(kind);
  if (state && now >= state.lastAt && now - state.lastAt < SESSION_GIT_SCOPE_WARN_INTERVAL_MS) {
    state.suppressed += 1;
    return;
  }
  sessionGitScopeWarnings.delete(kind);
  sessionGitScopeWarnings.set(kind, { lastAt: now, suppressed: 0 });
  if (sessionGitScopeWarnings.size > MAX_SESSION_GIT_SCOPE_WARN_KINDS) {
    const oldest = sessionGitScopeWarnings.keys().next().value;
    if (oldest !== undefined) sessionGitScopeWarnings.delete(oldest);
  }
  log.warn('session git scope resolution failed; degrading to owner scope', JSON.stringify({
    stage: 'session-git-scope',
    code,
    errorName,
    ...workdirDiagnosticContext(sessionId, worktreePath),
    ...(state?.suppressed ? { suppressed: state.suppressed } : {}),
  }));
}

export interface GitWorktreeLifecycleReads {
  getForSession(
    sessionId: string,
    owner: OwnerStampLike,
    client?: CurrentDbClientSnapshot | null,
  ): Promise<HostWorktreeMeta | null>;
  listAll(owner: OwnerStampLike, client?: CurrentDbClientSnapshot | null): Promise<HostWorktreeMeta[]>;
  browse: HostWorktreeLifecycle['browse'];
  restoreStatus: HostWorktreeLifecycle['restoreStatus'];
  restore: HostWorktreeLifecycle['restore'];
  baseStatus?: HostWorktreeLifecycle['baseStatus'];
  refreshBase?: HostWorktreeLifecycle['refreshBase'];
  branchSyncStatus(request: BranchSyncRequest, options: HostBranchSyncReadOptions): Promise<BranchSyncStatus>;
}

export interface GitWorktreeDeps {
  assertWritable(): void;
  profileHoldGeneration(): number;
  getWorktree(): GitWorktreeLifecycleReads;
  taskProjections?: {
    isTurnRunning(id: string): boolean;
    isLiveTurnRunning(id: string): boolean | undefined;
    isTurnContinuationPending(id: string): boolean;
  };
  listWorktreeProvisioning?(): WorktreeProvisioningSnapshot[];
  isWorktreeTurnRunning?(sessionId: string, worktreePath: string): boolean | Promise<boolean>;
  onWorktreeChanged?(sessionId: string, owner: HostIpcHandlerContext['owner']): void;
  isOwnerCurrent?(stamp: HostIpcHandlerContext['owner']): boolean;
  isOwnerBoundaryPending?(): boolean;
}

interface GitContextRead { workdir: string; head: GitHeadInfo | null }
interface LinkedWorktreeRead { workdir: string; branch: string | null }

interface HostAdmission {
  client: CurrentDbClientSnapshot;
  owner: HostIpcHandlerContext['owner'];
}

export const GIT_WORKTREE_RESULT_FIELDS = {
  'git-context:find-linked-worktree': {
    result: { workdir: 'required', branch: 'required' } satisfies ResultFields<LinkedWorktreeRead>,
  },
  'git-context:get': {
    result: { workdir: 'required', head: 'required' } satisfies ResultFields<GitContextRead>,
    'result.head': { kind: 'required', branch: 'required', shortSha: 'required' } satisfies ResultFields<GitHeadInfo>,
  },
  'git-context:get-for-session': {
    result: { workdir: 'required', head: 'required', source: 'required' } satisfies ResultFields<SessionGitDirResult>,
    'result.head': { kind: 'required', branch: 'required', shortSha: 'required' } satisfies ResultFields<GitHeadInfo>,
  },
  'git-context:pr-refs:list': {
    'result[]': {
      id: 'required', sessionId: 'required', firstSeenAt: 'required', lastSeenAt: 'required',
      provider: 'optional', host: 'optional', owner: 'required', repo: 'required', prNumber: 'required',
      url: 'required', pinned: 'optional', priority: 'optional', manuallyAdded: 'optional',
      removedAt: 'optional', associationSource: 'optional', associationOrigin: 'optional',
    } satisfies ResultFields<SessionPrRef>,
  },
  'git-context:pr-refs:list-all': {
    'result[]': {
      id: 'required', sessionId: 'required', firstSeenAt: 'required', lastSeenAt: 'required',
      provider: 'optional', host: 'optional', owner: 'required', repo: 'required', prNumber: 'required',
      url: 'required', pinned: 'optional', priority: 'optional', manuallyAdded: 'optional',
      removedAt: 'optional', associationSource: 'optional', associationOrigin: 'optional',
    } satisfies ResultFields<SessionPrRef>,
  },
  'worktree:base-status': {
    'result|0': { state: 'required' } satisfies ResultFields<Extract<WorktreeBaseStatus, { state: 'fresh' }>>,
    'result|1': {
      state: 'required', staleBase: 'required', sourceBranch: 'required', branch: 'required', name: 'required',
      pendingCommit: 'optional',
    } satisfies ResultFields<Extract<WorktreeBaseStatus, { state: 'stale' }>>,
    'result|1.staleBase': {
      code: 'required', legacyReason: 'optional', remote: 'optional', remoteBranch: 'optional',
      targetRef: 'optional', baseCommit: 'optional', errorSummary: 'optional', recordedAt: 'required',
    } satisfies ResultFields<WorktreeBaseStaleInfo>,
  },
  'worktree:branch-sync-status': {
    result: {
      branch: 'required', remote: 'optional', remoteBranch: 'optional', remoteRef: 'optional',
      remoteOnly: 'required', ahead: 'required', behind: 'required', dirtyFiles: 'required',
      checkoutPath: 'optional', blocked: 'optional', divergedConflict: 'optional',
      divergedConflictFiles: 'optional', inProgressOp: 'optional',
    } satisfies ResultFields<BranchSyncStatus>,
  },
  'worktree:cleanup-candidates': {
    result: {
      baseRepo: 'required', items: 'required', totalIdleBytes: 'required',
      safeReclaimableBytes: 'required', isMacOs: 'required', usesMultibox: 'optional',
      diskFreeBytes: 'optional', diskTotalBytes: 'optional', mainBranch: 'optional',
      defaultBranch: 'optional',
    } satisfies ResultFields<Omit<WorktreeCleanupCandidatesResponse, 'sizeMeasuredAt' | 'probesPending' | 'measuredCount' | 'candidateCount' | 'nextCursor' | 'retryLater'>>,
    'result.items[]': {
      path: 'required', name: 'required', branch: 'optional', managed: 'required', category: 'required',
      sizeBytes: 'optional', sizeApproximate: 'optional', dirtyFiles: 'required', unpushedCommits: 'required',
      merged: 'required', hasKeepSentinel: 'required', failedRecycle: 'required', idleDays: 'required',
      protectedReason: 'optional',
    } satisfies ResultFields<Omit<WorktreeCleanupCandidate, 'unchecked' | 'sizeMeasuredAt'>>,
  },
  'worktree:cleanup-candidates:v2': {
    result: {
      sizeMeasuredAt: 'optional', probesPending: 'optional',
      baseRepo: 'required', items: 'required', totalIdleBytes: 'required',
      safeReclaimableBytes: 'required', isMacOs: 'required', usesMultibox: 'optional',
      diskFreeBytes: 'optional', diskTotalBytes: 'optional', mainBranch: 'optional',
      defaultBranch: 'optional',
    } satisfies ResultFields<Omit<WorktreeCleanupCandidatesResponse, 'measuredCount' | 'candidateCount' | 'nextCursor' | 'retryLater'>>,
    'result.items[]': {
      path: 'required', name: 'required', branch: 'optional', managed: 'required', category: 'required',
      sizeBytes: 'optional', sizeApproximate: 'optional', dirtyFiles: 'required', unpushedCommits: 'required',
      merged: 'required', hasKeepSentinel: 'required', failedRecycle: 'required', idleDays: 'required',
      protectedReason: 'optional',
    } satisfies ResultFields<Omit<WorktreeCleanupCandidate, 'unchecked' | 'sizeMeasuredAt'>>,
  },
  'worktree:cleanup-candidates:v3': {
    result: {
      sizeMeasuredAt: 'optional', probesPending: 'optional', measuredCount: 'optional', candidateCount: 'optional', nextCursor: 'optional', retryLater: 'optional',
      baseRepo: 'required', items: 'required', totalIdleBytes: 'required',
      safeReclaimableBytes: 'required', isMacOs: 'required', usesMultibox: 'optional',
      diskFreeBytes: 'optional', diskTotalBytes: 'optional', mainBranch: 'optional',
      defaultBranch: 'optional',
    } satisfies ResultFields<WorktreeCleanupCandidatesResponse>,
    'result.items[]': {
      path: 'required', name: 'required', branch: 'optional', managed: 'required', category: 'required',
      sizeBytes: 'optional', sizeApproximate: 'optional', dirtyFiles: 'required', unpushedCommits: 'required',
      merged: 'required', hasKeepSentinel: 'required', failedRecycle: 'required', idleDays: 'required',
      protectedReason: 'optional', unchecked: 'optional', sizeMeasuredAt: 'optional',
    } satisfies ResultFields<WorktreeCleanupCandidate>,
  },
  'worktree:detect-cwd': {
    result: {
      isGitRepo: 'required', isInsideWorktree: 'required', gitInstalled: 'required',
      currentBranch: 'optional', repoRoot: 'optional', supportsRecoveryKeyDiscard: 'optional',
      supportsCheckout: 'optional', supportsOnDemand: 'optional', recommendOnDemand: 'optional',
    } satisfies ResultFields<DetectCwdResp>,
  },
  'worktree:list-branches': {
    result: {
      branches: 'required', current: 'required', remoteDefaultBranch: 'optional',
    } satisfies ResultFields<ListBranchesResp & { remoteDefaultBranch?: string }>,
  },
  'worktree:list-sparse-profiles': {
    result: {
      profiles: 'required', defaultProfile: 'optional',
    } satisfies ResultFields<ListSparseProfilesResp>,
    'result.profiles[]': {
      id: 'required', label: 'optional', summary: 'optional', pathCount: 'required',
    } satisfies ResultFields<WorktreeSparseProfileOption>,
  },
  'worktree:provisioning:list': {
    'result[]': {
      sessionId: 'required', status: 'required', stage: 'optional', name: 'optional', startedAt: 'required',
      progress: 'optional', error: 'optional', interruptedOnRestart: 'optional',
    } satisfies ResultFields<WorktreeProvisioningSnapshot>,
    'result[].progress': {
      phase: 'required', percent: 'optional', filesDone: 'optional', filesTotal: 'optional', bytesText: 'optional',
    } satisfies ResultFields<WorktreeProvisioningProgress>,
  },
  'worktree:candidate-size:v1': {
    result: { bytes: 'required', approximate: 'required', measuredAt: 'required' } satisfies ResultFields<WorktreeCandidateSize>,
  },
  'worktree:current-size:v1': {
    result: { bytes: 'required', measuredAt: 'required' },
  },
  'worktree:current-size:v2': {
    result: { bytes: 'required', approximate: 'required', measuredAt: 'required' } satisfies ResultFields<WorktreeCandidateSize>,
  },
  'worktree:unmerged-status:v1': {
    result: { items: 'required' } satisfies ResultFields<WorktreeUnmergedStatusResponse>,
    'result.items[]': { sessionId: 'required', state: 'required' } satisfies ResultFields<WorktreeUnmergedStatusItem>,
  },
  'worktree:refresh-base': {
    'result|0': {
      ok: 'required', status: 'required', previousCommit: 'optional', currentCommit: 'optional',
      updatedCommits: 'optional', targetRef: 'optional',
    } satisfies ResultFields<Extract<WorktreeBaseRefreshResult, { ok: true }>>,
    'result|1': {
      ok: 'required', status: 'required', staleBase: 'required',
    } satisfies ResultFields<Extract<WorktreeBaseRefreshResult, { status: 'fetch-failed' }>>,
    'result|1.staleBase': {
      code: 'required', legacyReason: 'optional', remote: 'optional', remoteBranch: 'optional',
      targetRef: 'optional', baseCommit: 'optional', errorSummary: 'optional', recordedAt: 'required',
    } satisfies ResultFields<WorktreeBaseStaleInfo>,
    'result|2': {
      ok: 'required', status: 'required', blockedReason: 'required', targetRef: 'optional',
      remoteCommit: 'optional', currentCommit: 'optional', behindCommits: 'optional', aheadCommits: 'optional',
    } satisfies ResultFields<Extract<WorktreeBaseRefreshResult, { status: 'fetched-not-fast-forwarded' }>>,
  },
  'worktree:removal-preview': {
    result: {
      hasWorktree: 'required', dirty: 'required', state: 'optional', orphanRebaseHead: 'optional',
      unmerged: 'optional',
    } satisfies ResultFields<Omit<WorktreeRemovalPreview, 'canDiscardChanges'>>,
  },
  'worktree:checkout-recovered': { result: { ok: 'required' } },
  'worktree:restore-for-session': { result: { ok: 'required', snapshotApplied: 'optional', reason: 'optional' } },
  'worktree:restore-status': {
    'result|0': { state: 'required' },
    'result|1': { state: 'required', worktreePath: 'required', hasSnapshot: 'optional' },
    'result|2': { state: 'required', worktreePath: 'required', hasSnapshot: 'required' },
    'result|3': { state: 'required', worktreePath: 'required' },
  },
  'worktree:storage-overview': {
    result: {
      repos: 'required', totalIdleBytes: 'required', safeReclaimableBytes: 'required', unavailableCount: 'optional', isMacOs: 'required',
    } satisfies ResultFields<Omit<WorktreeStorageOverviewResponse, 'sizeMeasuredAt' | 'probesPending'>>,
    'result.repos[]': {
      baseRepo: 'required', name: 'required', idleCount: 'required', safeCount: 'required',
      activeCount: 'required', totalIdleBytes: 'required', safeReclaimableBytes: 'required', safePaths: 'required',
    } satisfies ResultFields<Omit<WorktreeRepoStorageOverview, 'measuredCount' | 'candidateCount' | 'nextCursor' | 'retryLater'>>,
  },
  'worktree:storage-overview:v2': {
    result: {
      sizeMeasuredAt: 'optional', probesPending: 'optional',
      repos: 'required', totalIdleBytes: 'required', safeReclaimableBytes: 'required', unavailableCount: 'optional', isMacOs: 'required',
    } satisfies ResultFields<WorktreeStorageOverviewResponse>,
    'result.repos[]': {
      baseRepo: 'required', name: 'required', idleCount: 'required', safeCount: 'required',
      activeCount: 'required', totalIdleBytes: 'required', safeReclaimableBytes: 'required', safePaths: 'required',
    } satisfies ResultFields<Omit<WorktreeRepoStorageOverview, 'measuredCount' | 'candidateCount' | 'nextCursor' | 'retryLater'>>,
  },
  'worktree:storage-overview:v3': {
    result: {
      sizeMeasuredAt: 'optional', probesPending: 'optional',
      repos: 'required', totalIdleBytes: 'required', safeReclaimableBytes: 'required', unavailableCount: 'optional', isMacOs: 'required',
    } satisfies ResultFields<WorktreeStorageOverviewResponse>,
    'result.repos[]': {
      baseRepo: 'required', name: 'required', idleCount: 'required', safeCount: 'required',
      measuredCount: 'optional', candidateCount: 'optional', nextCursor: 'optional', retryLater: 'optional',
      activeCount: 'required', totalIdleBytes: 'required', safeReclaimableBytes: 'required', safePaths: 'required',
    } satisfies ResultFields<WorktreeRepoStorageOverview>,
  },
  'worktree:suggest-name': { result: { name: 'required' } },
  'worktree:workspace-clutter-summary': {
    result: {
      localBranchCount: 'required', cindyBranchCount: 'required', worktreeCount: 'required',
      idleWorktreeCount: 'required', activeWorktreeCount: 'required', failedCleanupCount: 'required',
      protectedWorktreePaths: 'required', estimatedIdleBytes: 'optional', tier: 'required',
    } satisfies ResultFields<Omit<WorkspaceClutterSummary, 'sizeMeasuredAt' | 'measuredCount' | 'countsPartial'>>,
  },
  'worktree:workspace-clutter-summary:v2': {
    result: {
      sizeMeasuredAt: 'optional',
      localBranchCount: 'required', cindyBranchCount: 'required', worktreeCount: 'required',
      idleWorktreeCount: 'required', activeWorktreeCount: 'required', failedCleanupCount: 'required',
      protectedWorktreePaths: 'required', estimatedIdleBytes: 'optional', tier: 'required',
    } satisfies ResultFields<Omit<WorkspaceClutterSummary, 'measuredCount' | 'countsPartial'>>,
  },
  'worktree:workspace-clutter-summary:v3': {
    result: {
      sizeMeasuredAt: 'optional', measuredCount: 'optional', countsPartial: 'optional',
      localBranchCount: 'required', cindyBranchCount: 'required', worktreeCount: 'required',
      idleWorktreeCount: 'required', activeWorktreeCount: 'required', failedCleanupCount: 'required',
      protectedWorktreePaths: 'required', estimatedIdleBytes: 'optional', tier: 'required',
    } satisfies ResultFields<WorkspaceClutterSummary>,
  },
  'worktree:get-for-session': {
    result: {
      sessionId: 'required', name: 'required', path: 'required', baseRepo: 'required', branch: 'required',
      sourceBranch: 'required', createdAt: 'required', generation: 'optional', recoveryKey: 'optional',
      quarantinePath: 'optional', backgroundCheckoutPending: 'optional', ephemeral: 'optional',
      pendingCommit: 'optional', creationMs: 'optional', sparseProfile: 'optional', multibox: 'optional', multiboxEnv: 'optional', pendingSessionTransfer: 'optional',
      ownerStamp: 'optional',
    } satisfies ResultFields<HostWorktreeMeta>,
    'result.pendingSessionTransfer': { sessionId: 'required', delegationId: 'required', requestingBotId: 'required' },
    'result.ownerStamp': { dataOwnerId: 'required' },
  },
  'worktree:list-all': {
    'result[]': {
      sessionId: 'required', name: 'required', path: 'required', baseRepo: 'required', branch: 'required',
      sourceBranch: 'required', createdAt: 'required', generation: 'optional', recoveryKey: 'optional',
      quarantinePath: 'optional', backgroundCheckoutPending: 'optional', ephemeral: 'optional',
      pendingCommit: 'optional', creationMs: 'optional', sparseProfile: 'optional', multibox: 'optional', multiboxEnv: 'optional', pendingSessionTransfer: 'optional',
      ownerStamp: 'optional',
    } satisfies ResultFields<HostWorktreeMeta>,
    'result[].pendingSessionTransfer': { sessionId: 'required', delegationId: 'required', requestingBotId: 'required' },
    'result[].ownerStamp': { dataOwnerId: 'required' },
  },
} satisfies HostIpcResultFields;

function normalizePrRefs(rows: SessionPrRef[]): SessionPrRef[] {
  return rows.map(row => ({ ...row, pinned: Boolean(row.pinned), manuallyAdded: Boolean(row.manuallyAdded) }));
}

export function gitWorktreeIpcBindings(deps: GitWorktreeDeps): Record<string, HostIpcBinding> {
  return gitWorktreeAccess(deps).bindings;
}

export function gitWorktreeRepositoryAccess(deps: GitWorktreeDeps) {
  const { withRepository, authorizeGitDir } = gitWorktreeAccess(deps);
  return { withRepository, authorizeGitDir };
}

function gitWorktreeAccess(deps: GitWorktreeDeps) {
  const isOwnerCurrent = deps.isOwnerCurrent ?? (stamp => {
    const now = getActiveDataOwnerPushStamp();
    return now.dataOwnerId === stamp.dataOwnerId && now.ownerGeneration === stamp.ownerGeneration;
  });
  const isOwnerBoundaryPending = deps.isOwnerBoundaryPending ?? isAppSessionBoundaryPending;

  function assertCurrent(ctx: HostIpcHandlerContext) {
    if (!ctx.owner.dataOwnerId || !isOwnerCurrent(ctx.owner) || isOwnerBoundaryPending()) {
      throwIpcError('OWNER_CHANGED', 'Git request belongs to an inactive account');
    }
    ctx.signal.throwIfAborted();
  }

  function requireWorkdir(value: unknown): string {
    if (typeof value !== 'string' || value === '' || value.length > 32768
      || value.includes('\0') || !path.isAbsolute(value)) {
      throwIpcError('INVALID_PARAMS', 'Invalid workdir');
    }
    return value;
  }

  function requireSessionId(value: unknown): string {
    if (typeof value !== 'string' || value === '' || value.length > 512) {
      throwIpcError('INVALID_PARAMS', 'Invalid session id');
    }
    return value;
  }

  function optionalText(value: unknown, field: string): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || value.length > 32768) throwIpcError('INVALID_PARAMS', `Invalid ${field}`);
    return value;
  }

  async function read<T>(
    ctx: HostIpcHandlerContext,
    run: (admission: HostAdmission) => Promise<T> | T,
  ): Promise<T> {
    assertCurrent(ctx);
    const client = getCurrentDbClientSnapshot();
    if (!client) {
      throwIpcError('PERMISSION_DENIED', 'No active account owns this request');
    }
    if (client.userId !== ctx.owner.dataOwnerId) {
      throwIpcError('OWNER_CHANGED', 'Git request belongs to an inactive account');
    }
    const admission: HostAdmission = { client, owner: ctx.owner };
    try {
      return await run(admission);
    } finally {
      assertCurrent(ctx);
      if (getCurrentDbClientSnapshot() !== client) {
        throwIpcError('OWNER_CHANGED', 'Git request belongs to an inactive account');
      }
    }
  }

  function budgetFor(ctx: HostIpcHandlerContext): ReadOnlyGitBudget {
    return createReadOnlyGitBudget({ signal: ctx.signal, timeoutMs: 10_000 });
  }

  async function authorizedDirectory(
    value: unknown,
    ctx: HostIpcHandlerContext,
    admission: HostAdmission,
  ): Promise<{ physical: string; scope: Awaited<ReturnType<typeof readOwnerWorktreeScope>> }> {
    const requested = requireWorkdir(value);
    const scope = await readOwnerWorktreeScope(admission.client, ctx.signal);
    const physical = await resolveOwnedDirectory(requested, scope);
    if (!physical) throwIpcError('PERMISSION_DENIED', 'Directory is outside this account projects');
    ctx.signal.throwIfAborted();
    return { physical, scope };
  }

  function authorizeGitDir(scope: Awaited<ReturnType<typeof readOwnerWorktreeScope>>) {
    return async (gitDir: string): Promise<boolean> => {
      if (!(await scopeAuthorizesDirectory(scope, gitDir))) return false;
      const commonDir = await runBoundedWorkdirOperation(gitDir, 'git-common-dir:' + gitDir, 5_000, () => resolveGitCommonDir(gitDir))
        .catch(() => null);
      return commonDir !== null && scopeAuthorizesDirectory(scope, commonDir);
    };
  }

  async function sessionGitScope(
    sessionId: string,
    scope: Awaited<ReturnType<typeof readOwnerWorktreeScope>>,
    owner: OwnerStampLike,
  ) {
    const row = scope.sessions.get(sessionId);
    if (!row?.worktreePath || !path.isAbsolute(row.worktreePath)) return scope;
    try {
      return await deps.getWorktree().browse.sessionGitScope(sessionId, { scope, owner });
    } catch (error) {
      scope.signal?.throwIfAborted();
      logSessionGitScopeFailure(error, sessionId, row.worktreePath);
      return scope;
    }
  }

  async function repoInsideScope(
    workdir: string,
    scope: Awaited<ReturnType<typeof readOwnerWorktreeScope>>,
    shared: ReadOnlyGitBudget,
  ): Promise<boolean> {
    try {
      const { stdout } = await readOnlyGitExec(
        ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], workdir, shared,
      );
      const dirs = stdout.replace(/\r?\n$/, '').split(/\r?\n/);
      if (dirs.length === 2 && dirs.every(dir => path.isAbsolute(dir))
        && (await Promise.all(dirs.map(dir => scopeAuthorizesDirectory(scope, dir)))).every(Boolean)) return true;
      throwIpcError('PERMISSION_DENIED', 'Directory is outside this account projects');
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr ?? '';
      if (/not a git repository/i.test(stderr)) return false;
      throw error;
    }
  }

  async function browseRepository(
    physical: string,
    scope: Awaited<ReturnType<typeof readOwnerWorktreeScope>>,
    budget: ReadOnlyGitBudget,
    onUnavailable?: () => void,
    onVanishedGitDir?: (physical: string) => void,
  ): Promise<WorktreeBrowseRepository | null> {
    let output: string;
    try {
      ({ stdout: output } = await readOnlyGitExec(
        ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel'],
        physical, budget,
      ));
    } catch (error) {
      if (onUnavailable && error instanceof GitExecError) {
        if (!(await isConfirmedNonRepository(error, physical, budget.signal))) {
          if (!budget.signal?.aborted) logRepositoryCheckFailure(error);
          onUnavailable();
        }
        return null;
      }
      if (onVanishedGitDir && isVanishedGitDir(error)) {
        logRepositoryCheckFailure(error);
        onVanishedGitDir(physical);
        return null;
      }
      if (/not a git repository/i.test((error as { stderr?: string }).stderr ?? '')) return null;
      throw error;
    }
    const dirs = output.replace(/\r?\n$/, '').split(/\r?\n/);
    if (dirs.length !== 3 || !dirs.every(dir => path.isAbsolute(dir))) {
      throwIpcError('PERMISSION_DENIED', 'Cannot determine the repository directories');
    }
    const [gitDir, commonDir, root] = await Promise.all(dirs.map(dir => resolveOwnedDirectory(dir, scope)));
    if (!gitDir || !commonDir || !root) {
      throwIpcError('PERMISSION_DENIED', 'Repository is outside this account projects');
    }
    return { physical, gitDir, commonDir, root };
  }

  async function browseScope(
    ctx: HostIpcHandlerContext,
    admission: HostAdmission,
    options?: { allowRegisteredProjects?: boolean; signal?: AbortSignal },
  ) {
    const readBudget = budgetFor(ctx);
    const signal = options?.signal ? AbortSignal.any([ctx.signal, options.signal]) : ctx.signal;
    const budget = { ...readBudget, signal };
    const scope = await readOwnerWorktreeScope(admission.client, signal);
    if (options?.allowRegisteredProjects) {
      const registered = await listRegisteredProjectPaths(admission.client.client);
      signal.throwIfAborted();
      scope.roots = [...new Set([...scope.roots, ...registered.filter(dir => path.isAbsolute(dir)).map(dir => path.resolve(dir))])];
    }
    const backgroundGitBudget = () => createReadOnlyGitBudget({
      assertBeforeSpawn: () => {
        if (!isOwnerCurrent(ctx.owner) || isOwnerBoundaryPending() || getCurrentDbClientSnapshot() !== admission.client) {
          throwIpcError('OWNER_CHANGED', 'Git request belongs to an inactive account');
        }
      },
    });
    const mayReadCheckout = deps.getWorktree().browse.checkoutAdmission({ scope: { ...scope, signal: undefined }, owner: admission.owner });
    const assertCheckout = async (physical: string, activeSignal: AbortSignal) => {
      activeSignal.throwIfAborted();
      if (!(await mayReadCheckout(physical))) {
        throwIpcError('PERMISSION_DENIED', 'Directory is outside this account projects');
      }
      activeSignal.throwIfAborted();
    };
    const readRepository = async (physical: string, scanSignal?: AbortSignal, onUnavailable?: () => void, onVanishedGitDir?: (physical: string) => void) => {
      const activeSignal = scanSignal ?? signal;
      const scanBudget = scanSignal ? { ...backgroundGitBudget(), signal: scanSignal } : budget;
      await assertCheckout(physical, activeSignal);
      const repo = await browseRepository(physical, { ...scope, signal: activeSignal }, scanBudget, onUnavailable, onVanishedGitDir);
      if (repo && repo.root !== physical) await assertCheckout(repo.root, activeSignal);
      return repo;
    };
    const resolveCheckout = async (candidate: string, scanSignal?: AbortSignal, onUnavailable?: () => void, onVanishedGitDir?: (physical: string) => void) => {
      const activeSignal = scanSignal ?? signal;
      activeSignal.throwIfAborted();
      const physical = path.isAbsolute(candidate) ? await resolveOwnedDirectory(candidate, { ...scope, signal: activeSignal }) : null;
      if (!physical) {
        onUnavailable?.();
        return null;
      }
      try {
        return await readRepository(physical, scanSignal, onUnavailable, onVanishedGitDir);
      } catch (error) {
        if (!isIpcError(error) || error.code !== 'PERMISSION_DENIED') throw error;
        onUnavailable?.();
        return null;
      }
    };
    const resolveMissingCheckout = async (candidate: string, scanSignal?: AbortSignal) => {
      const activeSignal = scanSignal ?? signal;
      const physical = await resolveMissingOwnedLeaf(candidate, { ...scope, signal: activeSignal });
      if (!physical || !(await mayReadCheckout(physical))) return null;
      activeSignal.throwIfAborted();
      return physical;
    };
    return { scope, budget, backgroundGitBudget, owner: admission.owner, readRepository, resolveCheckout, resolveMissingCheckout };
  }

  async function withRepository<T>(
    args: readonly unknown[],
    ctx: HostIpcHandlerContext,
    run: (repo: WorktreeBrowseRepository, input: Awaited<ReturnType<typeof browseScope>>) => Promise<T>,
    options?: { allowRegisteredProjects?: boolean; signal?: AbortSignal },
  ): Promise<T> {
    return read(ctx, async (admission) => {
      const requested = requireWorkdir((args[0] as { baseRepo?: unknown }).baseRepo);
      const input = await browseScope(ctx, admission, options);
      const physical = await resolveOwnedDirectory(requested, input.scope);
      if (!physical) throwIpcError('PERMISSION_DENIED', 'Directory is outside this account projects');
      const repo = await input.readRepository(physical);
      if (!repo) throwIpcError('INVALID_PARAMS', 'Directory is not in a Git worktree');
      return run(repo, input);
    });
  }

  async function scanPrimaryRepo(
    repo: WorktreeBrowseRepository,
    input: Awaited<ReturnType<typeof browseScope>>,
  ) {
    const primary = repo.commonDir === repo.gitDir ? repo
      : await input.resolveCheckout(path.dirname(repo.commonDir));
    if (!primary || primary.commonDir !== repo.commonDir || primary.gitDir !== repo.commonDir) return null;
    const unverifiable = new Map<string, string>();
    const lostManagedGitLink = async (candidate: string, checkout: WorktreeBrowseRepository, scanSignal?: AbortSignal) => {
      if (checkout.root !== primary.root || checkout.gitDir !== repo.commonDir
        || !isDirectManagedWorktreeChild(primary.root, checkout.physical)) return false;
      const entry = await runBoundedWorkdirOperation(candidate, 'worktree-entry-lstat:' + candidate, 5_000, () => lstat(candidate))
        .catch(() => null);
      return entry?.isDirectory() === true
        && await input.resolveMissingCheckout(path.join(checkout.physical, '.git'), scanSignal) !== null;
    };
    return {
      root: primary.root,
      input: {
        ...input,
        async resolveCheckout(candidate: string, scanSignal?: AbortSignal) {
          unverifiable.delete(candidate);
          const checkout = await input.resolveCheckout(candidate, scanSignal, undefined, physical => { unverifiable.set(candidate, physical); });
          if (checkout?.commonDir !== repo.commonDir) return null;
          if (checkout.physical === checkout.root) return checkout;
          if (await lostManagedGitLink(candidate, checkout, scanSignal)) unverifiable.set(candidate, checkout.physical);
          return null;
        },
        unverifiableCheckout: (candidate: string) => unverifiable.get(candidate),
        async resolveMissingCheckout(candidate: string, scanSignal?: AbortSignal) {
          if (!path.isAbsolute(candidate) || !isDirectManagedWorktreeChild(primary.root, candidate)) return null;
          const physical = await input.resolveMissingCheckout(candidate, scanSignal);
          return physical && isDirectManagedWorktreeChild(primary.root, physical) ? physical : null;
        },
      },
    };
  }

  const storageOwner = (ctx: HostIpcHandlerContext) => JSON.stringify([ctx.owner.dataOwnerId, ctx.owner.ownerGeneration]);

  const cleanupCandidates = (args: readonly unknown[], ctx: HostIpcHandlerContext, includeSizeTimestamp: boolean) => {
    assertCurrent(ctx);
    const query = args[0] as { baseRepo: string; viewId?: string; cacheOnly?: boolean; refreshSizes?: boolean; sizesStale?: boolean } & WorktreeStoragePageRequest;
    const viewId = includeSizeTimestamp ? query.viewId : undefined;
    if (includeSizeTimestamp && query.cacheOnly) {
      return read(ctx, async (admission) => {
        if (viewId) {
          cancelWorktreeProbeDemand(storageOwner(ctx), viewId);
          return readWorktreeDiskSnapshot(query.baseRepo, false);
        }
        const scope = await readOwnerWorktreeScope(admission.client, ctx.signal);
        const dir = await resolveOwnedDirectory(requireWorkdir(query.baseRepo), scope);
        const mayReadCheckout = deps.getWorktree().browse.checkoutAdmission({ scope, owner: admission.owner });
        if (!dir || !(await mayReadCheckout(dir))) throwIpcError('PERMISSION_DENIED', 'Directory is outside this account projects');
        return readWorktreeDiskSnapshot(dir);
      });
    }
    const demand = viewId ? beginWorktreeProbeDemand(storageOwner(ctx), viewId) : boundedWorktreeProbeSignal();
    if (demand?.aborted) return readWorktreeDiskSnapshot(query.baseRepo, false);
    return withWorktreeProbeEntry('candidates', () => withRepository(args, ctx, async (repo, input) => {
      const scan = await scanPrimaryRepo(repo, input);
      if (!scan) throwIpcError('PERMISSION_DENIED', 'Primary worktree is outside this account projects');
      const listing = await deps.getWorktree().browse.cleanupCandidates(scan.root, scan.input, includeSizeTimestamp,
        viewId ? 'deferred' : 'background',
        includeSizeTimestamp && query.sizesStale === true, demand, false, { cursor: query.cursor, currentPath: query.currentPath, forceRefresh: query.forceRefresh ?? (viewId === undefined && query.refreshSizes === true) });
      if (viewId) admitWorktreeViewPaths(storageOwner(ctx), viewId, listing.items.map(item => item.path));
      return listing;
    }, { signal: demand }));
  };

  const workspaceClutterSummary = (args: readonly unknown[], ctx: HostIpcHandlerContext, includeSizeTimestamp: boolean) =>
    read(ctx, async admission => {
      const requested = path.resolve(requireWorkdir((args[0] as { baseRepo: string }).baseRepo));
      const [scope, registeredProjects] = await Promise.all([
        readOwnerWorktreeScope(admission.client, ctx.signal),
        listRegisteredProjectPaths(admission.client.client),
      ]);
      const summary = await deps.getWorktree().browse.registeredClutter(requested, { scope, owner: admission.owner }, registeredProjects);
      if (!summary) throwIpcError('PERMISSION_DENIED', 'Directory is outside this account projects');
      if (includeSizeTimestamp) return summary;
      const { countsPartial: _partial, measuredCount: _count, sizeMeasuredAt: _time, ...legacy } = summary;
      return { ...legacy, tier: 'healthy' as const };
    });

  const storageOverview = (args: readonly unknown[], ctx: HostIpcHandlerContext, includeSizeTimestamp: boolean, scoped = false) => withWorktreeProbeEntry('overview', () => read(ctx, async (admission) => {
    const viewId = includeSizeTimestamp && typeof args[2] === 'string' ? args[2] : undefined;
    if (includeSizeTimestamp && args[1] === true) {
      if (viewId) cancelWorktreeProbeDemand(storageOwner(ctx), viewId);
      return { repos: [], totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: process.platform === 'darwin' };
    }
    const demand = viewId ? beginWorktreeProbeDemand(storageOwner(ctx), viewId) : boundedWorktreeProbeSignal();
    const requestedRepo = includeSizeTimestamp && typeof args[3] === 'string' ? requireWorkdir(args[3]) : undefined;
    const unchecked = { repos: [], unavailableCount: 1, totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: process.platform === 'darwin' };
    if (scoped && !requestedRepo) return unchecked;
    const input = await browseScope(ctx, admission, { allowRegisteredProjects: requestedRepo !== undefined, signal: demand });
    const repos = new Map<string, typeof input>();
    const commonDirs = new Set<string>();
    for (const dir of requestedRepo ? [requestedRepo] : input.scope.roots) {
      if (demand.aborted) {
        if (repos.size === 0) return unchecked;
        break;
      }
      let unavailable = false;
      const repo = await input.resolveCheckout(dir, undefined, requestedRepo ? () => { unavailable = true; } : undefined);
      if (unavailable) return unchecked;
      if (!repo || commonDirs.has(repo.commonDir)) continue;
      const scan = await scanPrimaryRepo(repo, input);
      if (!scan) {
        if (requestedRepo) return unchecked;
        continue;
      }
      commonDirs.add(repo.commonDir);
      repos.set(scan.root, scan.input);
      if (repos.size === (demand ? 1 : 24)) break;
    }
    return deps.getWorktree().browse.storageOverview(repos, includeSizeTimestamp, 'background', demand,
      (args[4] as WorktreeStoragePageRequest | undefined) ?? { forceRefresh: !viewId && args[0] === true });
  }));

  const currentSize = (args: readonly unknown[], ctx: HostIpcHandlerContext) => read(ctx, async admission => {
    const { sessionId, viewId, cancel } = args[0] as { sessionId: string; viewId: string; cancel?: boolean };
    if (cancel) {
      cancelWorktreeProbeDemand(storageOwner(ctx), viewId);
      return null;
    }
    const signal = AbortSignal.any([ctx.signal, beginWorktreeProbeDemand(storageOwner(ctx), viewId, CURRENT_WORKTREE_SIZE_BUDGET_MS)]);
    if (signal.aborted) return null;
    const scope = await readOwnerWorktreeScope(admission.client, signal);
    return withWorktreeProbeEntry('current-size', () =>
      deps.getWorktree().browse.currentSize(sessionId, { scope, owner: admission.owner, client: admission.client }, signal,
        () => isOwnerCurrent(ctx.owner) && !isOwnerBoundaryPending()));
  });

  const bindings: Record<string, HostIpcBinding> = {
    'git-context:find-linked-worktree': (args, ctx) => read(ctx, async (admission) => {
      const body = (args[0] ?? {}) as { sessionId?: unknown };
      const sessionId = requireSessionId(body.sessionId);
      const shared = budgetFor(ctx);
      const scope = await readOwnerWorktreeScope(admission.client, ctx.signal);
      if (!scope.sessions.has(sessionId)) return null;
      const gitScope = await sessionGitScope(sessionId, scope, admission.owner);
      return findLiveLinkedWorktreeLive(sessionId, {
        authorizeDir: async (dir) => (await scopeAuthorizesDirectory(scope, dir)) && !ctx.signal.aborted,
        authorizeGitDir: authorizeGitDir(gitScope),
        detect: (dir) => detectHostWorktreeForRead(dir, shared),
        signal: shared.signal,
      });
    }),
    'git-context:get': (args, ctx) => read(ctx, async (admission) => {
      const shared = budgetFor(ctx);
      const { physical, scope } = await authorizedDirectory(args[0], ctx, admission);
      const insideRepo = await repoInsideScope(physical, scope, shared);
      return {
        workdir: physical,
        head: insideRepo
          ? await readGitHead(physical, { authorizeGitDir: authorizeGitDir(scope) })
          : null,
      };
    }),
    'git-context:get-for-session': (args, ctx) => read(ctx, async (admission) => {
      const body = (args[0] ?? {}) as {
        sessionId?: unknown; workingDir?: unknown; worktreePath?: unknown; remoteHostId?: unknown;
      };
      const sessionId = requireSessionId(body.sessionId);
      if (optionalText(body.remoteHostId, 'remoteHostId')) return { workdir: null, head: null, source: null };
      const shared = budgetFor(ctx);
      const scope = await readOwnerWorktreeScope(admission.client, ctx.signal);
      const row = scope.sessions.get(sessionId);
      if (!row) return { workdir: null, head: null, source: null };
      const gitScope = await sessionGitScope(sessionId, scope, admission.owner);
      return resolveSessionGitDirLive({
        sessionId,
        fallbackWorktreePath: row.worktreePath,
        fallbackWorkingDir: row.workingDir,
      }, {
        authorizeDir: async (dir) => (await scopeAuthorizesDirectory(scope, dir)) && !ctx.signal.aborted,
        authorizeGitDir: authorizeGitDir(gitScope),
        detect: (dir) => detectHostWorktreeForRead(dir, shared),
        signal: shared.signal,
      });
    }),
    'git-context:pr-refs:list': (args, ctx) => read(ctx, (admission) => {
      const sessionId = requireSessionId(args[0]);
      return listPrRefs(sessionId, admission.client.client).then(normalizePrRefs);
    }),
    'git-context:pr-refs:list-all': (_args, ctx) => read(ctx, (admission) => {
      if (!admission.client.userId) return null;
      const remote = ctx.caller !== 'local' || isDeviceLinkInvoke();
      return (remote ? listRemoteListablePrRefs : listAllPrRefs)(admission.client.client).then(normalizePrRefs);
    }),
    'worktree:branch-sync-status': (args, ctx) => read(ctx, async (admission) => {
      const request: BranchSyncRequest = parseBranchSyncRequest(args[0]);
      const shared = budgetFor(ctx);
      const scope = await readOwnerWorktreeScope(admission.client, ctx.signal);
      const owned = await resolveOwnedDirectory(request.baseRepo, scope);
      const physical = owned ?? await runBoundedWorkdirOperation(
        request.baseRepo, Symbol('worktree-branch-sync-base'), 5_000,
        () => deps.getWorktree().browse.branchSyncBase(request.baseRepo, { scope, owner: admission.owner }),
      ).catch(() => null);
      ctx.signal.throwIfAborted();
      if (!physical) throwIpcError('PERMISSION_DENIED', 'Directory is outside this account projects');
      const gitScope = owned ? scope : { ...scope, roots: [...scope.roots, physical] };
      await repoInsideScope(physical, gitScope, shared);
      try {
        return await deps.getWorktree().branchSyncStatus({ ...request, baseRepo: physical }, {
          ...shared,
          resolveAuthorizedCheckout: async (checkout) => {
            if (path.isAbsolute(checkout) && path.relative(path.resolve(checkout), physical) === '') return physical;
            const directory = path.isAbsolute(checkout) ? await resolveOwnedDirectory(checkout, scope) : null;
            if (!directory || (directory !== physical && !(await repoInsideScope(directory, gitScope, shared)))) {
              throwIpcError('PERMISSION_DENIED', 'Directory is outside this account projects');
            }
            return directory;
          },
        });
      } catch (error) {
        if (isIpcError(error)) throw error;
        throwIpcError('INTERNAL', branchSyncFailureMessage(error));
      }
    }),
    'worktree:detect-cwd': (args, ctx) => read(ctx, async (admission) => {
      const cwd = (args[0] as { cwd: string }).cwd;
      const input = await browseScope(ctx, admission, { allowRegisteredProjects: true });
      const physical = await resolveOwnedDirectory(requireWorkdir(cwd), input.scope);
      if (!physical) throwIpcError('PERMISSION_DENIED', 'Directory is outside this account projects');
      let repo: WorktreeBrowseRepository | null;
      try {
        repo = await input.readRepository(physical);
      } catch (error) {
        if (!(error instanceof GitExecError)) throw error;
        if (error.exitCode === 128) {
          throwIpcError('PERMISSION_DENIED', 'Repository metadata could not be verified');
        }
        if (error.exitCode !== null || error.cause?.code !== 'ENOENT') {
          throw error;
        }
        repo = null;
      }
      if (repo) {
        const authorize = authorizeGitDir(input.scope);
        const verified = await hasReadableGitHead(repo.root, async gitDir => gitDir === repo.gitDir && authorize(gitDir));
        if (!verified) throwIpcError('PERMISSION_DENIED', 'Repository metadata could not be verified');
        await assertReadOnlyGitReady(physical, input.budget);
      }
      ctx.signal.throwIfAborted();
      const detected = await detectHostWorktreeForRead(physical, input.budget);
      return checkoutAdvice({ ...detected, supportsRecoveryKeyDiscard: true, supportsCheckout: false });
    }),
    'worktree:list-branches': (args, ctx) => withRepository(args, ctx, (repo, input) =>
      deps.getWorktree().browse.listBranches(repo.physical, input.budget), { allowRegisteredProjects: true }),
    'worktree:list-sparse-profiles': (args, ctx) => withRepository(args, ctx, (repo) =>
      deps.getWorktree().browse.listSparseProfiles(repo.root), { allowRegisteredProjects: true }),
    'worktree:suggest-name': (args, ctx) => withRepository(args, ctx, async (repo, input) => ({
      name: await deps.getWorktree().browse.suggestName(repo.physical, input, input.budget),
    }), { allowRegisteredProjects: true }),
    'worktree:removal-preview': (args, ctx) => read(ctx, async (admission) =>
      deps.getWorktree().browse.removalPreview(requireSessionId(args[0]), await browseScope(ctx, admission))),
    'worktree:cleanup-candidates': async (args, ctx) => legacyWorktreeCandidates(await cleanupCandidates(args, ctx, false)),
    'worktree:cleanup-candidates:v2': async (args, ctx) => legacyWorktreeCandidates(await cleanupCandidates(args, ctx, true)),
    'worktree:cleanup-candidates:v3': (args, ctx) => cleanupCandidates(args, ctx, true),
    'worktree:workspace-clutter-summary': (args, ctx) => workspaceClutterSummary(args, ctx, false),
    'worktree:workspace-clutter-summary:v2': (args, ctx) => workspaceClutterSummary(args, ctx, false),
    'worktree:workspace-clutter-summary:v3': (args, ctx) => workspaceClutterSummary(args, ctx, true),
    'worktree:base-status': (args, ctx) => read(ctx, async admission => {
      const sessionId = requireSessionId(args[0]);
      const worktree = deps.getWorktree();
      if (!worktree.baseStatus) return { state: 'fresh' } satisfies WorktreeBaseStatus;
      return worktree.baseStatus(sessionId, admission.owner, admission.client);
    }),
    'worktree:refresh-base': (args, ctx) => read(ctx, async admission => {
      const generation = deps.profileHoldGeneration();
      const sessionId = requireSessionId(args[0]);
      const worktree = deps.getWorktree();
      if (!worktree.refreshBase || !deps.isWorktreeTurnRunning) {
        throwIpcError('UNSUPPORTED_CAPABILITY', 'Worktree base refresh is not available');
      }
      const assertCurrentWrite = () => {
        assertCurrent(ctx);
        deps.assertWritable();
        if (deps.profileHoldGeneration() !== generation) {
          throwIpcError('PRECONDITION_FAILED', 'Profile hold changed during worktree base refresh');
        }
        if (getCurrentDbClientSnapshot() !== admission.client) throw new HostIpcOwnerScopeChangedError();
      };
      const owned = await worktree.getForSession(sessionId, admission.owner, admission.client);
      if (!owned) {
        return { ok: false, status: 'fetched-not-fast-forwarded', blockedReason: 'no-worktree' } satisfies WorktreeBaseRefreshResult;
      }
      return worktree.refreshBase(sessionId, admission.owner.dataOwnerId!, assertCurrentWrite, {
        isTurnRunning: deps.isWorktreeTurnRunning,
        onWorktreeChanged: id => deps.onWorktreeChanged?.(id, admission.owner),
        signal: ctx.signal,
      });
    }),
    'worktree:restore-for-session': (args, ctx) => read(ctx, async admission => {
      const generation = deps.profileHoldGeneration();
      const sessionId = requireSessionId(args[0]);
      const worktree = deps.getWorktree();
      const result = await worktree.restore(sessionId, admission.owner.dataOwnerId!, async () => {
        const scope = await readOwnerWorktreeScope(admission.client, ctx.signal);
        return { scope, owner: admission.owner, budget: budgetFor(ctx),
          checkoutAdmission: registry => worktree.browse.checkoutAdmission({ scope, owner: admission.owner }, registry) };
      }, () => {
        assertCurrent(ctx);
        deps.assertWritable();
        if (deps.profileHoldGeneration() !== generation) {
          throwIpcError('PRECONDITION_FAILED', 'Profile hold changed during worktree restore');
        }
        if (getCurrentDbClientSnapshot() !== admission.client) throw new HostIpcOwnerScopeChangedError();
      });
      const { ok, snapshotApplied, reason } = result;
      if (reason === 'references-unverified') {
        throwIpcError('WORKTREE_REFERENCES_UNVERIFIED', 'Could not verify worktree references');
      }
      if (reason === 'in-use') {
        throwIpcError('WORKTREE_IN_USE', 'Another session is still using this worktree');
      }
      if (reason === 'state-changed') {
        throwIpcError('WORKTREE_STATE_CHANGED', 'Worktree no longer matches its saved state');
      }
      return { ok, ...(snapshotApplied === undefined ? {} : { snapshotApplied }), ...(reason ? { reason } : {}) };
    }),
    'worktree:checkout-recovered': (args, ctx) => read(ctx, async admission => {
      const generation = deps.profileHoldGeneration();
      const sessionId = requireSessionId(args[0]);
      const assertCurrentRestore = () => {
        assertCurrent(ctx);
        deps.assertWritable();
        if (deps.profileHoldGeneration() !== generation) {
          throwIpcError('PRECONDITION_FAILED', 'Profile hold changed during worktree restore');
        }
        if (getCurrentDbClientSnapshot() !== admission.client) throw new HostIpcOwnerScopeChangedError();
      };
      return checkoutRecoveredProject(sessionId, args[1], async () => {
        const runtime = deps.taskProjections;
        if (runtime && (runtime.isTurnRunning(sessionId) || runtime.isLiveTurnRunning(sessionId) ||
            runtime.isTurnContinuationPending(sessionId))) return null;
        return readProjectBinding(sessionId);
      }, assertCurrentRestore);
    }),
    'worktree:restore-status': async (args, ctx) => {
      try {
        return await read(ctx, async (admission) => {
          const sessionId = requireSessionId(args[0]);
          const scope = await readOwnerWorktreeScope(admission.client, ctx.signal);
          const worktree = deps.getWorktree();
          return worktree.restoreStatus(sessionId, {
            scope, owner: admission.owner, budget: budgetFor(ctx),
            checkoutAdmission: registry => worktree.browse.checkoutAdmission({ scope, owner: admission.owner }, registry),
          });
        });
      } catch (error) {
        if (isIpcError(error) && error.code === 'OWNER_CHANGED') throw new HostIpcOwnerScopeChangedError();
        throw error;
      }
    },
    'worktree:candidate-size:v1': (args, ctx) => read(ctx, async () => {
      const request = args[0] as { viewId: string; path: string; refresh?: boolean };
      const size = await readCandidateWorktreeSize(storageOwner(ctx), request, ctx.signal);
      return size && { bytes: size.bytes, approximate: size.approximate, measuredAt: size.measuredAt };
    }),
    'worktree:current-size:v1': async (args, ctx) => legacySessionWorktreeSize(await currentSize(args, ctx)),
    'worktree:current-size:v2': currentSize,
    'worktree:unmerged-status:v1': (args, ctx) => read(ctx, async admission => {
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(UNMERGED_REQUEST_BUDGET_MS)]);
      const scope = await readOwnerWorktreeScope(admission.client, signal);
      return withWorktreeProbeEntry('unmerged-status', () =>
        deps.getWorktree().browse.unmergedStatus(args[0] as WorktreeUnmergedStatusRequest,
          { scope, owner: admission.owner, client: admission.client }, signal,
          () => isOwnerCurrent(ctx.owner) && !isOwnerBoundaryPending()));
    }),
    'worktree:storage-overview': async (args, ctx) => legacyWorktreeOverview(await storageOverview(args, ctx, false)),
    'worktree:storage-overview:v2': async (args, ctx) => legacyWorktreeOverview(await storageOverview(args, ctx, true)),
    'worktree:storage-overview:v3': (args, ctx) => storageOverview(args, ctx, true, true),
    'worktree:provisioning:list': (_args, ctx) => read(ctx, () => deps.listWorktreeProvisioning?.() ?? []),
    'worktree:get-for-session': (args, ctx) => read(ctx, (admission) => {
      const sessionId = requireSessionId(args[0]);
      return deps.getWorktree().getForSession(sessionId, admission.owner, admission.client);
    }),
    'worktree:list-all': (_args, ctx) => read(ctx, (admission) =>
      deps.getWorktree().listAll(admission.owner, admission.client)),
  };
  return { bindings, withRepository, authorizeGitDir };
}
