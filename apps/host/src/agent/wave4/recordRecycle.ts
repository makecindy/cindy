import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../../desktop/src/main/localDb/schema.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { withWorktreeGitAdmission } from '../../../../desktop/src/main/worktree/gitExec.js';
import { hasLiveSessionReference, loadLiveSessionPathKeys } from '../../../../desktop/src/main/worktree/liveSessionRefs.js';
import { readRecycleRecord, writeRecycleRecord } from '../../../../desktop/src/main/worktree/recycleJournal.js';
import { isPendingReservationRecycle } from '../../../../desktop/src/main/worktree/recycleRecordCore.js';
import { createManagedRecycler } from '../../../../desktop/src/main/worktree/recycleMaintenanceCore.js';
import { withWorktreeResourceLock } from '../../../../desktop/src/main/worktree/resourceLock.js';
import { del as delWorktree } from '../../../../desktop/src/main/worktree/worktreeStore.js';
import { normalizeWorktreeRegistry } from '../../../../desktop/src/main/worktree/worktreeStoreCore.js';
import { releaseReservedWorktreeCheckout } from '../../../../desktop/src/main/worktree/WorktreeManager.js';
import { hasKeepSentinel, isManagedWorktreePath } from '../../../../desktop/src/main/worktree/safety.js';
import type { WorktreeMeta } from '../../../../desktop/src/main/worktree/types.js';
import type { RecordCaller, RecordOwner } from '../../assembly/account-record-operations-stage5.js';

type Channel = `local-db:sessions:${'patch-meta' | 'project-archive' | 'discard-unused'}`;
type Caller = RecordCaller & { readonly signal: AbortSignal };
type ManagedOptions = Parameters<typeof createManagedRecycler>[0];
type Check = () => void;
const log = createLogger('host-record-recycle');

export interface RecordRecycleSources {
  current(): RecordOwner | null;
  busy(sessionId: string): boolean;
  withRuntimeGuard<T>(ownerId: string, write: Check, run: (held: () => boolean) => Promise<T>): Promise<T>;
  verifyResidualArchive?: ManagedOptions['verifyResidualArchive'];
}

function refused(message: string): never {
  return throwIpcError('PRECONDITION_FAILED', message);
}

function directoryId(directory: string) {
  const stat = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isDirectory() || !stat.ino || realpathSync.native(directory) !== directory)
    refused('Worktree directory identity cannot be verified');
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function readRegistry(profileDir: string, sessionId: string) {
  let registry: Record<string, WorktreeMeta> = {};
  let stage = 'stat';
  try {
    for (const name of ['worktrees.json', 'worktrees.json.bak']) {
      const file = path.join(profileDir, name);
      stage = 'stat';
      const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!stat) continue;
      stage = 'type';
      if (!stat.isFile()) throw new Error('Invalid registry file');
      stage = 'read';
      const text = readFileSync(file, 'utf8');
      stage = 'parse';
      const data: unknown = JSON.parse(text);
      stage = 'validate';
      registry = normalizeWorktreeRegistry(data && typeof data === 'object' && 'worktrees' in data ? data.worktrees : undefined);
      break;
    }
  } catch (error) {
    const errno = (error as NodeJS.ErrnoException | null)?.code;
    const code = stage === 'type' ? 'NOT_FILE' : stage === 'parse' ? 'INVALID_JSON' : stage === 'validate' ? 'INVALID_REGISTRY'
      : errno && ['EACCES', 'EPERM', 'EIO', 'EBUSY', 'ENOENT', 'EMFILE', 'ENOTDIR'].includes(errno) ? errno : 'IO_ERROR';
    log.warn('worktree registry read failed', { stage, code });
    return refused('Worktree registrations are unavailable');
  }
  for (const [key, entry] of Object.entries(registry)) {
    const transfer = entry?.pendingSessionTransfer;
    if (!key.trim() || entry?.sessionId !== key || typeof entry.path !== 'string' || !path.isAbsolute(entry.path) ||
      typeof entry.baseRepo !== 'string' || !path.isAbsolute(entry.baseRepo) ||
      typeof entry.name !== 'string' || typeof entry.branch !== 'string' || typeof entry.sourceBranch !== 'string' ||
      typeof entry.createdAt !== 'string' || (entry.ownerStamp !== undefined && typeof entry.ownerStamp?.dataOwnerId !== 'string') ||
      (transfer !== undefined && (typeof transfer?.sessionId !== 'string' || !transfer.sessionId.trim() ||
        typeof transfer.delegationId !== 'string' || typeof transfer.requestingBotId !== 'string')))
      refused('Worktree registrations are damaged');
    if (transfer && (key === sessionId || transfer.sessionId === sessionId)) refused('Worktree registration is changing');
  }
  return Object.values(registry);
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

  function inspect(sessionId: string, resources: readonly string[], warn = false) {
    const registry = readRegistry(profileDir, sessionId);
    const meta = registry.find(entry => entry.sessionId === sessionId);
    if (!meta) {
      if (warn && resources.some(value => existsSync(value) &&
        !registry.some(entry => path.resolve(entry.path) === path.resolve(value))))
        log.warn('unregistered task worktree left in place', { sessionId });
      return null;
    }
    const { path: directory, generation, baseRepo } = meta;
    if (typeof generation !== 'string' || !generation || meta.ownerStamp?.dataOwnerId !== ownerId)
      refused('Unproven worktree registration');
    if (resources.some(value => path.resolve(value) !== path.resolve(directory))) refused('Unexpected worktree resource');
    const repoId = directoryId(baseRepo);
    const parentId = directoryId(path.dirname(directory));
    const originalDirectory = directoryId(directory);
    if (!repoId || !parentId) refused('Missing worktree parent');
    if (registry.some(entry => entry !== meta &&
      (path.resolve(entry.path) === directory || (originalDirectory !== null && samePhysicalDirectory(entry.path, directory)))))
      refused('Worktree has another registration');
    return { meta, repoId, parentId, originalDirectory };
  }

  function bind(sessionId: string, initial: NonNullable<ReturnType<typeof inspect>>, guard: Check) {
    const { meta, repoId, parentId, originalDirectory } = initial;
    const { generation: originalGeneration, path: directory, baseRepo } = meta;
    function check() {
      write();
      guard();
      if (sources.busy(sessionId)) refused('Session is busy');
      const current = inspect(sessionId, []);
      if (!current || current.meta.generation !== originalGeneration || current.meta.path !== directory ||
        current.meta.baseRepo !== baseRepo || current.repoId !== repoId || current.parentId !== parentId)
        refused('Worktree registration changed');
      if (current.originalDirectory !== null && current.originalDirectory !== originalDirectory) refused('Worktree directory changed');
    }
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
      request: (disposition?: true | 'keep') => run(async () => {
        if (originalDirectory && !isManagedWorktreePath(directory, baseRepo, [directory])) refused('Unmanaged worktree');
        await recycler.requestWorktreeRecycle(sessionId, [directory], disposition);
      }),
      async reclaim() {
        deliver();
        if (directoryId(directory) === null && !readRegistry(profileDir, sessionId).some(entry => entry.sessionId === sessionId)) {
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
    assertCanStop(sessionId: string, resources: readonly string[]) {
      write();
      const initial = inspect(sessionId, resources);
      if (initial?.originalDirectory) {
        const { path: directory, baseRepo } = initial.meta;
        if (!isManagedWorktreePath(directory, baseRepo, [directory])) refused('Unmanaged worktree');
      }
    },
    prepare(sessionId: string, resources: readonly string[], guard: Check) {
      write();
      guard();
      if (sources.busy(sessionId)) refused('Session is busy');
      const initial = inspect(sessionId, resources, true);
      return initial && bind(sessionId, initial, guard);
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
