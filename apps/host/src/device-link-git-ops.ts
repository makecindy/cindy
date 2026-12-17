import fs from 'node:fs';
import path from 'node:path';
import {
  GIT_CONTEXT_CHANGED_CHANNEL,
  GIT_CONTEXT_GET_CHANNEL,
  GIT_CONTEXT_GET_FOR_SESSION_CHANNEL,
  GIT_REVIEW_REMOTE_OP_CHANNEL,
} from '@cindy/device-link';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';

import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../desktop/src/main/appSessionState.js';
import type { createInboundDispatch } from '../../desktop/src/main/device-link/dispatch.js';
import type { createInvokeRegistry } from '../../desktop/src/main/device-link/invokeRegistryCore.js';
import { getDeviceLinkInvokeContext } from '../../desktop/src/main/device-link/invoke-context.js';
import type { createRemoteControlAccess } from '../../desktop/src/main/device-link/remoteControlAccessCore.js';
import { getCurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.js';
import {
  createGitContextCore,
  GIT_CONTEXT_CORE_INVOKE,
} from '../../desktop/src/main/git-context/gitContextCore.js';
import type { GitWatchSubscribeFn } from '../../desktop/src/main/git-context/GitContextService.js';
import type { GitReviewRemoteOpArgs } from '../../desktop/src/main/git-review/reviewWriteCommandsCore.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import type { GitReviewSshPool } from './agent/git-review-ssh.js';
import type { HostWorktreeLifecycle } from './agent/worktree-lifecycle.js';
import { authorizeGitDir } from './agent/git-read-admission.js';
import { readOwnerWorktreeScope, resolveOwnedDirectory } from './agent/worktree-read-scope.js';
import { assembleDeviceGitReviewReads } from './assembly/git-review-commands-stage5.js';
import { gitWorktreeIpcBindings } from './ipc-bindings/git-worktree.js';

export interface HostDeviceLinkGitOpsDeps {
  registry: ReturnType<typeof createInvokeRegistry>;
  worktrees: HostWorktreeLifecycle;
  getSshPool?: () => GitReviewSshPool | null;
  dispatch: Pick<ReturnType<typeof createInboundDispatch>, 'captureInboundController' | 'remoteInvokeEpoch'>;
  access: Pick<ReturnType<typeof createRemoteControlAccess>,
    'isControllerAccessAllowed' | 'deviceAccessGeneration' | 'remoteControlAccessGeneration'>;
  readDeviceLinkSettings(): { remoteControlEnabled: boolean };
  controllerAllowed(peer: string): boolean;
  profileHoldGeneration?(): number;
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

function watchEventName(filename: string | Buffer | null): string {
  if (typeof filename === 'string' && filename.length > 0) return filename;
  if (Buffer.isBuffer(filename) && filename.length > 0) return filename.toString('utf8');
  return 'HEAD';
}

export function createHostNodeGitWatchSubscribe(): GitWatchSubscribeFn {
  return async (dir, _ignore, onEvents, onError) => {
    let closed = false;
    const watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
      if (closed) return;
      const rawName = watchEventName(filename);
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

type DeviceReviewContext = HostIpcHandlerContext & {
  readonly controllerDeviceId: string;
  registerReplyCheck: (check: () => boolean) => void;
};

function createReadContext(): HostIpcHandlerContext {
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

function createReviewContext(replyChecks: Array<() => boolean>): DeviceReviewContext {
  const origin = getDeviceLinkInvokeContext();
  return {
    ...createReadContext(),
    controllerDeviceId: origin?.controllerDeviceId ?? '',
    registerReplyCheck: (check) => {
      replyChecks.push(check);
    },
  };
}

function isSshUnavailable(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === 'SSH_UNAVAILABLE';
}

function requireControllerDeviceId(): string {
  const controllerDeviceId = getDeviceLinkInvokeContext()?.controllerDeviceId;
  if (typeof controllerDeviceId !== 'string' || controllerDeviceId.length === 0) {
    throwIpcError('PERMISSION_DENIED', 'Controller context is required');
  }
  return controllerDeviceId;
}

export function registerHostDeviceLinkGitOps(deps: HostDeviceLinkGitOpsDeps): HostDeviceLinkGitOpsHandle {
  const {
    registry,
    worktrees,
    dispatch,
    access,
    readDeviceLinkSettings,
    controllerAllowed,
    assertCurrent,
    refuseWhileHeld,
    emitScoped,
  } = deps;

  const gitContextReads = gitWorktreeIpcBindings({
    assertWritable: () => {
      assertCurrent();
      refuseWhileHeld();
    },
    profileHoldGeneration: () => deps.profileHoldGeneration?.() ?? 0,
    getWorktree: () => worktrees,
  });

  const currentHoldGeneration = () => deps.profileHoldGeneration?.() ?? 0;
  const assertHoldCurrent = (generation: number) => {
    if (currentHoldGeneration() !== generation) {
      throwIpcError('PRECONDITION_FAILED', 'Host profile is held');
    }
  };

  const readDeviceReview = assembleDeviceGitReviewReads(
    {
      getWorktree: () => worktrees,
      getSshPool: () => deps.getSshPool?.() ?? null,
    },
    { dispatch, access, readDeviceLinkSettings, controllerAllowed },
  );

  registry.register(GIT_REVIEW_REMOTE_OP_CHANNEL, async ([args]) => {
    refuseWhileHeld();
    assertCurrent();
    const holdGeneration = currentHoldGeneration();
    const replyChecks: Array<() => boolean> = [];
    let result: unknown;
    try {
      result = await readDeviceReview(args as GitReviewRemoteOpArgs, createReviewContext(replyChecks));
    } catch (error) {
      assertCurrent();
      assertHoldCurrent(holdGeneration);
      if (isSshUnavailable(error)) {
        return { ok: false, message: 'SSH workspace review is unavailable on the controlled device' };
      }
      throw error;
    }
    assertCurrent();
    assertHoldCurrent(holdGeneration);
    if (!replyChecks.every((check) => check())) {
      throwIpcError('PERMISSION_DENIED', 'Remote Git review is not authorized');
    }
    assertCurrent();
    assertHoldCurrent(holdGeneration);
    return result;
  });

  const gitContext = createGitContextCore({
    onChanged: (snapshot) => emitScoped(GIT_CONTEXT_CHANGED_CHANNEL, snapshot),
    subscribeFn: deps.subscribeFn ?? createHostNodeGitWatchSubscribe(),
    unwatchGraceMs: deps.unwatchGraceMs,
  });

  async function resolveWatchTarget(workdir: unknown): Promise<string> {
    const result = await gitContextReads[GIT_CONTEXT_GET_CHANNEL]!([workdir], createReadContext());
    return (result as { workdir: string }).workdir;
  }

  function createWatchAuthorizer(target: string, controllerDeviceId: string): (gitDir: string | null) => Promise<boolean> {
    return async (gitDir) => {
      const owner = getActiveDataOwnerPushStamp();
      const database = getCurrentDbClientSnapshot();
      if (!owner.dataOwnerId || !database || database.userId !== owner.dataOwnerId
        || isAppSessionBoundaryPending() || !access.isControllerAccessAllowed(controllerDeviceId)) return false;
      try {
        const scope = await readOwnerWorktreeScope(database);
        const resolved = await resolveOwnedDirectory(target, scope);
        if (resolved !== target) return false;
        if (gitDir !== null && !(await authorizeGitDir(scope)(gitDir))) return false;
        const ownerNow = getActiveDataOwnerPushStamp();
        const databaseNow = getCurrentDbClientSnapshot();
        return !isAppSessionBoundaryPending() && ownerNow.dataOwnerId === owner.dataOwnerId
          && ownerNow.ownerGeneration === owner.ownerGeneration && databaseNow === database
          && access.isControllerAccessAllowed(controllerDeviceId);
      } catch {
        return false;
      }
    };
  }

  registry.register(GIT_CONTEXT_CORE_INVOKE.GET, async ([workdir]) => {
    assertCurrent();
    const result = await gitContextReads[GIT_CONTEXT_GET_CHANNEL]!([workdir], createReadContext());
    assertCurrent();
    return result;
  });

  registry.register(GIT_CONTEXT_CORE_INVOKE.GET_FOR_SESSION, async ([payload]) => {
    refuseWhileHeld();
    assertCurrent();
    const holdGeneration = currentHoldGeneration();
    const result = await gitContextReads[GIT_CONTEXT_GET_FOR_SESSION_CHANNEL]!([payload], createReadContext());
    assertCurrent();
    assertHoldCurrent(holdGeneration);
    return result;
  });

  registry.register(GIT_CONTEXT_CORE_INVOKE.WATCH, async ([workdir, consumer]) => {
    assertCurrent();
    const controllerDeviceId = requireControllerDeviceId();
    const target = await resolveWatchTarget(workdir);
    await gitContext.watchForController(controllerDeviceId, target, consumer, {
      authorizeGitDir: createWatchAuthorizer(target, controllerDeviceId),
    });
    assertCurrent();
  });

  registry.register(GIT_CONTEXT_CORE_INVOKE.UNWATCH, async ([workdir, consumer]) => {
    assertCurrent();
    const controllerDeviceId = requireControllerDeviceId();
    const target = await resolveWatchTarget(workdir);
    await gitContext.unwatchForController(controllerDeviceId, target, consumer);
    assertCurrent();
  });

  return {
    releaseController: gitContext.releaseController,
    releaseAllControllers: gitContext.releaseAllControllers,
    dispose: () => gitContext.dispose(),
  };
}
