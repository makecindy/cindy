import path from 'node:path';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { resolveGitCommonDir } from '../../../desktop/src/main/git-context/headReader.js';
import {
  getCurrentDbClientSnapshot,
  type CurrentDbClientSnapshot,
} from '../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { runBoundedWorkdirOperation } from '../../../desktop/src/main/workdir-probe-host/index.js';
import { scopeAuthorizesDirectory, type OwnerWorktreeScope } from './worktree-read-scope.js';

export interface GitReadOwnerChecks {
  isOwnerCurrent?(stamp: HostIpcHandlerContext['owner']): boolean;
  isOwnerBoundaryPending?(): boolean;
}

export interface GitReadAdmission {
  readonly client: CurrentDbClientSnapshot;
  readonly owner: HostIpcHandlerContext['owner'];
  assertCurrent(): void;
}

export function createGitReadAdmission(checks: GitReadOwnerChecks = {}) {
  const isOwnerCurrent = checks.isOwnerCurrent ?? (stamp => {
    const now = getActiveDataOwnerPushStamp();
    return now.dataOwnerId === stamp.dataOwnerId && now.ownerGeneration === stamp.ownerGeneration;
  });
  const isOwnerBoundaryPending = checks.isOwnerBoundaryPending ?? isAppSessionBoundaryPending;

  function assertOwner(ctx: HostIpcHandlerContext) {
    if (!ctx.owner.dataOwnerId || !isOwnerCurrent(ctx.owner) || isOwnerBoundaryPending()) {
      throwIpcError('OWNER_CHANGED', 'Git request belongs to an inactive account');
    }
    ctx.signal.throwIfAborted();
  }

  return async function admit<T>(ctx: HostIpcHandlerContext, run: (admission: GitReadAdmission) => Promise<T>): Promise<T> {
    assertOwner(ctx);
    const client = getCurrentDbClientSnapshot();
    if (!client) throwIpcError('PERMISSION_DENIED', 'No active account owns this request');
    if (client.userId !== ctx.owner.dataOwnerId) {
      throwIpcError('OWNER_CHANGED', 'Git request belongs to an inactive account');
    }
    const assertCurrent = () => {
      assertOwner(ctx);
      if (getCurrentDbClientSnapshot() !== client) {
        throwIpcError('OWNER_CHANGED', 'Git request belongs to an inactive account');
      }
    };
    try {
      return await run({ client, owner: ctx.owner, assertCurrent });
    } finally {
      assertCurrent();
    }
  };
}

export function authorizeGitDir(scope: OwnerWorktreeScope) {
  return async (gitDir: string): Promise<boolean> => {
    if (!(await scopeAuthorizesDirectory(scope, gitDir))) return false;
    const commonDir = await runBoundedWorkdirOperation(gitDir, 'git-common-dir:' + gitDir, 5_000, () => resolveGitCommonDir(gitDir))
      .catch(() => null);
    return commonDir !== null && scopeAuthorizesDirectory(scope, commonDir);
  };
}

export const GIT_LOCATION_ARGS = ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'] as const;

async function assertPathsInsideScope(scope: OwnerWorktreeScope, dirs: readonly string[]): Promise<void> {
  for (const dir of dirs) {
    if (!path.isAbsolute(dir) || !(await scopeAuthorizesDirectory(scope, dir))) {
      throwIpcError('PERMISSION_DENIED', 'Repository is outside this account projects');
    }
  }
}

function gitLocation(stdout: string): string[] {
  const dirs = stdout.replace(/\r?\n$/, '').split(/\r?\n/);
  return dirs.length === 2 ? dirs : [''];
}

export async function assertRepositoryInsideScope(
  scope: OwnerWorktreeScope,
  repoRoot: string,
  locate: (dir: string) => Promise<string>,
): Promise<void> {
  await assertPathsInsideScope(scope, [repoRoot]);
  await assertPathsInsideScope(scope, gitLocation(await locate(repoRoot)));
}

export async function assertNoForeignRepository(
  scope: OwnerWorktreeScope,
  candidates: readonly (string | null)[],
  locate: (dir: string) => Promise<string | null>,
): Promise<void> {
  for (const dir of new Set(candidates)) {
    if (!dir || !path.isAbsolute(dir) || !(await scopeAuthorizesDirectory(scope, dir))) continue;
    const located = await locate(dir);
    if (located !== null) await assertPathsInsideScope(scope, gitLocation(located));
  }
}
