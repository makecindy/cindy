import { DeviceLinkError, type InvokeResultPayload } from '@cindy/device-link';
import type { CompleteSessionsDeps, OpenSessionDeps } from '@cindy/mcps';

import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { openMainWindowSession } from '../deepLink.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { completeSessionsOnDesktop, inboxControlErrorCode } from '../localDb/completeSessions.desktop.js';
import { queryVisibleOpenSessionTarget } from '../localDb/taskInboxViewCore.js';
import { assertTaskActionCurrent, captureTaskActionSyncGuard } from '../maker-ipc/taskActionAuthorization.js';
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

    return completeSessionsOnDesktop(sessionIds, isTaskBusyForArchive, callerSessionId);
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
      return { ok: false as const, errorCode: inboxControlErrorCode(error), message };
    }
  };
}
