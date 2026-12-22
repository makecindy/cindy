import { XdtHelperToolRegistry, registerListSessionsTool, registerListTasksTool, registerListTeammatesTool, registerSearchChatHistoryTool, historyPayload } from '@cindy/mcps';
import type { AccountRecordPorts } from './accountRecordActionsCore.js';
import { capReferenceMessageRows } from './history.js';
import { getDbClient, isDbClientNotReadyError } from '../client/current.js';
import { listSessionsForHistory } from '../chatHistoryReader.js';
import { readTaskInboxViewFromDb, resolveCallerTaskOwnerFromDb } from '../taskInboxViewCore.js';
import { readTeammateDirectory } from '../teammateDirectory.js';
import { searchChatHistoryHybrid } from '../chatHistorySearch.js';
import { ownerScopedUserDataPath } from '../../appSessionState.js';
import { createCanonicalSessionActivityBatchReader } from '../../maker-ipc/sessionActivityProjection.js';
import { isSessionProjectMutedSync } from '../../projectNotificationMuteStore.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { createHistoryQueryHandler } from './historyQueryCore.js';

export { createHistoryQueryHandler };

export function historyReaders(): Parameters<typeof createHistoryQueryHandler>[0] {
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

export function createHistoryExecutors(includeTasks: boolean): Pick<AccountRecordPorts, 'queryVisibleHistory' | 'capHistoryContext'> {
  const registry = XdtHelperToolRegistry.forUnattributedRequests();
  const unavailable = async (): Promise<never> => { throwIpcError('UNSUPPORTED_CAPABILITY', 'Unsupported history reader'); };
  const deps = { history: { ...historyReaders(), listWorkdirs: unavailable, getMessages: unavailable } };
  registerListSessionsTool(registry, deps);
  if (includeTasks) registerListTasksTool(registry, deps);
  registerListTeammatesTool(registry, deps);
  registerSearchChatHistoryTool(registry, deps);
  return {
    async queryVisibleHistory(tool, args) {
      const { remoteVisibleOnly, ...input } = args;
      if (remoteVisibleOnly !== true) throwIpcError('PERMISSION_DENIED', 'Remote visibility filter required');
      return historyPayload(await registry.call(tool, includeTasks ? input : args));
    },
    capHistoryContext: capReferenceMessageRows,
  };
}
