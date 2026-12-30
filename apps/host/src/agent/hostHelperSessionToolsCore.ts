import { and, eq, inArray } from 'drizzle-orm';
import type { CompleteSessionItem, XdtHelperMcpDeps } from '@cindy/mcps';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { autoRenameSessionTitleInDrizzle } from '../../../desktop/src/main/localDb/autoRenameSessionTitle.js';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { botSessionLinks, orcaTeams, orcaWorkers, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { bindingStore } from '../../../desktop/src/main/im/binding.js';
import { assertTaskActionCurrent, captureTaskActionSyncGuard, taskActionRevocationCode } from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.js';
import { prepareTaskWorktree } from '../../../desktop/src/main/maker-ipc/handoffWorktree.js';
import { handoffSourceResolvers } from '../../../desktop/src/main/maker-ipc/handoffSourceResolvers.js';
import { getPluginHostToolCaller } from '../../../desktop/src/main/mcp-integrations/hostToolCaller.js';
import { validateLocalProjectDirectory } from '../../../desktop/src/main/mcp-integrations/createProjectCore.js';
import { validateTaskProject } from '../../../desktop/src/main/mcp-integrations/projectManagementCore.js';
import { isHandoffTakenOverByUser } from '../../../desktop/src/main/task-management/botArchiveContext.js';
import {
  ARCHIVE_CANDIDATE_SELECT,
  safeArchiveSkipReason,
  type ArchiveCandidateRow,
  type ArchiveProtection,
} from '../../../desktop/src/main/task-management/eligibility.js';
import { isInSystemTemporaryDirectory } from '../../../desktop/src/main/worktree/temporaryLocation.js';
import { getForSession, listAll, removeWorktreeForSession, revParseCommit } from '../../../desktop/src/main/worktree/WorktreeManager.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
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
  completeSession(
    sessionId: string,
    assertAccess: () => void,
    callerSessionId?: string,
  ): ReturnType<NonNullable<XdtHelperMcpDeps['completeSessions']>>;
  readArchiveProtection?(): ArchiveProtection;
  isBusyForArchive(sessionId: string): boolean;
  isSessionRunning(sessionId: string): boolean;
  onManualTitleWrite(sessionId: string): void;
  publish(event: Record<string, unknown>): void;
  executeTaskTags(
    request: Parameters<NonNullable<XdtHelperMcpDeps['sessionTags']>>[1],
    context: { sessionId?: string },
    beforeWrite?: () => void,
  ): ReturnType<NonNullable<XdtHelperMcpDeps['sessionTags']>>;
  worktree: {
    lifecycle(): HostWorktreeLifecycle;
    onChanged(sessionId: string): void;
  };
}

interface UpdatedSessionView {
  id: string;
  title?: string | null;
  projectDir?: string | null;
  workingDir?: string | null;
  workspaceKind?: string | null;
  status?: string;
  pinnedAt?: string | null;
  snoozedUntil?: string | null;
}

function asSessionView(raw: unknown, fallbackId: string): UpdatedSessionView {
  const row = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    id: typeof row.id === 'string' ? row.id : fallbackId,
    title: typeof row.title === 'string' ? row.title : null,
    projectDir: typeof row.projectDir === 'string' ? row.projectDir : null,
    workingDir: typeof row.workingDir === 'string' ? row.workingDir : null,
    workspaceKind: typeof row.workspaceKind === 'string' ? row.workspaceKind : null,
    status: typeof row.status === 'string' ? row.status : undefined,
    pinnedAt: typeof row.pinnedAt === 'string' ? row.pinnedAt : null,
    snoozedUntil: typeof row.snoozedUntil === 'string' ? row.snoozedUntil : null,
  };
}

function errorCodeOf(error: unknown): string {
  if (isIpcError(error)) return error.code === 'INVALID_PARAMS' ? 'INVALID_ARGS' : error.code;
  return taskActionRevocationCode(error) ?? 'INTERNAL';
}

function narrowCode<T extends string>(error: unknown, allowed: readonly T[]): T | 'INTERNAL' {
  const code = errorCodeOf(error);
  return (allowed as readonly string[]).includes(code) ? (code as T) : 'INTERNAL';
}

export function createHostHelperSessionTools(
  ports: HostHelperSessionToolsPorts,
): Pick<
  XdtHelperMcpDeps,
  | 'setCurrentSessionTitle'
  | 'renameSessions'
  | 'setSessionsStatus'
  | 'completeSessions'
  | 'setSessionsPinned'
  | 'setSessionsSnooze'
  | 'deleteSession'
  | 'moveSession'
  | 'createTaskWorktree'
  | 'sessionTags'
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

  const worktreeInFlight = new Map<string, Promise<Awaited<ReturnType<NonNullable<XdtHelperMcpDeps['createTaskWorktree']>>>>>();

  return {
    setCurrentSessionTitle: async ({ sessionId, title, mode }) => {
      const dbSnapshot = getCurrentDbClientSnapshot();
      if (!dbSnapshot || !ports.current() || isAppSessionBoundaryPending()) {
        return { ok: false, errorCode: 'HOST_NOT_READY', message: 'localDb not ready' };
      }
      const owner = activeOwnerScopeKey();
      const actionGuard = captureTaskActionSyncGuard();
      try {
        await assertTaskActionCurrent();
        assertWritable(owner, dbSnapshot, actionGuard, sessionId);
        if (mode === 'auto') {
          const result = await autoRenameSessionTitleInDrizzle(dbSnapshot.client.drizzle, sessionId, title);
          if (result.ok && !result.skipped && ports.current() && getCurrentDbClientSnapshot() === dbSnapshot) {
            ports.publish({ type: 'session_changed', action: 'update', sessionId: result.sessionId, patch: { title: result.title } });
          }
          return result;
        }
        const updated = asSessionView(
          await ports.updateSession(sessionId, { title }, undefined, () => assertWritable(owner, dbSnapshot, actionGuard, sessionId)),
          sessionId,
        );
        return { ok: true, sessionId: updated.id, title: updated.title ?? title };
      } catch (error) {
        return { ok: false, errorCode: narrowCode(error, ['HOST_NOT_READY', 'NOT_FOUND'] as const), message: error instanceof Error ? error.message : String(error) };
      }
    },

    renameSessions: async ({ changes, dryRun }) => {
      const dbSnapshot = getCurrentDbClientSnapshot();
      if (!dbSnapshot || !ports.current() || isAppSessionBoundaryPending()) {
        return { ok: false, errorCode: 'HOST_NOT_READY', message: 'localDb not ready' };
      }
      if (changes.length === 0) return { ok: true, changes: [] };
      const owner = activeOwnerScopeKey();
      const actionGuard = captureTaskActionSyncGuard();
      try {
        await assertTaskActionCurrent();
        assertWritable(owner, dbSnapshot, actionGuard);
        const ids = changes.map(c => c.sessionId);
        const rows = await dbSnapshot.client.drizzle
          .select({ id: sessions.id, title: sessions.title, workingDir: sessions.workingDir, updatedAt: sessions.updatedAt })
          .from(sessions)
          .where(inArray(sessions.id, ids));
        const byId = new Map(rows.map(r => [r.id, r]));
        const preview = changes.map(change => {
          const row = byId.get(change.sessionId);
          if (!row) throwIpcError('NOT_FOUND', `Session 不存在: ${change.sessionId}`);
          const updatedAt = new Date(row.updatedAt).toISOString();
          if (change.expectedCurrentTitle !== undefined && row.title !== change.expectedCurrentTitle) {
            throwIpcError('PRECONDITION_FAILED', `Session 标题已变化: ${change.sessionId}`);
          }
          if (change.expectedUpdatedAt !== undefined && updatedAt !== change.expectedUpdatedAt) {
            throwIpcError('PRECONDITION_FAILED', `Session updatedAt 已变化: ${change.sessionId}`);
          }
          return { sessionId: change.sessionId, currentTitle: row.title, newTitle: change.title, workingDir: row.workingDir, updatedAt };
        });
        if (dryRun) return { ok: true, changes: preview };
        const preSend = getPluginHostToolCaller()?.assertCurrent;
        const applied = await dbSnapshot.client.tx('sessions.renameTitles', { changes }, undefined, () => {
          preSend?.();
          assertWritable(owner, dbSnapshot, actionGuard);
          for (const c of changes) ports.onManualTitleWrite(c.sessionId);
        });
        if (ports.current() && getCurrentDbClientSnapshot() === dbSnapshot) {
          for (const item of applied) {
            ports.publish({ type: 'session_changed', action: 'update', sessionId: item.sessionId, patch: { title: item.newTitle } });
          }
        }
        return { ok: true, changes: applied };
      } catch (error) {
        return {
          ok: false,
          errorCode: narrowCode(error, ['HOST_NOT_READY', 'INVALID_ARGS', 'NOT_FOUND', 'PRECONDITION_FAILED'] as const),
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },

    setSessionsStatus: async ({ sessionIds, status, onlyIfSafe }) => {
      const dbSnapshot = getCurrentDbClientSnapshot();
      if (!dbSnapshot || !ports.current() || isAppSessionBoundaryPending()) {
        return { ok: false, errorCode: 'HOST_NOT_READY', message: 'localDb not ready' };
      }
      const owner = activeOwnerScopeKey();
      const actionGuard = captureTaskActionSyncGuard();
      const changed: Array<{ sessionId: string; title: string | null; workingDir: string | null; status: 'active' | 'archived' }> = [];
      const skipped: Array<{ sessionId: string; reason: string }> = [];
      const defaultProtection: ArchiveProtection = { ready: true, viewed: new Set(), drafts: new Set(), remoteUnknown: false };
      try {
        await assertTaskActionCurrent();
        assertWritable(owner, dbSnapshot, actionGuard);
        const idsToWrite: string[] = [];
        if (status === 'archived' && onlyIfSafe) {
          for (const sessionId of sessionIds) {
            await assertTaskActionCurrent();
            assertWritable(owner, dbSnapshot, actionGuard);
            const row = await dbSnapshot.client.queryOne<ArchiveCandidateRow>(
              `${ARCHIVE_CANDIDATE_SELECT} WHERE s.id = ?`,
              [sessionId],
            );
            const protection = ports.readArchiveProtection?.() ?? defaultProtection;
            const quickReason = safeArchiveSkipReason(row, {
              protection,
              busy: ports.isBusyForArchive(sessionId),
            });
            if (quickReason) {
              skipped.push({ sessionId, reason: quickReason });
              continue;
            }
            const tail = await dbSnapshot.client.queryOne<{ role: string }>(
              'SELECT role FROM messages WHERE session_id = ? AND rewind_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1',
              [sessionId],
            );
            const userEngaged = await isHandoffTakenOverByUser(sessionId);
            const reason = safeArchiveSkipReason(row, {
              protection: ports.readArchiveProtection?.() ?? defaultProtection,
              busy: ports.isBusyForArchive(sessionId),
              hasErrorTail: tail?.role === 'error',
              userEngaged,
            });
            if (reason) {
              skipped.push({ sessionId, reason });
              continue;
            }
            idsToWrite.push(sessionId);
          }
        } else {
          const rows = sessionIds.length === 0
            ? []
            : await dbSnapshot.client.drizzle
              .select({ id: sessions.id, status: sessions.status })
              .from(sessions)
              .where(inArray(sessions.id, sessionIds));
          const byId = new Map(rows.map(r => [r.id, r]));
          for (const sessionId of sessionIds) {
            const row = byId.get(sessionId);
            if (!row) throwIpcError('NOT_FOUND', `Session 不存在: ${sessionId}`);
            if (row.status === 'deleted') throwIpcError('PRECONDITION_FAILED', `已删除的任务不能修改归档状态: ${sessionId}`);
            if (status === 'archived' && ports.isBusyForArchive(sessionId)) {
              throwIpcError('PRECONDITION_FAILED', `Task ${sessionId} is still running or preparing to run. No tasks were archived.`);
            }
          }
          idsToWrite.push(...sessionIds);
        }
        for (const sessionId of idsToWrite) {
          await assertTaskActionCurrent();
          assertWritable(owner, dbSnapshot, actionGuard);
          const updated = asSessionView(
            await ports.updateSession(sessionId, { status }, undefined, () => assertWritable(owner, dbSnapshot, actionGuard)),
            sessionId,
          );
          changed.push({
            sessionId: updated.id,
            title: updated.title ?? null,
            workingDir: updated.workingDir ?? null,
            status,
          });
        }
        return onlyIfSafe ? { ok: true, changed, skipped } : { ok: true, changed };
      } catch (error) {
        return {
          ok: false,
          errorCode: narrowCode(error, ['HOST_NOT_READY', 'NOT_FOUND', 'PRECONDITION_FAILED'] as const),
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },

    completeSessions: async ({ deviceId, sessionIds, callerSessionId }) => {
      if (deviceId) {
        return {
          ok: false,
          errorCode: 'REMOTE_UNSUPPORTED',
          message: '当前宿主不支持远程完成任务。',
          changed: [],
          failedSessionId: sessionIds[0],
          remainingSessionIds: sessionIds.slice(1),
        };
      }
      const dbSnapshot = getCurrentDbClientSnapshot();
      if (!dbSnapshot || !ports.current() || isAppSessionBoundaryPending()) {
        return {
          ok: false,
          errorCode: 'HOST_NOT_READY',
          message: 'localDb not ready',
          changed: [],
          failedSessionId: sessionIds[0],
          remainingSessionIds: sessionIds.slice(1),
        };
      }
      const owner = activeOwnerScopeKey();
      const actionGuard = captureTaskActionSyncGuard();
      const assertAccess = () => assertWritable(owner, dbSnapshot, actionGuard, callerSessionId);
      const changed: CompleteSessionItem[] = [];
      for (const [index, sessionId] of sessionIds.entries()) {
        try {
          await assertTaskActionCurrent();
          assertAccess();
        } catch (error) {
          return {
            ok: false,
            errorCode: errorCodeOf(error),
            message: error instanceof Error ? error.message : String(error),
            changed,
            failedSessionId: sessionId,
            remainingSessionIds: sessionIds.slice(index + 1),
          };
        }
        const result = await ports.completeSession(sessionId, assertAccess, callerSessionId);
        if (!result.ok) {
          return {
            ok: false,
            errorCode: result.errorCode,
            message: result.message,
            changed,
            failedSessionId: result.failedSessionId ?? sessionId,
            remainingSessionIds: sessionIds.slice(index + 1),
          };
        }
        changed.push(...result.changed);
      }
      return { ok: true, changed };
    },

    setSessionsPinned: async ({ deviceId, sessionIds, pinned }) => {
      const changed: Array<{ sessionId: string }> = [];
      const fail = (index: number, errorCode: string, message: string) => ({
        ok: false as const, errorCode, message, changed, failedSessionId: sessionIds[index],
        remainingSessionIds: sessionIds.slice(index + 1),
      });
      if (deviceId) return fail(0, 'REMOTE_UNSUPPORTED', '当前宿主不支持远程置顶。');
      const dbSnapshot = getCurrentDbClientSnapshot();
      if (!dbSnapshot || !ports.current() || isAppSessionBoundaryPending()) return fail(0, 'HOST_NOT_READY', 'localDb not ready');
      const owner = activeOwnerScopeKey();
      const actionGuard = captureTaskActionSyncGuard();
      for (const [index, sessionId] of sessionIds.entries()) {
        try {
          await assertTaskActionCurrent();
          assertWritable(owner, dbSnapshot, actionGuard);
          const row = asSessionView(
            await ports.updateSession(
              sessionId,
              { pinnedAt: pinned ? new Date().toISOString() : null },
              undefined,
              () => assertWritable(owner, dbSnapshot, actionGuard),
            ),
            sessionId,
          );
          if ((row.pinnedAt != null) !== pinned) return fail(index, 'PRECONDITION_FAILED', '目标任务的置顶状态已再次变化。');
          changed.push({ sessionId });
        } catch (error) {
          return fail(index, errorCodeOf(error), error instanceof Error ? error.message : String(error));
        }
      }
      return { ok: true, changed };
    },

    setSessionsSnooze: async ({ sessionIds, snoozedUntil }) => {
      const dbSnapshot = getCurrentDbClientSnapshot();
      if (!dbSnapshot || !ports.current() || isAppSessionBoundaryPending()) {
        return { ok: false, errorCode: 'HOST_NOT_READY', message: 'localDb not ready', changed: [] };
      }
      const owner = activeOwnerScopeKey();
      const actionGuard = captureTaskActionSyncGuard();
      const changed: Array<{ sessionId: string; title: string | null; workingDir: string | null; snoozedUntil: string | null }> = [];
      for (const [index, sessionId] of sessionIds.entries()) {
        try {
          await assertTaskActionCurrent();
          assertWritable(owner, dbSnapshot, actionGuard);
          const row = asSessionView(
            await ports.updateSession(
              sessionId,
              { snoozedUntil },
              undefined,
              () => assertWritable(owner, dbSnapshot, actionGuard),
            ),
            sessionId,
          );
          changed.push({
            sessionId: row.id,
            title: row.title ?? null,
            workingDir: row.workingDir ?? null,
            snoozedUntil: row.snoozedUntil ?? null,
          });
        } catch (error) {
          return {
            ok: false,
            errorCode: narrowCode(error, ['HOST_NOT_READY', 'INVALID_ARGS', 'NOT_FOUND', 'PRECONDITION_FAILED'] as const),
            message: error instanceof Error ? error.message : String(error),
            changed,
            failedSessionId: sessionId,
            remainingSessionIds: sessionIds.slice(index + 1),
          };
        }
      }
      return { ok: true, changed };
    },

    deleteSession: ({ sessionId, callerSessionId }) => ports.withAccountDataAccess(callerSessionId, async assertCurrent => {
      await assertTaskActionCurrent();
      await assertCurrent();
      if (sessionId.includes('::')) {
        return { ok: false as const, errorCode: 'REMOTE_UNSUPPORTED', message: 'Remote task control is unavailable.' };
      }
      const dbSnapshot = getCurrentDbClientSnapshot();
      const owner = activeOwnerScopeKey();
      const actionGuard = captureTaskActionSyncGuard();
      try {
        assertWritable(owner, dbSnapshot, actionGuard, callerSessionId);
        const row = await getSessionRowSnapshotStrict(sessionId);
        await assertCurrent();
        await ports.updateSession(
          sessionId,
          { status: 'deleted' },
          row?.sideChatPromoted ? { deleteTarget: 'task' } : undefined,
          () => assertWritable(owner, dbSnapshot, actionGuard, callerSessionId),
        );
        return { ok: true as const, sessionId, status: 'deleted' as const };
      } catch (error) {
        return { ok: false as const, errorCode: errorCodeOf(error), message: error instanceof Error ? error.message : 'Task deletion failed.' };
      }
    }),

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
        const dbSnapshot = getCurrentDbClientSnapshot();
        const owner = activeOwnerScopeKey();
        const actionGuard = captureTaskActionSyncGuard();
        const check = () => assertWritable(owner, dbSnapshot, actionGuard, callerSessionId);
        try {
          check();
          const db = dbSnapshot!.client.drizzle;
          const [target] = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
          check();
          if (!target) throwIpcError('NOT_FOUND', 'Task does not exist in this account.');
          if (target.remoteHostId) throwIpcError('UNSUPPORTED_CAPABILITY', 'Remote tasks cannot be moved.');
          if (target.status !== 'active') throwIpcError('PRECONDITION_FAILED', 'Only active tasks can be moved.');
          if (target.source === 'review') throwIpcError('UNSUPPORTED_CAPABILITY', 'Review task settings are fixed to the source task.');
          const [botLink] = await db.select({ botId: botSessionLinks.botId }).from(botSessionLinks)
            .where(eq(botSessionLinks.sessionId, sessionId)).limit(1);
          check();
          if (target.source === 'bot' || botLink) {
            throwIpcError('UNSUPPORTED_CAPABILITY', 'Bot tasks use their own managed workspace.');
          }
          const workers = await db.select({ sessionId: orcaWorkers.sessionId }).from(orcaWorkers)
            .innerJoin(orcaTeams, eq(orcaWorkers.teamId, orcaTeams.id))
            .where(and(eq(orcaTeams.leadSessionId, sessionId), eq(orcaTeams.status, 'active')));
          check();
          if (ports.isSessionRunning(sessionId) || workers.some(worker => ports.isSessionRunning(worker.sessionId))) {
            throwIpcError('PRECONDITION_FAILED', 'Running tasks or leads with running workers cannot be moved.');
          }
          if (bindingStore.findByTarget(sessionId)) {
            throwIpcError('PRECONDITION_FAILED', 'IM-controlled tasks cannot be moved.');
          }
          if (targetDir !== null) {
            const checked = await validateTaskProject({ client: dbSnapshot!.client, owner: ports.owner(), assertCurrent: check }, targetDir);
            if (!checked.ok) return checked;
          }
          const patch = targetDir === null ? { workspaceKind: 'dialogue' } : { workspaceKind: 'project', workingDir: targetDir };
          const updated = asSessionView(await ports.updateSession(sessionId, patch, undefined, check), sessionId);
          return {
            ok: true,
            sessionId: updated.id,
            projectDir: updated.projectDir ?? null,
            workingDir: updated.workingDir ?? null,
            workspaceKind: (updated.workspaceKind === 'dialogue' ? 'dialogue' : 'project') as 'project' | 'dialogue',
          };
        } catch (error) {
          return { ok: false, errorCode: errorCodeOf(error), message: error instanceof Error ? error.message : String(error) };
        }
      });
    },

    createTaskWorktree: ({ callerSessionId, repoDir, baseRef }) => {
      const existing = worktreeInFlight.get(callerSessionId);
      if (existing) return existing;
      const run = ports.withAccountDataAccess(callerSessionId, async assertCurrent => {
        await assertTaskActionCurrent();
        await assertCurrent();
        const dbSnapshot = getCurrentDbClientSnapshot();
        const owner = activeOwnerScopeKey();
        const actionGuard = captureTaskActionSyncGuard();
        const check = () => assertWritable(owner, dbSnapshot, actionGuard, callerSessionId);
        check();
        const lifecycle = ports.worktree.lifecycle();
        const [caller] = await dbSnapshot!.client.drizzle
          .select({ workingDir: sessions.workingDir, status: sessions.status, source: sessions.source })
          .from(sessions)
          .where(eq(sessions.id, callerSessionId))
          .limit(1);
        check();
        if (!caller) {
          return { ok: false as const, errorCode: 'NO_SESSION_CONTEXT', message: 'The calling task is not available in this account.' };
        }
        const wt = {
          getForSession,
          listAll,
          detectCwd: (cwd: string) => lifecycle.detect(cwd),
          suggestName: (repo: string) => lifecycle.suggestName(repo),
          listBranches: (repo: string) => lifecycle.listBranches(repo),
          resolveCommit: revParseCommit,
          createWorktree: (req: Parameters<HostWorktreeLifecycle['createWorktree']>[0]) =>
            lifecycle.createWorktree(req, { awaitFullCheckout: true, assertWriteAllowed: check }),
          ...handoffSourceResolvers,
        };
        const result = await prepareTaskWorktree(wt, {
          sessionId: callerSessionId,
          caller,
          ...(repoDir ? { repoDir } : {}),
          ...(baseRef ? { baseRef } : {}),
        });
        if (!result.ok) return result;
        if (result.created) {
          let changed = false;
          try { check(); await assertCurrent(); } catch { changed = true; }
          if (changed) {
            await removeWorktreeForSession(callerSessionId).catch(() => undefined);
            check();
          }
          const [after] = await dbSnapshot!.client.drizzle
            .select({ status: sessions.status })
            .from(sessions)
            .where(eq(sessions.id, callerSessionId))
            .limit(1);
          check();
          if (after?.status !== 'active') {
            await removeWorktreeForSession(callerSessionId).catch(() => undefined);
            return { ok: false as const, errorCode: 'PRECONDITION_FAILED', message: 'The task ended while its worktree was being created.' };
          }
          ports.worktree.onChanged(callerSessionId);
        }
        return {
          ok: true as const,
          worktreePath: result.meta.path,
          branch: result.meta.branch,
          baseRepo: result.meta.baseRepo,
          sourceBranch: result.meta.sourceBranch,
          created: result.created,
          ...(result.staleBaseReason ? { staleBaseReason: result.staleBaseReason } : {}),
          ...(await isInSystemTemporaryDirectory(result.meta.baseRepo) ? { temporaryLocation: true as const } : {}),
          ...(result.meta.multiboxWarnings?.length ? { multiboxWarnings: result.meta.multiboxWarnings } : {}),
        };
      }).catch((error): Awaited<ReturnType<NonNullable<XdtHelperMcpDeps['createTaskWorktree']>>> => ({
        ok: false,
        errorCode: errorCodeOf(error),
        message: error instanceof Error ? error.message : String(error),
      })).finally(() => worktreeInFlight.delete(callerSessionId));
      worktreeInFlight.set(callerSessionId, run);
      return run;
    },

    sessionTags: (callerSessionId, request) => ports.withAccountDataAccess(callerSessionId, async assertCurrent => {
      const dbSnapshot = getCurrentDbClientSnapshot();
      const owner = activeOwnerScopeKey();
      const actionGuard = captureTaskActionSyncGuard();
      const isWrite = !['list', 'get', 'find'].includes(request.action);
      if (isWrite) await assertTaskActionCurrent();
      const beforeWrite = () => {
        getPluginHostToolCaller()?.assertCurrent();
        if (callerSessionId && ports.isCallerBlocked?.(callerSessionId)) {
          throwIpcError('PERMISSION_DENIED', 'Caller is not authorized for task tags.');
        }
        if (isWrite) assertWritable(owner, dbSnapshot, actionGuard, callerSessionId);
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
