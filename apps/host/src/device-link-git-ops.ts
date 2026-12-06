/**
 * Host Device Link registration for Git review, Git context, and remaining Worktree channels.
 *
 * Kept separate from `device-link.ts` so the main Host transport assembly stays modular.
 * Respects coexistence plan A (`profileHold`):
 *   - Pure file/SQLite read-only channels (`git-context:*`, which only read `.git/HEAD`
 *     and local session rows without spawning `git` or repairing shared state) stay
 *     allowed while held.
 *   - Channels that spawn `git` (which can refresh `.git/index`, write merge-tree objects,
 *     or update `safe.directory`) or touch shared worktree stores (`git-review:remote-op`,
 *     `worktree:branch-sync-status`, `worktree:sync-branch`, `worktree:restore-status`,
 *     `worktree:restore-for-session`) refuse while held.
 */

import fs from 'node:fs';
import path from 'node:path';
import { GIT_REVIEW_REMOTE_OP_CHANNEL } from '@cindy/device-link';

import type { createInvokeRegistry } from '../../desktop/src/main/device-link/invokeRegistryCore.js';
import { getDeviceLinkInvokeContext, isDeviceLinkInvoke } from '../../desktop/src/main/device-link/invoke-context.js';
import {
  createGitContextCore,
  GIT_CONTEXT_CHANGED_CHANNEL,
  GIT_CONTEXT_CORE_INVOKE,
} from '../../desktop/src/main/git-context/gitContextCore.js';
import type { GitWatchSubscribeFn } from '../../desktop/src/main/git-context/GitContextService.js';
import {
  createGitReviewDeviceOpHandler,
  type GitReviewRemoteOpArgs,
} from '../../desktop/src/main/git-review/deviceOpCore.js';
import { getCurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import { createBranchSyncHandlers } from '../../desktop/src/main/worktree/branchSyncHandlers.js';
import type { HostWorktreeLifecycle } from './agent/worktree-lifecycle.js';

export interface HostDeviceLinkGitOpsDeps {
  registry: ReturnType<typeof createInvokeRegistry>;
  worktrees: HostWorktreeLifecycle;
  assertCurrent(): void;
  refuseWhileHeld(): void;
  emitScoped(channel: string, payload: unknown): void;
  subscribeFn?: GitWatchSubscribeFn;
  /** Optional grace override before tearing down idle watches (tests only). */
  unwatchGraceMs?: number;
}

export interface HostDeviceLinkGitOpsHandle {
  releaseController(controllerDeviceId: string): void;
  releaseAllControllers(keep?: (controllerDeviceId: string) => boolean): void;
  drain(): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * Pure-Node non-recursive `fs.watch` adapter for `GitContextService`.
 *
 * `GitContextService` only needs changes to `<gitDir>/HEAD`, which lives directly
 * inside `gitDir` (no recursive tree watch required), so `fs.watch` works across
 * macOS, Linux, and Windows without Electron's `watcher-host` utility process.
 */
export function createHostNodeGitWatchSubscribe(): GitWatchSubscribeFn {
  return async (dir, _ignore, onEvents, onError) => {
    let closed = false;
    const watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
      if (closed) return;
      const rawName =
        typeof filename === 'string' && filename.length > 0
          ? filename
          : Buffer.isBuffer(filename) && filename.length > 0
            ? filename.toString('utf8')
            : 'HEAD';
      // Git updates HEAD atomically via `HEAD.lock` -> `HEAD`. On macOS FSEvents,
      // the coalesced rename event can report `HEAD.lock`; normalize it to `HEAD`
      // so `GitContextService` (which debounces and deduplicates reads) never misses a switch.
      const name = rawName === 'HEAD.lock' ? 'HEAD' : rawName;
      onEvents([{ path: path.join(dir, name), type: 'update' }]);
    });
    watcher.on('error', (error) => {
      if (closed) return;
      onError(error instanceof Error ? error.message : String(error));
    });
    return {
      async unsubscribe() {
        if (closed) return;
        closed = true;
        watcher.close();
      },
    };
  };
}

/** Register Git review, Git context, and remaining Worktree handlers on the Host invoke registry. */
export function registerHostDeviceLinkGitOps(deps: HostDeviceLinkGitOpsDeps): HostDeviceLinkGitOpsHandle {
  const { registry, worktrees, assertCurrent, refuseWhileHeld, emitScoped } = deps;

  // 1. Git review aggregation (`git-review:remote-op`).
  // `get` and `summary` spawn `git status` (which can refresh `.git/index` on disk)
  // and `gitExec` (which can add `safe.directory`), so refuse while Desktop holds the profile.
  const handleGitReviewRemoteOp = createGitReviewDeviceOpHandler();
  registry.register(GIT_REVIEW_REMOTE_OP_CHANNEL, async ([args]) => {
    refuseWhileHeld();
    assertCurrent();
    const result = await handleGitReviewRemoteOp(args as GitReviewRemoteOpArgs);
    assertCurrent();
    return result;
  });

  // 2. Git HEAD / session-dir / watcher context (no PR badges or GitHub/GitLab tokens).
  // `get`/`watch`/`unwatch` are pure `.git/HEAD` fs reads; `get-for-session` reads
  // `worktreeStore.get()` (which can recover `.bak`) and `detectCwd()` (which can write
  // `safe.directory`), so it refuses while Desktop holds the profile.
  const gitContext = createGitContextCore({
    onChanged: (snapshot) => emitScoped(GIT_CONTEXT_CHANGED_CHANNEL, snapshot),
    subscribeFn: deps.subscribeFn ?? createHostNodeGitWatchSubscribe(),
    unwatchGraceMs: deps.unwatchGraceMs,
  });

  const controllerKey = () => getDeviceLinkInvokeContext()?.controllerDeviceId ?? 'local';

  registry.register(GIT_CONTEXT_CORE_INVOKE.GET, async ([workdir]) => {
    assertCurrent();
    const result = await gitContext.get(workdir);
    assertCurrent();
    return result;
  });

  registry.register(GIT_CONTEXT_CORE_INVOKE.GET_FOR_SESSION, async ([payload]) => {
    refuseWhileHeld();
    assertCurrent();
    const result = await gitContext.getForSession(payload);
    assertCurrent();
    return result;
  });

  registry.register(GIT_CONTEXT_CORE_INVOKE.WATCH, async ([workdir]) => {
    assertCurrent();
    await gitContext.watchForController(controllerKey(), workdir);
    assertCurrent();
  });

  registry.register(GIT_CONTEXT_CORE_INVOKE.UNWATCH, async ([workdir]) => {
    assertCurrent();
    await gitContext.unwatchForController(controllerKey(), workdir);
    assertCurrent();
  });

  // 3. Remaining 4 Worktree channels (branch sync + restore).
  const branchSync = createBranchSyncHandlers({
    assertTrustedAppRendererEvent: () => {
      throwIpcError('PERMISSION_DENIED', 'Trusted Cindy caller required');
    },
    isDeviceLinkInvoke,
    getCallerScope: () => {
      const owner = getCurrentDbClientSnapshot();
      return owner
        ? JSON.stringify([
            owner.userId,
            owner.clientEpoch,
            getDeviceLinkInvokeContext()?.controllerDeviceId ?? 'local',
          ])
        : null;
    },
  });

  registry.register('worktree:branch-sync-status', async ([input]) => {
    // `readBranchSyncStatus` can refresh the Git index (`git status`), write merge-tree
    // objects on diverged branches, and update `safe.directory` via `gitExec`, so refuse while held.
    refuseWhileHeld();
    assertCurrent();
    const result = await branchSync.status(undefined, input);
    assertCurrent();
    return result;
  });

  registry.register('worktree:sync-branch', async ([input]) => {
    refuseWhileHeld();
    assertCurrent();
    const result = await branchSync.sync(undefined, input);
    assertCurrent();
    return result;
  });

  registry.register('worktree:restore-status', async ([sessionId]) => {
    // `getWorktreeRestoreStatus` can trigger `gitExec` `safe.directory` updates and
    // Windows `worktrees.json.bak` rename recovery, so refuse while Desktop holds the profile.
    refuseWhileHeld();
    assertCurrent();
    if (typeof sessionId !== 'string' || !sessionId) return { state: 'no-worktree' };
    const result = await worktrees.getRestoreStatus(sessionId);
    assertCurrent();
    return result;
  });

  registry.register('worktree:restore-for-session', async ([sessionId]) => {
    refuseWhileHeld();
    assertCurrent();
    if (typeof sessionId !== 'string' || !sessionId) {
      return { ok: false, message: 'invalid sessionId' };
    }
    const result = await worktrees.restoreForSession(sessionId);
    assertCurrent();
    return result;
  });

  return {
    releaseController: gitContext.releaseController,
    releaseAllControllers: gitContext.releaseAllControllers,
    drain: () => branchSync.drain(),
    async dispose() {
      await Promise.allSettled([gitContext.dispose(), branchSync.drain()]);
    },
  };
}
