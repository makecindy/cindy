import { ipcMain } from 'electron';
import { XdtHelperToolRegistry, registerListSessionsTool, registerListTeammatesTool, registerSearchChatHistoryTool, historyPayload } from '@cindy/mcps';
import type { AccountRecordPorts } from './accountRecordActionsCore.js';
import { capReferenceMessageRows } from './history.js';
import { DL_HISTORY_QUERY_CHANNEL } from '@cindy/device-link';
import { getDbClient, isDbClientNotReadyError } from '../client/current.js';
import { listSessionsForHistory } from '../chatHistoryReader.js';
import { readTaskInboxViewFromDb, resolveCallerTaskOwnerFromDb } from '../taskInboxViewCore.js';
import { readTeammateDirectory } from '../teammateDirectory.js';
import { searchChatHistoryHybrid } from '../chatHistorySearch.js';
import { ownerScopedUserDataPath } from '../../appSessionState.js';
import { createCanonicalSessionActivityBatchReader } from '../../maker-ipc/sessionActivityProjection.js';
import { isSessionProjectMutedSync } from '../../projectNotificationMuteStore.js';
import { getDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { createHistoryQueryHandler } from './historyQueryCore.js';

export { createHistoryQueryHandler };

function historyReaders(): Parameters<typeof createHistoryQueryHandler>[0] {
  return {
    listTeammates: async args => ({ ok: true, page: await readTeammateDirectory({ ...args, remoteVisibleOnly: true }) }),
    listSessions: async (args) => ({
      ok: true,
      page: await listSessionsForHistory({ ...args, remoteVisibleOnly: true }),
    }),
    listTasks: async (args) => {
      try {
        const result = await readTaskInboxViewFromDb(
          getDbClient().drizzle,
          { ...args, remoteVisibleOnly: true },
          {
            createActivityReader: (persisted, rows) => {
              const terminalErrors = new Map(rows.map((row) => [row.id, row.terminalErrorAt]));
              return createCanonicalSessionActivityBatchReader(persisted, async (sessionId) => {
                const createdAt = terminalErrors.get(sessionId);
                return createdAt == null ? undefined : { status: 'error', createdAt };
              });
            },
            isProjectMuted: isSessionProjectMutedSync,
            getUserDataDir: () => ownerScopedUserDataPath(),
          },
        );
        return { ok: true, result };
      } catch (error) {
        return {
          ok: false,
          errorCode: isDbClientNotReadyError(error) ? 'HOST_NOT_READY' : 'INTERNAL',
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },
    resolveCallerTaskOwner: async (args) => {
      try {
        return { ok: true, ...(await resolveCallerTaskOwnerFromDb(getDbClient().drizzle, args)) };
      } catch (error) {
        return {
          ok: false,
          errorCode: isDbClientNotReadyError(error) ? 'HOST_NOT_READY' : 'INTERNAL',
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },
    searchChatHistory: async (args) => ({
      ok: true,
      result: await searchChatHistoryHybrid({ ...args, remoteVisibleOnly: true }),
    }),
  };
}

export function createAccountHistoryExecutors(): Pick<AccountRecordPorts, 'queryVisibleHistory' | 'capHistoryContext'> {
  const registry = XdtHelperToolRegistry.forUnattributedRequests();
  const unavailable = async (): Promise<never> => { throwIpcError('UNSUPPORTED_CAPABILITY', 'Unsupported history reader'); };
  const deps = { history: { ...historyReaders(), listWorkdirs: unavailable, getMessages: unavailable } };
  registerListSessionsTool(registry, deps);
  registerListTeammatesTool(registry, deps);
  registerSearchChatHistoryTool(registry, deps);
  return {
    queryVisibleHistory: async (tool, args) => historyPayload(await registry.call(tool, args)),
    capHistoryContext: capReferenceMessageRows,
  };
}

export function registerHistoryQueryIpc(): void {
  const execute = createHistoryQueryHandler(historyReaders());
  ipcMain.handle(DL_HISTORY_QUERY_CHANNEL, async (_event, value: unknown) => {
    const context = getDeviceLinkInvokeContext();
    if (!context || context.sharedTask || context.channel !== DL_HISTORY_QUERY_CHANNEL) {
      throwIpcError('PERMISSION_DENIED', 'An authorized device link is required');
    }
    return execute(value);
  });
}
