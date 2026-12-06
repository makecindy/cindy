/**
 * Host IPC bindings for the `git-worktree` registry family:
 * - `git-context:find-linked-worktree`
 * - `git-context:get`
 * - `git-context:get-for-session`
 * - `git-context:pr-refs:list`
 * - `git-context:pr-refs:list-all`
 * - `worktree:branch-sync-status`
 * - `worktree:get-for-session`
 * - `worktree:list-all`
 *
 * Every channel here reads Git and Worktree state for one owner database. None of them writes:
 * the historical PR-ref backfill and every worktree mutation stay on their desktop paths until a
 * later batch carries the write guards. Reads therefore also work while the profile is held, and
 * every Git child runs in the read-only contract (no optional locks, no trust repair, no lazy
 * fetch, no object writes).
 */

import path from 'node:path';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import {
  getCurrentDbClientSnapshot,
  type CurrentDbClientSnapshot,
} from '../../../desktop/src/main/localDb/client/current.js';
import {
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
import { createReadOnlyGitBudget, readOnlyGitExec, type ReadOnlyGitBudget } from '../../../desktop/src/main/worktree/readOnlyGit.js';
import { runBoundedWorkdirOperation } from '../../../desktop/src/main/workdir-probe-host/index.js';
import { detectHostWorktreeForRead, type HostBranchSyncReadOptions } from '../agent/worktree-lifecycle.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { WorktreeMeta } from '../../../desktop/src/main/worktree/types.js';
import type { BranchSyncRequest, BranchSyncStatus } from '../../../desktop/src/shared/worktreeBranchSync.js';
import { branchSyncFailureMessage, parseBranchSyncRequest } from '../../../desktop/src/main/worktree/branchSyncHandlers.js';
import {
  readOwnerWorktreeScope,
  resolveOwnedDirectory,
  scopeAuthorizesDirectory,
  type OwnerStampLike,
} from '../agent/worktree-read-scope.js';

/** The read-only slice of the Host worktree lifecycle these channels need. */
export interface GitWorktreeLifecycleReads {
  getForSession(
    sessionId: string,
    owner: OwnerStampLike,
    client?: CurrentDbClientSnapshot | null,
  ): Promise<WorktreeMeta | null>;
  listAll(owner: OwnerStampLike, client?: CurrentDbClientSnapshot | null): Promise<WorktreeMeta[]>;
  branchSyncStatus(request: BranchSyncRequest, options: HostBranchSyncReadOptions): Promise<BranchSyncStatus>;
}

export interface GitWorktreeDeps {
  /** Lazily created Host worktree lifecycle (ports + store) shared with the agent runtime. */
  getWorktree(): GitWorktreeLifecycleReads;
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
  'worktree:get-for-session': {
    result: {
      sessionId: 'required', name: 'required', path: 'required', baseRepo: 'required', branch: 'required',
      sourceBranch: 'required', createdAt: 'required', generation: 'optional', recoveryKey: 'optional',
      quarantinePath: 'optional', backgroundCheckoutPending: 'optional', ephemeral: 'optional',
      multibox: 'optional', multiboxEnv: 'optional', pendingSessionTransfer: 'optional',
      ownerStamp: 'optional',
    } satisfies ResultFields<WorktreeMeta>,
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
    } satisfies ResultFields<WorktreeMeta>,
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
    const result = await run(admission);
    assertCurrent(ctx);
    if (getCurrentDbClientSnapshot() !== client) {
      throwIpcError('OWNER_CHANGED', 'Git request belongs to an inactive account');
    }
    return result;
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
    'worktree:get-for-session': (args, ctx) => read(ctx, (admission) => {
      const sessionId = requireSessionId(args[0]);
      return deps.getWorktree().getForSession(sessionId, admission.owner, admission.client);
    }),
    'worktree:list-all': (_args, ctx) => read(ctx, (admission) =>
      deps.getWorktree().listAll(admission.owner, admission.client)),
  };
}
