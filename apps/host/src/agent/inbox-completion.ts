import type { CompleteSessionsResult } from '@cindy/mcps';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { completeSessionsInCore, markHandledInboxRunsRead } from '../../../desktop/src/main/localDb/completeSessionsCore.js';
import { dismissSessionAlerts } from '../../../desktop/src/main/localDb/sessionAlertActions.js';
import { MAKER_INVOKE } from '../../../desktop/src/main/maker-ipc/channels.js';
import type { createScheduleOperations } from '../../../desktop/src/main/maker-ipc/scheduleOperationsCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { taskActionRevocationCode } from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.js';

export interface HostInboxCompletionPorts {
  patch(sessionId: string, patch: { inboxHandled: string | null } | { status: 'archived' }, assertCommit: () => void,
    onWriteDispatched: () => void, options?: { markHandledSilent?: boolean }): Promise<unknown>;
  waitForError(sessionId: string, clientId: string): Promise<void>;
}

export async function completeHostInboxSessions(sessionIds: readonly string[], deps: HostInboxCompletionPorts & {
  assertAccess(): void;
  isBusyForArchive(sessionId: string): boolean;
  acknowledgeAttention(sessionId: string): Promise<void>;
  publish(event: Record<string, unknown>): void;
  schedules?: ReturnType<typeof createScheduleOperations>;
  callerSessionId?: string;
}): Promise<CompleteSessionsResult> {
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot) throwIpcError('PRECONDITION_FAILED', 'Host local database is not ready');
  const reject = (
    errorCode: string,
    message: string,
    changed: CompleteSessionsResult['changed'] = [],
    failedSessionId = sessionIds[0],
  ): CompleteSessionsResult => {
    const failedIndex = failedSessionId ? sessionIds.indexOf(failedSessionId) : -1;
    return {
      ok: false,
      errorCode,
      message,
      changed,
      failedSessionId,
      remainingSessionIds: failedIndex >= 0 ? sessionIds.slice(failedIndex + 1) : sessionIds.slice(1),
    };
  };
  const unknownOutcome = (changed: CompleteSessionsResult['changed'] = [], failedSessionId = sessionIds[0]) =>
    reject('REMOTE_RESULT_UNKNOWN', '目标电脑的账号或写入授权已变更，任务可能已完成；请先查询任务状态再决定是否重试。', changed, failedSessionId);
  let writeDispatched = false;
  const rejectCause = (cause: unknown, changed: CompleteSessionsResult['changed'] = [], failedSessionId = sessionIds[0]) => {
    if (isIpcError(cause)) {
      if (cause.code === 'OWNER_CHANGED' && writeDispatched) return unknownOutcome(changed, failedSessionId);
      return reject(cause.code, cause.message, changed, failedSessionId);
    }
    const revoked = taskActionRevocationCode(cause);
    if (revoked) return reject(revoked, cause instanceof Error ? cause.message : '无法完成目标任务。', changed, failedSessionId);
    return reject('INTERNAL', '无法完成目标任务。', changed, failedSessionId);
  };
  const assertCommit = () => {
    deps.assertAccess();
    if (snapshot !== getCurrentDbClientSnapshot()) throwIpcError('OWNER_CHANGED', 'Active account changed');
  };
  const patch = async (
    id: string,
    changes: Parameters<HostInboxCompletionPorts['patch']>[1],
    options?: { markHandledSilent?: boolean },
  ) => {
    const row = await deps.patch(id, changes, assertCommit, () => { writeDispatched = true; }, options) as {
      id?: unknown; title?: unknown; workingDir?: unknown; inboxHandledAt?: unknown; status?: unknown;
    } | null;
    assertCommit();
    if (row?.id !== id || ('status' in changes ? row.status !== changes.status :
      typeof row.inboxHandledAt !== 'string' || !Number.isFinite(Date.parse(row.inboxHandledAt)))) {
      throwIpcError('INTERNAL', 'Missing inbox completion receipt');
    }
    return {
      title: typeof row.title === 'string' ? row.title : null,
      workingDir: typeof row.workingDir === 'string' ? row.workingDir : null,
      inboxHandledAt: typeof row.inboxHandledAt === 'string' ? row.inboxHandledAt : null,
    };
  };
  try { assertCommit(); } catch (cause) { return rejectCause(cause); }
  const beforeMutation = async () => { assertCommit(); };
  const { changed, error } = await completeSessionsInCore(sessionIds, {
    db: snapshot.client.drizzle,
    callerSessionId: deps.callerSessionId,
    beforeMutation,
    isBusyForArchive: deps.isBusyForArchive,
    patchInboxHandled: (id, expectedActivity, options) =>
      patch(id, { inboxHandled: expectedActivity }, options?.markSilent ? { markHandledSilent: true } : undefined),
    archiveSession: id => patch(id, { status: 'archived' }),
    async onMarkedHandled(id) {
      assertCommit();
      await deps.acknowledgeAttention(id);
      await dismissSessionAlerts([id], {
        client: snapshot.client,
        assertCommit,
        waitForError: deps.waitForError,
        publishMessage: message => deps.publish({ type: 'message_created', sessionId: id, messageId: message.id, message }),
        publishTiming: (taskId, patch) => deps.publish({ type: 'session_changed', sessionId: taskId, patch }),
      }).catch(() => undefined);
      const schedules = deps.schedules;
      if (schedules) {
        await markHandledInboxRunsRead(id, assertCommit, {
          list: async () => (await schedules[MAKER_INVOKE.SCHEDULE_LIST_SIDEBAR_INDEX_RUNS]({ compact: true })).runs,
          mark: runId => schedules[MAKER_INVOKE.SCHEDULE_MARK_RUN_READ](runId),
        }).catch(() => undefined);
      }
    },
  });
  try {
    assertCommit();
  } catch (cause) {
    return writeDispatched
      ? unknownOutcome(changed, error?.sessionId ?? sessionIds[changed.length] ?? sessionIds[0])
      : rejectCause(cause, changed, error?.sessionId ?? sessionIds[changed.length] ?? sessionIds[0]);
  }
  return error ? rejectCause(error.cause, changed, error.sessionId) : { ok: true, changed };
}

export function completeHostInboxSession(
  sessionId: string,
  deps: Parameters<typeof completeHostInboxSessions>[1],
): Promise<CompleteSessionsResult> {
  return completeHostInboxSessions([sessionId], deps);
}
