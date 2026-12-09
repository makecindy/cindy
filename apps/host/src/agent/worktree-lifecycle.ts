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
  reclaimFailedCreateResidue,
  reconcilePendingSafeDirectoryCleanups,
  suggestName,
} from '../../../desktop/src/main/worktree/WorktreeManager.js';
import { readBranchSyncStatus, readOriginDefaultBranch, type BranchSyncReadOptions } from '../../../desktop/src/main/worktree/branchSync.js';
import { createReadOnlyGitBudget, type ReadOnlyGitBudget } from '../../../desktop/src/main/worktree/readOnlyGit.js';
import { detectCwdForHostRead } from '../../../desktop/src/main/worktree/detectCwd.js';
import { readWorktreesForRead } from '../../../desktop/src/main/worktree/worktreeStore.js';
import type { BranchSyncRequest } from '../../../desktop/src/shared/worktreeBranchSync.js';
import { configureWorktreeStoreDbSync } from '../../../desktop/src/main/worktree/worktreeStoreCore.js';
import { getCurrentDbClientSnapshot, getDbClient, type CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { eq } from 'drizzle-orm';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { withWorktreeGitAdmission } from '../../../desktop/src/main/worktree/gitExec.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from './provisional-session-commit.js';
import { createWorktreeBrowseReads } from './worktree-browse.js';
import { restoreHostWorktree } from './worktree-restore.js';
import { readHostWorktreeRestoreStatus } from './worktree-restore-status.js';
import {
  projectWorktreeRegistry,
  readOwnerWorktreeScope,
  type OwnerStampLike,
} from './worktree-read-scope.js';

export type HostBranchSyncReadOptions = ReadOnlyGitBudget & Required<Pick<BranchSyncReadOptions, 'resolveAuthorizedCheckout'>>;

export function captureHostWorktreeWrite(
  deps: HostTaskWriteAdmissionDeps,
  caller: Parameters<typeof captureHostTaskWriteAdmission>[1] = { owner: deps.readOwnerStamp() },
) {
  const assertAdmission = captureHostTaskWriteAdmission(deps, caller);
  const client = getCurrentDbClientSnapshot();
  const ownerId = caller.owner.dataOwnerId;
  if (!ownerId || !client) throwIpcError('PRECONDITION_FAILED', 'Host task storage is not ready');
  let refusal: { error: unknown } | undefined;
  const assertWriteAllowed = () => {
    try {
      assertAdmission();
      if (client.userId !== ownerId || client !== getCurrentDbClientSnapshot()) {
        throwIpcError('OWNER_CHANGED', 'Worktree request belongs to an inactive account');
      }
    } catch (error) {
      refusal ??= { error };
      throw error;
    }
  };
  assertWriteAllowed();
  return { ownerId, client, assertWriteAllowed, refusal: () => refusal };
}

export function detectHostWorktreeForRead(cwd: string, options?: ReadOnlyGitBudget) {
  const budget = createReadOnlyGitBudget(options);
  return detectCwdForHostRead(cwd, {
    signal: budget.signal,
    deadlineAtMs: budget.deadlineAtMs,
  });
}

export function createHostWorktreeLifecycle(profileDir: string) {
  let registryDirectoryReady = false;
  const ensureWriteEntry = () => {
    if (registryDirectoryReady) return;
    fs.mkdirSync(path.join(profileDir, '.dev-instances'), { recursive: true });
    registryDirectoryReady = true;
  };
  const cancellation = createPrecreatedCancellation({
    app: { getPath: () => profileDir },
    readOwnerId: () => getActiveDataOwnerPushStamp().dataOwnerId,
  });
  const syncWorktreePath = async (sessionId: string, worktreePath: string | null, client = getDbClient()) => {
    client.drizzle.update(sessions).set({ worktreePath })
      .where(eq(sessions.id, sessionId)).run();
  };
  configureWorktreeStoreDbSync(syncWorktreePath);
  configureWorktreeManagerPorts({
    ...cancellation,
    recycleManagedWorktree: async () => {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'General Worktree archive recovery is not available in the Node Host');
    },
  });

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
    restore: (id: string, owner: string, scope: Parameters<typeof restoreHostWorktree>[3], assertCurrent: () => void) =>
      restoreHostWorktree(profileDir, id, owner, scope, assertCurrent),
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
    createWorktree: (req: Parameters<typeof createWorktree>[0], options?: Parameters<typeof createWorktree>[1]) => {
      options?.assertWriteAllowed?.();
      const client = getDbClient();
      return createWorktree(req, {
        ...options,
        prepareRuntimeReferences: ensureWriteEntry,
        syncWorktreePath: (sessionId, worktreePath) => syncWorktreePath(sessionId, worktreePath, client),
      });
    },
    discardPrecreatedWorktree: (sessionId: string, worktreePath: string, options?: Parameters<typeof discardPrecreatedWorktree>[2]) => {
      options?.assertWriteAllowed?.();
      if (!options?.assertWriteAllowed) ensureWriteEntry();
      const run = () => discardPrecreatedWorktree(sessionId, worktreePath, options);
      return options?.assertWriteAllowed ? withWorktreeGitAdmission(options.assertWriteAllowed, run) : run();
    },
    discardPrecreatedWorktreeByRecoveryKey: (
      sessionId: string, recoveryKey: string, options?: Parameters<typeof discardPrecreatedWorktreeByRecoveryKey>[2],
    ) => {
      options?.assertWriteAllowed?.();
      if (!options?.assertWriteAllowed) ensureWriteEntry();
      const run = () => discardPrecreatedWorktreeByRecoveryKey(sessionId, recoveryKey, options);
      return options?.assertWriteAllowed ? withWorktreeGitAdmission(options.assertWriteAllowed, run) : run();
    },
    cancelPrecreatedWorktree: (...[sessionId, locator, options]: Parameters<typeof cancelPrecreatedWorktree>) => {
      options.assertWriteAllowed?.();
      if (!options.assertWriteAllowed) ensureWriteEntry();
      const run = () => cancelPrecreatedWorktree(sessionId, locator, options);
      return options.assertWriteAllowed ? withWorktreeGitAdmission(options.assertWriteAllowed, run) : run();
    },
    reclaimFailedCreate: (...[sessionId, locator, options]: Parameters<typeof reclaimFailedCreateResidue>) =>
      withWorktreeGitAdmission(options.assertWriteAllowed,
        () => reclaimFailedCreateResidue(sessionId, locator, options)),
    async getRemovalPreview(sessionId: string) {
      const { canDiscardChanges: _discard, ...preview } = await getRemovalPreview(sessionId);
      return preview;
    },
    async backfillWorktreePath(sessionId: string, assertWriteAllowed?: () => void): Promise<void> {
      assertWriteAllowed?.();
      const meta = readWorktreesForRead(profileDir).find(entry => entry.sessionId === sessionId);
      if (meta?.path && !meta.backgroundCheckoutPending
        && (!meta.ownerStamp || meta.ownerStamp.dataOwnerId === getActiveDataOwnerPushStamp().dataOwnerId)) {
        assertWriteAllowed?.();
        await syncWorktreePath(sessionId, meta.path);
      }
    },
  };
}

export type HostWorktreeLifecycle = ReturnType<typeof createHostWorktreeLifecycle>;
