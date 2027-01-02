import { checkoutAdvice } from '../../../desktop/src/main/worktree/checkoutAdviceCore.js';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { acquireWindowsPackagedInstanceBarrier } from '../../../desktop/src/main/windowsPackagedInstanceBarrier.js';
import { withStableOwnerBoundaryMutation } from '../../../desktop/src/main/authBoundaryQuarantine.js';
import { createPrecreatedCancellation } from '../../../desktop/src/main/worktree/precreatedCancellationCore.js';
import { configureWorktreeManagerPorts } from '../../../desktop/src/main/worktree/WorktreeManagerPorts.js';
import {
  cancelPrecreatedWorktree,
  createWorktree,
  discardPrecreatedWorktree,
  discardPrecreatedWorktreeByRecoveryKey,
  getForSession,
  getRemovalPreview,
  listBranches,
  listWorktreeSparseProfiles,
  reclaimFailedCreateResidue,
  reconcilePendingSafeDirectoryCleanups,
  suggestName,
} from '../../../desktop/src/main/worktree/WorktreeManager.js';
import { readBranchSyncStatus, readOriginDefaultBranch, type BranchSyncReadOptions } from '../../../desktop/src/main/worktree/branchSync.js';
import { readWorktreeBaseStatusFromMeta, refreshWorktreeBaseForSession } from '../../../desktop/src/main/worktree/baseRefreshCore.js';
import { createReadOnlyGitBudget, readOnlyGitExec, type ReadOnlyGitBudget } from '../../../desktop/src/main/worktree/readOnlyGit.js';
import { detectCwdForHostRead } from '../../../desktop/src/main/worktree/detectCwd.js';
import { readWorktreesForRead } from '../../../desktop/src/main/worktree/worktreeStore.js';
import {
  hibernateManagedWorktreeWith,
  type HibernateFailureCode,
  type HibernateWorktreeOptions,
} from '../../../desktop/src/main/worktree/hibernateWorktreeCore.js';
import { pathKey } from '../../../desktop/src/main/worktree/liveSessionRefs.js';
import {
  hasRecordedRecovery,
  InvalidRecycleRecordError,
  isPendingExplicitHibernationRecord,
} from '../../../desktop/src/main/worktree/recycleRecordCore.js';
import { physicalWorktreeKey } from '../../../desktop/src/main/worktree/resourceLock.js';
import { getWorktreeRestoreMutation } from '../../../desktop/src/main/worktree/restoreLock.js';
import {
  parseManagedWorktreePath,
  registeredToAnotherTask,
  resolveUnownedManagedWorktreeReadiness,
  type UnownedWorktreeStatState,
} from '../../../desktop/src/main/worktree/restorePlanCore.js';
import { runBoundedWorkdirOperation } from '../../../desktop/src/main/workdir-probe-host/index.js';
import type { AttachedWorktreeReadiness } from '../../../desktop/src/main/maker-ipc/workingDirectoryPreflight.js';
import type { WorktreeMeta } from '../../../desktop/src/main/worktree/types.js';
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
import { captureRecordRecycle, type RecordRecycleSources } from './wave4/recordRecycle.js';
import { isPackagedWorktreeClient, restoreHostWorktree, withWindowsWorktreeGuard } from './worktree-restore.js';
import { readHostWorktreeRecycleRecords, readHostWorktreeRestoreStatus } from './worktree-restore-status.js';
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
  const withRuntimeGuard: RecordRecycleSources['withRuntimeGuard'] = (ownerId, write, run) =>
    withStableOwnerBoundaryMutation(ownerId, async () => {
      write();
      ensureWriteEntry();
      const held = () => { write(); return true; };
      return process.platform === 'win32' ? withWindowsWorktreeGuard(profileDir, held, run) : run(held);
    });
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

  const browse = createWorktreeBrowseReads(profileDir);

  const findManagedWorktreeRoot = (candidatePath: string): string | null => {
    try {
      let current = path.resolve(candidatePath);
      for (;;) {
        if (parseManagedWorktreePath(current)) return current;
        const parent = path.dirname(current);
        if (parent === current) return null;
        current = parent;
      }
    } catch {
      return null;
    }
  };

  return {
    browse,
    captureRecordRecycle: (
      sources: Omit<RecordRecycleSources, 'withRuntimeGuard'>,
      request: Parameters<typeof captureRecordRecycle>[2],
      channel: Parameters<typeof captureRecordRecycle>[3],
    ) => captureRecordRecycle(profileDir, { ...sources, withRuntimeGuard }, request, channel),
    restore: (id: string, owner: string, scope: Parameters<typeof restoreHostWorktree>[3], assertCurrent: () => void) =>
      restoreHostWorktree(profileDir, id, owner, scope, assertCurrent),
    baseStatus: async (
      sessionId: string,
      owner: OwnerStampLike,
      client?: CurrentDbClientSnapshot | null,
    ) => {
      const [entries, scope] = await Promise.all([
        readWorktreesForRead(profileDir),
        readOwnerWorktreeScope(client),
      ]);
      const owned = projectWorktreeRegistry(entries, scope, owner);
      if (!owned.some((meta) => meta.sessionId === sessionId)) {
        return readWorktreeBaseStatusFromMeta(null);
      }
      const raw = entries.find((meta) => meta.sessionId === sessionId) ?? null;
      return readWorktreeBaseStatusFromMeta(raw);
    },
    refreshBase: (
      sessionId: string,
      ownerId: string,
      assertCurrent: () => void,
      opts: {
        isTurnRunning: (id: string, worktreePath: string) => boolean | Promise<boolean>;
        onWorktreeChanged?: (id: string) => void;
        signal?: AbortSignal;
      },
    ) =>
      withStableOwnerBoundaryMutation(ownerId, async () => {
        assertCurrent();
        ensureWriteEntry();
        return withWorktreeGitAdmission(assertCurrent, () =>
          refreshWorktreeBaseForSession(sessionId, {
            assertWriteAllowed: assertCurrent,
            isTurnRunning: opts.isTurnRunning,
            onWorktreeChanged: opts.onWorktreeChanged,
            signal: opts.signal,
          }),
        );
      }),
    restoreStatus: (sessionId: string, input: Parameters<typeof readHostWorktreeRestoreStatus>[2]) =>
      readHostWorktreeRestoreStatus(profileDir, sessionId, input),
    hibernate: (
      meta: WorktreeMeta,
      params: {
        ownerId: string;
        assertAdmission: () => void;
        withScheduleFence: <T>(task: () => Promise<T>) => Promise<T>;
        canHibernate: () => Promise<{ ok: true } | { ok: false; code: HibernateFailureCode; reason: string; message: string }>;
        isSessionRuntimeAlive?: (sessionId: string) => boolean | undefined;
        onRemoved?: () => Promise<void>;
        options?: HibernateWorktreeOptions;
      },
    ) => {
      ensureWriteEntry();
      return hibernateManagedWorktreeWith(
        meta,
        {
          fsOps: fsPromises,
          ownerId: params.ownerId,
          assertAdmission: params.assertAdmission,
          withRuntimeGuard: (task) =>
            withStableOwnerBoundaryMutation(params.ownerId, async () => {
              const check = () => {
                try {
                  params.assertAdmission();
                  return true;
                } catch {
                  return false;
                }
              };
              if (process.platform !== 'win32') return task(check);
              const lease = await acquireWindowsPackagedInstanceBarrier({
                userDataDir: profileDir,
                programName: BRAND_IDENTITY.executableName,
                verifyClientOwner: (pid) => isPackagedWorktreeClient(profileDir, pid),
              });
              try {
                params.assertAdmission();
                return await task(() => check() && lease.isHeld());
              } finally {
                await lease.release();
              }
            }),
          withScheduleFence: params.withScheduleFence,
          canHibernate: params.canHibernate,
          isSessionRuntimeAlive: params.isSessionRuntimeAlive,
          onRemoved: params.onRemoved,
        },
        params.options,
      );
    },
    async ensureReadyForSend(
      sessionId: string,
      workingDir: string,
      admission: {
        owner: OwnerStampLike;
        client: CurrentDbClientSnapshot | null;
        assertWritable: () => void;
        profileHoldGeneration: () => number;
      },
    ): Promise<'ready' | 'gone' | 'retry'> {
      const expectedKey = pathKey(workingDir);
      const worktreeRoot = findManagedWorktreeRoot(workingDir);
      const worktreeKey = pathKey(worktreeRoot);
      const ownerId = admission.owner.dataOwnerId;
      if (!expectedKey || !worktreeRoot || !worktreeKey || !ownerId || !admission.client) return 'retry';

      const holdGen = admission.profileHoldGeneration();
      const assertCurrent = () => {
        admission.assertWritable();
        if (admission.profileHoldGeneration() !== holdGen) {
          throwIpcError('PRECONDITION_FAILED', 'Profile hold changed during worktree restore');
        }
        if (getCurrentDbClientSnapshot() !== admission.client) {
          throwIpcError('OWNER_CHANGED', 'Worktree restore belongs to an inactive account');
        }
      };

      try {
        const profile = await fsPromises.realpath(profileDir);
        const physicalRoot = await physicalWorktreeKey(worktreeRoot);
        const { current, record } = await readHostWorktreeRecycleRecords(profile, physicalRoot, sessionId);
        const dirExists = await fsPromises.stat(workingDir).then((stat) => stat.isDirectory(), () => false);
        const currentTransitioning = current?.phase === 'removing' || current?.phase === 'restoring';
        if (currentTransitioning) {
          const isOwnRecoverableTransition = Boolean(
            record && current && record.id === current.id
            && record.meta.sessionId === sessionId
            && hasRecordedRecovery(record)
            && !getWorktreeRestoreMutation(sessionId),
          );
          if (!isOwnRecoverableTransition) return 'retry';
        } else if (dirExists && !(record?.phase === 'removed' && hasRecordedRecovery(record))) {
          if (registeredToAnotherTask(readWorktreesForRead(profileDir), sessionId, worktreeRoot)) {
            const [binding] = await admission.client.client.drizzle.select({ worktreePath: sessions.worktreePath })
              .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
            assertCurrent();
            if (!binding || pathKey(binding.worktreePath) === worktreeKey) return 'retry';
          }
          return 'ready';
        }

        assertCurrent();
        const scope = await readOwnerWorktreeScope(admission.client);
        const row = scope.sessions.get(sessionId);
        if (!row || pathKey(row.workingDir) !== expectedKey) return 'retry';

        let ownerSessionId: string | null = null;
        if (pathKey(row.worktreePath) === worktreeKey) {
          ownerSessionId = sessionId;
        } else {
          const registered = readWorktreesForRead(profileDir).find((meta) => pathKey(meta.path) === worktreeKey);
          const registeredRow = registered ? scope.sessions.get(registered.sessionId) : undefined;
          if (registered && registeredRow && registeredRow.status !== 'deleted') {
            ownerSessionId = registered.sessionId;
          } else {
            const matching = [...scope.sessions.values()].filter(
              (candidate) => candidate.status !== 'deleted' && pathKey(candidate.worktreePath) === worktreeKey,
            );
            ownerSessionId = matching.find((candidate) => candidate.status === 'active')?.id ?? matching[0]?.id ?? null;
          }
        }
        if (!ownerSessionId) {
          return resolveUnownedManagedWorktreeReadiness(worktreeRoot, workingDir, {
            statPath: async (targetPath): Promise<UnownedWorktreeStatState> => {
              try {
                return await runBoundedWorkdirOperation(targetPath, Symbol('host-unowned-worktree-stat'), 5000, async () => {
                  try {
                    return (await fsPromises.stat(targetPath)).isDirectory() ? 'directory' : 'other';
                  } catch (error) {
                    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'enoent' : 'other';
                  }
                });
              } catch {
                return 'other';
              }
            },
            isRecycleTransitioning: async () => currentTransitioning,
          });
        }

        const result = await restoreHostWorktree(
          profileDir,
          ownerSessionId,
          ownerId,
          async () => {
            const liveScope = await readOwnerWorktreeScope(admission.client);
            return {
              scope: liveScope,
              owner: admission.owner,
              budget: createReadOnlyGitBudget(),
              checkoutAdmission: (registry) =>
                browse.checkoutAdmission({ scope: liveScope, owner: admission.owner }, registry),
            };
          },
          assertCurrent,
        );
        if (!result.ok || result.snapshotApplied === false) {
          if (result.reason === 'gone') {
            const stillExists = await fsPromises.stat(worktreeRoot).then(() => true, () => false);
            return stillExists ? 'retry' : 'gone';
          }
          return 'retry';
        }
        const restoredDirExists = await fsPromises.stat(workingDir).then((stat) => stat.isDirectory(), () => false);
        return restoredDirExists ? 'ready' : 'retry';
      } catch {
        return 'retry';
      }
    },
    async ensureAttachedReadyForSend(
      sessionId: string,
      workingDir: string,
      admission: {
        owner: OwnerStampLike;
        client: CurrentDbClientSnapshot | null;
        assertWritable: () => void;
        profileHoldGeneration: () => number;
      },
    ): Promise<AttachedWorktreeReadiness> {
      const expectedKey = pathKey(workingDir);
      if (!expectedKey || findManagedWorktreeRoot(workingDir)) return { status: 'ready' };
      const ownerId = admission.owner.dataOwnerId;
      if (!ownerId || !admission.client) return { status: 'retry' };

      const holdGen = admission.profileHoldGeneration();
      const assertCurrent = () => {
        admission.assertWritable();
        if (admission.profileHoldGeneration() !== holdGen) {
          throwIpcError('PRECONDITION_FAILED', 'Profile hold changed during worktree restore');
        }
        if (getCurrentDbClientSnapshot() !== admission.client) {
          throwIpcError('OWNER_CHANGED', 'Worktree restore belongs to an inactive account');
        }
      };

      let worktreeRoot: string | undefined;
      try {
        const [row] = await admission.client.client.drizzle
          .select({
            workingDir: sessions.workingDir,
            worktreePath: sessions.worktreePath,
            remoteHostId: sessions.remoteHostId,
          })
          .from(sessions)
          .where(eq(sessions.id, sessionId))
          .limit(1);
        if (!row || row.remoteHostId || !row.worktreePath) return { status: 'ready' };
        if (pathKey(row.workingDir) !== expectedKey) return { status: 'ready' };
        if (!parseManagedWorktreePath(row.worktreePath)) return { status: 'ready' };
        worktreeRoot = path.resolve(row.worktreePath);
        const targetKey = pathKey(worktreeRoot);
        if (!targetKey) return { status: 'ready' };
        if (registeredToAnotherTask(readWorktreesForRead(profileDir), sessionId, worktreeRoot)) {
          return { status: 'retry', worktreePath: worktreeRoot };
        }

        const mutating = getWorktreeRestoreMutation(sessionId);
        if (mutating) await mutating;

        const targetRoot = worktreeRoot;
        const probeScope = `${ownerId}:${admission.owner.ownerGeneration ?? 0}:${sessionId}:${targetKey}`;
        let current: Awaited<ReturnType<typeof readHostWorktreeRecycleRecords>>['current'];
        let record: Awaited<ReturnType<typeof readHostWorktreeRecycleRecords>>['record'];
        try {
          ({ current, record } = await runBoundedWorkdirOperation(
            targetRoot,
            `attached-worktree-send-journal:${pathKey(profileDir)}:${probeScope}`,
            5000,
            async () => {
              const profile = await fsPromises.realpath(profileDir);
              const physicalRoot = await physicalWorktreeKey(targetRoot);
              return readHostWorktreeRecycleRecords(profile, physicalRoot, sessionId);
            },
          ));
        } catch (error) {
          if (error instanceof InvalidRecycleRecordError) {
            const dirExists = await runBoundedWorkdirOperation(
              targetRoot,
              `attached-worktree-send-stat:${probeScope}`,
              5000,
              () => fsPromises.stat(targetRoot).then((stat) => stat.isDirectory(), () => false),
            ).catch(() => false);
            if (!dirExists || error.phase === 'removing' || error.phase === 'restoring') {
              return { status: 'retry', worktreePath: targetRoot };
            }
            return { status: 'ready' };
          }
          return { status: 'retry', worktreePath: targetRoot };
        }

        const currentTransitioning = current?.phase === 'removing' || current?.phase === 'restoring';
        if (currentTransitioning) {
          const isOwnRecoverableTransition = Boolean(
            record && current && record.id === current.id
            && isPendingExplicitHibernationRecord(record, sessionId)
            && !getWorktreeRestoreMutation(sessionId),
          );
          if (!isOwnRecoverableTransition) return { status: 'retry', worktreePath: targetRoot };
        } else if (!isPendingExplicitHibernationRecord(record, sessionId)) {
          return { status: 'ready' };
        }

        assertCurrent();
        const result = await restoreHostWorktree(
          profileDir,
          sessionId,
          ownerId,
          async () => {
            const liveScope = await readOwnerWorktreeScope(admission.client);
            return {
              scope: liveScope,
              owner: admission.owner,
              budget: createReadOnlyGitBudget(),
              checkoutAdmission: (registry) =>
                browse.checkoutAdmission({ scope: liveScope, owner: admission.owner }, registry),
            };
          },
          assertCurrent,
        );
        if (!result.ok || result.snapshotApplied === false) {
          return { status: 'retry', worktreePath: targetRoot };
        }
        const restoredDirExists = await runBoundedWorkdirOperation(
          targetRoot,
          `attached-worktree-send-restored-stat:${probeScope}`,
          5000,
          () => fsPromises.stat(targetRoot).then((stat) => stat.isDirectory(), () => false),
        ).catch(() => false);
        return restoredDirExists ? { status: 'ready' } : { status: 'retry', worktreePath: targetRoot };
      } catch {
        return { status: 'retry', ...(worktreeRoot ? { worktreePath: worktreeRoot } : {}) };
      }
    },
    async detect(cwd: string, options?: ReadOnlyGitBudget) {
      const result = await detectHostWorktreeForRead(cwd, options);
      return checkoutAdvice({ ...result, supportsRecoveryKeyDiscard: true, supportsCheckout: false });
    },
    async listBranches(baseRepo: string, options?: ReadOnlyGitBudget) {
      const budget = createReadOnlyGitBudget(options);
      const branches = await listBranches(baseRepo, (args, cwd, opts) => readOnlyGitExec(args, cwd, budget, opts));
      const remoteDefaultBranch = await readOriginDefaultBranch(baseRepo, {
        readOnly: true,
        ...budget,
      }).catch(() => undefined);
      return { ...branches, remoteDefaultBranch };
    },
    listSparseProfiles: (baseRepo: string) => listWorktreeSparseProfiles(baseRepo),
    suggestName: (baseRepo: string, options?: ReadOnlyGitBudget) => {
      const budget = createReadOnlyGitBudget(options);
      return suggestName(baseRepo, {
        exec: (args, cwd, opts) => readOnlyGitExec(args, cwd, budget, opts),
        ignoreGitErrors: true,
      });
    },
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
