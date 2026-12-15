import fs from 'node:fs';
import path from 'node:path';
import { GIT_REVIEW_REMOTE_OP_CHANNEL } from '@cindy/device-link';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';

import { getActiveDataOwnerPushStamp } from '../../desktop/src/main/appSessionState.js';
import type { createInvokeRegistry } from '../../desktop/src/main/device-link/invokeRegistryCore.js';
import { getDeviceLinkInvokeContext } from '../../desktop/src/main/device-link/invoke-context.js';
import {
  createGitContextCore,
  GIT_CONTEXT_CHANGED_CHANNEL,
  GIT_CONTEXT_CORE_INVOKE,
} from '../../desktop/src/main/git-context/gitContextCore.js';
import type { GitWatchSubscribeFn } from '../../desktop/src/main/git-context/GitContextService.js';
import {
  parseBranchDiffPayload,
  parseCommitDiffPayload,
  parseCommitsPayload,
  parseFileDiffPayload,
  parseImagePreviewPayload,
  parseMarkdownPreviewPayload,
  parseReviewDataPayload,
  parseSessionId,
  readReviewBranchDiff,
  readReviewCommitDiff,
  readReviewCommits,
  readReviewData,
  readReviewFileDiff,
  readReviewImagePreview,
  readReviewMarkdownPreview,
  readReviewSummary,
} from '../../desktop/src/main/git-review/readCore.js';
import {
  handleGitReviewRemoteOp,
  type GitReviewRemoteOpArgs,
} from '../../desktop/src/main/git-review/reviewWriteCommandsCore.js';
import { createSshPreviewReaderDeps } from '../../desktop/src/main/git-review/sshReviewBackendCore.js';
import {
  getTurnChangeSets,
  listTurnChangeSets,
  TURN_CHANGE_SET_DETAIL_ID_LIMIT,
} from '../../desktop/src/main/turn-change-set/store.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import type { GitReviewSshPool } from './agent/git-review-ssh.js';
import type { HostWorktreeLifecycle } from './agent/worktree-lifecycle.js';
import { createGitReviewReadOperation } from './ipc-bindings/git-review.js';

export interface HostDeviceLinkGitOpsDeps {
  registry: ReturnType<typeof createInvokeRegistry>;
  worktrees: Pick<HostWorktreeLifecycle, 'getForSession'>;
  getSshPool?: () => GitReviewSshPool | null;
  assertCurrent(): void;
  refuseWhileHeld(): void;
  emitScoped(channel: string, payload: unknown): void;
  subscribeFn?: GitWatchSubscribeFn;
  unwatchGraceMs?: number;
}

export interface HostDeviceLinkGitOpsHandle {
  releaseController(controllerDeviceId: string): void;
  releaseAllControllers(keep?: (controllerDeviceId: string) => boolean): void;
  dispose(): Promise<void>;
}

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

function createReviewContext(): HostIpcHandlerContext {
  const owner = getActiveDataOwnerPushStamp();
  return {
    caller: 'local',
    owner: {
      dataOwnerId: owner.dataOwnerId,
      ownerGeneration: owner.ownerGeneration,
    },
    signal: new AbortController().signal,
  };
}

function assertSharedTaskSessionMatch(sessionId: string): void {
  const sharedTask = getDeviceLinkInvokeContext()?.sharedTask;
  if (sharedTask && sharedTask.author.sessionId !== sessionId) {
    throwIpcError('PERMISSION_DENIED', 'Shared review workspace unavailable');
  }
}

export function registerHostDeviceLinkGitOps(deps: HostDeviceLinkGitOpsDeps): HostDeviceLinkGitOpsHandle {
  const { registry, worktrees, assertCurrent, refuseWhileHeld, emitScoped } = deps;
  const review = createGitReviewReadOperation(
    {
      getWorktree: () => worktrees,
      getSshPool: () => deps.getSshPool?.() ?? null,
    },
    'local-and-ssh',
  );
  const remotePreview = { createRemotePreviewDeps: createSshPreviewReaderDeps };

  async function dispatchReviewOp(op: string, payload: unknown): Promise<unknown> {
    switch (op) {
      case 'turn-list': {
        const sessionId = parseSessionId(payload);
        assertSharedTaskSessionMatch(sessionId);
        return listTurnChangeSets(sessionId);
      }
      case 'turn-get': {
        const sessionId = parseSessionId(payload);
        assertSharedTaskSessionMatch(sessionId);
        const ids = (payload as { ids?: unknown }).ids;
        if (
          !Array.isArray(ids) ||
          ids.length > TURN_CHANGE_SET_DETAIL_ID_LIMIT ||
          ids.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 256)
        ) {
          throwIpcError('INVALID_PARAMS', 'Invalid turn change-set ids');
        }
        return getTurnChangeSets(sessionId, ids as string[]);
      }
      case 'get':
        return review(
          createReviewContext(),
          'git-and-svn',
          () => parseReviewDataPayload(payload),
          ({ sessionId, options }, reviewDeps) => readReviewData(sessionId, options, reviewDeps),
        );
      case 'summary':
        return review(
          createReviewContext(),
          'git-and-svn',
          () => ({ sessionId: parseSessionId(payload) }),
          ({ sessionId }, reviewDeps) => readReviewSummary(sessionId, reviewDeps),
        );
      case 'commits':
        return review(
          createReviewContext(),
          'git',
          () => parseCommitsPayload(payload),
          ({ sessionId, baseRef }, reviewDeps) => readReviewCommits(sessionId, baseRef, reviewDeps),
        );
      case 'commit-diff':
        return review(
          createReviewContext(),
          'git',
          () => parseCommitDiffPayload(payload),
          ({ sessionId, oid, options }, reviewDeps) => readReviewCommitDiff(sessionId, oid, options, reviewDeps),
        );
      case 'branch-diff':
        return review(
          createReviewContext(),
          'git',
          () => parseBranchDiffPayload(payload),
          ({ sessionId, baseRef, options }, reviewDeps) => readReviewBranchDiff(sessionId, baseRef, options, reviewDeps),
        );
      case 'file-diff':
        return review(
          createReviewContext(),
          'git-and-svn',
          () => parseFileDiffPayload(payload),
          ({ sessionId, request }, reviewDeps) => readReviewFileDiff(sessionId, request, reviewDeps),
        );
      case 'image-preview':
        return review(
          createReviewContext(),
          'git',
          () => parseImagePreviewPayload(payload),
          ({ sessionId, request }, reviewDeps) =>
            readReviewImagePreview(sessionId, request, { ...reviewDeps, ...remotePreview }),
        );
      case 'markdown-preview':
        return review(
          createReviewContext(),
          'git',
          () => parseMarkdownPreviewPayload(payload),
          ({ sessionId, request }, reviewDeps) =>
            readReviewMarkdownPreview(sessionId, request, { ...reviewDeps, ...remotePreview }),
        );
      default:
        return null;
    }
  }

  registry.register(GIT_REVIEW_REMOTE_OP_CHANNEL, async ([args]) => {
    refuseWhileHeld();
    assertCurrent();
    const result = await handleGitReviewRemoteOp(args as GitReviewRemoteOpArgs, dispatchReviewOp);
    assertCurrent();
    return result;
  });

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

  registry.register(GIT_CONTEXT_CORE_INVOKE.WATCH, async ([workdir, consumer]) => {
    assertCurrent();
    await gitContext.watchForController(controllerKey(), workdir, consumer);
    assertCurrent();
  });

  registry.register(GIT_CONTEXT_CORE_INVOKE.UNWATCH, async ([workdir, consumer]) => {
    assertCurrent();
    await gitContext.unwatchForController(controllerKey(), workdir, consumer);
    assertCurrent();
  });

  return {
    releaseController: gitContext.releaseController,
    releaseAllControllers: gitContext.releaseAllControllers,
    dispose: () => gitContext.dispose(),
  };
}
