import {
  confirmRemoteSessionDeletion, DeviceLinkError, isRemoteSessionDeletionUnknown,
  remoteSessionDeleteTargetRefusal, SESSION_DELETE_STATUS_CHANNEL, unwrapSessionDeletionInvoke, type InvokeResultPayload,
} from '@cindy/device-link';
import type { ArchiveSessionsDeps, CompleteSessionItem, CompleteSessionsResult, SessionSnoozeChangeItem, SessionStatusChangeItem, SnoozeSessionsDeps } from '@cindy/mcps';
import { assertTaskActionCurrent, captureTaskActionSyncGuard } from '../maker-ipc/taskActionAuthorization.js';
import { TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE } from '../localDb/archiveBusyGuard.js';

type Failure = { errorCode: string; message: string };
export { failure as remoteSessionMutationFailure };
const unknownOutcome = (): Failure => ({
  errorCode: 'REMOTE_RESULT_UNKNOWN',
  message: '未收到可信回执，失败项可能已生效；请先查询目标任务状态再决定是否重试。后续项未执行。',
});

function failure(code: string, message: string, beforeSend = false): Failure {
  const actual = code === 'IPC_ERROR'
    ? /(?:^|:\s*(?:Error:\s*)?)\[([A-Z0-9_]+)]/.exec(message)?.[1] ?? code
    : code;
  switch (actual) {
    case 'CHANNEL_NOT_ALLOWED':
    case 'VERSION_MISMATCH':
      return { errorCode: 'REMOTE_UNSUPPORTED', message: '目标电脑的版本不支持此任务状态操作。' };
    case 'DEVICE_OFFLINE':
      return { errorCode: 'REMOTE_DEVICE_OFFLINE', message: '目标电脑不在线。' };
    case 'ACCESS_REVOKED':
      return { errorCode: 'REMOTE_ACCESS_REVOKED', message: '目标电脑已撤销远程控制授权。' };
    case 'PERMISSION_DENIED':
    case 'REMOTE_DISABLED':
    case 'DEVICE_LINK_CONTROL_DISABLED':
      return { errorCode: 'REMOTE_DISABLED', message: '未允许远程控制目标电脑。' };
    case 'BACKPRESSURE':
      if (!beforeSend) return unknownOutcome();
      return { errorCode: 'REMOTE_UNAVAILABLE', message: '发送队列拥塞，尚未发送到目标电脑。' };
    case 'LINK_NOT_OPEN':
    case 'NOT_CONNECTED':
    case 'DEVICE_LINK_NOT_CONNECTED':
    case 'DEVICE_LINK_STANDBY':
    case 'DEVICE_UNRESPONSIVE':
      return { errorCode: 'REMOTE_UNAVAILABLE', message: '暂时无法连接目标电脑。' };
    case 'INVALID_PARAMS':
      return { errorCode: 'INVALID_ARGS', message: '目标电脑拒绝了任务状态参数。' };
    case 'PRECONDITION_FAILED':
      if (message.includes(`[PRECONDITION_FAILED] ${TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE}`)
          || (code === 'PRECONDITION_FAILED' && message.includes(TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE))) {
        return { errorCode: 'PRECONDITION_FAILED', message: '目标任务仍在运行或准备运行，无法归档。' };
      }
      if (message.includes('[PRECONDITION_FAILED] 已删除的任务不能恢复或归档') ||
          message.includes('[PRECONDITION_FAILED] Bot task lifecycle is managed by teammate recovery and history controls')) {
        return { errorCode: 'PRECONDITION_FAILED', message: '目标任务已删除或由专属生命周期管理，不能通过此工具恢复或归档。' };
      }
      if (message.includes('[PRECONDITION_FAILED] Inbox activity changed before completion')) {
        return { errorCode: 'PRECONDITION_FAILED', message: '目标任务在标记完成前收到了新活动，已保留在待处理中。' };
      }
      return unknownOutcome();
    case 'NOT_FOUND':
      if (message.includes('[NOT_FOUND] Session 不存在')) {
        return { errorCode: 'NOT_FOUND', message: '目标任务不存在。' };
      }
      if (message.includes('[PRECONDITION_FAILED] Inbox activity changed before completion')) {
        return { errorCode: 'PRECONDITION_FAILED', message: '目标任务在标记完成前收到了新活动，已保留在待处理中。' };
      }
      return unknownOutcome();
    default:
      if (message.includes('[PRECONDITION_FAILED] Inbox activity changed before completion')) {
        return { errorCode: 'PRECONDITION_FAILED', message: '目标任务在标记完成前收到了新活动，已保留在待处理中。' };
      }
      return unknownOutcome();
  }
}

type RemoteInvokeDeps = {
  captureAccess(): () => void;
  captureTargetAccess?(deviceId: string): () => void;
  invoke(
    deviceId: string,
    channel: string,
    args: unknown[],
    options?: { preSend?: () => void },
  ): Promise<InvokeResultPayload>;
};
type RemoteChange = { status: SessionStatusChangeItem['status'] } | { snoozedUntil: string | null } | { pinnedAt: string | null } | { inboxHandled: string | null };
type RemoteItem = { sessionId: string; title: string | null; workingDir: string | null };

export function createRemoteSessionsStatusSetter(deps: RemoteInvokeDeps) {
  const patch = createRemoteSessionsPatcher(deps);
  return async ({ deviceId, sessionIds, status }: {
    deviceId: string; sessionIds: string[]; status: SessionStatusChangeItem['status'];
  }): Promise<Awaited<ReturnType<NonNullable<ArchiveSessionsDeps['setRemoteSessionsStatus']>>>> => {
    const result = await patch(deviceId, sessionIds, { status });
    const changed = result.changed.map((item) => ({ ...item, status }));
    return result.ok ? { ok: true, changed } : { ...result, changed };
  };
}

export function createRemoteSessionsSnoozeSetter(deps: RemoteInvokeDeps): NonNullable<SnoozeSessionsDeps['setRemoteSessionsSnooze']> {
  const patch = createRemoteSessionsPatcher(deps);
  return async ({ deviceId, sessionIds, snoozedUntil }) => {
    const result = await patch(deviceId, sessionIds, { snoozedUntil });
    const changed: SessionSnoozeChangeItem[] = result.changed.map((item) => ({ ...item, snoozedUntil }));
    return result.ok ? { ok: true, changed } : { ...result, changed };
  };
}

function confirmsRemoteChange(row: Record<string, unknown>, change: RemoteChange): boolean {
  if ('status' in change) return row.status === change.status;
  if ('snoozedUntil' in change) return row.snoozedUntil === change.snoozedUntil;
  if ('inboxHandled' in change) {
    return typeof row.inboxHandledAt === 'string' && Number.isFinite(Date.parse(row.inboxHandledAt));
  }
  if (change.pinnedAt === null) return row.pinnedAt === null && row.summary === null;
  return typeof row.pinnedAt === 'string' && Number.isFinite(Date.parse(row.pinnedAt));
}

export function createRemoteSessionsCompleter(deps: RemoteInvokeDeps) {
  return async (deviceId: string, sessionIds: string[]): Promise<CompleteSessionsResult> => {
    const assertActionCurrent = captureTaskActionSyncGuard();
    const changed: CompleteSessionItem[] = [];
    const fail = (index: number, reason: Failure): CompleteSessionsResult => ({
      ok: false,
      ...reason,
      changed,
      failedSessionId: sessionIds[index],
      remainingSessionIds: sessionIds.slice(index + 1),
    });
    let assertCurrent: () => void;
    try {
      assertCurrent = deps.captureAccess();
    } catch {
      return fail(0, { errorCode: 'HOST_NOT_READY', message: '账号正在切换，没有写入。' });
    }
    let remoteFollowingIds: Set<string> | null = null;
    let remoteUnreadRunIdsBySession: Map<string, string[]> | null | undefined;
    let actionExpiredBeforeSend = false;
    const makeOptions = () => ({
      preSend: () => {
        assertCurrent();
        try {
          assertActionCurrent?.();
        } catch (error) {
          actionExpiredBeforeSend = true;
          throw error;
        }
      },
    });
    const loadRemoteFollowing = async (): Promise<Set<string> | Failure> => {
      if (remoteFollowingIds) return remoteFollowingIds;
      const reply = await deps.invoke(deviceId, 'maker:schedule:list', [null, { sessionBindings: true }], makeOptions());
      assertCurrent();
      if (!reply.ok) return failure(reply.error.code, reply.error.message, true);
      if (!Array.isArray(reply.result)) {
        return { errorCode: 'REMOTE_UNSUPPORTED', message: '目标电脑未返回有效的自动化绑定列表。' };
      }
      const set = new Set<string>();
      for (const item of reply.result) {
        if (!item || typeof item !== 'object') continue;
        const row = item as { status?: unknown; targetSessionId?: unknown };
        if (row.status === 'active' && typeof row.targetSessionId === 'string' && row.targetSessionId) {
          set.add(row.targetSessionId);
        }
      }
      remoteFollowingIds = set;
      return set;
    };
    const markRemoteScheduleRunsReadBestEffort = async (sessionId: string): Promise<void> => {
      try {
        if (remoteUnreadRunIdsBySession === undefined) {
          const runsReply = await deps.invoke(
            deviceId,
            'maker:schedule:list-sidebar-index-runs',
            [{ compact: true }],
            makeOptions(),
          );
          assertCurrent();
          const rawRuns =
            runsReply.ok && runsReply.result && typeof runsReply.result === 'object' && Array.isArray((runsReply.result as { runs?: unknown }).runs)
              ? (runsReply.result as { runs: unknown[] }).runs
              : runsReply.ok && Array.isArray(runsReply.result)
                ? runsReply.result
                : null;
          if (!rawRuns) {
            remoteUnreadRunIdsBySession = null;
            return;
          }
          const bySession = new Map<string, string[]>();
          for (const entry of rawRuns) {
            if (!entry || typeof entry !== 'object') continue;
            const run = entry as { runId?: unknown; sessionId?: unknown; readAt?: unknown; status?: unknown };
            if (
              typeof run.runId === 'string' &&
              typeof run.sessionId === 'string' &&
              run.readAt == null &&
              (run.status === 'success' || run.status === 'failed' || run.status === 'aborted' || run.status === 'interrupted')
            ) {
              const list = bySession.get(run.sessionId) ?? [];
              list.push(run.runId);
              bySession.set(run.sessionId, list);
            }
          }
          remoteUnreadRunIdsBySession = bySession;
        }
        const runIds = remoteUnreadRunIdsBySession?.get(sessionId);
        if (!runIds || runIds.length === 0) return;
        for (const runId of runIds) {
          await deps.invoke(deviceId, 'maker:schedule:mark-run-read', [runId], makeOptions());
          assertCurrent();
        }
      } catch {
        return;
      }
    };

    for (const [index, sessionId] of sessionIds.entries()) {
      actionExpiredBeforeSend = false;
      try {
        assertCurrent();
      } catch {
        changed.forEach((item) => { item.title = null; item.workingDir = null; });
        return fail(index, { errorCode: 'HOST_NOT_READY', message: '账号已切换，当前项及后续项未执行。' });
      }
      try {
        await assertTaskActionCurrent();
        assertCurrent();
      } catch {
        changed.forEach((item) => { item.title = null; item.workingDir = null; });
        return fail(index, {
          errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
          message: '请求来源已失效，当前项及后续项未执行。',
        });
      }
      try {
        const snapshot = await deps.invoke(deviceId, 'local-db:sessions:get', [sessionId], makeOptions());
        assertCurrent();
        if (!snapshot.ok) return fail(index, failure(snapshot.error.code, snapshot.error.message, true));
        const task = snapshot.result as {
          id?: string;
          title?: string | null;
          workingDir?: string | null;
          status?: string;
          pinnedAt?: unknown;
          lastActivityAt?: unknown;
          userSendAt?: unknown;
          inboxHandledAt?: unknown;
          orcaRole?: unknown;
          companion?: { role?: unknown } | null;
        } | null;
        if (task?.id !== sessionId) return fail(index, { errorCode: 'NOT_FOUND', message: '目标任务不存在。' });
        if (task.status === 'deleted') {
          return fail(index, { errorCode: 'PRECONDITION_FAILED', message: '已删除的任务不能标记完成。' });
        }
        if (task.companion && typeof task.companion === 'object' && task.companion.role === 'canonical') {
          return fail(index, {
            errorCode: 'PRECONDITION_FAILED',
            message: '伙伴主对话由专属生命周期管理，不能通过完成操作关闭。',
          });
        }
        if (task.status === 'archived') {
          changed.push({
            sessionId,
            title: typeof task.title === 'string' ? task.title : null,
            workingDir: typeof task.workingDir === 'string' ? task.workingDir : null,
            mode: 'archived',
          });
          continue;
        }
        let keepActive = task.pinnedAt != null;
        if (!keepActive) {
          const following = await loadRemoteFollowing();
          if (!(following instanceof Set)) return fail(index, following);
          keepActive = following.has(sessionId);
          if (!keepActive && task.orcaRole === 'lead') {
            const workersReply = await deps.invoke(
              deviceId,
              'local-db:orca-workflows:list-workers-by-lead',
              [sessionId],
              makeOptions(),
            );
            assertCurrent();
            if (workersReply.ok && Array.isArray(workersReply.result)) {
              for (const worker of workersReply.result) {
                const w = worker as { sessionId?: unknown; executionDevice?: unknown } | null;
                if (w && !w.executionDevice && typeof w.sessionId === 'string' && following.has(w.sessionId)) {
                  keepActive = true;
                  break;
                }
              }
            }
          }
        }
        if (keepActive) {
          if (task.inboxHandledAt === undefined) {
            return fail(index, { errorCode: 'REMOTE_UNSUPPORTED', message: '目标电脑的版本不支持保留活跃任务并标记收件箱完成。' });
          }
          const expectedActivity =
            typeof task.lastActivityAt === 'string'
              ? task.lastActivityAt
              : typeof task.userSendAt === 'string'
                ? task.userSendAt
                : null;
          const write = await deps.invoke(
            deviceId,
            'local-db:sessions:patch-meta',
            [sessionId, { inboxHandled: expectedActivity }],
            makeOptions(),
          );
          assertCurrent();
          if (!write.ok) return fail(index, failure(write.error.code, write.error.message));
          const updated = write.result as Record<string, unknown> | null;
          if (!updated || updated.id !== sessionId || !confirmsRemoteChange(updated, { inboxHandled: expectedActivity })) {
            return fail(index, unknownOutcome());
          }
          await markRemoteScheduleRunsReadBestEffort(sessionId);
          changed.push({
            sessionId,
            title: typeof updated.title === 'string' ? updated.title : null,
            workingDir: typeof updated.workingDir === 'string' ? updated.workingDir : null,
            mode: 'handled',
            inboxHandledAt: typeof updated.inboxHandledAt === 'string' ? updated.inboxHandledAt : null,
          });
        } else {
          const write = await deps.invoke(
            deviceId,
            'local-db:sessions:patch-meta',
            [sessionId, { status: 'archived' }],
            makeOptions(),
          );
          assertCurrent();
          if (!write.ok) return fail(index, failure(write.error.code, write.error.message));
          const updated = write.result as Record<string, unknown> | null;
          if (!updated || updated.id !== sessionId || !confirmsRemoteChange(updated, { status: 'archived' })) {
            return fail(index, unknownOutcome());
          }
          changed.push({
            sessionId,
            title: typeof updated.title === 'string' ? updated.title : null,
            workingDir: typeof updated.workingDir === 'string' ? updated.workingDir : null,
            mode: 'archived',
          });
        }
      } catch (error) {
        if (actionExpiredBeforeSend) {
          changed.forEach((item) => { item.title = null; item.workingDir = null; });
          return fail(index, {
            errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
            message: '请求来源已失效，当前项及后续项未执行。',
          });
        }
        try { assertCurrent(); } catch {
          changed.forEach((item) => { item.title = null; item.workingDir = null; });
        }
        const reason = error instanceof DeviceLinkError
          ? (error.inFlight ? unknownOutcome() : failure(error.code, error.message, true))
          : failure('IPC_ERROR', error instanceof Error ? error.message : '');
        return fail(index, reason);
      }
    }
    return { ok: true, changed };
  };
}

export function createRemoteSessionsPatcher(deps: RemoteInvokeDeps) {
  return async (deviceId: string, sessionIds: string[], change: RemoteChange) => {
    const status = 'status' in change ? change.status : undefined;
    const assertActionCurrent = captureTaskActionSyncGuard();
    const changed: RemoteItem[] = [];
    const fail = (index: number, reason: Failure) => ({
      ok: false as const,
      ...reason,
      changed,
      failedSessionId: sessionIds[index],
      remainingSessionIds: sessionIds.slice(index + 1),
    });
    const assertTargetCurrent = status === 'deleted' ? deps.captureTargetAccess?.(deviceId) : undefined;
    let assertCurrent: () => void;
    try {
      assertCurrent = deps.captureAccess();
    } catch {
      return fail(0, { errorCode: 'HOST_NOT_READY', message: '账号正在切换，没有写入。' });
    }
    for (const [index, sessionId] of sessionIds.entries()) {
      try {
        assertCurrent();
      } catch {
        changed.forEach((item) => { item.title = null; item.workingDir = null; });
        return fail(index, { errorCode: 'HOST_NOT_READY', message: '账号已切换，当前项及后续项未执行。' });
      }
      try {
        await assertTaskActionCurrent();
        assertCurrent();
      } catch {
        changed.forEach((item) => { item.title = null; item.workingDir = null; });
        return fail(index, {
          errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
          message: '请求来源已失效，当前项及后续项未执行。',
        });
      }
      let response: InvokeResultPayload;
      let actionExpiredBeforeSend = false;
      try {
        const options = {
          preSend: () => {
            assertCurrent();
            assertTargetCurrent?.();
            try { assertActionCurrent?.(); } catch (error) {
              actionExpiredBeforeSend = true;
              throw error;
            }
          },
        };
        let promoted = false;
        if (status === 'deleted' || 'pinnedAt' in change) {
          const snapshot = await deps.invoke(deviceId, 'local-db:sessions:get', [sessionId], options);
          assertCurrent();
          if (!snapshot.ok) return fail(index, failure(snapshot.error.code, snapshot.error.message));
          const task = snapshot.result as { id?: string; sideChatPromoted?: boolean; pinnedAt?: unknown; status?: string; summary?: unknown } | null;
          if (task?.id !== sessionId) return fail(index, { errorCode: 'NOT_FOUND', message: '目标任务不存在。' });
          if ('pinnedAt' in change) {
            if (task.status === 'deleted') return fail(index, { errorCode: 'PRECONDITION_FAILED', message: '目标任务已删除。' });
            if (task.pinnedAt !== null && (typeof task.pinnedAt !== 'string' || !Number.isFinite(Date.parse(task.pinnedAt))))
              return fail(index, { errorCode: 'REMOTE_UNSUPPORTED', message: '目标电脑未返回置顶状态。' });
            if (confirmsRemoteChange(task, change)) {
              changed.push({ sessionId, title: null, workingDir: null });
              continue;
            }
          }
          promoted = status === 'deleted' && task.sideChatPromoted === true;
        }
        const write = () => deps.invoke(deviceId, 'local-db:sessions:patch-meta',
          [sessionId, promoted ? { status, deleteTarget: 'task' } : change], options);
        if (status === 'deleted') {
          const assertDeletionCurrent = () => {
            assertCurrent();
            assertTargetCurrent?.();
            assertActionCurrent?.();
          };
          const receipt = await confirmRemoteSessionDeletion(sessionId, {
            write: async () => unwrapSessionDeletionInvoke(await write()),
            readStatus: async () => unwrapSessionDeletionInvoke(await deps.invoke(deviceId,
              SESSION_DELETE_STATUS_CHANNEL, [sessionId], { preSend: assertDeletionCurrent })),
            assertCurrent: assertDeletionCurrent,
          });
          response = { ok: true, result: receipt };
        } else {
          response = await write();
        }
      } catch (error) {
        if (actionExpiredBeforeSend) {
          changed.forEach((item) => { item.title = null; item.workingDir = null; });
          return fail(index, {
            errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
            message: '请求来源已失效，当前项及后续项未执行。',
          });
        }
        try { assertCurrent(); } catch {
          changed.forEach((item) => { item.title = null; item.workingDir = null; });
        }
        if (isRemoteSessionDeletionUnknown(error)) return fail(index, {
          errorCode: 'REMOTE_RESULT_UNKNOWN', message: '暂未确认删除。',
        });
        const deleteTargetRefusal = status === 'deleted' ? remoteSessionDeleteTargetRefusal(error) : undefined;
        if (deleteTargetRefusal) return fail(index, { errorCode: 'PRECONDITION_FAILED', message: deleteTargetRefusal });
        const reason = error instanceof DeviceLinkError
          ? (error.inFlight ? unknownOutcome() : failure(error.code, error.message, true))
          : failure('IPC_ERROR', error instanceof Error ? error.message : '');
        return fail(index, reason);
      }
      try {
        assertCurrent();
      } catch {
        changed.forEach((item) => { item.title = null; item.workingDir = null; });
        return fail(index, unknownOutcome());
      }
      if (!response.ok) return fail(index, failure(response.error.code, response.error.message));
      const row = response.result as Record<string, unknown> | null;
      if (!row || typeof row !== 'object' || Array.isArray(row) || row.id !== sessionId
        || !confirmsRemoteChange(row, change)) {
        return fail(index, unknownOutcome());
      }
      changed.push({
        sessionId,
        title: typeof row.title === 'string' ? row.title : null,
        workingDir: typeof row.workingDir === 'string' ? row.workingDir : null,
      });
    }
    return { ok: true as const, changed };
  };
}
