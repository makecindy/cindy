import type { CompleteSessionsResult } from '@cindy/mcps';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { completeSessionsInCore, markHandledInboxRunsRead } from '../../../desktop/src/main/localDb/completeSessionsCore.js';
import { dismissSessionAlerts } from '../../../desktop/src/main/localDb/sessionAlertActions.js';
import { MAKER_INVOKE } from '../../../desktop/src/main/maker-ipc/channels.js';
import type { createScheduleOperations } from '../../../desktop/src/main/maker-ipc/scheduleOperationsCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export interface HostInboxCompletionPorts {
  patch(sessionId: string, patch: { inboxHandled: string | null } | { status: 'archived' }, assertCommit: () => void,
    onWriteDispatched: () => void, options?: { markHandledSilent?: boolean }): Promise<unknown>;
  waitForError(sessionId: string, clientId: string): Promise<void>;
}

export async function completeHostInboxSession(sessionId: string, deps: HostInboxCompletionPorts & {
  assertAccess(): void;
  isBusyForArchive(sessionId: string): boolean;
  acknowledgeAttention(sessionId: string): Promise<void>;
  publish(event: Record<string, unknown>): void;
  schedules?: ReturnType<typeof createScheduleOperations>;
  callerSessionId?: string;
}): Promise<CompleteSessionsResult> {
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot) throwIpcError('PRECONDITION_FAILED', 'Host local database is not ready');
  const reject = (errorCode: string, message: string): CompleteSessionsResult => ({
    ok: false, errorCode, message, changed: [], failedSessionId: sessionId, remainingSessionIds: [],
  });
  const unknownOutcome = () => reject('REMOTE_RESULT_UNKNOWN', '目标电脑的账号或写入授权已变更，任务可能已完成；请先查询任务状态再决定是否重试。');
  let writeDispatched = false;
  const rejectCause = (cause: unknown) => {
    if (!isIpcError(cause)) return reject('INTERNAL', '无法完成目标任务。');
    if (cause.code === 'OWNER_CHANGED' && writeDispatched) return unknownOutcome();
    return reject(cause.code, cause.message);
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
  const { changed, error } = await completeSessionsInCore([sessionId], {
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
    return writeDispatched ? unknownOutcome() : rejectCause(cause);
  }
  return error ? rejectCause(error.cause) : { ok: true, changed };
}
