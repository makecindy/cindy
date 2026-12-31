import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import type { ToolCallAuthorizer, XdtHelperMcpDeps } from '@cindy/mcps';
import { listWorkdirsForHistory, listSessionsForHistory, getMessagesForHistory } from '../localDb/chatHistoryReader.js';
import { searchChatHistoryHybrid } from '../localDb/chatHistorySearch.js';
import { resolveBotHistorySessionIds } from '../localDb/botHistoryScope.js';
import { getDbClient, isDbClientNotReadyError } from '../localDb/client/current.js';
import type { PersistedSessionActivityFacts } from '../localDb/sessionActivityFacts.js';
import {
  readTaskInboxViewFromDb,
  resolveCallerTaskOwnerFromDb,
  type TaskInboxLiveSessionLike,
  type TaskInboxRow,
} from '../localDb/taskInboxViewCore.js';
import { getPluginHostToolCaller } from './hostToolCaller.js';
import { createCompanionCloudHistoryCallbacks, type CompanionCloudHistoryDeps } from './companionCloudHistory.js';
import { readChatHistoryMessages, type ChatHistoryReaderDeps } from './remoteChatHistory.js';

export interface HistoryTaskInboxCallbacksDeps {
  createActivityReader(
    persisted: ReadonlyMap<string, PersistedSessionActivityFacts>,
    rows: readonly TaskInboxRow[],
  ): (sessionId: string) => Promise<SessionActivitySnapshot>;
  getLiveSession?(sessionId: string): TaskInboxLiveSessionLike | null | undefined;
  isProjectMuted?(row: TaskInboxRow): boolean;
  listQueuedCounts?(sessionIds: string[]): Promise<Record<string, number> | null>;
  getUserDataDir?(): string | null;
}

export function createHistoryToolCallbacks(deps: {
  authorizeCall: ToolCallAuthorizer;
  invokeRemote?: ChatHistoryReaderDeps['invokeRemote'];
  available?: ChatHistoryReaderDeps['available'];
  taskInbox?: HistoryTaskInboxCallbacksDeps;
  companionCloud?: Omit<CompanionCloudHistoryDeps, 'readLocalMessages'>;
}): Pick<NonNullable<XdtHelperMcpDeps['history']>,
  'resolveSessionScope' | 'listWorkdirs' | 'listSessions' | 'listTasks' | 'resolveCallerTaskOwner'
  | 'getMessages' | 'searchChatHistory' | 'searchCompanionRooms'> {
  const failure = (error: unknown) => ({ ok: false as const,
    errorCode: isDbClientNotReadyError(error) ? 'HOST_NOT_READY' as const : 'INTERNAL' as const,
    message: error instanceof Error ? error.message : String(error) });
  const getMessages = (args: Parameters<NonNullable<XdtHelperMcpDeps['history']>['getMessages']>[0]) =>
    readChatHistoryMessages(args, { readLocal: getMessagesForHistory, invokeRemote: deps.invokeRemote, available: deps.available });
  const cloudHistory = deps.companionCloud && createCompanionCloudHistoryCallbacks({
    ...deps.companionCloud, readLocalMessages: getMessagesForHistory,
  });
  return {
    async resolveSessionScope({ callerSessionId, callerMemoryScopeKey }) {
      try {
        if (!callerSessionId && getPluginHostToolCaller()) return { ok: true, sessionIds: null };
        const access = await deps.authorizeCall({ sessionId: callerSessionId, server: 'cindy_helper', tool: 'history', args: {} });
        return { ok: true, sessionIds: access.ok ? null
          : await resolveBotHistorySessionIds(callerSessionId, callerMemoryScopeKey) };
      } catch (error) { return failure(error); }
    },
    async listWorkdirs(args) {
      try { return { ok: true, page: await listWorkdirsForHistory(args) }; }
      catch (error) { return failure(error); }
    },
    async listSessions(args) {
      try { return { ok: true, page: await listSessionsForHistory(args) }; }
      catch (error) { return failure(error); }
    },
    ...(deps.taskInbox
      ? {
          async listTasks(args: Parameters<NonNullable<NonNullable<XdtHelperMcpDeps['history']>['listTasks']>>[0]) {
            try {
              const result = await readTaskInboxViewFromDb(getDbClient().drizzle, args, deps.taskInbox!);
              return { ok: true as const, result };
            } catch (error) {
              return failure(error);
            }
          },
          async resolveCallerTaskOwner(args: { callerSessionId?: string; teammateId?: string }) {
            try {
              const owner = await resolveCallerTaskOwnerFromDb(getDbClient().drizzle, args);
              return { ok: true as const, ...owner };
            } catch (error) {
              return failure(error);
            }
          },
        }
      : {}),
    getMessages: cloudHistory ? cloudHistory.wrapGetMessages(getMessages) : getMessages,
    ...(cloudHistory ? { searchCompanionRooms: cloudHistory.searchCompanionRooms } : {}),
    async searchChatHistory(args) {
      try { return { ok: true, result: await searchChatHistoryHybrid(args) }; }
      catch (error) { return failure(error); }
    },
  };
}
