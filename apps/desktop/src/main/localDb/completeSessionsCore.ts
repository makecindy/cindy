import { imRouteColumns, isBoundInboxSession } from '../hook-control/inboxBinding.js';
import { inArray } from 'drizzle-orm';
import { isScopedPeer } from '@cindy/device-link';

import type { DbClient } from './client/DbClient.js';
import { TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE } from './archiveBusyGuard.js';
import { assertGenericSessionLifecycleAllowed } from './archivedTaskRestore.js';
import { sessions } from './schema.js';
import { queryFollowingSessionIds } from './taskInboxViewCore.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export function resolveInboxCompletionIntent<T>(
  patch: Record<string, unknown>,
  context: { controllerDeviceId: string; sharedTask?: unknown } | null,
  complete: T | undefined,
): { controllerDeviceId: string; complete: T } | null {
  if (!('completeInbox' in patch)) return null;
  if (!context || context.sharedTask || isScopedPeer(context.controllerDeviceId)) {
    throwIpcError('PERMISSION_DENIED', 'Same-account controller required');
  }
  if (patch.completeInbox !== true || Object.keys(patch).length !== 1) {
    throwIpcError('INVALID_PARAMS', 'Invalid inbox completion intent');
  }
  if (!complete) throwIpcError('INVALID_PARAMS', 'field not allowed in patch-meta: completeInbox');
  return { controllerDeviceId: context.controllerDeviceId, complete };
}

export async function markHandledInboxRunsRead<T>(sessionId: string, assertCommit: () => void, deps: {
  list(): Promise<readonly { sessionId?: string | null; runId: string; readAt?: unknown; status: string }[]>;
  mark(runId: string): Promise<T>;
}): Promise<Set<NonNullable<T>>> {
  assertCommit();
  const touched = new Set<NonNullable<T>>();
  for (const run of await deps.list()) {
    if (run.sessionId !== sessionId || run.readAt != null ||
        !['success', 'failed', 'aborted', 'interrupted'].includes(run.status)) continue;
    assertCommit();
    const scheduleId = await deps.mark(run.runId);
    if (scheduleId != null) touched.add(scheduleId);
  }
  return touched;
}

export interface CompleteSessionChangeRow {
  sessionId: string;
  title: string | null;
  workingDir: string | null;
  mode: 'handled' | 'archived';
  inboxHandledAt?: string | null;
}

export interface CompleteSessionsCoreDeps {
  db: DbClient['drizzle'];
  callerSessionId?: string;
  beforeMutation?: () => Promise<void>;
  isBusyForArchive?: (sessionId: string) => boolean;
  patchInboxHandled(
    sessionId: string,
    expectedActivity: string | null,
    options?: { markSilent?: boolean },
  ): Promise<{ title: string | null; workingDir: string | null; inboxHandledAt: string | null }>;
  onMarkedHandled?(sessionId: string): Promise<void> | void;
  archiveSession(
    sessionId: string,
  ): Promise<{ title: string | null; workingDir: string | null }>;
}

const msToIso = (ms: number | null | undefined): string | null =>
  ms == null ? null : new Date(ms).toISOString();

export async function completeSessionsInCore(
  sessionIds: readonly string[],
  deps: CompleteSessionsCoreDeps,
): Promise<{ changed: CompleteSessionChangeRow[]; error?: { sessionId: string; cause: unknown; beforeWrites?: true } }> {
  const rows =
    sessionIds.length === 0
      ? []
      : await deps.db
          .select({
            id: sessions.id,
            status: sessions.status,
            source: sessions.source,
            ...imRouteColumns(sessions),
            title: sessions.title,
            workingDir: sessions.workingDir,
            projectDir: sessions.projectDir,
            worktreePath: sessions.worktreePath,
            pinnedAt: sessions.pinnedAt,
            lastActivityAt: sessions.lastActivityAt,
            userSendAt: sessions.userSendAt,
          })
          .from(sessions)
          .where(inArray(sessions.id, [...sessionIds]));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const followingIds = await queryFollowingSessionIds(deps.db);

  for (const id of sessionIds) {
    try {
      const row = byId.get(id);
      if (!row) throwIpcError('NOT_FOUND', `Session 不存在: ${id}`);
      if (row.status === 'deleted') {
        throwIpcError('PRECONDITION_FAILED', `已删除的任务不能标记完成: ${id}`);
      }
      if (row.source === 'bot') {
        await assertGenericSessionLifecycleAllowed(deps.db, id);
      }
      const keepActiveForInboxRule = isBoundInboxSession(row) || row.pinnedAt != null || followingIds.has(id);
      const keepActive = keepActiveForInboxRule || Boolean(row.worktreePath?.trim());
      if (!keepActive && row.status === 'active' && deps.callerSessionId && id === deps.callerSessionId) {
        throwIpcError('PRECONDITION_FAILED', '不能通过完成操作归档当前正在运行的任务本身。');
      }
    } catch (cause) {
      return { changed: [], error: { sessionId: id, cause, beforeWrites: true } };
    }
  }

  const changed: CompleteSessionChangeRow[] = [];
  for (const sessionId of sessionIds) {
    const row = byId.get(sessionId)!;
    try {
      await deps.beforeMutation?.();
      if (row.status === 'archived') {
        changed.push({
          sessionId,
          title: row.title ?? null,
          workingDir: row.workingDir ?? null,
          mode: 'archived',
        });
        continue;
      }
      const keepActiveForInboxRule = isBoundInboxSession(row) || row.pinnedAt != null || followingIds.has(sessionId);
      const keepActiveForWorktree = !keepActiveForInboxRule && Boolean(row.worktreePath?.trim());
      if (keepActiveForInboxRule || keepActiveForWorktree) {
        if (deps.isBusyForArchive?.(sessionId)) {
          throwIpcError('PRECONDITION_FAILED', TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE);
        }
        const expectedActivity = msToIso(row.lastActivityAt ?? row.userSendAt);
        const updated = keepActiveForWorktree
          ? await deps.patchInboxHandled(sessionId, expectedActivity, { markSilent: true })
          : await deps.patchInboxHandled(sessionId, expectedActivity);
        await deps.onMarkedHandled?.(sessionId);
        changed.push({
          sessionId,
          title: updated.title ?? row.title ?? null,
          workingDir: updated.workingDir ?? row.workingDir ?? null,
          mode: 'handled',
          inboxHandledAt: updated.inboxHandledAt ?? null,
        });
      } else {
        const archived = await deps.archiveSession(sessionId);
        changed.push({
          sessionId,
          title: archived.title ?? row.title ?? null,
          workingDir: archived.workingDir ?? row.workingDir ?? null,
          mode: 'archived',
        });
      }
    } catch (cause) {
      return { changed, error: { sessionId, cause } };
    }
  }
  return { changed };
}
