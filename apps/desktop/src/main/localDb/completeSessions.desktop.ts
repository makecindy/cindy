import type { CompleteSessionsDeps } from '@cindy/mcps';

import { createIpcError, isIpcError } from '../../shared/ipc-errors.js';
import { clearSessionAttention } from '../appBadgeService.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from '../device-link/broadcast-tap.js';
import { broadcastSchedulerChanged } from '../maker-ipc/schedule.js';
import { assertTaskActionCurrent, captureTaskActionSyncGuard, taskActionRevocationCode } from '../maker-ipc/taskActionAuthorization.js';
import { whenTurnErrorPersisted } from '../messagePersistBroadcaster.desktop.js';
import { getScheduleStorageIfInitialized } from '../scheduler-host/index.desktop.js';
import { getCurrentDbClientSnapshot, isDbClientNotReadyError } from './client/current.js';
import { completeSessionsInCore } from './completeSessionsCore.js';
import { broadcastMessageRow } from './ipc/messages.js';
import { broadcastSessionPatched, patchSessionMetaInDb, setSessionsStatusInDb } from './ipc/sessions.js';
import { dismissSessionAlerts } from './sessionAlertActions.js';

export const inboxControlErrorCode = (error: unknown): string => {
  if (isIpcError(error)) {
    return error.code === 'INVALID_PARAMS' ? 'INVALID_ARGS' : error.code;
  }
  const revocation = taskActionRevocationCode(error);
  if (revocation) return revocation;
  if (isDbClientNotReadyError(error)) return 'HOST_NOT_READY';
  return 'INTERNAL';
};

export async function completeSessionsOnDesktop(
  sessionIds: string[],
  isBusyForArchive: (sessionId: string) => boolean,
  callerSessionId?: string,
): ReturnType<CompleteSessionsDeps['completeSessions']> {
  const fail = (index: number, errorCode: string, message: string) => ({
    ok: false as const,
    errorCode,
    message,
    changed: [],
    failedSessionId: sessionIds[index],
    remainingSessionIds: sessionIds.slice(index + 1),
  });

  const dbSnapshot = getCurrentDbClientSnapshot();
  if (!dbSnapshot || isAppSessionBoundaryPending()) {
    return fail(0, 'HOST_NOT_READY', 'localDb not ready');
  }
  const db = dbSnapshot.client;
  const owner = activeOwnerScopeKey();
  const broadcastOwner = captureDataOwnerBroadcastScope();
  const checkAction = captureTaskActionSyncGuard();
  const beforeWrite = () => {
    if (
      isAppSessionBoundaryPending() ||
      activeOwnerScopeKey() !== owner ||
      getCurrentDbClientSnapshot() !== dbSnapshot
    ) {
      throw createIpcError('PRECONDITION_FAILED', '账号或数据库已切换，当前项及后续项未执行。');
    }
    checkAction?.();
  };
  const beforeMutation = async () => {
    await assertTaskActionCurrent();
    beforeWrite();
  };

  try {
    await beforeMutation();
    const { changed, error } = await completeSessionsInCore(sessionIds, {
      db: db.drizzle,
      callerSessionId,
      beforeMutation,
      isBusyForArchive,
      patchInboxHandled: async (sessionId, expectedActivity) => {
        const updated = await patchSessionMetaInDb(
          sessionId,
          { inboxHandled: expectedActivity },
          { beforeWrite },
        );
        return {
          title: updated.title ?? null,
          workingDir: updated.workingDir ?? null,
          inboxHandledAt: updated.inboxHandledAt ?? null,
        };
      },
      onMarkedHandled: async (sessionId) => {
        if (isDataOwnerBroadcastScopeCurrent(broadcastOwner)) {
          clearSessionAttention(sessionId, 'explicit');
        }
        try {
          await dismissSessionAlerts([sessionId], {
            client: db,
            assertCommit: beforeWrite,
            waitForError: (sid, clientId) => whenTurnErrorPersisted(sid, clientId),
            publishMessage: (message) => {
              if (isDataOwnerBroadcastScopeCurrent(broadcastOwner)) {
                broadcastMessageRow(message.sessionId, message, broadcastOwner);
              }
            },
            publishTiming: (id, patch) => {
              if (isDataOwnerBroadcastScopeCurrent(broadcastOwner)) {
                broadcastSessionPatched(id, patch, broadcastOwner);
              }
            },
          });
        } catch {
          void 0;
        }
        try {
          const storage = getScheduleStorageIfInitialized();
          if (storage) {
            const runs = await storage.listSidebarIndexRuns({ compact: true });
            const touchedSchedules = new Set<string>();
            for (const run of runs) {
              if (
                run.sessionId === sessionId &&
                run.readAt == null &&
                (run.status === 'success' ||
                  run.status === 'failed' ||
                  run.status === 'aborted' ||
                  run.status === 'interrupted')
              ) {
                beforeWrite();
                const scheduleId = await storage.markRunRead(run.runId);
                if (scheduleId) touchedSchedules.add(scheduleId);
              }
            }
            if (isDataOwnerBroadcastScopeCurrent(broadcastOwner)) {
              for (const scheduleId of touchedSchedules) {
                broadcastSchedulerChanged(scheduleId);
              }
            }
          }
        } catch {
          void 0;
        }
      },
      archiveSession: async (sessionId) => {
        const archived = await setSessionsStatusInDb([sessionId], 'archived', {
          isBusyForArchive,
          beforeMutation,
        });
        return {
          title: archived[0]?.title ?? null,
          workingDir: archived[0]?.workingDir ?? null,
        };
      },
    });
    if (!error) return { ok: true as const, changed };
    const index = sessionIds.indexOf(error.sessionId);
    return {
      ok: false as const,
      errorCode: inboxControlErrorCode(error.cause),
      message: error.cause instanceof Error ? error.cause.message : String(error.cause),
      changed,
      failedSessionId: error.sessionId,
      remainingSessionIds: index >= 0 ? sessionIds.slice(index + 1) : [],
    };
  } catch (error) {
    return fail(0, inboxControlErrorCode(error), error instanceof Error ? error.message : String(error));
  }
}
