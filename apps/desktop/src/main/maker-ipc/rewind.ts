import { withSendToSessionLock, advanceSessionRewindGeneration } from './sendToSessionLock.js';
import { assertTaskActionCurrent } from './taskActionAuthorization.js';
/**
 * registerMakerRewindIpc — maker:rewind:preview / maker:rewind:commit
 *
 * Stage 2 C2: 把老 cc-agent:rewind:* 两个 handler 搬到 maker.* 命名空间。
 * 业务函数 (apps/desktop/src/main/maker-orchestration/rewind.ts) 不变, 只是 IPC 入口换源。
 *
 * 错误码透传: SESSION_NOT_FOUND / MESSAGE_NOT_FOUND / NOT_USER_MESSAGE /
 *           NO_PRIOR_ASSISTANT / SESSION_RUNNING / NO_LIVE_QUERY
 */

import { ipcMain } from 'electron';

import { createLogger } from '../logger.js';
import { previewRewindAtMessage, commitRewindAtMessage, type RewindCommitOptions } from '../maker-orchestration/rewind.js';
import { drainPersistQueue } from '../messagePersistBroadcaster.desktop.js';
import { getGoalController } from '../goal-host/index.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from '../device-link/broadcast-tap.js';
import { broadcastSubagentRunsInvalidated } from '../localDb/ipc/subagentRuns.js';
import {
  listVisibleSubagentObservationIdentities,
  type VisibleSubagentObservationIdentity,
} from '../localDb/subagentRuns.js';
import {
  beginSubagentRewindFence,
  finishSubagentRewindFence,
  primeSubagentRewindFence,
  type SubagentRewindFence,
} from '../subagentObservationRewindFence.js';
import { isIpcError, type IpcErrorCode } from '../../shared/ipc-errors.js';
import { requireString, throwIpcError } from '../utils/ipcValidate.js';

import { MAKER_INVOKE } from './channels.js';
import {
  withSessionInputStoppedForRewind,
  prepareSessionForHistoryAction,
  releaseSessionAfterHistoryAction,
} from './register.js';
import { agentHandoffPending } from './agentHandoffPendingSingleton.js';

const log = createLogger('maker-ipc/rewind');
const STOPPED_REWIND_RETRY_MS = 100;
const STOPPED_REWIND_TIMEOUT_MS = 15_000;

function assertRewindOwner(scope: RewindCommitOptions['ownerScope']) {
  if (scope && !isDataOwnerBroadcastScopeCurrent(scope)) {
    throwIpcError('PRECONDITION_FAILED', 'Account changed while preparing rewind');
  }
}

// Rewind can now start a cold task, so a local caller must be the trusted top-level
// page like the other history actions; device-link has its own authenticated channel.
function assertTrustedRewindCaller(event: Electron.IpcMainInvokeEvent) {
  if (!isDeviceLinkInvoke()) {
    assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
  }
}

async function commitAfterStopping(
  sessionId: string,
  clientId: string,
  opts: RewindCommitOptions,
) {
  const deadline = Date.now() + STOPPED_REWIND_TIMEOUT_MS;
  while (true) {
    try {
      return await commitAfterPersistBarrier(sessionId, clientId, opts);
    } catch (err) {
      if (!isIpcError(err) || err.code !== 'SESSION_RUNNING' || Date.now() >= deadline) {
        throw err;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, STOPPED_REWIND_RETRY_MS));
    }
  }
}

async function commitAfterPersistBarrier(
  sessionId: string,
  clientId: string,
  opts: RewindCommitOptions,
) {
  // Rewind must see every chat/Subagent observation that was already queued
  // before its transaction chooses the visible tail. Otherwise a delayed
  // spawn can be inserted after the transaction with rewind_at=NULL and make
  // withdrawn work visible again. Drain first, then let commitRewindAtMessage
  // reload its target and transaction boundary from the durable store.
  await drainPersistQueue();
  return withSendToSessionLock(sessionId, async () => {
    let committed = false;
    try {
      assertRewindOwner(opts.ownerScope);
      await assertTaskActionCurrent(sessionId, clientId);
      await prepareSessionForHistoryAction(sessionId, 'rewind');
      assertRewindOwner(opts.ownerScope);
      await assertTaskActionCurrent(sessionId, clientId);
      const result = await commitRewindAtMessage(sessionId, clientId, opts);
      committed = true;
      advanceSessionRewindGeneration(sessionId);
      return result;
    } finally {
      await releaseSessionAfterHistoryAction(sessionId, { rewindCommitted: committed });
    }
  });
}

function wrapErr(err: unknown): never {
  const code: IpcErrorCode = isIpcError(err) ? err.code : 'INTERNAL';
  const msg = err instanceof Error ? err.message : String(err);
  throwIpcError(code, msg);
}

export function registerMakerRewindIpc(): void {
  ipcMain.handle(
    MAKER_INVOKE.REWIND_PREVIEW,
    async (
      event: Electron.IpcMainInvokeEvent,
      sessionId: unknown,
      clientId: unknown,
    ) => {
      assertTrustedRewindCaller(event);
      const sid = requireString(sessionId, 'sessionId');
      const cid = requireString(clientId, 'clientId');
      const ownerScope = captureDataOwnerBroadcastScope();
      try {
        return await withSendToSessionLock(sid, async () => {
          try {
            assertRewindOwner(ownerScope);
            await prepareSessionForHistoryAction(sid, 'rewind');
            assertRewindOwner(ownerScope);
            return await previewRewindAtMessage(sid, cid);
          } finally {
            await releaseSessionAfterHistoryAction(sid);
          }
        });
      } catch (err) {
        log.warn('rewind:preview failed', { sid, cid, error: String(err) });
        wrapErr(err);
      }
    },
  );

  ipcMain.handle(MAKER_INVOKE.REWIND_COMMIT, async (event, sessionId, clientId, opts) => {
    assertTrustedRewindCaller(event);
    return commitTaskRewind(sessionId, clientId, opts);
  });
}

/** Shared UI/Agent entry: preserve stop, persist barrier, send lock and observation cleanup. */
export async function commitTaskRewind(sessionId: unknown, clientId: unknown, opts?: unknown) {
  const ownerScope = captureDataOwnerBroadcastScope();
  const sid = requireString(sessionId, 'sessionId');
  const cid = requireString(clientId, 'clientId');
  await assertTaskActionCurrent(sid, cid);
  // edit-last-message 专用可选项:要求 target 必须是会话最新 user 消息,
  // 在 main 侧权威校验(renderer 的切片判定有 TOCTOU 窗口)。普通 Rewind
  // 不传 → 保持"可回到任意历史消息"的既有语义。
  const requireLatestUser =
    !!opts && typeof opts === 'object' &&
    (opts as { requireLatestUser?: unknown }).requireLatestUser === true;
  const stopIfRunning =
    !!opts && typeof opts === 'object' &&
    (opts as { stopIfRunning?: unknown }).stopIfRunning === true;
  const allowFileRestore =
    !!opts && typeof opts === 'object' &&
    (opts as { allowFileRestore?: unknown }).allowFileRestore === false
      ? false
      : undefined;
  const confirmedBatchClientIds = opts && typeof opts === 'object'
    ? (opts as { confirmedBatchClientIds?: unknown }).confirmedBatchClientIds : undefined;
  const commitOpts = {
    requireLatestUser,
    ...(Array.isArray(confirmedBatchClientIds) && confirmedBatchClientIds.length <= 8 &&
      confirmedBatchClientIds.every(id => typeof id === 'string') ? { confirmedBatchClientIds } : {}),
    ownerScope,
    ...(allowFileRestore === false ? { allowFileRestore: false as const } : {}),
  };
  let subagentFence: SubagentRewindFence | null = null;
  // This flag controls observation-generation advancement, not whether
  // the underlying message transaction has already committed.
  let fenceCommitted = false;
  let visibleSubagentIdentitiesAfterCommit: VisibleSubagentObservationIdentity[] = [];
  try {
    subagentFence = beginSubagentRewindFence(sid);
    primeSubagentRewindFence(
      subagentFence,
      await listVisibleSubagentObservationIdentities(sid),
    );
    await assertTaskActionCurrent();
    // Normal Rewind owns stop -> authoritative idle -> commit as one main
    // transaction. Edit-last-message keeps its existing direct orchestration.
    const result = stopIfRunning
      ? await withSessionInputStoppedForRewind(sid, () =>
          commitAfterStopping(sid, cid, commitOpts))
      : await commitAfterPersistBarrier(sid, cid, commitOpts);
    visibleSubagentIdentitiesAfterCommit =
      await listVisibleSubagentObservationIdentities(sid);
    // The fence may advance generations only after the post-commit
    // identity refresh succeeds. A failed refresh must take the same
    // rollback path as any other rewind failure so buffered observations
    // are not discarded behind an empty survivor set.
    fenceCommitted = true;
    // 回滚后缓存的待注入交接 / fork 来源标记都是按截断前的历史算出来的,丢弃它,
    // 让下次 send 按回滚后的现状重新判定——被回滚掉的正是当初携带来源标记的那一轮时,
    // DB 侧判定会自动重新 arm(它按 rewind_at 过滤)。
    agentHandoffPending.clear(sid);
    // 回滚后会话历史被截断,active 目标若继续就会对着变化后的上下文跑 —— 暂停它
    // (保留计数,用户 review 后可 resume)。fire-and-forget,失败不阻塞 rewind。
    void getGoalController()?.pauseGoal(sid, 'paused: conversation rewound').catch(() => {});
    broadcastSubagentRunsInvalidated(sid, ownerScope);
    return result;
  } catch (err) {
    log.warn('rewind:commit failed', { sid, cid, error: String(err) });
    wrapErr(err);
  } finally {
    if (subagentFence) {
      finishSubagentRewindFence(
        subagentFence,
        fenceCommitted,
        visibleSubagentIdentitiesAfterCommit,
      );
    }
  }
}
