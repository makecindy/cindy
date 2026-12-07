/**
 * Host IPC bindings for the `git-worktree` registry family:
 * Reads use one owner database and remain available while the profile is held. Recorded
 * worktree recovery is a separate write, checked against the same owner and profile lease.
 */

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
import { listAllPrRefs, listPrRefs, type SessionPrRef } from '../../../desktop/src/main/git-context/prRefsStore.js';
import { GitExecError } from '../../../desktop/src/main/worktree/gitExec.js';
import { isDirectManagedWorktreeChild } from '../../../desktop/src/main/worktree/idleWorktreeCleanup.js';
import { assertReadOnlyGitReady, createReadOnlyGitBudget, readOnlyGitExec, type ReadOnlyGitBudget } from '../../../desktop/src/main/worktree/readOnlyGit.js';
import { runBoundedWorkdirOperation } from '../../../desktop/src/main/workdir-probe-host/index.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { detectHostWorktreeForRead, type HostBranchSyncReadOptions, type HostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { WorktreeRestoreResult } from '../../../desktop/src/main/worktree/restore.js';
import type { DetectCwdResp, ListBranchesResp } from '../../../desktop/src/main/worktree/types.js';
import type { WorktreeRemovalPreview } from '../../../desktop/src/shared/worktreeRecycle.js';
import type { WorktreeCleanupCandidate, WorktreeCleanupCandidatesResponse, WorktreeRepoStorageOverview, WorktreeStorageOverviewResponse, WorkspaceClutterSummary } from '../../../desktop/src/shared/worktreeWorkspaceClutter.js';
import type { WorktreeProvisioningProgress, WorktreeProvisioningSnapshot } from '../../../desktop/src/shared/worktreeProvisioning.js';
import type { WorktreeBrowseRepository } from '../agent/worktree-browse.js';
import type { BranchSyncRequest, BranchSyncStatus } from '../../../desktop/src/shared/worktreeBranchSync.js';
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

/** The read-only slice of the Host worktree lifecycle these channels need. */
export interface GitWorktreeLifecycleReads {
  getForSession(
    sessionId: string,
    owner: OwnerStampLike,
    client?: CurrentDbClientSnapshot | null,
  ): Promise<HostWorktreeMeta | null>;
  listAll(owner: OwnerStampLike, client?: CurrentDbClientSnapshot | null): Promise<HostWorktreeMeta[]>;
  browse: HostWorktreeLifecycle['browse'];
  restoreStatus: HostWorktreeLifecycle['restoreStatus'];
  restoreForSession: HostWorktreeLifecycle['restoreForSession'];
  branchSyncStatus(request: BranchSyncRequest, options: HostBranchSyncReadOptions): Promise<BranchSyncStatus>;
}

export interface GitWorktreeDeps {
  /** Lazily created Host worktree lifecycle (ports + store) shared with the agent runtime. */
  getWorktree(): GitWorktreeLifecycleReads;
  listWorktreeProvisioning?(): WorktreeProvisioningSnapshot[];
  worktreeRestoreWrite?: { assertWritable(): void; profileHoldGeneration(): number };
  isOwnerCurrent?(stamp: HostIpcHandlerContext['owner']): boolean;
  isOwnerBoundaryPending?(): boolean;
}

interface GitContextRead { workdir: string; head: GitHeadInfo | null }
interface LinkedWorktreeRead { workdir: string; branch: string | null }

/** The account and connection a request was admitted for; never re-read mid-flight. */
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
      safeReclaimableBytes: 'required', isMacOs: 'required',
    } satisfies ResultFields<WorktreeCleanupCandidatesResponse>,
    'result.items[]': {
      path: 'required', name: 'required', branch: 'optional', managed: 'required', category: 'required',
      sizeBytes: 'optional', sizeApproximate: 'optional', dirtyFiles: 'required', unpushedCommits: 'required',
      merged: 'required', hasKeepSentinel: 'required', failedRecycle: 'required', idleDays: 'required',
      protectedReason: 'optional',
    } satisfies ResultFields<WorktreeCleanupCandidate>,
  },
  'worktree:detect-cwd': {
    result: {
      isGitRepo: 'required', isInsideWorktree: 'required', gitInstalled: 'required',
      currentBranch: 'optional', repoRoot: 'optional', supportsRecoveryKeyDiscard: 'optional',
      supportsCheckout: 'optional',
    } satisfies ResultFields<DetectCwdResp>,
  },
  'worktree:list-branches': {
    result: {
      branches: 'required', current: 'required', remoteDefaultBranch: 'optional',
    } satisfies ResultFields<ListBranchesResp & { remoteDefaultBranch?: string }>,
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
  'worktree:removal-preview': {
    result: {
      hasWorktree: 'required', dirty: 'required', state: 'optional', orphanRebaseHead: 'optional',
      unmerged: 'optional',
    } satisfies ResultFields<Omit<WorktreeRemovalPreview, 'canDiscardChanges'>>,
  },
  'worktree:restore-for-session': {
    result: { ok: 'required', snapshotApplied: 'optional', reason: 'optional' } satisfies ResultFields<Omit<WorktreeRestoreResult, 'detail'>>,
  },
  'worktree:restore-status': {
    'result|0': { state: 'required' },
    'result|1': { state: 'required', worktreePath: 'required', hasSnapshot: 'optional' },
    'result|2': { state: 'required', worktreePath: 'required', hasSnapshot: 'required' },
    'result|3': { state: 'required', worktreePath: 'required' },
  },
  'worktree:storage-overview': {
    result: {
      repos: 'required', totalIdleBytes: 'required', safeReclaimableBytes: 'required', unavailableCount: 'optional', isMacOs: 'required',
    } satisfies ResultFields<WorktreeStorageOverviewResponse>,
    'result.repos[]': {
      baseRepo: 'required', name: 'required', idleCount: 'required', safeCount: 'required',
      activeCount: 'required', totalIdleBytes: 'required', safeReclaimableBytes: 'required', safePaths: 'required',
    } satisfies ResultFields<WorktreeRepoStorageOverview>,
  },
  'worktree:suggest-name': { result: { name: 'required' } },
  'worktree:workspace-clutter-summary': {
    result: {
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
      multibox: 'optional', multiboxEnv: 'optional', pendingSessionTransfer: 'optional',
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
      multibox: 'optional', multiboxEnv: 'optional', pendingSessionTransfer: 'optional',
      ownerStamp: 'optional',
    } satisfies ResultFields<HostWorktreeMeta>,
    'result[].pendingSessionTransfer': { sessionId: 'required', delegationId: 'required', requestingBotId: 'required' },
    'result[].ownerStamp': { dataOwnerId: 'required' },
  },
} satisfies HostIpcResultFields;

/** Storage returns 0/1 for the two flag columns; the wire contract is boolean. */
function normalizePrRefs(rows: SessionPrRef[]): SessionPrRef[] {
  return rows.map(row => ({ ...row, pinned: Boolean(row.pinned), manuallyAdded: Boolean(row.manuallyAdded) }));
}

export function gitWorktreeIpcBindings(deps: GitWorktreeDeps): Record<string, HostIpcBinding> {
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

  /** A workdir read only opens paths the window already renders; nothing here writes. */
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

  /**
   * Admit the request once: capture the connection snapshot and owner, run the handler, and refuse
   * to deliver when either moved. The same snapshot is what scope reads use, so a re-login during
   * the read cannot mix two accounts.
   */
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

  /** One deadline for every Git child a single browse request spawns. */
  function budgetFor(ctx: HostIpcHandlerContext): ReadOnlyGitBudget {
    return createReadOnlyGitBudget({ signal: ctx.signal, timeoutMs: 10_000 });
  }

  /**
   * Resolve a caller-supplied directory against the owner's authorized roots (local session
   * working directory, project root, bound worktree). Out-of-scope paths, including symlinks that
   * leave a project, are refused before any probe so the error cannot reveal whether a path exists.
   */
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

  /** The Git directory a HEAD is read from must stay inside the account roots. */
  function authorizeGitDir(scope: Awaited<ReturnType<typeof readOwnerWorktreeScope>>) {
    return async (gitDir: string): Promise<boolean> => {
      if (!(await scopeAuthorizesDirectory(scope, gitDir))) return false;
      const commonDir = await runBoundedWorkdirOperation(gitDir, 'git-common-dir:' + gitDir, 5_000, () => resolveGitCommonDir(gitDir))
        .catch(() => null);
      return commonDir !== null && scopeAuthorizesDirectory(scope, commonDir);
    };
  }

  /**
   * False only when the directory sits in no repository at all. A repository whose common
   * directory resolves outside the account's roots is refused: a crafted `.git` file or an
   * ancestor outside a project must not hand this account another repository's state.
   */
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
  ): Promise<WorktreeBrowseRepository | null> {
    let output: string;
    try {
      ({ stdout: output } = await readOnlyGitExec(
        ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel'],
        physical, budget,
      ));
    } catch (error) {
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
    options?: { allowRegisteredProjects?: boolean },
  ) {
    const budget = budgetFor(ctx);
    const scope = await readOwnerWorktreeScope(admission.client, ctx.signal);
    if (options?.allowRegisteredProjects) {
      const registered = await listRegisteredProjectPaths(admission.client.client);
      ctx.signal.throwIfAborted();
      scope.roots = [...new Set([...scope.roots, ...registered.filter(dir => path.isAbsolute(dir)).map(dir => path.resolve(dir))])];
    }
    const mayReadCheckout = deps.getWorktree().browse.checkoutAdmission({ scope, owner: admission.owner });
    const assertCheckout = async (physical: string) => {
      if (!(await mayReadCheckout(physical))) {
        throwIpcError('PERMISSION_DENIED', 'Directory is outside this account projects');
      }
      ctx.signal.throwIfAborted();
    };
    const readRepository = async (physical: string) => {
      await assertCheckout(physical);
      const repo = await browseRepository(physical, scope, budget);
      if (repo && repo.root !== physical) await assertCheckout(repo.root);
      return repo;
    };
    const resolveCheckout = async (candidate: string) => {
      ctx.signal.throwIfAborted();
      const physical = path.isAbsolute(candidate) ? await resolveOwnedDirectory(candidate, scope) : null;
      if (!physical) return null;
      try {
        return await readRepository(physical);
      } catch (error) {
        if (isIpcError(error) && error.code === 'PERMISSION_DENIED') return null;
        throw error;
      }
    };
    const resolveMissingCheckout = async (candidate: string) => {
      const physical = await resolveMissingOwnedLeaf(candidate, scope);
      if (!physical || !(await mayReadCheckout(physical))) return null;
      ctx.signal.throwIfAborted();
      return physical;
    };
    return { scope, budget, owner: admission.owner, readRepository, resolveCheckout, resolveMissingCheckout };
  }

  async function withRepository<T>(
    args: readonly unknown[],
    ctx: HostIpcHandlerContext,
    run: (repo: WorktreeBrowseRepository, input: Awaited<ReturnType<typeof browseScope>>) => Promise<T>,
    options?: { allowRegisteredProjects?: boolean },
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
    return {
      root: primary.root,
      input: {
        ...input,
        async resolveCheckout(candidate: string) {
          const checkout = await input.resolveCheckout(candidate);
          return checkout?.commonDir === repo.commonDir && checkout.physical === checkout.root ? checkout : null;
        },
        async resolveMissingCheckout(candidate: string) {
          if (!path.isAbsolute(candidate) || !isDirectManagedWorktreeChild(primary.root, candidate)) return null;
          const physical = await input.resolveMissingCheckout(candidate);
          return physical && isDirectManagedWorktreeChild(primary.root, physical) ? physical : null;
        },
      },
    };
  }

  return {
    'git-context:find-linked-worktree': (args, ctx) => read(ctx, async (admission) => {
      const body = (args[0] ?? {}) as { sessionId?: unknown };
      const sessionId = requireSessionId(body.sessionId);
      const shared = budgetFor(ctx);
      const scope = await readOwnerWorktreeScope(admission.client, ctx.signal);
      if (!scope.sessions.has(sessionId)) return null;
      return findLiveLinkedWorktreeLive(sessionId, {
        authorizeDir: async (dir) => (await scopeAuthorizesDirectory(scope, dir)) && !ctx.signal.aborted,
        authorizeGitDir: authorizeGitDir(scope),
        detect: (dir) => detectHostWorktreeForRead(dir, shared),
        signal: shared.signal,
      });
    }),
    'git-context:get': (args, ctx) => read(ctx, async (admission) => {
      const shared = budgetFor(ctx);
      const { physical, scope } = await authorizedDirectory(args[0], ctx, admission);
      const insideRepo = await repoInsideScope(physical, scope, shared);
      // Stateless read: the Host opens no watcher and keeps no per-path snapshot.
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
      // A nested SSH host is desktop-only; this Host answers for its own filesystem.
      if (optionalText(body.remoteHostId, 'remoteHostId')) return { workdir: null, head: null, source: null };
      const shared = budgetFor(ctx);
      const scope = await readOwnerWorktreeScope(admission.client, ctx.signal);
      const row = scope.sessions.get(sessionId);
      // The owner's local session row is the authorization; caller-supplied fallbacks are not.
      if (!row) return { workdir: null, head: null, source: null };
      return resolveSessionGitDirLive({
        sessionId,
        fallbackWorktreePath: row.worktreePath,
        fallbackWorkingDir: row.workingDir,
      }, {
        authorizeDir: async (dir) => (await scopeAuthorizesDirectory(scope, dir)) && !ctx.signal.aborted,
        authorizeGitDir: authorizeGitDir(scope),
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
      return listAllPrRefs(admission.client.client).then(normalizePrRefs);
    }),
    'worktree:branch-sync-status': (args, ctx) => read(ctx, async (admission) => {
      const request: BranchSyncRequest = parseBranchSyncRequest(args[0]);
      const shared = budgetFor(ctx);
      const { physical, scope } = await authorizedDirectory(request.baseRepo, ctx, admission);
      // The entrance check only proves the working directory is inside an owner root. A crafted
      // .git file or a linked checkout can still resolve to another repository, so verify the
      // physical common dir before refs or status are read. A non-repository keeps its existing
      // status error; this check only refuses a repository owned by someone else.
      await repoInsideScope(physical, scope, shared);
      try {
        // Read-only: no optional locks, no lazy fetch, no object writes, no ownership repair.
        return await deps.getWorktree().branchSyncStatus({ ...request, baseRepo: physical }, {
          ...shared,
          resolveAuthorizedCheckout: async (checkout) => {
            const directory = path.isAbsolute(checkout) ? await resolveOwnedDirectory(checkout, scope) : null;
            if (!directory || (directory !== physical && !(await repoInsideScope(directory, scope, shared)))) {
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
      // Use the same bounded pointer, commondir and HEAD reads as Git context.
      // A valid Git child response alone does not prove the metadata fits those bounds.
      if (repo) {
        const authorize = authorizeGitDir(input.scope);
        const verified = await hasReadableGitHead(repo.root, async gitDir => gitDir === repo.gitDir && authorize(gitDir));
        if (!verified) throwIpcError('PERMISSION_DENIED', 'Repository metadata could not be verified');
        await assertReadOnlyGitReady(physical, input.budget);
      }
      ctx.signal.throwIfAborted();
      const detected = await detectHostWorktreeForRead(physical, input.budget);
      return { ...detected, supportsRecoveryKeyDiscard: true, supportsCheckout: false };
    }),
    'worktree:list-branches': (args, ctx) => withRepository(args, ctx, (repo, input) =>
      deps.getWorktree().browse.listBranches(repo.physical, input.budget), { allowRegisteredProjects: true }),
    'worktree:suggest-name': (args, ctx) => withRepository(args, ctx, async (repo, input) => ({
      name: await deps.getWorktree().browse.suggestName(repo.physical, input, input.budget),
    }), { allowRegisteredProjects: true }),
    'worktree:removal-preview': (args, ctx) => read(ctx, async (admission) =>
      deps.getWorktree().browse.removalPreview(requireSessionId(args[0]), await browseScope(ctx, admission))),
    'worktree:cleanup-candidates': (args, ctx) => withRepository(args, ctx, async (repo, input) => {
      const scan = await scanPrimaryRepo(repo, input);
      if (!scan) throwIpcError('PERMISSION_DENIED', 'Primary worktree is outside this account projects');
      return deps.getWorktree().browse.cleanupCandidates(scan.root, scan.input);
    }),
    'worktree:workspace-clutter-summary': (args, ctx) => withRepository(args, ctx, async (repo, input) => {
      const scan = await scanPrimaryRepo(repo, input);
      if (!scan) throwIpcError('PERMISSION_DENIED', 'Primary worktree is outside this account projects');
      return deps.getWorktree().browse.workspaceClutterSummary(scan.root, scan.input);
    }),
    'worktree:restore-for-session': async (args, ctx) => {
      try {
        return await read(ctx, async admission => {
          const sessionId = requireSessionId(args[0]);
          const write = deps.worktreeRestoreWrite;
          if (!write) throwIpcError('PRECONDITION_FAILED', 'Worktree restore is unavailable');
          const generation = write.profileHoldGeneration();
          const assertWritable = () => {
            assertCurrent(ctx);
            if (getCurrentDbClientSnapshot() !== admission.client) {
              throwIpcError('OWNER_CHANGED', 'Worktree restore belongs to an inactive account');
            }
            write.assertWritable();
            if (write.profileHoldGeneration() !== generation) {
              throwIpcError('PRECONDITION_FAILED', 'Profile write access changed during worktree restore');
            }
          };
          assertWritable();
          const worktree = deps.getWorktree();
          // Same task-before-resource order as a Host task update or delete.
          return withSendToSessionLock(sessionId, () => worktree.restoreForSession(sessionId, async () => {
            assertWritable();
            const scope = await readOwnerWorktreeScope(admission.client, ctx.signal);
            if (scope.sessions.get(sessionId)?.status === 'deleted') scope.sessions.delete(sessionId);
            return { scope, owner: admission.owner, budget: budgetFor(ctx),
              checkoutAdmission: registry => worktree.browse.checkoutAdmission({ scope, owner: admission.owner }, registry) };
          }, assertWritable, ctx.signal), () => 'worktree-restore', ctx.signal);
        });
      } catch (error) {
        if (isIpcError(error) && error.code === 'OWNER_CHANGED') throw new HostIpcOwnerScopeChangedError();
        throw error;
      }
    },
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
    'worktree:storage-overview': (_args, ctx) => read(ctx, async (admission) => {
      const input = await browseScope(ctx, admission);
      const repos = new Map<string, typeof input>();
      // Match the Desktop's repository cap. Every admitted scan shares the request's Git budget.
      const commonDirs = new Set<string>();
      for (const dir of input.scope.roots) {
        const repo = await input.resolveCheckout(dir);
        if (!repo || commonDirs.has(repo.commonDir)) continue;
        const scan = await scanPrimaryRepo(repo, input);
        if (!scan) continue;
        commonDirs.add(repo.commonDir);
        repos.set(scan.root, scan.input);
        if (repos.size === 24) break;
      }
      return deps.getWorktree().browse.storageOverview(repos);
    }),
    'worktree:provisioning:list': (_args, ctx) => read(ctx, () => deps.listWorktreeProvisioning?.() ?? []),
    'worktree:get-for-session': (args, ctx) => read(ctx, (admission) => {
      const sessionId = requireSessionId(args[0]);
      return deps.getWorktree().getForSession(sessionId, admission.owner, admission.client);
    }),
    'worktree:list-all': (_args, ctx) => read(ctx, (admission) =>
      deps.getWorktree().listAll(admission.owner, admission.client)),
  };
}
