import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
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
interface InspectedCheckout {
  meta: WorktreeMeta;
  repoId: string;
  parentId: string;
  originalDirectory: string | null;
}
export type CheckoutState =
  | { kind: 'none'; warning?: string }
  | { kind: 'deferred'; initial: InspectedCheckout; warning: string }
  | { kind: 'bound'; initial: InspectedCheckout };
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
      if (!lstatSync(file, { bigint: true, throwIfNoEntry: false })) continue;
      const stat = statSync(file, { bigint: true });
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
  const entries: WorktreeMeta[] = [];
  const damaged: unknown[] = [];
  for (const [key, entry] of Object.entries(registry)) {
    const transfer = entry?.pendingSessionTransfer;
    if (!key.trim() || entry?.sessionId !== key || typeof entry.path !== 'string' || !path.isAbsolute(entry.path) ||
      typeof entry.baseRepo !== 'string' || !path.isAbsolute(entry.baseRepo) ||
      typeof entry.name !== 'string' || typeof entry.branch !== 'string' || typeof entry.sourceBranch !== 'string' ||
      typeof entry.createdAt !== 'string' ||
      (entry.generation !== undefined && (typeof entry.generation !== 'string' || !entry.generation.trim())) ||
      (entry.ownerStamp !== undefined && typeof entry.ownerStamp?.dataOwnerId !== 'string') ||
      (transfer !== undefined && (typeof transfer?.sessionId !== 'string' || !transfer.sessionId.trim() ||
        typeof transfer.delegationId !== 'string' || typeof transfer.requestingBotId !== 'string'))) {
      if (key === sessionId || entry?.sessionId === sessionId) refused('Worktree registrations are damaged');
      damaged.push(entry);
    } else entries.push(entry);
    if (transfer && (key === sessionId || transfer.sessionId === sessionId)) refused('Worktree registration is changing');
  }
  return { entries, damaged };
}

function contains(parent: string, child: string) {
  const fold = (value: string) => value.normalize('NFC').toLowerCase();
  const relative = path.relative(fold(parent), fold(child));
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

interface ResolvedPath {
  fullPath: string;
  existingPath: string;
}

function resolvedPath(value: string): ResolvedPath | null {
  try {
    const canonical = realpathSync.native(value);
    return { fullPath: canonical, existingPath: canonical };
  } catch (error) {
    const parent = path.dirname(value);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === value ||
      lstatSync(value, { bigint: true, throwIfNoEntry: false })) return null;
    const resolved = resolvedPath(parent);
    return resolved === null ? null : { ...resolved, fullPath: path.join(resolved.fullPath, path.basename(value)) };
  }
}

function windowsRoot(value: string) {
  const normalized = path.normalize(value).replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\(?=[a-z]:\\)/i, '');
  return path.parse(normalized).root.replace(/\\$/, '').toLowerCase();
}

const localWindowsDriveTypes = new Set([2, 3, 5, 6]);
let windowsDriveType: ((root: string) => number) | undefined;

function areDistinctLocalVolumes(left: ResolvedPath, right: ResolvedPath, leftRoot: string, rightRoot: string) {
  if (!/^[a-z]:$/.test(leftRoot) || !/^[a-z]:$/.test(rightRoot)) return false;
  try {
    const getDriveType: (root: string) => number = windowsDriveType ??= createRequire(import.meta.url)('koffi').load('kernel32.dll')
      .func('uint32_t GetDriveTypeW(str16)');
    if (!localWindowsDriveTypes.has(getDriveType(leftRoot + '\\')) ||
      !localWindowsDriveTypes.has(getDriveType(rightRoot + '\\'))) return false;
    const leftDev = statSync(left.existingPath, { bigint: true }).dev;
    const rightDev = statSync(right.existingPath, { bigint: true }).dev;
    return leftDev !== 0n && rightDev !== 0n && leftDev !== rightDev;
  } catch {
    return false;
  }
}

function mayOverlap(value: unknown, directory: string) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) return true;
  if (process.platform === 'win32' && !windowsRoot(value)) return true;
  const target = resolvedPath(value);
  const own = resolvedPath(directory);
  if (target === null || own === null) return true;
  if (process.platform === 'win32') {
    const targetRoot = windowsRoot(target.fullPath);
    const ownRoot = windowsRoot(own.fullPath);
    if (targetRoot !== ownRoot && !areDistinctLocalVolumes(target, own, targetRoot, ownRoot)) return true;
  }
  return [path.resolve(value), target.fullPath].some(left =>
    [directory, own.fullPath].some(right => contains(left, right) || contains(right, left)));
}

function mayShareDirectory(entry: unknown, directory: string) {
  const { path: registered, quarantinePath } = (entry ?? {}) as Partial<WorktreeMeta>;
  return mayOverlap(registered, directory) || (quarantinePath !== undefined && mayOverlap(quarantinePath, directory));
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

  function inspect(sessionId: string, resources: readonly string[]): CheckoutState {
    const { entries: registry, damaged } = readRegistry(profileDir, sessionId);
    const meta = registry.find(entry => entry.sessionId === sessionId);
    if (!meta) {
      const warning = resources.some(value => existsSync(value) &&
        !registry.some(entry => path.resolve(entry.path) === path.resolve(value)))
        ? 'unregistered task worktree left in place'
        : undefined;
      return { kind: 'none', warning };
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
    const initial: InspectedCheckout = { meta, repoId, parentId, originalDirectory };
    if (damaged.some(entry => mayShareDirectory(entry, directory)) || registry.some(entry => entry !== meta &&
      entry.quarantinePath !== undefined && mayOverlap(entry.quarantinePath, directory))) {
      return { kind: 'deferred', initial, warning: 'task worktree left in place beside an overlapping registration' };
    }
    return { kind: 'bound', initial };
  }

  function assertMatchesStopSnapshot(expected: CheckoutState, current: CheckoutState) {
    if (current.kind !== expected.kind) refused('Worktree registration changed');
    if (expected.kind === 'none' || current.kind === 'none') return;
    const { meta: before, repoId, parentId, originalDirectory } = expected.initial;
    const { meta: after } = current.initial;
    if (after.generation !== before.generation || after.path !== before.path ||
      after.baseRepo !== before.baseRepo || current.initial.repoId !== repoId || current.initial.parentId !== parentId)
      refused('Worktree registration changed');
    if (current.initial.originalDirectory !== originalDirectory) refused('Worktree directory changed');
  }

  function bind(sessionId: string, initial: InspectedCheckout, guard: Check) {
    const { meta, repoId, parentId, originalDirectory } = initial;
    const { generation: originalGeneration, path: directory, baseRepo } = meta;
    function check() {
      write();
      guard();
      if (sources.busy(sessionId)) refused('Session is busy');
      const current = inspect(sessionId, []);
      if (current.kind !== 'bound' || current.initial.meta.generation !== originalGeneration ||
        current.initial.meta.path !== directory || current.initial.meta.baseRepo !== baseRepo ||
        current.initial.repoId !== repoId || current.initial.parentId !== parentId)
        refused('Worktree registration changed');
      if (current.initial.originalDirectory !== null && current.initial.originalDirectory !== originalDirectory)
        refused('Worktree directory changed');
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
        if (directoryId(directory) === null && !readRegistry(profileDir, sessionId).entries.some(entry => entry.sessionId === sessionId)) {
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
      if (initial.kind === 'bound' && initial.initial.originalDirectory) {
        const { path: directory, baseRepo } = initial.initial.meta;
        if (!isManagedWorktreePath(directory, baseRepo, [directory])) refused('Unmanaged worktree');
      }
      return initial;
    },
    prepare(sessionId: string, resources: readonly string[], guard: Check, expected?: CheckoutState) {
      write();
      guard();
      if (sources.busy(sessionId)) refused('Session is busy');
      const current = inspect(sessionId, resources);
      if (expected) assertMatchesStopSnapshot(expected, current);
      if (current.kind !== 'bound') {
        if (current.warning) log.warn(current.warning, { sessionId });
        return null;
      }
      return bind(sessionId, current.initial, guard);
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
