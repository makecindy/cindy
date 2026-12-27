import { and, desc, eq, ne } from 'drizzle-orm';
import { activeCompanionCloud } from '../../companion-cloud/runtime.js';
import type { DbClient } from '../client/DbClient.js';
import { searchConversations, type ConversationSearchHostScope } from '../conversationSearch.js';
import { sessionToCamel } from '../mapper.js';
import { prepareSessionListPreviews, type SessionListRow } from '../sessionQueries.js';
import { withSyncReadBatch } from '../../readBatchScope.js';
import { botProfiles, botSessionLinks, sessions } from '../schema.js';
import { throwIpcError } from '../../utils/ipcValidate.js';

const CLOUD_SEARCH_TIMEOUT_MS = 2_500;

type Owner = { client: DbClient; assertCurrent(): void };

export interface SearchCompanionHistoryOptions {
  searchCloudCompanions?: ConversationSearchHostScope['searchCloudCompanions'];
}

export async function readCompanionHistory(owner: Owner, botId: string) {
  owner.assertCurrent();
  const rows = await owner.client.drizzle.select({ session: sessions })
    .from(botSessionLinks).innerJoin(sessions, eq(botSessionLinks.sessionId, sessions.id))
    .where(and(eq(botSessionLinks.botId, botId), eq(botSessionLinks.role, 'history')))
    .orderBy(desc(botSessionLinks.archivedAt)).all();
  owner.assertCurrent();
  const history: SessionListRow[] = rows.map(({ session }) => ({
    session, messageCount: 0, latestMessageExtract: null, latestMessageRole: null,
  }));
  await prepareSessionListPreviews(history, () => owner.assertCurrent());
  owner.assertCurrent();
  return withSyncReadBatch(() =>
    history.map(({ session, preparedPreview }) => sessionToCamel({
      ...session, messageCount: 0, preparedPreview,
    })),
  );
}

export async function searchCompanionHistory(
  owner: Owner,
  botId: string,
  query: string,
  limit: number,
  options: SearchCompanionHistoryOptions = {},
) {
  const readClient = () => { owner.assertCurrent(); return owner.client; };
  const db = readClient().drizzle;
  const [profile] = await db.select({ id: botProfiles.id }).from(botProfiles)
    .where(eq(botProfiles.id, botId)).limit(1).all();
  owner.assertCurrent();
  if (!profile) throwIpcError('NOT_FOUND', 'Bot 不存在');
  const links = await db.select({ sessionId: botSessionLinks.sessionId }).from(botSessionLinks)
    .where(and(eq(botSessionLinks.botId, botId), ne(botSessionLinks.role, 'channel'))).all();
  owner.assertCurrent();
  const runtime = options.searchCloudCompanions ? null : activeCompanionCloud();
  const searchCloudCompanions: ConversationSearchHostScope['searchCloudCompanions'] =
    options.searchCloudCompanions ?? (runtime
      ? async (botIds, searchQuery) => {
        if (!botIds.includes(botId)) return [];
        const result = await runtime.searchOwnRoom(botId, searchQuery, undefined, {
          timeoutMs: CLOUD_SEARCH_TIMEOUT_MS,
        });
        return result?.hits ?? [];
      }
      : undefined);
  const result = await searchConversations({
    query, limit, semanticMode: 'hybrid', filters: { status: 'all', sessionIds: links.map(row => row.sessionId) },
  }, {
    sessionSources: null,
    readClient,
    ...(searchCloudCompanions ? { searchCloudCompanions } : {}),
  });
  owner.assertCurrent();
  return result;
}
