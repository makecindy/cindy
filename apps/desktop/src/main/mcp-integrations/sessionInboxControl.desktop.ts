import { DeviceLinkError, type InvokeResultPayload } from '@cindy/device-link';
import type { CompleteSessionsDeps, OpenSessionDeps } from '@cindy/mcps';

import { createIpcError, isIpcError } from '../../shared/ipc-errors.js';
import { clearSessionAttention } from '../appBadgeService.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { openMainWindowSession } from '../deepLink.js';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
} from '../device-link/broadcast-tap.js';
import { getCurrentDbClientSnapshot, isDbClientNotReadyError } from '../localDb/client/current.js';
import { completeSessionsInCore } from '../localDb/completeSessionsCore.js';
import { broadcastMessageRow } from '../localDb/ipc/messages.js';
import {
  broadcastSessionPatched,
  patchSessionMetaInDb,
  setSessionsStatusInDb,
} from '../localDb/ipc/sessions.js';
import { dismissSessionAlerts } from '../localDb/sessionAlertActions.js';
import { queryVisibleOpenSessionTarget } from '../localDb/taskInboxViewCore.js';
import { broadcastSchedulerChanged } from '../maker-ipc/schedule.js';
import {
  assertTaskActionCurrent,
  captureTaskActionSyncGuard,
  taskActionRevocationCode,
} from '../maker-ipc/taskActionAuthorization.js';
import { whenTurnErrorPersisted } from '../messagePersistBroadcaster.desktop.js';
import { getScheduleStorageIfInitialized } from '../scheduler-host/index.desktop.js';
import { isTaskBusyForArchive } from '../task-management/service.js';
import {
  createRemoteSessionsCompleter,
  remoteSessionMutationFailure,
} from './sessionStatusRemote.js';

export interface DesktopSessionInboxControlDeps {
  historyRemote?: { captureAccess(): () => void };
  invokeRemote(
    deviceId: string,
    channel: string,
    args: unknown[],
    options?: { preSend?: () => void },
  ): Promise<InvokeResultPayload>;
  withAccountDataAccess<T>(
    callerSessionId: string | undefined,
    fn: (assertCurrent: () => Promise<void>) => Promise<T>,
  ): Promise<T>;
}

const errorCodeOf = (error: unknown): string => {
  if (isIpcError(error)) {
    return error.code === 'INVALID_PARAMS' ? 'INVALID_ARGS' : error.code;
  }
  const revocation = taskActionRevocationCode(error);
  if (revocation) return revocation;
  if (isDbClientNotReadyError(error)) return 'HOST_NOT_READY';
  return 'INTERNAL';
};

export function createDesktopCompleteSessionsHandler(
  deps: DesktopSessionInboxControlDeps,
): CompleteSessionsDeps['completeSessions'] {
  return async ({ deviceId, sessionIds, callerSessionId }) => {
    const fail = (index: number, errorCode: string, message: string) => ({
      ok: false as const,
      errorCode,
      message,
      changed: [],
      failedSessionId: sessionIds[index],
      remainingSessionIds: sessionIds.slice(index + 1),
    });

    if (deviceId) {
      if (!deps.historyRemote) {
        return fail(0, 'REMOTE_UNSUPPORTED', '当前宿主不支持远程完成任务。');
      }
      const completeRemote = createRemoteSessionsCompleter({
        captureAccess: deps.historyRemote.captureAccess,
        invoke: deps.invokeRemote,
      });
      return completeRemote(deviceId, sessionIds);
    }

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
        isBusyForArchive: isTaskBusyForArchive,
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
            isBusyForArchive: isTaskBusyForArchive,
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
        errorCode: errorCodeOf(error.cause),
        message: error.cause instanceof Error ? error.cause.message : String(error.cause),
        changed,
        failedSessionId: error.sessionId,
        remainingSessionIds: index >= 0 ? sessionIds.slice(index + 1) : [],
      };
    } catch (error) {
      return fail(0, errorCodeOf(error), error instanceof Error ? error.message : String(error));
    }
  };
}

export function createDesktopOpenSessionHandler(
  deps: DesktopSessionInboxControlDeps,
): OpenSessionDeps['openSession'] {
  return async ({ sessionId, deviceId, callerSessionId }) => {
    try {
      return await deps.withAccountDataAccess(callerSessionId, async (assertCurrent) => {
        await assertTaskActionCurrent();
        await assertCurrent();
        if (!deviceId) {
          const dbSnapshot = getCurrentDbClientSnapshot();
          if (!dbSnapshot || isAppSessionBoundaryPending()) {
            return { ok: false as const, errorCode: 'HOST_NOT_READY', message: 'localDb not ready' };
          }
          const target = await queryVisibleOpenSessionTarget(dbSnapshot.client.drizzle, sessionId);
          await assertCurrent();
          await assertTaskActionCurrent();
          if (!target) {
            return { ok: false as const, errorCode: 'NOT_FOUND', message: '找不到可打开的目标任务。' };
          }
          openMainWindowSession(target.id, { focus: true });
          const title =
            (target.companionRole === 'canonical'
              ? target.companionName || target.title
              : target.title || target.companionName)?.trim() || undefined;
          return { ok: true as const, sessionId: target.id, ...(title ? { title } : {}) };
        }

        if (!deps.historyRemote) {
          return {
            ok: false as const,
            errorCode: 'REMOTE_UNSUPPORTED',
            message: '当前宿主不支持打开远程电脑的任务。',
          };
        }
        const access = deps.historyRemote.captureAccess();
        const action = captureTaskActionSyncGuard();
        const response = await deps.invokeRemote(deviceId, 'local-db:sessions:get', [sessionId], {
          preSend: () => {
            access();
            action?.();
          },
        });
        await assertCurrent();
        await assertTaskActionCurrent();
        if (!response.ok) {
          return {
            ok: false as const,
            ...remoteSessionMutationFailure(response.error.code, response.error.message, true),
          };
        }
        const row = response.result as {
          id?: unknown;
          title?: unknown;
          status?: unknown;
          hiddenAt?: unknown;
          orcaRole?: unknown;
          orcaRemoteLead?: unknown;
          source?: unknown;
        } | null;
        if (
          !row ||
          row.id !== sessionId ||
          (row.status !== 'active' && row.status !== 'archived') ||
          row.hiddenAt != null ||
          row.orcaRole === 'worker' ||
          row.orcaRemoteLead != null ||
          row.source === 'review' ||
          row.source === 'plugin-page'
        ) {
          return {
            ok: false as const,
            errorCode: 'NOT_FOUND',
            message: '找不到可打开的远程目标任务。',
          };
        }
        openMainWindowSession(sessionId, { focus: true, deviceId });
        const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : undefined;
        return { ok: true as const, sessionId, ...(title ? { title } : {}) };
      });
    } catch (error) {
      if (deviceId && error instanceof DeviceLinkError) {
        return {
          ok: false as const,
          ...remoteSessionMutationFailure(error.code, error.message, !error.inFlight),
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      if (/Account data is unavailable/.test(message)) {
        return { ok: false as const, errorCode: 'NOT_AUTHORIZED', message };
      }
      if (/Account (changed|data caller)/.test(message)) {
        return { ok: false as const, errorCode: 'HOST_NOT_READY', message };
      }
      return { ok: false as const, errorCode: errorCodeOf(error), message };
    }
  };
}
