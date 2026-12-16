import path from 'node:path';

import { getActiveDataOwnerPushStamp } from '../appSessionState.js';
import { getUserDataDir } from '../userDataPath.js';
import { ProfileJsonStore } from './profileJsonStoreCore.js';
import {
  configureWorktreeStorePorts,
  normalizeWorktreeRegistry,
  type SafeDirectoryCleanupStoreBackend,
  type WorktreesStoreBackend,
} from './worktreeStoreCore.js';
import type { WorktreeMeta } from './types';

class JsonWorktreesStore extends ProfileJsonStore implements WorktreesStoreBackend {
  get(_key: 'worktrees', defaultValue: Record<string, WorktreeMeta>): Record<string, WorktreeMeta> {
    return this.getValue('worktrees', defaultValue) as Record<string, WorktreeMeta>;
  }

  set(key: 'worktrees', value: Record<string, WorktreeMeta>, beforeWrite?: () => void): void {
    this.setValue(key, value, beforeWrite);
  }
}

class JsonCleanupStore extends ProfileJsonStore implements SafeDirectoryCleanupStoreBackend {
  get(_key: 'pending', defaultValue: string[]): string[] {
    return this.getValue('pending', defaultValue) as string[];
  }

  set(key: 'pending', value: string[]): void {
    this.setValue(key, value);
  }
}

let storeOverride: WorktreesStoreBackend | null = null;
let registry: JsonWorktreesStore | null = null;
let cleanup: JsonCleanupStore | null = null;
let registryProfile = '';
let cleanupProfile = '';

function getStore(): WorktreesStoreBackend {
  if (storeOverride) return storeOverride;
  const profile = getUserDataDir();
  if (!registry || registryProfile !== profile) {
    registry = new JsonWorktreesStore(path.join(profile, 'worktrees.json'), false);
    registryProfile = profile;
  }
  return registry;
}

function getCleanupStore(): SafeDirectoryCleanupStoreBackend {
  const profile = getUserDataDir();
  if (!cleanup || cleanupProfile !== profile) {
    cleanup = new JsonCleanupStore(path.join(profile, 'worktree-safe-directory-cleanup.json'), true);
    cleanupProfile = profile;
  }
  return cleanup;
}

function getSnapshotStore(): Pick<WorktreesStoreBackend, 'get'> {
  return storeOverride
    ?? new JsonWorktreesStore(path.join(getUserDataDir(), 'worktrees.json'), false, { repairReads: false });
}

configureWorktreeStorePorts({
  getStore,
  getSnapshotStore,
  getCleanupStore,
  getOwnerStamp: () => getActiveDataOwnerPushStamp(),
});

export function readWorktreesForRead(profileDir: string): WorktreeMeta[] {
  const reader = new JsonWorktreesStore(path.join(profileDir, 'worktrees.json'), false, { repairReads: false });
  return Object.values(normalizeWorktreeRegistry(reader.get('worktrees', {})));
}

export function getForRead(sessionId: string): WorktreeMeta | null {
  if (!sessionId) return null;
  return normalizeWorktreeRegistry(getSnapshotStore().get('worktrees', {}))[sessionId] ?? null;
}

export function _setStoreForTests(store: WorktreesStoreBackend | null): void {
  storeOverride = store;
}

export {
  addPendingSafeDirectoryCleanups,
  assertNoRelocationConflicts,
  captureOwnerStamp,
  del,
  get,
  getAll,
  getAllForRead,
  getAllPaths,
  getPendingSafeDirectoryCleanups,
  relocatePaths,
  removePendingSafeDirectoryCleanups,
  replace,
  set,
  type RelocatedWorktreeRepo,
  type RelocateWorktreePathsOptions,
  type RelocateWorktreePathsResult,
} from './worktreeStoreCore.js';
