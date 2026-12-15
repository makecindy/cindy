import { withSendToSessionLock, advanceSessionRewindGeneration } from './sendToSessionLock.js';
import { assertTaskActionCurrent } from './taskActionAuthorization.js';

import { retryStoppedRewind } from '../maker-orchestration/sessionRewindCommitCore.js';
import { ipcMain } from 'electron';

import { createLogger } from '../logger.js';
import { previewRewindAtMessage, commitRewindAtMessage, type RewindCommitOptions } from '../maker-orchestration/rewind.desktop.js';
import { drainPersistQueue } from '../messagePersistBroadcaster.desktop.js';
import { getGoalController } from '../goal-host/index.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from '../device-link/broadcast-tap.js';
import { broadcastSubagentRunsInvalidated } from '../localDb/ipc/subagentRuns.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { orcaTeamRosterNotes } from '../localDb/orcaTeamStore.js';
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

import { bindRewindTarget, previewRunningRewind } from './runningRewindCore.js';
import { MAKER_INVOKE } from './channels.js';
import {
  getTaskActionSession,
  withSessionInputStoppedForRewind,
  prepareSessionForHistoryAction,
  releaseSessionAfterHistoryAction,
} from './register.js';
import { agentHandoffPending } from './agentHandoffPendingSingleton.js';

const log = createLogger('maker-ipc/rewind');


function assertRewindOwner(scope: RewindCommitOptions['ownerScope']) {
  if (scope && !isDataOwnerBroadcastScopeCurrent(scope)) {
    throwIpcError('PRECONDITION_FAILED', 'Account changed while preparing rewind');
  }
}

function runningRewindPorts(scope: RewindCommitOptions['ownerScope']) {
  return {
    getSession: getTaskActionSession,
    currentDb: () => {
      assertRewindOwner(scope);
      return getCurrentDbClientSnapshot();
    },
  };
}

function assertTrustedRewindCaller(event: Electron.IpcMainInvokeEvent) {
  if (!isDeviceLinkInvoke()) {
    assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
  }
}

async function commitAfterPersistBarrier(
  sessionId: string,
  clientId: string,
  opts: RewindCommitOptions,
) {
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
      if (opts.ownerScope && isDataOwnerBroadcastScopeCurrent(opts.ownerScope)) {
        orcaTeamRosterNotes.forgetLeadContext(sessionId);
      }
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
      options?: unknown,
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
            return await previewRewindAtMessage(sid, cid, () => assertRewindOwner(ownerScope))
              .catch(error => previewRunningRewind(error, options, sid, cid, runningRewindPorts(ownerScope)));
          } finally {
            await releaseSessionAfterHistoryAction(sid);
            assertRewindOwner(ownerScope);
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

export async function commitTaskRewind(sessionId: unknown, clientId: unknown, opts?: unknown) {
  const ownerScope = captureDataOwnerBroadcastScope();
  const sid = requireString(sessionId, 'sessionId');
  const { clientId: cid, check } = await bindRewindTarget(sid, clientId, opts, runningRewindPorts(ownerScope));
  await assertTaskActionCurrent(sid, cid);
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
  let fenceCommitted = false;
  let visibleSubagentIdentitiesAfterCommit: VisibleSubagentObservationIdentity[] = [];
  try {
    subagentFence = beginSubagentRewindFence(sid);
    primeSubagentRewindFence(
      subagentFence,
      await listVisibleSubagentObservationIdentities(sid),
    );
    await assertTaskActionCurrent();
    const result = stopIfRunning
      ? await withSessionInputStoppedForRewind(sid, () =>
          retryStoppedRewind(() => commitAfterPersistBarrier(sid, cid, commitOpts)), check)
      : await commitAfterPersistBarrier(sid, cid, commitOpts);
    visibleSubagentIdentitiesAfterCommit =
      await listVisibleSubagentObservationIdentities(sid);
    fenceCommitted = true;
    agentHandoffPending.clear(sid);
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
