import fs from 'node:fs';
import path from 'node:path';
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
import { readBranchSyncStatus, readOriginDefaultBranch, type BranchSyncReadOptions } from '../../../desktop/src/main/worktree/branchSync.js';
import { createReadOnlyGitBudget, type ReadOnlyGitBudget } from '../../../desktop/src/main/worktree/readOnlyGit.js';
import { detectCwdForHostRead } from '../../../desktop/src/main/worktree/detectCwd.js';
import { readWorktreesForRead } from '../../../desktop/src/main/worktree/worktreeStore.js';
import type { BranchSyncRequest } from '../../../desktop/src/shared/worktreeBranchSync.js';
import { configureWorktreeStoreDbSync } from '../../../desktop/src/main/worktree/worktreeStoreCore.js';
import { getDbClient, type CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { eq } from 'drizzle-orm';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createWorktreeBrowseReads } from './worktree-browse.js';
import { readHostWorktreeRestorePlan, readHostWorktreeRestoreStatus } from './worktree-restore-status.js';
import { restoreRecordedWorktreeCore } from '../../../desktop/src/main/worktree/restoreRecoveryCore.js';
import { withWorktreeResourceLock } from '../../../desktop/src/main/worktree/resourceLock.js';
import { acquireWindowsPackagedInstanceBarrier } from '../../../desktop/src/main/windowsPackagedInstanceBarrier.js';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import type { WorktreeRestoreResult } from '../../../desktop/src/main/worktree/restore.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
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
 * Bind the shared Git lifecycle to this Host's profile. The general archive/recovery
 * recycler remains Desktop-only; the narrow precreated flow uses preserveDirty and
 * never enters that port.
 *
 * Browse reads use a separate read-only contract: no profile directory is created, no Git
 * ownership/config repair, and the shared registry is projected onto the current owner.
 */
export function createHostWorktreeLifecycle(profileDir: string) {
  // runtimeLeases.readWorktreeRuntimePaths requires the registry directory, but only a
  // mutation needs it: a browse read must leave a fresh profile byte-for-byte unchanged.
  let registryDirectoryReady = false;
  const ensureWriteEntry = () => {
    if (registryDirectoryReady) return;
    fs.mkdirSync(path.join(profileDir, '.dev-instances'), { recursive: true });
    registryDirectoryReady = true;
  };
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
    async restoreForSession(
      sessionId: string,
      readScope: () => Promise<Parameters<typeof readHostWorktreeRestorePlan>[2]>,
      assertWritable: () => void,
      signal: AbortSignal,
    ): Promise<Omit<WorktreeRestoreResult, 'detail'>> {
      const failure = { ok: false, reason: 'git-error' } as const;
      const readPlan = async () => readHostWorktreeRestorePlan(profileDir, sessionId, await readScope(), true);
      try {
        const { status } = await readPlan();
        if (status.state === 'no-worktree' || status.state === 'gone') return { ok: false, reason: status.state };
        const directory = status.worktreePath;
        return await withWorktreeResourceLock(directory, async () => {
          const lease = process.platform === 'win32' ? await acquireWindowsPackagedInstanceBarrier({
            userDataDir: profileDir, programName: BRAND_IDENTITY.executableName, allowRegisteredClient: true,
          }) : undefined;
          const held = () => {
            assertWritable();
            return !lease || lease.isHeld();
          };
          try {
            const current = await readPlan();
            if (current.status.state === 'no-worktree' || current.status.state === 'gone'
              || path.resolve(current.status.worktreePath) !== path.resolve(directory) || !held()) return failure;
            const record = current.record;
            if (current.status.state === 'present' && current.status.hasSnapshot === false
              && (!record || record.phase === 'restored')) {
              return { ok: true, snapshotApplied: true };
            }
            if (!record || record.archive) {
              throwIpcError('UNSUPPORTED_CAPABILITY', 'This worktree snapshot requires recovery in the embedded desktop app');
            }
            // Keep session and resource locking while using the just-admitted journal, not a looser second read.
            ensureWriteEntry();
            const restored = await restoreRecordedWorktreeCore(sessionId, directory, {
              readRecord: async () => structuredClone(record),
              withRuntimeGuard: task => task(held),
            });
            return restored ? { ok: true, snapshotApplied: true } : failure;
          } finally {
            await lease?.release();
          }
        }, signal);
      } catch (error) {
        if (isIpcError(error) || signal.aborted) throw error;
        return failure;
      }
    },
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
