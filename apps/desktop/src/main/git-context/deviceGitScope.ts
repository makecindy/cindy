import { realpath } from 'node:fs/promises';
import path from 'node:path';

import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { runBoundedWorkdirOperation } from '../workdir-probe-host/index.js';
import { resolveGitCommonDir } from './headReader.js';

const OWNER_DIRECTORY_PROBE_TIMEOUT_MS = 5_000;

export interface DeviceGitOwnerScope {
  roots: string[];
  ownerId: string;
  ownerGeneration: number;
  database: CurrentDbClientSnapshot;
  assertCurrent(): void;
}

function isWithinPhysicalRoot(physicalPath: string, root: string): boolean {
  const relative = path.relative(root, physicalPath);
  if (relative === '') return true;
  if (path.isAbsolute(relative)) return false;
  return relative !== '..' && !relative.startsWith('..' + path.sep);
}

async function physicalDirectory(
  candidate: string,
  timeoutMs = OWNER_DIRECTORY_PROBE_TIMEOUT_MS,
): Promise<string | null> {
  if (timeoutMs <= 0) return null;
  try {
    return await runBoundedWorkdirOperation(
      candidate,
      'device-git-realpath:' + candidate,
      timeoutMs,
      () => realpath(candidate),
    );
  } catch {
    return null;
  }
}

export async function readDeviceGitOwnerScope(): Promise<DeviceGitOwnerScope> {
  const stamp = getActiveDataOwnerPushStamp();
  const database = getCurrentDbClientSnapshot();
  if (isAppSessionBoundaryPending()) {
    throwIpcError('OWNER_CHANGED', 'Git request belongs to an inactive account');
  }
  if (!stamp.dataOwnerId || !database || database.userId !== stamp.dataOwnerId) {
    throwIpcError('PERMISSION_DENIED', 'No active account owns this request');
  }
  const rows = await database.client.drizzle
    .select({
      workingDir: sessions.workingDir,
      projectDir: sessions.projectDir,
      worktreePath: sessions.worktreePath,
      remoteHostId: sessions.remoteHostId,
    })
    .from(sessions);
  const roots = new Set<string>();
  for (const row of rows) {
    if (row.remoteHostId) continue;
    for (const candidate of [row.workingDir, row.projectDir, row.worktreePath]) {
      if (candidate && path.isAbsolute(candidate)) roots.add(path.resolve(candidate));
    }
  }
  const scope: DeviceGitOwnerScope = {
    roots: [...roots],
    ownerId: stamp.dataOwnerId,
    ownerGeneration: stamp.ownerGeneration,
    database,
    assertCurrent() {
      const currentOwner = getActiveDataOwnerPushStamp();
      if (isAppSessionBoundaryPending()
        || currentOwner.dataOwnerId !== scope.ownerId
        || currentOwner.ownerGeneration !== scope.ownerGeneration
        || getCurrentDbClientSnapshot() !== scope.database) {
        throwIpcError('OWNER_CHANGED', 'Git request belongs to an inactive account');
      }
    },
  };
  scope.assertCurrent();
  return scope;
}

export async function resolveDeviceOwnedDirectory(
  candidate: string,
  scope: DeviceGitOwnerScope,
): Promise<string | null> {
  scope.assertCurrent();
  if (scope.roots.length === 0) return null;
  const requested = path.resolve(candidate);
  const physical = await physicalDirectory(requested);
  if (!physical) return null;
  scope.assertCurrent();
  if (scope.roots.includes(requested) || scope.roots.includes(physical)) return physical;
  const likelyRoots: string[] = [];
  const aliases: string[] = [];
  for (const root of scope.roots) {
    const likely = isWithinPhysicalRoot(requested.toLowerCase(), root.toLowerCase())
      || isWithinPhysicalRoot(physical.toLowerCase(), root.toLowerCase());
    (likely ? likelyRoots : aliases).push(root);
  }
  const deadline = performance.now() + OWNER_DIRECTORY_PROBE_TIMEOUT_MS;
  for (const root of [...likelyRoots, ...aliases]) {
    scope.assertCurrent();
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    const resolved = await physicalDirectory(root, remaining);
    if (resolved && isWithinPhysicalRoot(physical, resolved)) return physical;
  }
  return null;
}

export async function authorizeDeviceGitDir(
  scope: DeviceGitOwnerScope,
  gitDir: string,
): Promise<boolean> {
  const directory = await resolveDeviceOwnedDirectory(gitDir, scope);
  if (!directory) return false;
  const commonDir = await runBoundedWorkdirOperation(
    directory,
    'device-git-common-dir:' + directory,
    OWNER_DIRECTORY_PROBE_TIMEOUT_MS,
    () => resolveGitCommonDir(directory),
  ).catch(() => null);
  return commonDir !== null && (await resolveDeviceOwnedDirectory(commonDir, scope)) !== null;
}

export async function requireDeviceOwnedGitDirectory(workdir: string): Promise<string> {
  const scope = await readDeviceGitOwnerScope();
  scope.assertCurrent();
  const physical = await resolveDeviceOwnedDirectory(workdir, scope);
  scope.assertCurrent();
  if (!physical) throwIpcError('PERMISSION_DENIED', 'Directory is outside this account projects');
  return physical;
}

export function createDeviceGitRereadAuthorizer(target: string): (gitDir: string | null) => Promise<boolean> {
  return async (gitDir) => {
    try {
      const scope = await readDeviceGitOwnerScope();
      const resolved = await resolveDeviceOwnedDirectory(target, scope);
      if (resolved !== target) return false;
      if (gitDir !== null && !(await authorizeDeviceGitDir(scope, gitDir))) return false;
      scope.assertCurrent();
      return true;
    } catch {
      return false;
    }
  };
}
