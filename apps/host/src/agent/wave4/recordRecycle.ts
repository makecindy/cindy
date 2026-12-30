import { lstatSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../../desktop/src/main/localDb/schema.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { removeWorktreeDependencyPrep } from '../../../../desktop/src/main/worktree/dependencyPrepCore.js';
import { withWorktreeGitAdmission } from '../../../../desktop/src/main/worktree/gitExec.js';
import { hasLiveSessionReference, loadLiveSessionPathKeys } from '../../../../desktop/src/main/worktree/liveSessionRefs.js';
import { readRecycleRecord, writeRecycleRecord } from '../../../../desktop/src/main/worktree/recycleJournal.js';
import { isPendingReservationRecycle } from '../../../../desktop/src/main/worktree/recycleRecordCore.js';
import { createManagedRecycler } from '../../../../desktop/src/main/worktree/recycleMaintenanceCore.js';
import { withWorktreeResourceLock } from '../../../../desktop/src/main/worktree/resourceLock.js';
import { del as delWorktree, getForRead, readWorktreesForRead } from '../../../../desktop/src/main/worktree/worktreeStore.js';
import { releaseReservedWorktreeCheckout } from '../../../../desktop/src/main/worktree/WorktreeManager.js';
import { hasKeepSentinel, isManagedWorktreePath } from '../../../../desktop/src/main/worktree/safety.js';
import type { WorktreeMeta } from '../../../../desktop/src/main/worktree/types.js';
import type { RecordCaller, RecordOwner } from '../../assembly/account-record-operations-stage5.js';

type Channel = `local-db:sessions:${'patch-meta' | 'project-archive' | 'discard-unused'}`;
type Caller = RecordCaller & { readonly signal: AbortSignal };
type ManagedOptions = Parameters<typeof createManagedRecycler>[0];
type Check = () => void;

export interface RecordRecycleSources {
  current(): RecordOwner | null;
  busy(sessionId: string): boolean;
  withRuntimeGuard<T>(ownerId: string, write: Check, run: (held: () => boolean) => Promise<T>): Promise<T>;
  verifyResidualArchive?: ManagedOptions['verifyResidualArchive'];
}

function refused(message: string): never {
  return throwIpcError('PRECONDITION_FAILED', message);
}

function initialDirectoryId(directory: string) {
  try {
    return directoryId(directory) ?? (directoryId(path.parse(directory).root) ? null : undefined);
  } catch (error) {
    if (['EACCES', 'EPERM', 'EBUSY', 'EIO', 'ENODEV', 'ENXIO', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw error;
  }
}

function directoryId(directory: string) {
  const stat = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isDirectory() || !stat.ino || realpathSync.native(directory) !== directory)
    refused('Worktree directory identity cannot be verified');
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

export function captureRecordRecycle(profileDir: string, sources: RecordRecycleSources, request: Caller, channel: Channel) {
  const owner = sources.current() ?? refused('Missing account');
  const { ownerId, generation, db, clientEpoch, profile, accountDirectory, holdGeneration } = owner;
  const lease = owner.lease ?? refused('Missing profile lease');
  const snapshot = getCurrentDbClientSnapshot();
  const { document, signal, origin } = request;
  const authorized = request.assertAuthorized.bind(request);
  const deliver = () => {
    const current = sources.current();
    const stamp = getActiveDataOwnerPushStamp();
    signal.throwIfAborted();
    if (!document || request.document !== document || request.signal !== signal || request.sharedTask ||
      origin !== 'document' || request.origin !== origin || isAppSessionBoundaryPending() ||
      !ownerId || stamp.dataOwnerId !== ownerId || stamp.ownerGeneration !== generation ||
      !snapshot || snapshot !== getCurrentDbClientSnapshot() || snapshot.client !== db ||
      snapshot.clientEpoch !== clientEpoch || snapshot.userId !== ownerId || current?.ownerId !== ownerId ||
      current.generation !== generation || current.lease !== lease || current.db !== db ||
      current.clientEpoch !== clientEpoch || current.accountDirectory !== accountDirectory || ownerScopedUserDataPath() !== accountDirectory ||
      current.profile !== profile || realpathSync.native(profileDir) !== lease.profile ||
      realpathSync.native(profile) !== lease.profile || realpathSync.native(getUserDataDir()) !== lease.profile)
      refused('Worktree recycle request expired');
    authorized(channel);
    if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
    else lease.assertCurrent();
  };
  const write = () => {
    deliver();
    if (sources.current()?.holdGeneration !== holdGeneration) refused('Profile writer changed');
    lease.assertCurrent();
  };
  write();

  function bind(sessionId: string, meta: WorktreeMeta, guard: Check, recheck: boolean) {
    const { generation: originalGeneration, path: directory, baseRepo } = meta;
    if (!originalGeneration || meta.sessionId !== sessionId || meta.ownerStamp?.dataOwnerId !== ownerId ||
      !path.isAbsolute(directory) || !path.isAbsolute(baseRepo)) refused('Unproven worktree registration');
    const parent = path.dirname(directory);
    const [repoId, parentId, originalDirectory] = [baseRepo, parent, directory].map(initialDirectoryId);
    function checkRegistration() {
      write();
      guard();
      if (sources.busy(sessionId)) refused('Session is busy');
      const row = getForRead(sessionId);
      if (row?.generation !== originalGeneration || row?.path !== directory || row.baseRepo !== baseRepo ||
        row.ownerStamp?.dataOwnerId !== ownerId || row.pendingSessionTransfer)
        refused('Worktree registration changed');
    }
    if (!repoId || !parentId || originalDirectory === undefined || (!originalDirectory && !meta.pendingCommit)) {
      checkRegistration();
      if (readWorktreesForRead(profileDir).some(entry => entry.sessionId !== sessionId && path.resolve(entry.path) === directory))
        refused('Worktree has another registration');
      const unavailable = [repoId, parentId, originalDirectory].includes(undefined);
      if (!recheck) createLogger('host-record-recycle').warn(unavailable ? 'WORKTREE_DIRECTORY_UNAVAILABLE' : 'WORKTREE_DIRECTORY_MISSING');
      return null;
    }
    function check() {
      checkRegistration();
      if (directoryId(baseRepo) !== repoId || directoryId(parent) !== parentId)
        refused('Worktree registration changed');
      const actual = directoryId(directory);
      if (actual !== null && actual !== originalDirectory) refused('Worktree directory changed');
      if (readWorktreesForRead(profileDir).some(entry => entry.sessionId !== sessionId &&
        (path.resolve(entry.path) === directory || (actual !== null && samePhysicalDirectory(entry.path, directory)))))
        refused('Worktree has another registration');
    }
    check();
    const recycler = createManagedRecycler({
      fs, assertWritable: check, assertDeliveryCurrent: deliver,
      withLegacyWorktreeRuntimeGuard: run => sources.withRuntimeGuard(ownerId, check, run),
      verifyResidualArchive: sources.verifyResidualArchive ?? (async () => refused('Recovery archive verification unavailable')),
    });
    const run = <T>(task: () => Promise<T>) => withWorktreeResourceLock(directory, async () => {
      check();
      const result = await withWorktreeGitAdmission(check, task);
      deliver();
      return result;
    }, signal, check);
    return {
      async request(disposition?: true | 'keep') {
        check();
        if (disposition !== 'keep') await removeWorktreeDependencyPrep(directory);
        return run(async () => {
          if (originalDirectory && !isManagedWorktreePath(directory, baseRepo, [directory])) refused('Unmanaged worktree');
          await recycler.requestWorktreeRecycle(sessionId, [directory], disposition);
        });
      },
      async reclaim() {
        deliver();
        if (!getForRead(sessionId) && directoryId(directory) === null) {
          const receipt = await readRecycleRecord(directory);
          deliver();
          if (receipt?.phase === 'removed' && receipt.generation === originalGeneration &&
            receipt.meta.sessionId === sessionId && receipt.meta.ownerStamp?.dataOwnerId === ownerId) return true;
        }
        return run(async () => {
          const record = await readRecycleRecord(directory);
          check();
          if (!record || record.generation !== originalGeneration || record.meta.sessionId !== sessionId ||
            record.meta.ownerStamp?.dataOwnerId !== ownerId) refused('Missing original recycle request');
          if (meta.pendingCommit) {
            return sources.withRuntimeGuard(ownerId, check, async held => {
              const assertHeld = () => {
                if (!held()) refused('Worktree recycle request expired');
              };
              assertHeld();
              check();
              const current = await readRecycleRecord(directory);
              check();
              if (!current || current.generation !== originalGeneration || current.meta.sessionId !== sessionId ||
                current.meta.ownerStamp?.dataOwnerId !== ownerId) refused('Missing original recycle request');
              const reservation = current.meta.generation === originalGeneration && current.meta.path === directory &&
                current.meta.baseRepo === baseRepo && current.meta.pendingCommit === meta.pendingCommit;
              if (!reservation) refused('Missing original recycle request');
              const pending = isPendingReservationRecycle(current, meta);
              const retired = current.phase === 'removed';
              const kept = current.retryPolicy?.state === 'kept' || current.reason === 'user-kept';
              if (!pending && !retired && !kept) refused('Missing original recycle request');
              const row = db.drizzle.select({ status: sessions.status }).from(sessions).where(eq(sessions.id, sessionId)).get();
              check();
              if (row?.status === 'archived') return true;
              if (row && row.status !== 'deleted') return false;
              if (kept && !pending && !retired) return false;
              if (meta.quarantinePath || hasKeepSentinel(directory)) return false;
              const liveKeys = await loadLiveSessionPathKeys({
                contextPath: directory, excludeSessionId: sessionId,
                isSessionRuntimeAlive: id => sources.busy(id),
              });
              check();
              if (hasLiveSessionReference(meta, liveKeys)) return false;
              if (pending) {
                assertHeld();
                await releaseReservedWorktreeCheckout(meta, () => { assertHeld(); check(); }, {
                  requireDirectoryAbsent: true, strictRef: true,
                });
                assertHeld();
                check();
                await writeRecycleRecord({ ...current, phase: 'removed', reason: undefined }, undefined, check, deliver);
              } else if (directoryId(directory) !== null) {
                refused('The reserved project directory changed');
              }
              assertHeld();
              await delWorktree(sessionId, { path: directory, generation: originalGeneration }, check, check);
              return true;
            });
          }
          const canRemove = async () => {
            check();
            const row = db.drizzle.select({ status: sessions.status }).from(sessions).where(eq(sessions.id, sessionId)).get();
            return !row || row.status === 'deleted' || row.status === 'archived';
          };
          if (!(await canRemove())) return false;
          return recycler.recycleManagedWorktree(meta, { canRemove, isSessionRuntimeAlive: id => sources.busy(id) });
        });
      },
    };
  }

  return {
    prepare(sessionId: string, resources: readonly string[], guard: Check, recheck = false) {
      write();
      guard();
      if (sources.busy(sessionId)) refused('Session is busy');
      const meta = getForRead(sessionId);
      if (!meta) {
        if (resources.length) refused('Missing worktree registration');
        return null;
      }
      if (resources.some(value => path.resolve(value) !== path.resolve(meta.path)))
        refused('Unexpected worktree resource');
      return bind(sessionId, meta, guard, recheck);
    },
  };
}

function samePhysicalDirectory(candidate: string, directory: string): boolean {
  try { return realpathSync.native(candidate) === directory; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
