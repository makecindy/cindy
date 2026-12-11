import {
  XdtHelperToolRegistry,
  registerListSessionsTool,
  registerListTasksTool,
  registerListTeammatesTool,
  registerSearchChatHistoryTool,
  historyPayload,
  type XdtHelperHistoryDeps,
} from '@cindy/mcps';
import { listSessionsForHistory } from '../chatHistoryReader.js';
import { readTeammateDirectory } from '../teammateDirectory.js';
import { searchChatHistoryHybrid } from '../chatHistorySearch.js';
import { capReferenceMessageRows } from './history.js';
import { requireObject, throwIpcError } from '../../utils/ipcValidate.js';

export type RemoteHistoryQueryDeps = Pick<
  XdtHelperHistoryDeps,
  'listSessions' | 'searchChatHistory' | 'listTeammates' | 'listTasks'
>;

export function createHistoryQueryHandler(deps: RemoteHistoryQueryDeps) {
  const registry = XdtHelperToolRegistry.forUnattributedRequests();
  const unsupported = async () => ({
    ok: false as const,
    errorCode: 'INTERNAL' as const,
    message: 'Unsupported history operation',
  });
  const history: XdtHelperHistoryDeps = {
    ...deps,
    listWorkdirs: unsupported,
    getMessages: unsupported,
  };
  registerListSessionsTool(registry, { history });
  registerListTasksTool(registry, { history });
  registerListTeammatesTool(registry, { history });
  registerSearchChatHistoryTool(registry, { history });
  return async (value: unknown) => {
    const request = requireObject(value, 'request');
    if (
      request.tool !== 'list_sessions'
      && request.tool !== 'list_tasks'
      && request.tool !== 'search_chat_history'
      && request.tool !== 'list_teammates'
    ) {
      throwIpcError('INVALID_PARAMS', 'Unsupported history query');
    }
    if (request.tool === 'list_tasks' && !deps.listTasks) {
      throwIpcError('INVALID_PARAMS', 'Unsupported history query');
    }
    const args = requireObject(request.args, 'args');
    if (args.device !== undefined && args.device !== 'local') {
      throwIpcError('INVALID_PARAMS', 'History queries cannot forward to another device');
    }
    const result = historyPayload(await registry.call(request.tool, args));
    if (Array.isArray(result.hits)) {
      result.hits = result.hits.map((hit) => ({
        ...hit,
        context: capReferenceMessageRows(
          hit.context.map((row: Record<string, unknown>) => ({ ...row, agentMeta: null })),
          2000,
        ),
      }));
    }
    return result;
  };
}

export function createDefaultHistoryQueryHandler() {
  return createHistoryQueryHandler({
    listTeammates: async (args) => ({ ok: true, page: await readTeammateDirectory({ ...args, remoteVisibleOnly: true }) }),
    listSessions: async (args) => ({
      ok: true,
      page: await listSessionsForHistory({ ...args, remoteVisibleOnly: true }),
    }),
    searchChatHistory: async (args) => ({
      ok: true,
      result: await searchChatHistoryHybrid({ ...args, remoteVisibleOnly: true }),
    }),
  });
}
