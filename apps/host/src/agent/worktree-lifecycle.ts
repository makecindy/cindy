import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { acquireWindowsPackagedInstanceBarrier } from '../../../desktop/src/main/windowsPackagedInstanceBarrier.js';
import { createPrecreatedCancellation } from '../../../desktop/src/main/worktree/precreatedCancellationCore.js';
import { configureWorktreeManagerPorts } from '../../../desktop/src/main/worktree/WorktreeManagerPorts.js';
import {
  cancelPrecreatedWorktree,
  createWorktree,
  discardPrecreatedWorktree,
  discardPrecreatedWorktreeByRecoveryKey,
  detectCwd,
  getForSession,
  getRemovalPreview,
  listBranches,
  reconcilePendingSafeDirectoryCleanups,
  suggestName,
} from '../../../desktop/src/main/worktree/WorktreeManager.js';
import {
  readBranchSyncStatus,
  readOriginDefaultBranch,
  type BranchSyncReadOptions,
} from '../../../desktop/src/main/worktree/branchSync.js';
import { createReadOnlyGitBudget, type ReadOnlyGitBudget } from '../../../desktop/src/main/worktree/readOnlyGit.js';
import { detectCwdForHostRead } from '../../../desktop/src/main/worktree/detectCwd.js';
import { inventoryWorktree as inventoryWorktreeDirect } from '../../../desktop/src/main/worktree/recoveryArchiveIO.js';
import {
  getWorktreeRestoreStatus,
  hasUnsupportedEncryptedWorktreeRecovery,
  restoreWorktreeForSession,
} from '../../../desktop/src/main/worktree/restore.js';
import { configureRestoreRecoveryPorts } from '../../../desktop/src/main/worktree/restoreRecoveryPorts.js';
import { readWorktreesForRead } from '../../../desktop/src/main/worktree/worktreeStore.js';
import type { BranchSyncRequest } from '../../../desktop/src/shared/worktreeBranchSync.js';
import { configureWorktreeStoreDbSync } from '../../../desktop/src/main/worktree/worktreeStoreCore.js';
import { getDbClient, type CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { eq } from 'drizzle-orm';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createWorktreeBrowseReads } from './worktree-browse.js';
import { readHostWorktreeRestoreStatus } from './worktree-restore-status.js';
import {
  projectWorktreeRegistry,
  readOwnerWorktreeScope,
  type OwnerStampLike,
} from './worktree-read-scope.js';

export type HostBranchSyncReadOptions = ReadOnlyGitBudget & Required<Pick<BranchSyncReadOptions, 'resolveAuthorizedCheckout'>>;

export function detectHostWorktreeForRead(cwd: string, options?: ReadOnlyGitBudget) {
  const budget = createReadOnlyGitBudget(options);
  return detectCwdForHostRead(cwd, {
    signal: budget.signal,
    deadlineAtMs: budget.deadlineAtMs,
  });
}

/**
 * Windows legacy packaged-Desktop guard for Host worktree recovery.
 *
 * Older Windows packaged Desktop builds have no `.dev-instances` or lease files.
 * Because the Node Host is always an external process sharing `profileDir`, on
 * `win32` it must hold Chromium's packaged startup mutex and probe the legacy
 * message-only window before mutating Git metadata, files, or recycle journals.
 */
export function createHostLegacyWorktreeRuntimeGuard(
  profileDir: string,
  options?: {
    platform?: NodeJS.Platform;
    acquireBarrier?: typeof acquireWindowsPackagedInstanceBarrier;
  },
) {
  const platform = options?.platform ?? process.platform;
  const acquireBarrier = options?.acquireBarrier ?? acquireWindowsPackagedInstanceBarrier;
  // Reentrant within the same async execution so wrapping full `restoreForSession`
  // (including branch/stash fallback) never double-acquires the Windows mutex when
  // `restoreRecordedWorktree` also enters `withLegacyWorktreeRuntimeGuard`.
  const activeHeldScope = new AsyncLocalStorage<() => boolean>();
  return async function withHostLegacyWorktreeRuntimeGuard<T>(
    task: (isHeld: () => boolean) => Promise<T>,
  ): Promise<T> {
    const inherited = activeHeldScope.getStore();
    if (inherited) return task(inherited);
    if (platform !== 'win32') return task(() => true);
    const lease = await acquireBarrier({
      userDataDir: profileDir,
      programName: BRAND_IDENTITY.executableName,
    });
    const isHeld = () => lease.isHeld();
    try {
      return await activeHeldScope.run(isHeld, () => task(isHeld));
    } finally {
      await lease.release();
    }
  };
}

/**
 * Bind the shared Git lifecycle to this Host's profile. The general archive/recovery
 * recycler remains Desktop-only; the narrow precreated flow uses preserveDirty and
 * never enters that port.
 *
 * Browse reads use a separate read-only contract: no profile directory is created, no Git
 * ownership/config repair, and the shared registry is projected onto the current owner.
 */
export function createHostWorktreeLifecycle(
  profileDir: string,
  options?: {
    legacyRuntimeGuard?: ReturnType<typeof createHostLegacyWorktreeRuntimeGuard>;
  },
) {
  // runtimeLeases.readWorktreeRuntimePaths requires the registry directory, but only a
  // mutation needs it: a browse read must leave a fresh profile byte-for-byte unchanged.
  let registryDirectoryReady = false;
  const ensureWriteEntry = () => {
    if (registryDirectoryReady) return;
    fs.mkdirSync(path.join(profileDir, '.dev-instances'), { recursive: true });
    registryDirectoryReady = true;
  };
  const legacyRuntimeGuard =
    options?.legacyRuntimeGuard ?? createHostLegacyWorktreeRuntimeGuard(profileDir);
  const cancellation = createPrecreatedCancellation({
    app: { getPath: () => profileDir },
  });
  const syncWorktreePath = async (sessionId: string, worktreePath: string | null) => {
    await getDbClient().drizzle.update(sessions).set({ worktreePath })
      .where(eq(sessions.id, sessionId));
  };
  configureWorktreeStoreDbSync(syncWorktreePath);
  configureWorktreeManagerPorts({
    ...cancellation,
    recycleManagedWorktree: async () => {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'General Worktree archive recovery is not available in the Node Host');
    },
  });
  configureRestoreRecoveryPorts({
    supportsEncryptedArchive: false,
    withLegacyWorktreeRuntimeGuard: legacyRuntimeGuard,
    inventoryWorktree: (root) => inventoryWorktreeDirect(root),
    verifyRecoveryArchive: async () => {
      throw new Error('Legacy encrypted recovery archives are not supported in the Node Host');
    },
    extractRecoveryArchive: async () => {
      throw new Error('Legacy encrypted recovery archives are not supported in the Node Host');
    },
  });

  /** Entries this account may see; anything unattributable in the shared registry stays hidden. */
  const registryForOwner = async (
    owner: OwnerStampLike,
    client?: CurrentDbClientSnapshot | null,
  ) => {
    const [entries, scope] = await Promise.all([
      readWorktreesForRead(profileDir),
      readOwnerWorktreeScope(client),
    ]);
    return projectWorktreeRegistry(entries, scope, owner);
  };

  return {
    browse: createWorktreeBrowseReads(profileDir),
    restoreStatus: (sessionId: string, input: Parameters<typeof readHostWorktreeRestoreStatus>[2]) =>
      readHostWorktreeRestoreStatus(profileDir, sessionId, input),
    async detect(cwd: string, options?: ReadOnlyGitBudget) {
      const result = await detectCwd(cwd, options);
      return { ...result, supportsRecoveryKeyDiscard: true, supportsCheckout: false };
    },
    async listBranches(baseRepo: string, options?: ReadOnlyGitBudget) {
      const budget = createReadOnlyGitBudget(options);
      const branches = await listBranches(baseRepo);
      const remoteDefaultBranch = await readOriginDefaultBranch(baseRepo, {
        readOnly: true,
        ...budget,
      }).catch(() => undefined);
      return { ...branches, remoteDefaultBranch };
    },
    suggestName,
    /** Read-only Worktree state for the local client windows (no store or git mutation). */
    async getForSession(
      sessionId: string,
      owner: OwnerStampLike,
      client?: CurrentDbClientSnapshot | null,
    ) {
      const entries = await registryForOwner(owner, client);
      return entries.find((meta) => meta.sessionId === sessionId) ?? null;
    },
    async listAll(owner: OwnerStampLike, client?: CurrentDbClientSnapshot | null) {
      return registryForOwner(owner, client);
    },
    branchSyncStatus: (request: BranchSyncRequest, options: HostBranchSyncReadOptions) =>
      readBranchSyncStatus(request, { readOnly: true, ...options }),
    reconcilePendingSafeDirectoryCleanups: (...args: Parameters<typeof reconcilePendingSafeDirectoryCleanups>) => {
      ensureWriteEntry();
      return reconcilePendingSafeDirectoryCleanups(...args);
    },
    createWorktree: (...args: Parameters<typeof createWorktree>) => {
      ensureWriteEntry();
      return createWorktree(...args);
    },
    discardPrecreatedWorktree: (...args: Parameters<typeof discardPrecreatedWorktree>) => {
      ensureWriteEntry();
      return discardPrecreatedWorktree(...args);
    },
    discardPrecreatedWorktreeByRecoveryKey: (
      ...args: Parameters<typeof discardPrecreatedWorktreeByRecoveryKey>
    ) => {
      ensureWriteEntry();
      return discardPrecreatedWorktreeByRecoveryKey(...args);
    },
    cancelPrecreatedWorktree: (...args: Parameters<typeof cancelPrecreatedWorktree>) => {
      ensureWriteEntry();
      return cancelPrecreatedWorktree(...args);
    },
    async getRestoreStatus(sessionId: string) {
      if (await hasUnsupportedEncryptedWorktreeRecovery(sessionId)) {
        throwIpcError('UNSUPPORTED_CAPABILITY', 'Legacy encrypted worktree recovery requires the desktop app');
      }
      return getWorktreeRestoreStatus(sessionId);
    },
    async restoreForSession(sessionId: string) {
      if (await hasUnsupportedEncryptedWorktreeRecovery(sessionId)) {
        throwIpcError('UNSUPPORTED_CAPABILITY', 'Legacy encrypted worktree recovery requires the desktop app');
      }
      ensureWriteEntry();
      try {
        return await legacyRuntimeGuard(async (isHeld) => {
          if (!isHeld()) {
            return {
              ok: false,
              reason: 'git-error' as const,
              detail: 'Windows packaged instance barrier is not held',
            };
          }
          return restoreWorktreeForSession(sessionId);
        });
      } catch (error) {
        return {
          ok: false,
          reason: 'git-error' as const,
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    },
    async getRemovalPreview(sessionId: string) {
      const { canDiscardChanges: _discard, ...preview } = await getRemovalPreview(sessionId);
      return preview;
    },
    /** A precreated Worktree is registered before its session row exists. */
    async backfillWorktreePath(sessionId: string): Promise<void> {
      ensureWriteEntry();
      const meta = getForSession(sessionId);
      if (meta?.path) await syncWorktreePath(sessionId, meta.path);
    },
  };
}

export type HostWorktreeLifecycle = ReturnType<typeof createHostWorktreeLifecycle>;
