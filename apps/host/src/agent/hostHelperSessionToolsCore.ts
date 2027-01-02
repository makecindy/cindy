import path from 'node:path';
import { and, eq, inArray } from 'drizzle-orm';
import type { XdtHelperMcpDeps } from '@cindy/mcps';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { assertGenericSessionLifecycleAllowed } from '../../../desktop/src/main/localDb/archivedTaskRestore.js';
import { autoRenameSessionTitleInDrizzle } from '../../../desktop/src/main/localDb/autoRenameSessionTitle.js';
import {
  ACTIVE_REMOTE_WORKER_PROXY_SQL,
  ATTACHED_OWNED_REMOTE_WORKER_SQL,
  activeRemoteWorkerArchiveError,
} from '../../../desktop/src/main/localDb/orcaRemoteWorkerArchiveGuard.js';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { noteSessionsRestoring } from '../../../desktop/src/main/localDb/sessionRestoreRetention.js';
import { withSessionRouteLocks } from '../../../desktop/src/main/localDb/sessionRouteLock.js';
import { cleanupSessionRuntimeForTerminalStatus } from '../../../desktop/src/main/localDb/sessionRuntimeCleanup.js';
import { botSessionLinks, orcaTeams, orcaWorkers, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { bindingStore } from '../../../desktop/src/main/im/binding.js';
import { assertTaskActionCurrent, captureTaskActionSyncGuard, taskActionRevocationCode } from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.js';
import {
  prepareTaskWorktree,
  resolveHandoffBaseRepo,
  sameTaskWorktreeRequest,
  taskWorktreeRequestFingerprint,
  type TaskWorktreeRequestFingerprint,
} from '../../../desktop/src/main/maker-ipc/handoffWorktree.js';
import { getPluginHostToolCaller } from '../../../desktop/src/main/mcp-integrations/hostToolCaller.js';
import { validateLocalProjectDirectory } from '../../../desktop/src/main/mcp-integrations/createProjectCore.js';
import { validateTaskProject } from '../../../desktop/src/main/mcp-integrations/projectManagementCore.js';
import {
  ARCHIVE_CANDIDATE_SELECT,
  isHandoffTakenOverByMessages,
  safeArchiveSkipReason,
  type ArchiveCandidateRow,
  type ArchiveProtection,
} from '../../../desktop/src/main/task-management/eligibility.js';
import { isInSystemTemporaryDirectory } from '../../../desktop/src/main/worktree/temporaryLocation.js';
import { getForSession, listAll, removeWorktreeForSession, revParseCommit } from '../../../desktop/src/main/worktree/WorktreeManager.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { hostHandoffSourceResolvers } from './handoff-source-resolvers.js';
import { holdError, type ProfileHold } from './profile-hold.js';
import type { HostWorktreeLifecycle } from './worktree-lifecycle.js';

type WithAccountDataAccess = <T>(
  sessionId: string | undefined,
  operation: (assertCurrent: () => Promise<void>, assertCurrentSync: () => void) => Promise<T>,
) => Promise<T>;

export interface HostHelperSessionToolsPorts {
  current(): boolean;
  owner(): DataOwnerPushStamp;
  profileHold?(): ProfileHold | null;
  isCallerBlocked?(sessionId: string): boolean;
  withAccountDataAccess: WithAccountDataAccess;
  updateSession(
    sessionId: string,
    patch: Record<string, unknown>,
    options?: { deleteTarget?: 'side-chat' | 'task'; markHandledSilent?: boolean },
    assertWriteAllowed?: () => void,
    onWriteDispatched?: () => void,
  ): Promise<unknown>;
  completeSessions(
    sessionIds: readonly string[],
    assertAccess: () => void,
    callerSessionId?: string,
  ): ReturnType<NonNullable<XdtHelperMcpDeps['completeSessions']>>;
  readArchiveProtection?(): ArchiveProtection | null;
  isBusyForArchive(sessionId: string): boolean;
  isWaitingOrPending?(sessionId: string): Promise<boolean> | boolean;
  isSessionRunning(sessionId: string): boolean;
  onManualTitleWrite(sessionId: string): void;
  publish(event: Record<string, unknown>): void;
  executeTaskTags(
    request: Parameters<NonNullable<XdtHelperMcpDeps['sessionTags']>>[1],
    context: { sessionId?: string },
    beforeWrite?: () => void,
  ): ReturnType<NonNullable<XdtHelperMcpDeps['sessionTags']>>;
  worktree: { lifecycle(): HostWorktreeLifecycle; onChanged(sessionId: string): void };
}

const UNAVAILABLE_PROTECTION: ArchiveProtection = { ready: false, viewed: new Set(), drafts: new Set(), remoteUnknown: false };
const STATUS_ERRS = ['HOST_NOT_READY', 'NOT_FOUND', 'PRECONDITION_FAILED'] as const;
const SNOOZE_ERRS = ['HOST_NOT_READY', 'INVALID_ARGS', 'NOT_FOUND', 'PRECONDITION_FAILED'] as const;

class SafeArchiveSkippedError extends Error {
  constructor(readonly sessionId: string, readonly reason: string) {
    super(`Safe archive skipped ${sessionId}: ${reason}`);
  }
}

function asView(raw: unknown, fallbackId: string) {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    id: typeof r.id === 'string' ? r.id : fallbackId,
    title: typeof r.title === 'string' ? r.title : null,
    projectDir: typeof r.projectDir === 'string' ? r.projectDir : null,
    workingDir: typeof r.workingDir === 'string' ? r.workingDir : null,
    workspaceKind: typeof r.workspaceKind === 'string' ? r.workspaceKind : null,
    pinnedAt: typeof r.pinnedAt === 'string' ? r.pinnedAt : null,
    snoozedUntil: typeof r.snoozedUntil === 'string' ? r.snoozedUntil : null,
  };
}

function errorCodeOf(error: unknown): string {
  if (isIpcError(error)) return error.code === 'INVALID_PARAMS' ? 'INVALID_ARGS' : error.code;
  const revoked = taskActionRevocationCode(error);
  if (revoked) return revoked;
  if (error instanceof Error) {
    if (error.message === 'OWNER_SCOPE_CHANGED') return 'OWNER_SCOPE_CHANGED';
    if (error.message === 'Account data is unavailable for this task') return 'PERMISSION_DENIED';
  }
  return 'INTERNAL';
}

function narrowCode<T extends string>(error: unknown, allowed: readonly T[]): T | 'INTERNAL' {
  const code = errorCodeOf(error);
  return (allowed as readonly string[]).includes(code) ? (code as T) : 'INTERNAL';
}

const msgOf = (error: unknown, fallback = ''): string => (error instanceof Error ? error.message : fallback || String(error));

export function createHostHelperSessionTools(
  ports: HostHelperSessionToolsPorts,
): Pick<
  XdtHelperMcpDeps,
  | 'setCurrentSessionTitle' | 'renameSessions' | 'setSessionsStatus' | 'completeSessions'
  | 'setSessionsPinned' | 'setSessionsSnooze' | 'deleteSession' | 'moveSession'
  | 'createTaskWorktree' | 'sessionTags'
> {
  const assertWritable = (
    expectedOwner: string | null,
    expectedDb: ReturnType<typeof getCurrentDbClientSnapshot>,
    actionGuard?: () => void,
    callerSessionId?: string,
  ) => {
    if (callerSessionId && ports.isCallerBlocked?.(callerSessionId)) {
      throwIpcError('PERMISSION_DENIED', 'Caller is not authorized for account writes.');
    }
    if (!ports.current() || !expectedDb || isAppSessionBoundaryPending()
      || activeOwnerScopeKey() !== expectedOwner || getCurrentDbClientSnapshot() !== expectedDb) {
      throwIpcError('PRECONDITION_FAILED', 'Host account or database changed.');
    }
    const held = ports.profileHold?.();
    if (held) throw holdError(held);
    actionGuard?.();
  };

  const openWriteScope = (callerSessionId?: string) => {
    const dbSnapshot = getCurrentDbClientSnapshot();
    if (!dbSnapshot || !ports.current() || isAppSessionBoundaryPending()) return null;
    const owner = activeOwnerScopeKey();
    const guard = captureTaskActionSyncGuard();
    return { dbSnapshot, check: () => assertWritable(owner, dbSnapshot, guard, callerSessionId) };
  };

  const liveSafeArchiveSkipReason = (sessionId: string): string | null => {
    const protection = ports.readArchiveProtection?.() ?? UNAVAILABLE_PROTECTION;
    if (protection.viewed.has(sessionId)) return 'viewed';
    if (protection.drafts.has(sessionId)) return 'draft';
    if (ports.isWaitingOrPending?.(sessionId) === true) return 'pending';
    if (ports.isBusyForArchive(sessionId)) return 'running';
    if (!protection.ready || protection.remoteUnknown) return 'unknown';
    return null;
  };

  const evaluateSafeArchive = async (
    dbClient: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>['client'],
    sessionId: string,
  ): Promise<string | null> => {
    const row = await dbClient.queryOne<ArchiveCandidateRow>(`${ARCHIVE_CANDIDATE_SELECT} WHERE s.id = ?`, [sessionId]);
    const busy = ports.isBusyForArchive(sessionId);
    const waiting = (await ports.isWaitingOrPending?.(sessionId)) === true;
    const quick = safeArchiveSkipReason(row, {
      protection: ports.readArchiveProtection?.() ?? UNAVAILABLE_PROTECTION, busy, waiting, pending: waiting,
    });
    if (quick) return quick;
    const [tail, userMessages] = await Promise.all([
      dbClient.queryOne<{ role: string }>(
        'SELECT role FROM messages WHERE session_id = ? AND rewind_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1',
        [sessionId],
      ),
      dbClient.query<{ agentMeta: string | null }>(
        "SELECT agent_meta AS agentMeta FROM messages WHERE session_id = ? AND role = 'user' AND rewind_at IS NULL ORDER BY created_at ASC, rowid ASC",
        [sessionId],
      ),
    ]);
    return safeArchiveSkipReason(row, {
      protection: ports.readArchiveProtection?.() ?? UNAVAILABLE_PROTECTION,
      busy: ports.isBusyForArchive(sessionId),
      waiting,
      pending: (await ports.isWaitingOrPending?.(sessionId)) === true,
      hasErrorTail: tail?.role === 'error',
      userEngaged: isHandoffTakenOverByMessages(userMessages),
    });
  };

  const worktreeInFlight = new Map<string, {
    request: TaskWorktreeRequestFingerprint;
    run: Promise<Awaited<ReturnType<NonNullable<XdtHelperMcpDeps['createTaskWorktree']>>>>;
  }>();

  return {
    setCurrentSessionTitle: async ({ sessionId, title, mode }) => {
      const scope = openWriteScope(sessionId);
      if (!scope) return { ok: false, errorCode: 'HOST_NOT_READY', message: 'localDb not ready' };
      try {
        await assertTaskActionCurrent();
        scope.check();
        if (mode === 'auto') {
          const preSend = getPluginHostToolCaller()?.assertCurrent;
          const beforeAutoWrite = () => { preSend?.(); scope.check(); };
          const guardedDb = scope.dbSnapshot.client.drizzleWithPreSend
            ? scope.dbSnapshot.client.drizzleWithPreSend(beforeAutoWrite)
            : scope.dbSnapshot.client.drizzle;
          beforeAutoWrite();
          const res = await autoRenameSessionTitleInDrizzle(guardedDb, sessionId, title);
          if (res.ok && !res.skipped && ports.current() && getCurrentDbClientSnapshot() === scope.dbSnapshot) {
            ports.publish({ type: 'session_changed', action: 'update', sessionId: res.sessionId, patch: { title: res.title } });
          }
          if (!res.ok) return res;
          return res.skipped
            ? { ok: true, sessionId: res.sessionId, title: res.title, skipped: true, ...(res.skipReason ? { skipReason: res.skipReason } : {}) }
            : { ok: true, sessionId: res.sessionId, title: res.title };
        }
        const updated = asView(await ports.updateSession(sessionId, { title }, undefined, scope.check), sessionId);
        return { ok: true, sessionId: updated.id, title: updated.title ?? title };
      } catch (error) {
        return { ok: false, errorCode: narrowCode(error, ['HOST_NOT_READY', 'NOT_FOUND'] as const), message: msgOf(error) };
      }
    },

    renameSessions: async ({ changes, dryRun }) => {
      const scope = openWriteScope();
      if (!scope) return { ok: false, errorCode: 'HOST_NOT_READY', message: 'localDb not ready' };
      if (changes.length === 0) return { ok: true, changes: [] };
      try {
        await assertTaskActionCurrent();
        scope.check();
        const rows = await scope.dbSnapshot.client.drizzle
          .select({ id: sessions.id, title: sessions.title, workingDir: sessions.workingDir, updatedAt: sessions.updatedAt })
          .from(sessions).where(inArray(sessions.id, changes.map(c => c.sessionId)));
        const byId = new Map(rows.map(r => [r.id, r]));
        const preview = changes.map(c => {
          const row = byId.get(c.sessionId);
          if (!row) throwIpcError('NOT_FOUND', `Session 不存在: ${c.sessionId}`);
          const updatedAt = new Date(row.updatedAt).toISOString();
          if (c.expectedCurrentTitle !== undefined && row.title !== c.expectedCurrentTitle) {
            throwIpcError('PRECONDITION_FAILED', `Session 标题已变化: ${c.sessionId}`);
          }
          if (c.expectedUpdatedAt !== undefined && updatedAt !== c.expectedUpdatedAt) {
            throwIpcError('PRECONDITION_FAILED', `Session updatedAt 已变化: ${c.sessionId}`);
          }
          return { sessionId: c.sessionId, currentTitle: row.title, newTitle: c.title, workingDir: row.workingDir, updatedAt };
        });
        if (dryRun) return { ok: true, changes: preview };
        const preSend = getPluginHostToolCaller()?.assertCurrent;
        const applied = await scope.dbSnapshot.client.tx('sessions.renameTitles', { changes }, undefined, () => {
          preSend?.();
          scope.check();
          for (const c of changes) ports.onManualTitleWrite(c.sessionId);
        });
        if (ports.current() && getCurrentDbClientSnapshot() === scope.dbSnapshot) {
          for (const item of applied) {
            ports.publish({ type: 'session_changed', action: 'update', sessionId: item.sessionId, patch: { title: item.newTitle } });
          }
        }
        return { ok: true, changes: applied };
      } catch (error) {
        return { ok: false, errorCode: narrowCode(error, SNOOZE_ERRS), message: msgOf(error) };
      }
    },

    setSessionsStatus: async ({ sessionIds, status, onlyIfSafe }) => {
      const scope = openWriteScope();
      if (!scope) return { ok: false, errorCode: 'HOST_NOT_READY', message: 'localDb not ready' };
      const commitStatusBatch = async (
        ids: string[],
        targetStatus: 'active' | 'archived',
        beforeMutation?: () => Promise<void>,
        recheckSafeAtCommit = false,
      ): Promise<Array<{ sessionId: string; title: string | null; workingDir: string | null; status: 'active' | 'archived' }>> =>
        withSessionRouteLocks(ids, async () => {
          await assertTaskActionCurrent();
          scope.check();
          await beforeMutation?.();
          const rows = ids.length === 0 ? [] : await scope.dbSnapshot.client.drizzle
            .select({ id: sessions.id, status: sessions.status, source: sessions.source, sideChatClosePending: sessions.sideChatClosePending })
            .from(sessions).where(inArray(sessions.id, ids));
          const byId = new Map(rows.map(r => [r.id, r]));
          for (const id of ids) {
            const row = byId.get(id);
            if (!row) throwIpcError('NOT_FOUND', `Session 不存在: ${id}`);
            if (row.status === 'deleted') throwIpcError('PRECONDITION_FAILED', `已删除的任务不能修改归档状态: ${id}`);
            if (row.sideChatClosePending) throwIpcError('PRECONDITION_FAILED', `任务正在关闭，暂不能修改归档状态: ${id}`);
            if (row.source === 'bot') await assertGenericSessionLifecycleAllowed(scope.dbSnapshot.client.drizzle, id);
            if (await scope.dbSnapshot.client.queryOne(ATTACHED_OWNED_REMOTE_WORKER_SQL, [id])) {
              throw activeRemoteWorkerArchiveError(id);
            }
            if (targetStatus === 'archived') {
              if (ports.isBusyForArchive(id)) {
                throwIpcError('PRECONDITION_FAILED', `Task ${id} is still running or preparing to run. No tasks were archived.`);
              }
              if (await scope.dbSnapshot.client.queryOne(ACTIVE_REMOTE_WORKER_PROXY_SQL, [id])) {
                throw activeRemoteWorkerArchiveError(id);
              }
            }
          }
          await beforeMutation?.();
          if (ids.length === 0) return [];
          if (targetStatus === 'active') {
            await noteSessionsRestoring(ids, scope.dbSnapshot.client.drizzle);
            await assertTaskActionCurrent();
            scope.check();
          }
          const preSend = getPluginHostToolCaller()?.assertCurrent;
          const applied = await scope.dbSnapshot.client.tx(
            'sessions.setStatus',
            targetStatus === 'archived' ? { sessionIds: ids, status: targetStatus, closeSharedTasks: true } : { sessionIds: ids, status: targetStatus },
            undefined,
            () => {
              preSend?.();
              scope.check();
              if (targetStatus === 'archived') {
                const busyId = ids.find(ports.isBusyForArchive);
                if (busyId !== undefined) {
                  throwIpcError('PRECONDITION_FAILED', `Task ${busyId} is still running or preparing to run. No tasks were archived.`);
                }
                if (recheckSafeAtCommit) {
                  for (const id of ids) {
                    const live = liveSafeArchiveSkipReason(id);
                    if (live) throw new SafeArchiveSkippedError(id, live);
                  }
                }
              }
            },
          ).catch((err) => {
            if (err instanceof SafeArchiveSkippedError) throw err;
            const code = (err as { code?: string }).code;
            const message = err instanceof Error ? err.message : String(err);
            if (code === 'NOT_FOUND' || code === 'INVALID_PARAMS' || code === 'PRECONDITION_FAILED') {
              throwIpcError(code, message);
            }
            throw err;
          });
          for (const item of applied) {
            cleanupSessionRuntimeForTerminalStatus(item.sessionId, item.status);
          }
          if (ports.current() && getCurrentDbClientSnapshot() === scope.dbSnapshot) {
            for (const item of applied) {
              ports.publish({
                type: 'session_changed',
                action: 'update',
                sessionId: item.sessionId,
                patch: {
                  status: item.status,
                  snoozedUntil: null,
                  snoozedAt: null,
                  archivedAt: item.archivedAt == null ? null : new Date(item.archivedAt).toISOString(),
                  ...(item.status === 'active' ? { lastTurnInboxPolicy: null } : {}),
                },
                status: item.status,
              });
            }
          }
          return applied.map(item => ({
            sessionId: item.sessionId,
            title: item.title ?? null,
            workingDir: item.workingDir ?? null,
            status: item.status,
          }));
        });

      const guardSafeArchiveUnderLock = (ids: string[]) => {
        let validated = false;
        return async () => {
          await assertTaskActionCurrent();
          scope.check();
          if (!validated) {
            validated = true;
            for (const id of ids) {
              const reason = await evaluateSafeArchive(scope.dbSnapshot.client, id);
              if (reason) throw new SafeArchiveSkippedError(id, reason);
            }
            return;
          }
          for (const id of ids) {
            const live = liveSafeArchiveSkipReason(id);
            if (live) throw new SafeArchiveSkippedError(id, live);
            if ((await ports.isWaitingOrPending?.(id)) === true) {
              throw new SafeArchiveSkippedError(id, 'pending');
            }
          }
        };
      };

      try {
        await assertTaskActionCurrent();
        scope.check();
        if (status === 'archived' && onlyIfSafe) {
          const safeIds: string[] = [];
          const skipped: Array<{ sessionId: string; reason: string }> = [];
          for (const sessionId of sessionIds) {
            await assertTaskActionCurrent();
            scope.check();
            const reason = await evaluateSafeArchive(scope.dbSnapshot.client, sessionId);
            if (reason) skipped.push({ sessionId, reason });
            else safeIds.push(sessionId);
          }
          if (safeIds.length === 0) return { ok: true, changed: [], skipped };
          try {
            const changed = await commitStatusBatch(safeIds, 'archived', guardSafeArchiveUnderLock(safeIds), true);
            return { ok: true, changed, skipped };
          } catch (batchErr) {
            if (!(batchErr instanceof SafeArchiveSkippedError)) {
              scope.check();
              if (!isIpcError(batchErr) || (batchErr.code !== 'PRECONDITION_FAILED' && batchErr.code !== 'NOT_FOUND')) {
                throw batchErr;
              }
            }
            const changed: Array<{ sessionId: string; title: string | null; workingDir: string | null; status: 'active' | 'archived' }> = [];
            for (const sessionId of safeIds) {
              await assertTaskActionCurrent();
              scope.check();
              const reason = await evaluateSafeArchive(scope.dbSnapshot.client, sessionId);
              if (reason) {
                skipped.push({ sessionId, reason });
                continue;
              }
              try {
                const rows = await commitStatusBatch([sessionId], 'archived', guardSafeArchiveUnderLock([sessionId]), true);
                changed.push(...rows);
              } catch (itemErr) {
                if (itemErr instanceof SafeArchiveSkippedError) {
                  skipped.push({ sessionId, reason: itemErr.reason });
                  continue;
                }
                scope.check();
                if (isIpcError(itemErr) && (itemErr.code === 'PRECONDITION_FAILED' || itemErr.code === 'NOT_FOUND')) {
                  const postReason = await evaluateSafeArchive(scope.dbSnapshot.client, sessionId);
                  const fallbackReason =
                    postReason ??
                    (itemErr.code === 'NOT_FOUND'
                      ? 'not_found'
                      : itemErr.message.includes('still running')
                        ? 'running'
                        : 'managed');
                  skipped.push({ sessionId, reason: fallbackReason });
                  continue;
                }
                throw itemErr;
              }
            }
            return { ok: true, changed, skipped };
          }
        }
        const changed = await commitStatusBatch(sessionIds, status);
        return { ok: true, changed };
      } catch (error) {
        return { ok: false, errorCode: narrowCode(error, STATUS_ERRS), message: msgOf(error) };
      }
    },

    completeSessions: async ({ deviceId, sessionIds, callerSessionId }) => {
      const fail = (errorCode: string, message: string) => ({
        ok: false as const, errorCode, message, changed: [],
        failedSessionId: sessionIds[0], remainingSessionIds: sessionIds.slice(1),
      });
      if (deviceId) return fail('REMOTE_UNSUPPORTED', '当前宿主不支持远程完成任务。');
      const scope = openWriteScope(callerSessionId);
      if (!scope) return fail('HOST_NOT_READY', 'localDb not ready');
      try {
        await assertTaskActionCurrent();
        scope.check();
      } catch (error) {
        return fail(errorCodeOf(error), msgOf(error));
      }
      return ports.completeSessions(sessionIds, scope.check, callerSessionId);
    },

    setSessionsPinned: async ({ deviceId, sessionIds, pinned }) => {
      const changed: Array<{ sessionId: string }> = [];
      const fail = (index: number, errorCode: string, message: string) => ({
        ok: false as const, errorCode, message, changed,
        failedSessionId: sessionIds[index], remainingSessionIds: sessionIds.slice(index + 1),
      });
      if (deviceId) return fail(0, 'REMOTE_UNSUPPORTED', '当前宿主不支持远程置顶。');
      const scope = openWriteScope();
      if (!scope) return fail(0, 'HOST_NOT_READY', 'localDb not ready');
      try {
        await assertTaskActionCurrent();
        scope.check();
        const rows = sessionIds.length === 0 ? [] : await scope.dbSnapshot.client.drizzle
          .select({ id: sessions.id, status: sessions.status, pinnedAt: sessions.pinnedAt })
          .from(sessions).where(inArray(sessions.id, sessionIds));
        const byId = new Map(rows.map(r => [r.id, r]));
        for (const [index, id] of sessionIds.entries()) {
          const row = byId.get(id);
          if (!row) return fail(index, 'NOT_FOUND', `Session 不存在: ${id}`);
          if (row.status === 'deleted') return fail(index, 'PRECONDITION_FAILED', `已删除的任务不能修改置顶状态: ${id}`);
        }
        for (const [index, sessionId] of sessionIds.entries()) {
          await assertTaskActionCurrent();
          scope.check();
          if ((byId.get(sessionId)!.pinnedAt != null) === pinned) { changed.push({ sessionId }); continue; }
          const updated = asView(
            await ports.updateSession(sessionId, { pinnedAt: pinned ? new Date().toISOString() : null }, undefined, scope.check),
            sessionId,
          );
          if ((updated.pinnedAt != null) !== pinned) return fail(index, 'PRECONDITION_FAILED', '目标任务的置顶状态已再次变化。');
          changed.push({ sessionId });
        }
        return { ok: true, changed };
      } catch (error) {
        return fail(changed.length, errorCodeOf(error), msgOf(error));
      }
    },

    setSessionsSnooze: async ({ sessionIds, snoozedUntil }) => {
      const scope = openWriteScope();
      if (!scope) return { ok: false, errorCode: 'HOST_NOT_READY', message: 'localDb not ready', changed: [] };
      const changed: Array<{ sessionId: string; title: string | null; workingDir: string | null; snoozedUntil: string | null }> = [];
      try {
        await assertTaskActionCurrent();
        scope.check();
        const rows = sessionIds.length === 0 ? [] : await scope.dbSnapshot.client.drizzle
          .select({ id: sessions.id, status: sessions.status })
          .from(sessions).where(inArray(sessions.id, sessionIds));
        const byId = new Map(rows.map(r => [r.id, r]));
        for (const [index, id] of sessionIds.entries()) {
          const row = byId.get(id);
          if (!row) {
            return { ok: false, errorCode: 'NOT_FOUND', message: `Session 不存在: ${id}`, changed, failedSessionId: id, remainingSessionIds: sessionIds.slice(index + 1) };
          }
          if (row.status === 'deleted') {
            return { ok: false, errorCode: 'PRECONDITION_FAILED', message: `已删除的任务不能设置稍后提醒: ${id}`, changed, failedSessionId: id, remainingSessionIds: sessionIds.slice(index + 1) };
          }
        }
        for (const [index, sessionId] of sessionIds.entries()) {
          try {
            await assertTaskActionCurrent();
            scope.check();
            const row = asView(await ports.updateSession(sessionId, { snoozedUntil }, undefined, scope.check), sessionId);
            changed.push({ sessionId: row.id, title: row.title ?? null, workingDir: row.workingDir ?? null, snoozedUntil: row.snoozedUntil ?? null });
          } catch (error) {
            return { ok: false, errorCode: narrowCode(error, SNOOZE_ERRS), message: msgOf(error), changed, failedSessionId: sessionId, remainingSessionIds: sessionIds.slice(index + 1) };
          }
        }
        return { ok: true, changed };
      } catch (error) {
        return { ok: false, errorCode: narrowCode(error, SNOOZE_ERRS), message: msgOf(error), changed };
      }
    },

    deleteSession: ({ sessionId, callerSessionId }) => ports.withAccountDataAccess(callerSessionId, async assertCurrent => {
      await assertTaskActionCurrent();
      await assertCurrent();
      if (sessionId.includes('::')) {
        return { ok: false as const, errorCode: 'REMOTE_UNSUPPORTED', message: 'Remote task control is unavailable.' };
      }
      const scope = openWriteScope(callerSessionId);
      if (!scope) return { ok: false as const, errorCode: 'HOST_NOT_READY', message: 'localDb not ready' };
      scope.check();
      const row = await getSessionRowSnapshotStrict(sessionId);
      await assertCurrent();
      await ports.updateSession(sessionId, { status: 'deleted' }, row?.sideChatPromoted ? { deleteTarget: 'task' } : undefined, scope.check);
      return { ok: true as const, sessionId, status: 'deleted' as const };
    }).catch(error => ({ ok: false as const, errorCode: errorCodeOf(error), message: msgOf(error, 'Task deletion failed.') })),

    moveSession: async ({ callerSessionId, sessionId, workingDir }) => {
      if (callerSessionId === sessionId) {
        return { ok: false, errorCode: 'PRECONDITION_FAILED', message: 'Cannot move the calling task while it is running.' };
      }
      const directory = workingDir === null ? null : validateLocalProjectDirectory(workingDir);
      if (directory && !directory.ok) return directory;
      const targetDir = directory?.workingDir ?? null;
      return ports.withAccountDataAccess(callerSessionId, async assertCurrent => {
        await assertTaskActionCurrent();
        await assertCurrent();
        const scope = openWriteScope(callerSessionId);
        if (!scope) return { ok: false as const, errorCode: 'HOST_NOT_READY', message: 'localDb not ready' };
        scope.check();
        const db = scope.dbSnapshot.client.drizzle;
        const [target] = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
        scope.check();
        if (!target) throwIpcError('NOT_FOUND', 'Task does not exist in this account.');
        if (target.remoteHostId) throwIpcError('UNSUPPORTED_CAPABILITY', 'Remote tasks cannot be moved.');
        if (target.status !== 'active') throwIpcError('PRECONDITION_FAILED', 'Only active tasks can be moved.');
        if (target.source === 'review') throwIpcError('UNSUPPORTED_CAPABILITY', 'Review task settings are fixed to the source task.');
        const [botLink] = await db.select({ botId: botSessionLinks.botId }).from(botSessionLinks)
          .where(eq(botSessionLinks.sessionId, sessionId)).limit(1);
        scope.check();
        if (target.source === 'bot' || botLink) throwIpcError('UNSUPPORTED_CAPABILITY', 'Bot tasks use their own managed workspace.');
        const workers = await db.select({ sessionId: orcaWorkers.sessionId }).from(orcaWorkers)
          .innerJoin(orcaTeams, eq(orcaWorkers.teamId, orcaTeams.id))
          .where(and(eq(orcaTeams.leadSessionId, sessionId), eq(orcaTeams.status, 'active')));
        const assertLiveMovable = () => {
          scope.check();
          if (ports.isSessionRunning(sessionId) || workers.some(worker => ports.isSessionRunning(worker.sessionId))) {
            throwIpcError('PRECONDITION_FAILED', 'Running tasks or leads with running workers cannot be moved.');
          }
          if (bindingStore.findByTarget(sessionId)) throwIpcError('PRECONDITION_FAILED', 'IM-controlled tasks cannot be moved.');
        };
        assertLiveMovable();
        if (targetDir !== null) {
          const checked = await validateTaskProject({ client: scope.dbSnapshot.client, owner: ports.owner(), assertCurrent: assertLiveMovable }, targetDir);
          if (!checked.ok) return checked;
        }
        const patch = targetDir === null ? { workspaceKind: 'dialogue' } : { workspaceKind: 'project', workingDir: targetDir };
        const updated = asView(await ports.updateSession(sessionId, patch, undefined, assertLiveMovable), sessionId);
        return {
          ok: true as const, sessionId: updated.id, projectDir: updated.projectDir ?? null, workingDir: updated.workingDir ?? null,
          workspaceKind: (updated.workspaceKind === 'dialogue' ? 'dialogue' : 'project') as 'project' | 'dialogue',
        };
      }).catch(error => ({ ok: false as const, errorCode: errorCodeOf(error), message: msgOf(error) }));
    },

    createTaskWorktree: ({ callerSessionId, repoDir, baseRef, sparseProfile }) => {
      const request = taskWorktreeRequestFingerprint({ repoDir, baseRef, sparseProfile });
      const existing = worktreeInFlight.get(callerSessionId);
      if (existing) {
        if (sameTaskWorktreeRequest(existing.request, request)) return existing.run;
        const conflict = {
          ok: false as const,
          errorCode: 'WORKTREE_UNAVAILABLE',
          message: 'Another worktree request is in progress with a different repository, base_ref, or sparse_profile.',
        };
        if (
          existing.request.baseRef !== request.baseRef ||
          existing.request.sparseProfile !== undefined ||
          request.sparseProfile !== undefined ||
          (existing.request.repoDir !== undefined && request.repoDir !== undefined)
        ) return Promise.resolve(conflict);
        return ports.withAccountDataAccess(callerSessionId, async assertCurrent => {
          await assertTaskActionCurrent();
          await assertCurrent();
          const dbSnapshot = getCurrentDbClientSnapshot();
          if (!dbSnapshot) return conflict;
          const directory = repoDir ?? (await dbSnapshot.client.drizzle
            .select({ workingDir: sessions.workingDir })
            .from(sessions).where(eq(sessions.id, callerSessionId)).limit(1))[0]?.workingDir;
          await assertCurrent();
          if (!directory || !path.isAbsolute(directory)) return conflict;
          const lifecycle = ports.worktree.lifecycle();
          const wt = {
            getForSession, listAll,
            detectCwd: (cwd: string) => lifecycle.detect(cwd),
            suggestName: (repo: string) => lifecycle.suggestName(repo),
            listBranches: (repo: string) => lifecycle.listBranches(repo),
            resolveCommit: revParseCommit,
            createWorktree: (req: Parameters<HostWorktreeLifecycle['createWorktree']>[0]) =>
              lifecycle.createWorktree(req, { awaitFullCheckout: true }),
            ...hostHandoffSourceResolvers,
          };
          const target = await resolveHandoffBaseRepo(wt, undefined, directory);
          await assertCurrent();
          if (!target.baseRepo) return conflict;
          const result = await existing.run;
          return result.ok && path.relative(target.baseRepo, result.baseRepo) === '' ? result : conflict;
        }).catch((error): Awaited<ReturnType<NonNullable<XdtHelperMcpDeps['createTaskWorktree']>>> => ({
          ok: false, errorCode: errorCodeOf(error), message: msgOf(error),
        }));
      }
      let entry: {
        request: TaskWorktreeRequestFingerprint;
        run: Promise<Awaited<ReturnType<NonNullable<XdtHelperMcpDeps['createTaskWorktree']>>>>;
      };
      const run = ports.withAccountDataAccess(callerSessionId, async assertCurrent => {
        await assertTaskActionCurrent();
        await assertCurrent();
        const scope = openWriteScope(callerSessionId);
        if (!scope) return { ok: false as const, errorCode: 'HOST_NOT_READY', message: 'localDb not ready' };
        scope.check();
        const lifecycle = ports.worktree.lifecycle();
        const [caller] = await scope.dbSnapshot.client.drizzle
          .select({ workingDir: sessions.workingDir, status: sessions.status, source: sessions.source })
          .from(sessions).where(eq(sessions.id, callerSessionId)).limit(1);
        scope.check();
        if (!caller) {
          return { ok: false as const, errorCode: 'NO_SESSION_CONTEXT', message: 'The calling task is not available in this account.' };
        }
        const wt = {
          getForSession, listAll,
          detectCwd: (cwd: string) => lifecycle.detect(cwd),
          suggestName: (repo: string) => lifecycle.suggestName(repo),
          listBranches: (repo: string) => lifecycle.listBranches(repo),
          resolveCommit: revParseCommit,
          createWorktree: (req: Parameters<HostWorktreeLifecycle['createWorktree']>[0]) =>
            lifecycle.createWorktree(req, { awaitFullCheckout: true, assertWriteAllowed: scope.check }),
          ...hostHandoffSourceResolvers,
        };
        const result = await prepareTaskWorktree(wt, {
          sessionId: callerSessionId, caller,
          ...(repoDir ? { repoDir } : {}),
          ...(sparseProfile !== undefined ? { sparseProfile } : {}),
          ...(baseRef ? { baseRef } : {}),
        });
        if (!result.ok) return result;
        if (result.created) {
          let rollbackError: unknown;
          try { scope.check(); await assertCurrent(); } catch (err) { rollbackError = err; }
          if (rollbackError !== undefined) {
            await removeWorktreeForSession(callerSessionId).catch(() => undefined);
            throw rollbackError;
          }
          const [after] = await scope.dbSnapshot.client.drizzle
            .select({ status: sessions.status }).from(sessions).where(eq(sessions.id, callerSessionId)).limit(1);
          if (after?.status !== 'active') {
            await removeWorktreeForSession(callerSessionId).catch(() => undefined);
            return { ok: false as const, errorCode: 'PRECONDITION_FAILED', message: 'The task ended while its worktree was being created.' };
          }
          scope.check();
          ports.worktree.onChanged(callerSessionId);
        }
        return {
          ok: true as const, worktreePath: result.meta.path, branch: result.meta.branch,
          baseRepo: result.meta.baseRepo, sourceBranch: result.meta.sourceBranch, created: result.created,
          ...(result.meta.sparseProfile ? { sparseProfile: result.meta.sparseProfile } : {}),
          ...(result.staleBaseReason ? { staleBaseReason: result.staleBaseReason } : {}),
          ...(await isInSystemTemporaryDirectory(result.meta.baseRepo) ? { temporaryLocation: true as const } : {}),
          ...(result.meta.multiboxWarnings?.length ? { multiboxWarnings: result.meta.multiboxWarnings } : {}),
        };
      }).catch((error): Awaited<ReturnType<NonNullable<XdtHelperMcpDeps['createTaskWorktree']>>> => ({
        ok: false, errorCode: errorCodeOf(error), message: msgOf(error),
      })).finally(() => {
        if (worktreeInFlight.get(callerSessionId) === entry) worktreeInFlight.delete(callerSessionId);
      });
      entry = { request, run };
      worktreeInFlight.set(callerSessionId, entry);
      return run;
    },

    sessionTags: (callerSessionId, request) => ports.withAccountDataAccess(callerSessionId, async assertCurrent => {
      const dbSnapshot = getCurrentDbClientSnapshot();
      const owner = activeOwnerScopeKey();
      const guard = captureTaskActionSyncGuard();
      const isWrite = !['list', 'get', 'find'].includes(request.action);
      if (isWrite) await assertTaskActionCurrent();
      const beforeWrite = () => {
        getPluginHostToolCaller()?.assertCurrent();
        if (callerSessionId && ports.isCallerBlocked?.(callerSessionId)) {
          throwIpcError('PERMISSION_DENIED', 'Caller is not authorized for task tags.');
        }
        if (isWrite) assertWritable(owner, dbSnapshot, guard, callerSessionId);
        else if (!ports.current() || isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner || getCurrentDbClientSnapshot() !== dbSnapshot) {
          throwIpcError('PRECONDITION_FAILED', 'Host account or database changed.');
        }
      };
      beforeWrite();
      const result = await ports.executeTaskTags(request, { sessionId: callerSessionId }, beforeWrite);
      await assertCurrent();
      return ['update', 'delete'].includes(request.action) ? { ...result, sessions: [] } : result;
    }),
  };
}
