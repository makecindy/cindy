import type { CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { readSessionWorktreeSize } from '../../../desktop/src/main/worktree/sessionWorktreeSizeCore.js';
import { readSessionUnmergedStatus } from '../../../desktop/src/main/worktree/sessionUnmergedCore.js';
import type { WorktreeUnmergedStatusRequest } from '../../../desktop/src/shared/worktreeUnmerged.js';
import type { WorktreeStoragePageRequest } from '../../../desktop/src/shared/worktreeWorkspaceClutter.js';
import path from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { inspectRemovalPreview, listBranches, listWorktreeSparseProfiles, suggestName } from '../../../desktop/src/main/worktree/WorktreeManager.js';
import { readOriginDefaultBranch } from '../../../desktop/src/main/worktree/branchSync.js';
import { inspectGitOperationStateInDir } from '../../../desktop/src/main/worktree/conflictSnapshot.js';
import { type gitExec, type GitExecOpts } from '../../../desktop/src/main/worktree/gitExec.js';
import {
  listWorktreeCleanupCandidates,
  listWorktreeStorageOverview,
  type IdleCleanupDeps,
} from '../../../desktop/src/main/worktree/idleWorktreeCleanup.js';
import { assertReadOnlyGitReady, READ_ONLY_GIT_TIMEOUT_MS, readOnlyGitExec, readOnlyStatusArgs, type ReadOnlyGitBudget } from '../../../desktop/src/main/worktree/readOnlyGit.js';
import { listRecycleRecords } from '../../../desktop/src/main/worktree/recycleJournal.js';
import { readWorktreesForRead } from '../../../desktop/src/main/worktree/worktreeStore.js';
import type { WorktreeListingSizeMode } from '../../../desktop/src/main/worktree/worktreeSizeQueue.js';
import { readRegisteredWorkspaceClutter } from '../../../desktop/src/main/worktree/workspaceClutter.js';
import type { WorktreeMeta } from '../../../desktop/src/main/worktree/types.js';

import { isWithinPhysicalRoot, ownsWorktreeMeta, projectWorktreeRegistry, resolveMissingOwnedLeaf, resolveOwnedDirectory, type OwnerStampLike, type OwnerWorktreeScope } from './worktree-read-scope.js';
import { resolveBoundWorktreeBaseForSession, readWorktreeRegistryForScope, type BoundWorktreeRegistry } from './worktree-restore-status.js';
import { readOnlyWorktreeStatusArgs } from './worktree-status-read.js';
import { physicalWorktreeKey } from '../../../desktop/src/main/worktree/resourceLock.js';
import { parseManagedWorktreePath } from '../../../desktop/src/main/worktree/restorePlanCore.js';
import { runBoundedWorkdirOperation } from '../../../desktop/src/main/workdir-probe-host/index.js';

export interface WorktreeBrowseRepository {
  physical: string;
  gitDir: string;
  commonDir: string;
  root: string;
}

interface BrowseScope {
  owner: OwnerStampLike;
  scope: OwnerWorktreeScope;
}

interface BrowseRepositoryScope extends BrowseScope {
  budget: ReadOnlyGitBudget;
  backgroundGitBudget?: () => ReadOnlyGitBudget;
  resolveCheckout(path: string, signal?: AbortSignal): Promise<WorktreeBrowseRepository | null>;
  resolveMissingCheckout(path: string, signal?: AbortSignal): Promise<string | null>;
  unverifiableCheckout?(path: string): string | undefined;
}

function withSpawnAdmission(budget: ReadOnlyGitBudget, opts: GitExecOpts | undefined): ReadOnlyGitBudget {
  if (!opts?.signal && !opts?.assertBeforeSpawn) return budget;
  const inherited = budget.assertBeforeSpawn;
  const admit = opts?.assertBeforeSpawn;
  const signal = opts?.signal && budget.signal ? AbortSignal.any([opts.signal, budget.signal])
    : opts?.signal ?? budget.signal;
  return { ...budget, signal, assertBeforeSpawn: admit && inherited ? () => { inherited(); admit(); } : admit ?? inherited };
}

const READ_MAX_BUFFER = 4 * 1024 * 1024;
const INDEX_LISTING_MAX_BUFFER = 64 * 1024 * 1024;

function boundedGit(budget: ReadOnlyGitBudget): typeof gitExec {
  return (args, cwd, opts) => readOnlyGitExec(args, cwd, withSpawnAdmission(budget, opts), {
    maxBuffer: Math.min(opts?.maxBuffer ?? Infinity, args[0] === 'ls-files' ? INDEX_LISTING_MAX_BUFFER : READ_MAX_BUFFER),
    timeoutMs: Math.min(opts?.timeoutMs ?? Infinity, budget.timeoutMs ?? 10_000),
  });
}

function boundedStatusGit(budget: ReadOnlyGitBudget, checkoutFor: (dir: string) => WorktreeBrowseRepository | undefined): typeof gitExec {
  const exec = boundedGit(budget);
  return async (args, cwd, opts) => {
    if (args[0] !== 'status' || !cwd) return exec(args, cwd, opts);
    const checkout = checkoutFor(cwd);
    if (!checkout) throw new Error('Worktree status requires an admitted checkout');
    const status = await readOnlyWorktreeStatusArgs(checkout, withSpawnAdmission(budget, opts));
    const flags = args.slice(1).filter(arg => !arg.startsWith('--ignore-submodules'));
    return exec([...status, ...flags], cwd, opts);
  };
}

export function createWorktreeBrowseReads(profileDir: string) {
  function registry({ scope, owner }: BrowseScope) {
    return projectWorktreeRegistry(readWorktreesForRead(profileDir), scope, owner);
  }

  async function recycleRecords({ scope, owner }: BrowseScope) {
    return (await listRecycleRecords()).filter(record => ownsWorktreeMeta(record.meta, scope, owner));
  }

  function scanOptions(input: BrowseRepositoryScope): IdleCleanupDeps {
    const { scope, budget } = input;
    const active: Array<{ path: string; running: boolean }> = [];
    for (const row of scope.sessions.values()) {
      if (row.status === 'archived' || row.status === 'deleted') continue;
      for (const dir of [row.worktreePath, row.workingDir]) {
        if (dir && path.isAbsolute(dir)) active.push({ path: dir, running: row.status === 'running' });
      }
    }
    let records: ReturnType<typeof recycleRecords> | undefined;
    const readRecords = () => records ??= recycleRecords(input).catch(() => []);
    const checkouts = new Map<string, WorktreeBrowseRepository>();
    return {
      gitExec: boundedStatusGit(budget, cwd => checkouts.get(cwd)),
      backgroundGitExec: input.backgroundGitBudget
        ? (args, cwd, opts) => boundedStatusGit(input.backgroundGitBudget!(), dir => checkouts.get(dir))(args, cwd, opts)
        : undefined,
      probeScope: JSON.stringify([profileDir, input.owner.dataOwnerId, input.owner.ownerGeneration]),
      primaryRepoResolved: true,
      protectUninspectable: true,
      resolveCheckout: async (candidate, signal) => {
        const checkout = await input.resolveCheckout(candidate, signal);
        if (!checkout) return null;
        checkouts.set(checkout.physical, checkout);
        return checkout.physical;
      },
      resolveMissingCheckout: input.resolveMissingCheckout,
      unverifiableCheckout: input.unverifiableCheckout,
      readActiveSessionPaths: async () => active,
      listFailedRecyclePaths: async () => (await readRecords()).filter(record =>
        !['removed', 'restoring', 'restored'].includes(record.phase) && !record.meta.ephemeral
        && record.retryPolicy?.state !== 'kept' && (record.attempts > 0 || Boolean(record.reason)))
        .map(record => record.meta.path),
      listKeptRecyclePaths: async () => (await readRecords()).filter(record =>
        record.retryPolicy?.state === 'kept' || record.phase === 'restoring')
        .map(record => record.meta.path),
      readProbeIndexIdentity: async (cwd) => {
        const checkout = checkouts.get(cwd);
        if (!checkout) return null;
        const index = await lstat(path.join(checkout.gitDir, 'index'), { bigint: true }).catch(() => null);
        return index ? `${index.mtimeNs}:${index.size}` : null;
      },
      readDefaultRef: (repo, signal) => readOriginDefaultBranch(repo, { ...(signal ? input.backgroundGitBudget?.() ?? budget : budget), ...(signal ? { signal } : {}), readOnly: true }),
      hasActiveGitOperation: async (cwd) => {
        const checkout = checkouts.get(cwd);
        return !checkout || (await inspectGitOperationStateInDir(checkout.gitDir)) === 'active';
      },
    };
  }

  async function cleanupCandidates(repo: string, input: BrowseRepositoryScope, includeSizeTimestamp = false, sizeMode?: WorktreeListingSizeMode, sizesStale = false, demand?: AbortSignal, skipCautionDetails = false, page?: WorktreeStoragePageRequest) {
    await assertReadOnlyGitReady(repo, input.budget);
    return listWorktreeCleanupCandidates(repo, scanOptions(input), { includeSizeTimestamp, sizeMode, sizesStale, demand, skipCautionDetails, page });
  }

  async function boundWorktreeBase(requested: string, { scope, owner }: BrowseScope, onlySessionId?: string) {
    if (!path.isAbsolute(requested)) return null;
    const requestedKey = await physicalWorktreeKey(requested);
    const profile = await realpath(profileDir);
    const entries = await readWorktreeRegistryForScope(profile);
    const bound: BoundWorktreeRegistry = {
      entries,
      registry: Object.values(entries).filter((meta): meta is WorktreeMeta => meta !== null && typeof meta === 'object'),
    };
    for (const row of scope.sessions.values()) {
      if (onlySessionId !== undefined && row.id !== onlySessionId) continue;
      scope.signal?.throwIfAborted();
      if (!row.worktreePath || !path.isAbsolute(row.worktreePath)) continue;
      const parsed = parseManagedWorktreePath(row.worktreePath);
      if (!parsed) continue;
      const rowBase = await physicalWorktreeKey(parsed.baseRepo).catch(() => null);
      if (!rowBase || path.relative(rowBase, requestedKey) !== '') continue;
      const base = await resolveBoundWorktreeBaseForSession(profile, bound, row, owner);
      if (base && path.relative(await physicalWorktreeKey(base), requestedKey) === '') return base;
    }
    return null;
  }

  return {
    async branchSyncBase(requested: string, input: BrowseScope) {
      return boundWorktreeBase(requested, input);
    },
    async sessionGitScope(sessionId: string, { scope, owner }: BrowseScope): Promise<OwnerWorktreeScope> {
      const row = scope.sessions.get(sessionId);
      if (!row?.worktreePath || !path.isAbsolute(row.worktreePath)) return scope;
      const parsed = parseManagedWorktreePath(row.worktreePath);
      if (!parsed) return scope;
      if (scope.roots.includes(parsed.baseRepo) || await resolveOwnedDirectory(parsed.baseRepo, scope)) return scope;
      const base = await runBoundedWorkdirOperation(
        parsed.baseRepo, Symbol('git-context-session-scope'), 5_000,
        () => boundWorktreeBase(parsed.baseRepo, { scope, owner }, sessionId),
      );
      return base ? { ...scope, roots: [...scope.roots, base] } : scope;
    },
    currentSize(sessionId: string, input: BrowseScope & { client: CurrentDbClientSnapshot }, signal: AbortSignal, isCurrent: () => boolean) {
      return readSessionWorktreeSize(input.client, sessionId, signal, () => registry(input), isCurrent);
    },
    unmergedStatus(request: WorktreeUnmergedStatusRequest, input: BrowseScope & { client: CurrentDbClientSnapshot }, signal: AbortSignal, isCurrent: () => boolean) {
      return readSessionUnmergedStatus(input.client, request, signal, {
        readRegistry: () => registry(input), isCurrent, statusArgs: readOnlyStatusArgs,
      });
    },
    async registeredClutter(repo: string, input: BrowseScope, registeredProjects: readonly string[]) {
      const entries = readWorktreesForRead(profileDir);
      const scoped = projectWorktreeRegistry(entries, input.scope, input.owner);
      const projects = [...registeredProjects, ...[...input.scope.sessions.values()].map(row => row.projectDir)];
      if (!projects.some(project => project && path.isAbsolute(project) && path.relative(repo, project) === '')) return null;
      const physical = await realpath(repo).catch(() => null);
      if (!physical || path.relative(repo, physical) !== '') return null;
      const blocked = entries.filter(meta => !ownsWorktreeMeta(meta, input.scope, input.owner))
        .flatMap(meta => [meta?.path, meta?.quarantinePath])
        .filter((candidate): candidate is string => typeof candidate === 'string' && path.isAbsolute(candidate));
      if (blocked.some(directory => isWithinPhysicalRoot(physical, directory))) return null;
      const refs = [...input.scope.sessions.values()].filter(row =>
        !row.worktreePath || !blocked.some(directory => isWithinPhysicalRoot(row.worktreePath!, directory)));
      return readRegisteredWorkspaceClutter(physical, scoped.filter(meta =>
        !blocked.some(directory => isWithinPhysicalRoot(meta.path, directory))), refs);
    },
    checkoutAdmission({ scope, owner }: BrowseScope, registrySnapshot?: readonly WorktreeMeta[]) {
      let blockedRoots: Promise<(string | null)[]> | undefined;
      return async (physical: string) => {
        blockedRoots ??= Promise.all((registrySnapshot ?? readWorktreesForRead(profileDir))
          .filter(meta => !ownsWorktreeMeta(meta, scope, owner))
          .flatMap(meta => [meta?.path, meta?.quarantinePath])
          .filter((candidate): candidate is string => typeof candidate === 'string' && path.isAbsolute(candidate))
          .map(async candidate => (await resolveOwnedDirectory(candidate, scope)) ?? resolveMissingOwnedLeaf(candidate, scope)));
        return !(await blockedRoots).some(root => root !== null && isWithinPhysicalRoot(physical, root));
      };
    },
    async listBranches(repo: string, budget: ReadOnlyGitBudget) {
      await assertReadOnlyGitReady(repo, budget);
      const branches = await listBranches(repo, boundedGit(budget));
      const remoteDefaultBranch = await readOriginDefaultBranch(repo, { ...budget, readOnly: true });
      return { ...branches, remoteDefaultBranch };
    },
    listSparseProfiles(repo: string) {
      return listWorktreeSparseProfiles(repo);
    },
    async suggestName(repo: string, input: BrowseScope, budget: ReadOnlyGitBudget) {
      await assertReadOnlyGitReady(repo, budget);
      return suggestName(repo, {
        exec: boundedGit(budget),
        entries: registry(input),
        recycleRecords: () => recycleRecords(input),
      });
    },
    async removalPreview(sessionId: string, input: BrowseRepositoryScope) {
      const entry = registry(input).find(meta => meta.sessionId === sessionId);
      if (!entry || entry.ephemeral) return { hasWorktree: false, dirty: false };
      const candidate = entry.quarantinePath ?? entry.path;
      const checkout = await input.resolveCheckout(candidate);
      if (!checkout || checkout.physical !== checkout.root) {
        if (!checkout && await input.resolveMissingCheckout(candidate)) return { hasWorktree: false, dirty: false };
        return { hasWorktree: true, dirty: true, state: 'check-failed' as const };
      }
      await assertReadOnlyGitReady(checkout.physical, input.budget);
      const meta: WorktreeMeta = { ...entry, path: checkout.physical, quarantinePath: undefined };
      const timeoutMs = input.budget.timeoutMs ?? READ_ONLY_GIT_TIMEOUT_MS;
      const remainingMs = input.budget.deadlineAtMs === undefined ? timeoutMs : input.budget.deadlineAtMs - performance.now();
      const { canDiscardChanges: _discard, ...preview } = await inspectRemovalPreview(meta, {
        budgetMs: Math.max(1, Math.min(timeoutMs, remainingMs)),
        exec: boundedStatusGit(input.budget, cwd => cwd === checkout.physical ? checkout : undefined),
        gitDir: checkout.gitDir,
      });
      return preview;
    },
    cleanupCandidates,
    storageOverview(repos: ReadonlyMap<string, BrowseRepositoryScope>, includeSizeTimestamp = false, sizeMode?: WorktreeListingSizeMode, demand?: AbortSignal, page?: WorktreeStoragePageRequest) {
      return listWorktreeStorageOverview(undefined, {
        roots: [...repos.keys()],
        listCandidates: (root) => cleanupCandidates(root, repos.get(root)!, includeSizeTimestamp, sizeMode, false, demand, demand !== undefined, page),
      }, { includeSizeTimestamp, demand });
    },
  };
}
