import { drizzle } from 'drizzle-orm/better-sqlite3';
import { assertMemberFence, memberWriter } from '../../device-link/memberWriteFence.js';
import { tx as executeTransaction } from '../worker/opHandlers/tx.js';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import type { SessionDeleteTarget } from '@cindy/maker-shared/device-link-contract';
import { DEFAULT_DRAFT_SESSION_TITLE, titleRepeatsInput } from '@cindy/maker-shared/session-title';
import { firstUserMessageWithClearedAt } from '../latestMessageText.js';
import { INDEFINITE_SNOOZE_UNTIL } from '@cindy/maker-shared/live-task-priority';
import type { DbClient } from '../client/DbClient.js';
import type { SessionsSetTerminalStatusArgs, SessionsSetTerminalStatusResult } from '../client/tx/types.js';
import type { ProjectArchiveGuard } from '../projectArchiveGuard.js';
import type { AccountRecordPorts } from './accountRecordActionsCore.js';
import { getDbClient } from '../client/current.js';
import { drizzleForWrite } from '../client/drizzleProxy.js';
import { sessions, orcaTeams } from '../schema.js';
import { sessionPatchToRow, sessionToCamel } from '../mapper.js';
import { assertTaskNotBusyForArchive } from '../archiveBusyGuard.js';
import { assertSessionDeleteTarget, COMMITTED_SIDE_CHAT_WORKER_SQL } from '../sessionDeleteTarget.js';
import { readProjectArchiveMembers } from '../projectArchive.js';
import { inboxHandledWhere, validateInboxHandledPatch } from '../inboxHandled.js';
import { noteSessionsRestoring } from '../sessionRestoreRetention.js';
import { assertGenericSessionLifecycleAllowed } from '../archivedTaskRestore.js';
import { selectSessionWithCount } from '../sessionQueries.js';
import { captureSessionCreationCancellation, cleanupSessionRuntimeForTerminalStatus, notifySessionTerminalStatusAdmitted } from '../sessionRuntimeCleanup.js';
import { invalidateSessionGetFlight } from './sessionGetSingleFlight.js';
import { withWorktreeMutation } from './createUserSession.js';
import { readSessionWorktreeResources } from './sessionWorkingDirMove.js';
import { physicalWorktreeKey, withRetainedWorktreeLocks } from '../../worktree/resourceLock.js';
import { notifyWorktreeRecycleOpportunity } from '../../worktree/recycleEvents.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { createLogger } from '../../logger.js';

const log = createLogger('sessions');
type Check = () => void;
type RetainedWorktree = Parameters<AccountRecordPorts['patch']>[2]['retainedWorktree'];
type Lock = AccountRecordPorts['withSessionLock'];
type Status = 'archived' | 'active' | 'deleted' | undefined;
type Updated = ReturnType<typeof sessionToCamel>;
type Children = SessionsSetTerminalStatusResult['deletedSideChats'];
type Recycle = (id: string, resources: readonly string[], disposition?: true | 'keep', guard?: Check) => Promise<void>;

function notifyTerminalCommitted(callback: ((children: Children) => void) | undefined, children: Children): void {
  if (!callback) return;
  try { callback(children); } catch (error) { log.warn('terminal commit callback failed', error); }
}
const REMOTE_EDITABLE_META = new Set(['status', 'title', 'pinnedAt', 'snoozedUntil', 'inboxHandled', 'discardWorktreeChanges', 'deleteTarget', 'archiveSideChatParentId']);

type SharedTaskClosurePreparation = {
  sessionId: string;
  marker: number;
  rowIds: number[];
};

export interface SessionPatchEffects<Owner> {
  captureOwnerScope(): Owner;
  isOwnerScopeCurrent(scope: Owner): boolean;
  withSessionLock: Lock;
  recycle: Recycle;
  linkedCleanup(): ((id: string, check: () => Promise<void>) => Promise<void>) | undefined;
  titleWritten(id: string): void;
  closeShared(id: string, db: DbClient, check?: Check): Promise<void>;
  legacyClosure?: {
    prepare(id: string, db: DbClient): Promise<SharedTaskClosurePreparation | null>;
    rollback(db: DbClient, prep: SharedTaskClosurePreparation | null): Promise<void>;
    finalize(db: DbClient, prep: SharedTaskClosurePreparation | null): Promise<void>;
  };
  terminalEffects(row: Updated, status: Status, owner: Owner, db: DbClient, preserveFiles: boolean, check?: Check): void;
  publish(id: string, patch: Record<string, unknown>, owner: Owner, titleRepeatsInput?: boolean): void;
  finish(id: string, status: Status, owner: Owner, db: DbClient, parent: boolean, summarize: boolean, children: Children | undefined, check?: Check): Promise<void>;
}


export function createStatusWriteLock(requestWorktreeRecycle: Recycle, withSessionRouteLock: Lock) {
  return async function withStatusWriteLock<T>(
    db: DbClient['drizzle'],
    sessionId: string,
    status: unknown,
    task: () => Promise<T>,
    alreadyLocked = false,
    beforeWrite?: () => void,
    requireNoWorktree = false,
    recycleAfterWrite = false,
    discardWorktreeChanges?: true,
    preserveFiles = false,
    deleteTarget?: SessionDeleteTarget,
    resumingLinkedClose = false,
    delivery?: Check,
    retainedWorktree?: RetainedWorktree,
  ): Promise<T> {
    const write = async () => {
      const resources = status === undefined ? [] : await readSessionWorktreeResources(db, sessionId);
      if (requireNoWorktree && resources.length > 0) throwIpcError('PRECONDITION_FAILED', 'Task has a worktree');
      if (retainedWorktree && (status !== 'archived' && status !== 'deleted'))
        throwIpcError('PRECONDITION_FAILED', 'Worktree registration changed');
      if (retainedWorktree?.path && resources.some(value => value !== retainedWorktree.path))
        throwIpcError('PRECONDITION_FAILED', 'Worktree registration changed');
      const physicalResources = retainedWorktree?.path ? [] : await Promise.all(resources.map(physicalWorktreeKey));
      const mutate = async () => {
        beforeWrite?.();
        if (status === 'deleted') await assertDeleteTargetInDb(db, sessionId, deleteTarget);
        if (status === 'active' || (status === 'archived' && !resumingLinkedClose)) {
          const [pending] = await db.select({ id: sessions.id }).from(sessions).where(and(
            eq(sessions.id, sessionId), eq(sessions.sideChatClosePending, true),
          )).limit(1);
          if (pending) throwIpcError('PRECONDITION_FAILED', 'Finish closing the follow-up before changing its status');
        }
        let discardOnTransition = false;
        if (discardWorktreeChanges) {
          const [current] = await db.select({ status: sessions.status })
            .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
          discardOnTransition = current?.status === 'active';
          beforeWrite?.();
        }
        const requestRecycle = (status === 'archived' || status === 'deleted') && (!discardWorktreeChanges || discardOnTransition);
        if (!delivery && !recycleAfterWrite && requestRecycle) {
          await requestWorktreeRecycle(sessionId, resources, preserveFiles ? 'keep' : undefined, beforeWrite);
        }
        beforeWrite?.();
        const result = await task();
        delivery?.();
        if (recycleAfterWrite || (delivery && requestRecycle)) {
          try {
            if (delivery) beforeWrite?.();
            await requestWorktreeRecycle(sessionId, resources, preserveFiles ? 'keep' : undefined, beforeWrite);
          } catch (error) {
            if (!delivery) throw error;
            delivery();
            try { beforeWrite?.(); } catch { delivery(); return result; }
            throw error;
          }
        }
        if (discardOnTransition) {
          try {
            beforeWrite?.();
            await requestWorktreeRecycle(sessionId, resources, true, beforeWrite);
          } catch (error) {
            log.warn('could not mark archived worktree changes for discard', { sessionId, error });
          }
        }
        delivery?.();
        for (const resource of physicalResources) notifyWorktreeRecycleOpportunity(resource);
        return result;
      };
      if (retainedWorktree) {
        const retainedPaths = [
          ...(retainedWorktree.path ? [retainedWorktree.path] : []),
          ...(retainedWorktree.extraPaths ?? []),
        ];
        const normalPaths = retainedWorktree.path ? [] : resources;
        try {
          return await withRetainedWorktreeLocks(retainedPaths, async () => {
            await retainedWorktree.verify();
            return mutate();
          }, normalPaths);
        } catch (error) {
          const code = (error as { code?: string })?.code;
          if (code && error instanceof Error && error.message.startsWith(`[${code}]`)) throw error;
          if (error instanceof Error && error.message === 'Worktree resource changed')
            throwIpcError('PRECONDITION_FAILED', 'Worktree registration changed');
          log.warn('worktree mutation postponed', { code: code ?? 'unavailable' });
          throwIpcError('PRECONDITION_FAILED', 'Worktree is busy or its recovery record could not be saved');
        }
      }
      return withWorktreeMutation(resources, mutate);
    };
    if (status === undefined || alreadyLocked) return write();
    return withSessionRouteLock(sessionId, write);
  };
}

export async function writeSessionPatch(
  db: DbClient['drizzle'],
  sessionId: string,
  setObj: ReturnType<typeof sessionPatchToRow>,
  status: unknown,
  beforeWrite?: () => void,
  inboxHandled?: string | null | { reopen: string },
): Promise<void> {
  if (Object.keys(setObj).length === 0) return;
  if (status === 'active') await noteSessionsRestoring([sessionId], db);
  beforeWrite?.();
  const deletedIsTerminal = status === 'active' || status === 'archived';
  const effectiveSetObj =
    status === 'archived' && typeof setObj.archivedAt === 'number'
      ? {
          ...setObj,
          archivedAt: sql<number | null>`CASE WHEN ${sessions.status} = 'archived' THEN ${sessions.archivedAt} ELSE ${setObj.archivedAt} END`,
        }
      : setObj;
  const result = await db
    .update(sessions)
    .set(effectiveSetObj)
    .where(
      inboxHandled !== undefined ? inboxHandledWhere(sessionId, inboxHandled) : deletedIsTerminal
        ? and(eq(sessions.id, sessionId), ne(sessions.status, 'deleted'))
        : eq(sessions.id, sessionId),
    )
    .run();
  if (inboxHandled !== undefined && result.changes === 0) {
    throwIpcError('PRECONDITION_FAILED', 'Inbox activity changed before completion');
  }
  if (!deletedIsTerminal || result.changes > 0) return;

  const [existing] = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  if (!existing) throwIpcError('NOT_FOUND', 'Session 不存在');
  throwIpcError('PRECONDITION_FAILED', '已删除的任务不能恢复或归档');
}

export async function setTerminalSessionStatus(
  dbClient: DbClient,
  sessionId: string,
  status: 'archived' | 'deleted',
  { idleArchiveCutoff, archivedAt, unusedOnly, projectGuard, deleteTarget, sideChatCloseParentId }: {
    idleArchiveCutoff?: number;
    archivedAt?: number | null;
    unusedOnly?: boolean;
    projectGuard?: ProjectArchiveGuard;
    deleteTarget?: SessionDeleteTarget;
    sideChatCloseParentId?: string;
  } = {},
  guard?: () => void,
  metadata?: ReturnType<typeof sessionPatchToRow>,
  onCommitted?: (deletedSideChats: Children) => void,
): Promise<SessionsSetTerminalStatusResult['deletedSideChats']> {
  try {
    const args: SessionsSetTerminalStatusArgs = { sessionId, status,
      ...(idleArchiveCutoff !== undefined ? { idleArchiveCutoff } : {}),
      ...(archivedAt !== undefined ? { archivedAt } : {}),
      ...(projectGuard && { projectGuard }),
      ...(deleteTarget !== undefined && { deleteTarget }),
      ...(sideChatCloseParentId !== undefined && { sideChatCloseParentId }),
      ...(unusedOnly ? { unusedOnly: true as const } : {}) };
    if (metadata && guard) {
      if (!dbClient.withMemberDatabase) throwIpcError('PRECONDITION_FAILED', 'Atomic session metadata writer unavailable');
      return dbClient.withMemberDatabase(handle => {
        const deleted = handle.transaction(() => {
          const check = () => {
            guard();
            const fence = memberWriter.getStore();
            if (fence) assertMemberFence(handle, fence);
          };
          check();
          const result = executeTransaction(handle, { name: 'sessions.setTerminalStatus', args }, check) as SessionsSetTerminalStatusResult;
          drizzle(handle).update(sessions).set(metadata).where(eq(sessions.id, sessionId)).run();
          check();
          return result.deletedSideChats;
        }).immediate();
        notifyTerminalCommitted(onCommitted, deleted);
        return deleted;
      });
    }
    const result = guard ? await dbClient.tx('sessions.setTerminalStatus', args, undefined, guard)
      : await dbClient.tx('sessions.setTerminalStatus', args);
    notifyTerminalCommitted(onCommitted, result.deletedSideChats);
    return result.deletedSideChats;
  } catch (error) {
    const code = (error as { code?: string }).code;
    const message = error instanceof Error ? error.message : String(error);
    if (code === 'NOT_FOUND' || code === 'INVALID_PARAMS' || code === 'PRECONDITION_FAILED') {
      throwIpcError(code, message);
    }
    throw error;
  }
}

export async function cancelValidatedCreation(
  dbClient: DbClient, sessionId: string, status: unknown,
  assertCurrent: () => void,
  deleteTarget?: SessionDeleteTarget,
): Promise<void> {
  (await prepareCreationCancellation(dbClient, sessionId, status, assertCurrent, deleteTarget))?.();
}

async function prepareCreationCancellation(
  dbClient: DbClient, sessionId: string, status: unknown, assertCurrent: Check, deleteTarget?: SessionDeleteTarget,
): Promise<Check | undefined> {
  if (status !== 'archived' && status !== 'deleted') return;
  const cancel = captureSessionCreationCancellation(dbClient, sessionId);
  const [target] = await dbClient.drizzle.select(sessionDeletionGuardColumns)
    .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  if (!target) throwIpcError('NOT_FOUND', 'Session 不存在');
  if (status === 'deleted') assertDeleteTarget(target, deleteTarget);
  await assertGenericSessionLifecycleAllowed(dbClient.drizzle, sessionId);
  assertCurrent();
  if (getDbClient() !== dbClient) throwIpcError('PRECONDITION_FAILED', 'Session owner changed');
  if (target.source === 'side-chat' && (status === 'deleted' || target.sideChatClosePending)) return;
  return () => {
    assertCurrent();
    notifySessionTerminalStatusAdmitted(sessionId);
    cancel();
  };
}

const sessionDeletionGuardColumns = {
  source: sessions.source,
  sideChatPromoted: sessions.sideChatPromoted,
  sideChatClosePending: sessions.sideChatClosePending,
  hasCommittedWorker: sql<number>`CASE WHEN ${sessions.source} = 'side-chat' AND NOT ${sessions.sideChatPromoted}
    THEN ${sql.raw(COMMITTED_SIDE_CHAT_WORKER_SQL)} ELSE 0 END`,
};

function assertDeleteTarget(row: { source: string; sideChatPromoted: boolean; sideChatClosePending: boolean; hasCommittedWorker?: number }, target?: SessionDeleteTarget): void {
  try {
    assertSessionDeleteTarget(row, target);
  } catch (err) {
    throwIpcError('PRECONDITION_FAILED', (err as Error).message);
  }
}

async function assertDeleteTargetInDb(
  db: DbClient['drizzle'], id: string, target?: SessionDeleteTarget,
): Promise<void> {
  const [row] = await db.select(sessionDeletionGuardColumns)
    .from(sessions).where(eq(sessions.id, id)).limit(1);
  if (row) assertDeleteTarget(row, target);
}

export function validateDeleteTarget(value: unknown, status: unknown): SessionDeleteTarget | undefined {
  if (value === undefined) return undefined;
  if ((value !== 'side-chat' && value !== 'task') || status !== 'deleted') {
    throwIpcError('INVALID_PARAMS', 'deleteTarget requires status deleted');
  }
  return value;
}

export function validateDiscardWorktreeChanges(value: unknown, status: unknown): true | undefined {
  if (value === undefined) return undefined;
  if (value !== true || status !== 'archived') {
    throwIpcError('INVALID_PARAMS', 'discardWorktreeChanges requires status archived');
  }
  return true;
}

export function validateSnoozeTime(value: unknown): void {
  if (value === undefined || value === null || value === INDEFINITE_SNOOZE_UNTIL) return;
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms) || ms <= Date.now() || ms > Date.now() + 366 * 86_400_000) {
    throwIpcError('INVALID_PARAMS', 'snoozedUntil must be a future ISO timestamp within one year');
  }
}

export function createSessionExecutors(
  client: DbClient, busy: (id: string) => boolean, owner: Check,
  withSessionRouteLock: Lock, patchSessionMetaInDb: ReturnType<typeof createSessionPatcher>,
  restored: (row: Updated, beforeWrite: Check) => void, delivery?: Check,
):
  Pick<AccountRecordPorts, 'withSessionLock' | 'beforeRestore' | 'afterRestore' | 'projectMembers' | 'busy' | 'patch'> {
  const check = () => {
    owner();
    if (getDbClient() !== client) throwIpcError('PRECONDITION_FAILED', 'Session database changed');
  };
  return {
    busy, withSessionLock: withSessionRouteLock,
    projectMembers: (request, viaDeviceLink) => readProjectArchiveMembers(client, busy, check, {
      directory: request.directory, action: request.action === 'unarchive' ? 'unarchive' : 'archive',
      remoteHostId: viaDeviceLink ? null : request.remoteHostId ?? null, viaDeviceLink,
      sessionId: request.operation === 'apply' ? request.sessionId : null,
    }),
    patch(id, patch, options) {
      const beforeWrite = () => { check(); options.beforeWrite(); };
      beforeWrite();
      return patchSessionMetaInDb(id, patch, { ...options, isBusyForArchive: busy, beforeWrite, delivery });
    },
    async beforeRestore(id, guard) {
      guard();
      await noteSessionsRestoring([id], drizzleForWrite(client, guard));
      guard();
    },
    async afterRestore(row, deliver, beforeWrite) {
      check(); deliver();
      if (!delivery) beforeWrite();
      restored(row as Updated, beforeWrite);
    },
  };
}

export function createSessionPatcher<Owner>(effects: SessionPatchEffects<Owner>) {
  const { captureOwnerScope, isOwnerScopeCurrent, withSessionLock: withSessionRouteLock } = effects;
  const withStatusWriteLock = createStatusWriteLock(effects.recycle, withSessionRouteLock);

  async function archiveLinkedSideChatInDb(
    sessionId: string,
    parentId: string,
    options: {
      signal?: AbortSignal; beforeWrite?: () => void; delivery?: Check; retainedWorktree?: RetainedWorktree;
      terminalCommitted?(id: string, status: 'archived' | 'deleted', preserveFiles: boolean,
        deletedSideChats: ReadonlyArray<{ sessionId: string }>): void;
    },
  ): Promise<ReturnType<typeof sessionToCamel>> {
    const cleanup = effects.linkedCleanup();
    if (!cleanup) throwIpcError('UNSUPPORTED_CAPABILITY', 'Linked follow-up archive is unavailable');
    const client = getDbClient();
    const scope = captureOwnerScope();
    const assertCurrent = () => {
      if (getDbClient() !== client || !isOwnerScopeCurrent(scope) || options.signal?.aborted)
        throwIpcError('PRECONDITION_FAILED', 'Session owner changed');
      options.beforeWrite?.();
    };
    assertCurrent();
    const readActiveTeam = () => client.drizzle.select({
      status: sessions.status, updatedAt: sessions.updatedAt, teamId: orcaTeams.id,
    }).from(sessions).leftJoin(orcaTeams, and(eq(orcaTeams.leadSessionId, sessions.id), eq(orcaTeams.status, 'active')))
      .where(eq(sessions.id, sessionId)).limit(1);
    const [requested] = await readActiveTeam();
    return withSessionRouteLock(sessionId, async () => {
      assertCurrent();
      const row = await selectSessionWithCount(client.drizzle, sessionId);
      assertCurrent();
      if (!row || row.source !== 'side-chat' || !row.sideChatPromoted || row.parentSessionId !== parentId
        || (row.status !== 'active' && row.status !== 'archived')) {
        throwIpcError('PRECONDITION_FAILED', 'The linked follow-up no longer matches this tab');
      }
      const [current] = await readActiveTeam();
      assertCurrent();
      if (current && row.status === 'archived' && !row.sideChatClosePending && !current.teamId) {
        return sessionToCamel(row);
      }
      const sameTeam = current && (requested?.teamId === current.teamId
        || (row.sideChatClosePending && current.teamId === null));
      if (!requested || !sameTeam || (!row.sideChatClosePending
        && (requested.status !== row.status || requested.updatedAt !== row.updatedAt))) {
        throwIpcError('PRECONDITION_FAILED', 'The follow-up changed while closing. Review and try again.');
      }
      const finish = async () => {
        const clearPending = async () => {
          assertCurrent();
          await cleanup(sessionId, async () => assertCurrent());
          assertCurrent();
          const cleared = await drizzleForWrite(client, options.delivery && assertCurrent).update(sessions)
            .set({ sideChatClosePending: false, orcaRole: null }).where(and(
              eq(sessions.id, sessionId), eq(sessions.status, 'archived'), eq(sessions.sideChatClosePending, true),
            )).run();
          if (cleared.changes !== 1) throwIpcError('PRECONDITION_FAILED', 'The follow-up archive changed during cleanup');
        };
        try { await clearPending(); return true; }
        catch (error) {
          if (!options.delivery) throw error;
          options.delivery();
          try { assertCurrent(); } catch { options.delivery(); return false; }
          throw error;
        }
      };
      if (options.delivery && row.status === 'archived' && row.sideChatClosePending) {
        const finished = await finish();
        options.delivery();
        if (finished) effects.publish(sessionId, { orcaRole: null }, scope);
        return sessionToCamel(finished ? { ...row, orcaRole: null } : row);
      }
      return patchSessionMetaInDb(sessionId, { status: 'archived', pinnedAt: null }, {
        routeLockHeld: true, beforeWrite: assertCurrent, delivery: options.delivery,
        retainedWorktree: options.retainedWorktree, terminalCommitted: options.terminalCommitted,
        linkedArchive: { parentId, finish },
      });
    });
  }

  async function patchSessionMetaInDb(
    sessionId: string,
    rawPatch: {
      status?: 'active' | 'archived' | 'deleted';
      discardWorktreeChanges?: true;
      deleteTarget?: SessionDeleteTarget;
      archiveSideChatParentId?: string;
      title?: string;
      pinnedAt?: string | null;
      snoozedUntil?: string | null;
      inboxHandled?: string | null | { reopen: string };
    },
    options: {
      delivery?: Check;
      remoteTitle?: { repeatsInput?: boolean };
      routeLockHeld?: boolean;
      signal?: AbortSignal;
      beforeWrite?: Check;
      beforeCleanup?: Check;
      isBusyForArchive?: (sessionId: string) => boolean;
      idleArchiveCutoff?: number;
      archivedAt?: number | null;
      unusedOnly?: boolean;
      projectGuard?: ProjectArchiveGuard;
      markHandledSilent?: boolean;
      preserveFiles?: boolean;
      retainedWorktree?: RetainedWorktree;
      linkedArchive?: { parentId: string; finish: () => Promise<boolean | void> };
      terminalCommitted?(id: string, status: 'archived' | 'deleted', preserveFiles: boolean,
        deletedSideChats: ReadonlyArray<{ sessionId: string }>): void;
    } = {},
  ): Promise<ReturnType<typeof sessionToCamel>> {
    const ownerScope = captureOwnerScope();
    const { discardWorktreeChanges: discardRequested, deleteTarget: deleteRequested, archiveSideChatParentId, ...patch } = rawPatch;
    const discardWorktreeChanges = validateDiscardWorktreeChanges(discardRequested, patch.status);
    const deleteTarget = validateDeleteTarget(deleteRequested, patch.status);
    validateSnoozeTime(patch.snoozedUntil);
    validateInboxHandledPatch(rawPatch);
    for (const k of Object.keys(rawPatch)) {
      if (!REMOTE_EDITABLE_META.has(k)) {
        throwIpcError('INVALID_PARAMS', `field not allowed in patch-meta: ${k}`);
      }
    }
    if ('archiveSideChatParentId' in rawPatch) {
      if (typeof archiveSideChatParentId !== 'string' || !archiveSideChatParentId
        || patch.status !== 'archived' || Object.keys(rawPatch).length !== 2) {
        throwIpcError('INVALID_PARAMS', 'Invalid linked follow-up archive intent');
      }
      invalidateSessionGetFlight(sessionId);
      try {
        return await archiveLinkedSideChatInDb(sessionId, archiveSideChatParentId, options);
      } finally {
        invalidateSessionGetFlight(sessionId);
      }
    }
    invalidateSessionGetFlight(sessionId);
    try {
      if (
        patch.status !== undefined &&
        patch.status !== 'active' &&
        patch.status !== 'archived' &&
        patch.status !== 'deleted'
      ) {
        throwIpcError('INVALID_PARAMS', `invalid status: ${String(patch.status)}`);
      }
      if (patch.title !== undefined && typeof patch.title !== 'string') {
        throwIpcError('INVALID_PARAMS', 'title must be a string');
      }

      const checkArchiveNotBusy = () => {
        if (patch.status === 'archived' && !options.linkedArchive) {
          assertTaskNotBusyForArchive(sessionId, options.isBusyForArchive);
        }
      };
      const beforeWrite = () => {
        if ((options.unusedOnly || discardWorktreeChanges) && (!isOwnerScopeCurrent(ownerScope) || options.signal?.aborted))
          throwIpcError('PRECONDITION_FAILED', 'Session cleanup aborted');
        options.beforeWrite?.();
        checkArchiveNotBusy();
      };
      const dbClient = getDbClient();
      const db = drizzleForWrite(dbClient, options.beforeWrite);
      const setObj = sessionPatchToRow(patch, {
        bumpUpdatedAt: false,
        ...(options.idleArchiveCutoff !== undefined
          ? { archivedAt: null }
          : options.archivedAt !== undefined
            ? { archivedAt: options.archivedAt }
            : {}),
      });
      if (patch.title !== undefined) {
        setObj.titleSource = 'user';
      }
      if (
        options.markHandledSilent === true &&
        patch.inboxHandled !== undefined &&
        !(patch.inboxHandled && typeof patch.inboxHandled === 'object')
      ) {
        setObj.lastTurnInboxPolicy = 'silent';
      }
      checkArchiveNotBusy();
      const guardedTerminal = !!options.delivery && (patch.status === 'archived' || patch.status === 'deleted');
      const noteTitle = () => {
        if (patch.title !== undefined) effects.titleWritten(sessionId);
      };
      if (!guardedTerminal) noteTitle();
      let deletedSideChats: SessionsSetTerminalStatusResult['deletedSideChats'] | undefined;
      if (options.unusedOnly && (patch.status !== 'deleted' || typeof dbClient.tx !== 'function'))
        throwIpcError('PRECONDITION_FAILED', 'Atomic unused cleanup unavailable');
      const cancelCreation = options.unusedOnly ? undefined : await prepareCreationCancellation(dbClient, sessionId, patch.status, () => {
        if (!isOwnerScopeCurrent(ownerScope) || options.signal?.aborted) {
          throwIpcError('PRECONDITION_FAILED', 'Session send aborted');
        }
        beforeWrite();
      }, deleteTarget);
      if (!guardedTerminal) cancelCreation?.();
      const pinOnly = patch.pinnedAt !== undefined && Object.keys(rawPatch).length === 1;
      if (options.delivery && !pinOnly && patch.pinnedAt !== undefined && setObj.pinnedAt == null)
        Object.assign(setObj, { summary: null });
      let pinChanged = false;
      let suppressPluginTitle = options.remoteTitle?.repeatsInput === true;
      const assertPatchCurrent = () => {
        if (!isOwnerScopeCurrent(ownerScope) || options.signal?.aborted) throwIpcError('PRECONDITION_FAILED', 'Session send aborted');
        beforeWrite();
      };
      const updated = await withStatusWriteLock(db, sessionId, patch.status, async () => {
        if (patch.status !== undefined) await assertGenericSessionLifecycleAllowed(db, sessionId);
        beforeWrite();
        if (patch.title !== undefined && options.remoteTitle && options.remoteTitle.repeatsInput === undefined) {
          const [previous] = await db.select({ title: sessions.title, clearedAt: sessions.clearedAt })
            .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
          if (previous) {
            const { text } = await firstUserMessageWithClearedAt(sessionId, previous.clearedAt, undefined, false, dbClient);
            const legacyPlaceholder = text.replace(/\s+/g, ' ').trim().slice(0, 40).trimEnd();
            suppressPluginTitle = Boolean(legacyPlaceholder)
              && (!previous.title || previous.title === DEFAULT_DRAFT_SESSION_TITLE || previous.title === legacyPlaceholder)
              && titleRepeatsInput(patch.title, text);
          }
          assertPatchCurrent();
        }
        const terminal = patch.status === 'archived' || patch.status === 'deleted';
        if (terminal) {
          if (typeof dbClient.tx === 'function') {
            const { status: _status, archivedAt: _archivedAt, snoozedAt: _snoozedAt, snoozedUntil: _snoozedUntil, ...nonTerminalPatch } = setObj;
            if (!guardedTerminal) await writeSessionPatch(db, sessionId, nonTerminalPatch, undefined);
            const metadata = nonTerminalPatch;
            beforeWrite();
            deletedSideChats = await setTerminalSessionStatus(dbClient, sessionId, patch.status as 'archived' | 'deleted', {
              idleArchiveCutoff: options.idleArchiveCutoff,
              archivedAt: options.archivedAt,
              unusedOnly: options.unusedOnly,
              projectGuard: options.projectGuard,
              deleteTarget,
              sideChatCloseParentId: options.linkedArchive?.parentId,
            }, guardedTerminal || options.beforeWrite ? assertPatchCurrent : undefined,
            guardedTerminal && Object.keys(metadata).length ? metadata : undefined,
            children => options.terminalCommitted?.(sessionId, patch.status as 'archived' | 'deleted', !!options.preserveFiles, children));
            if (guardedTerminal) {
              options.delivery!();
              let writable = true;
              try { beforeWrite(); } catch { options.delivery!(); writable = false; }
              if (writable) { noteTitle(); cancelCreation?.(); }
            }
          } else {
            const legacy = effects.legacyClosure;
            if (!legacy) throwIpcError('UNSUPPORTED_CAPABILITY', 'Atomic terminal writer required');
            const prepared = await legacy.prepare(sessionId, dbClient);
            try {
              beforeWrite();
              await writeSessionPatch(db, sessionId, options.linkedArchive
                ? { ...setObj, sideChatClosePending: true } : setObj, patch.status);
            } catch (error) {
              await legacy.rollback(dbClient, prepared);
              throw error;
            }
            await legacy.finalize(dbClient, prepared);
          }
        } else if (pinOnly) {
          assertPatchCurrent();
          const pinning = setObj.pinnedAt != null;
          const result = await db.update(sessions)
            .set(pinning ? setObj : { ...setObj, summary: null })
            .where(and(eq(sessions.id, sessionId), ne(sessions.status, 'deleted'),
              pinning ? isNull(sessions.pinnedAt) : sql`(${sessions.pinnedAt} IS NOT NULL OR ${sessions.summary} IS NOT NULL)`))
            .run();
          pinChanged = result.changes > 0;
        } else if (patch.status === 'active' && typeof dbClient.tx === 'function') {
          const assertRestoreCurrent = () => {
            if (!isOwnerScopeCurrent(ownerScope) || options.signal?.aborted)
              throwIpcError('PRECONDITION_FAILED', 'Session send aborted');
            beforeWrite();
          };
          await noteSessionsRestoring([sessionId], db);
          const { status: _status, archivedAt: _archivedAt, ...nonStatusPatch } = setObj;
          await writeSessionPatch(db, sessionId, nonStatusPatch, undefined, assertRestoreCurrent);
          assertRestoreCurrent();
          await dbClient.tx('sessions.setStatus', {
            sessionIds: [sessionId], status: 'active', ...(options.projectGuard && { projectGuard: options.projectGuard }),
          }, undefined, assertRestoreCurrent);
        } else {
          if (options.signal?.aborted) throwIpcError('PRECONDITION_FAILED', 'Session send aborted');
          await writeSessionPatch(db, sessionId, setObj, patch.status, assertPatchCurrent, patch.inboxHandled);
        }
        options.delivery?.();
        const row = await selectSessionWithCount(options.delivery ? dbClient.drizzle : db, sessionId);
        options.delivery?.();
        if (!row) throwIpcError('NOT_FOUND', 'Session 不存在');
        if (pinOnly && row.status === 'deleted') throwIpcError('PRECONDITION_FAILED', '已删除的任务不能置顶或取消置顶');
        if (!options.delivery && !pinOnly && patch.pinnedAt !== undefined && row.pinnedAt == null) {
          await db.update(sessions).set({ summary: null }).where(eq(sessions.id, sessionId));
          row.summary = null;
        }
        if (terminal && options.delivery && options.beforeWrite) {
          try { options.beforeWrite(); } catch {
            options.delivery();
            return sessionToCamel(row);
          }
        }
        cleanupSessionRuntimeForTerminalStatus(sessionId, patch.status);
        if (terminal) {
          await effects.closeShared(sessionId, dbClient, options.beforeWrite);
        }
        return sessionToCamel(row);
      }, options.routeLockHeld, beforeWrite, options.idleArchiveCutoff !== undefined, options.unusedOnly, discardWorktreeChanges, options.preserveFiles, deleteTarget, Boolean(options.linkedArchive), options.delivery, options.retainedWorktree);
      options.delivery?.();
      if (pinOnly && !pinChanged) return updated;
      const linkedClosed = options.linkedArchive && await options.linkedArchive.finish() !== false;
      options.delivery?.();
      effects.terminalEffects(updated, patch.status, ownerScope, dbClient, !!options.preserveFiles, options.beforeCleanup ?? options.beforeWrite);
      const snoozePatch = patch.snoozedUntil !== undefined || patch.status !== undefined
        ? { snoozedUntil: updated.snoozedUntil, snoozedAt: updated.snoozedAt } : {};
      const archivePatch = patch.status !== undefined ? {
        archivedAt: updated.archivedAt,
        ...(patch.status === 'active' && { lastTurnInboxPolicy: updated.lastTurnInboxPolicy }),
      } : {};
      const { inboxHandled, ...fieldPatch } = patch;
      const handledPatch = inboxHandled !== undefined
        ? {
            inboxHandledAt: updated.inboxHandledAt,
            ...(setObj.lastTurnInboxPolicy !== undefined ? { lastTurnInboxPolicy: updated.lastTurnInboxPolicy } : {}),
          }
        : {};
      const broadcastPatch =
        fieldPatch.pinnedAt === undefined ? fieldPatch : {
          ...fieldPatch, pinnedAt: updated.pinnedAt, ...(updated.pinnedAt == null && { summary: null }),
        };
      if (isOwnerScopeCurrent(ownerScope)) {
        effects.publish(sessionId, { ...broadcastPatch, ...snoozePatch, ...archivePatch, ...handledPatch, ...(linkedClosed && { orcaRole: null }) }, ownerScope, suppressPluginTitle || undefined);
      }
      await effects.finish(sessionId, patch.status, ownerScope, dbClient, updated.source !== 'side-chat', patch.pinnedAt !== undefined && updated.pinnedAt != null,
        deletedSideChats, options.beforeWrite);
      options.delivery?.();
      return linkedClosed ? { ...updated, orcaRole: null } : updated;
    } finally {
      invalidateSessionGetFlight(sessionId);
    }
  }

  return patchSessionMetaInDb;
}
