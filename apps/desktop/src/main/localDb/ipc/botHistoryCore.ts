import { and, desc, eq, ne } from 'drizzle-orm';
import type { DbClient } from '../client/DbClient.js';
import { searchConversations } from '../conversationSearch.js';
import { sessionToCamel } from '../mapper.js';
import { botProfiles, botSessionLinks, sessions } from '../schema.js';
import { throwIpcError } from '../../utils/ipcValidate.js';

type Owner = { client: DbClient; assertCurrent(): void };

export async function readCompanionHistory(owner: Owner, botId: string) {
  owner.assertCurrent();
  const rows = await owner.client.drizzle.select({ session: sessions })
    .from(botSessionLinks).innerJoin(sessions, eq(botSessionLinks.sessionId, sessions.id))
    .where(and(eq(botSessionLinks.botId, botId), eq(botSessionLinks.role, 'history')))
    .orderBy(desc(botSessionLinks.archivedAt)).all();
  owner.assertCurrent();
  return rows.map(({ session }) => sessionToCamel({
    ...session, messageCount: 0, latestMessageContent: null, latestMessageRole: null,
  }));
}

export async function searchCompanionHistory(owner: Owner, botId: string, query: string, limit: number) {
  const readClient = () => { owner.assertCurrent(); return owner.client; };
  const db = readClient().drizzle;
  const [profile] = await db.select({ id: botProfiles.id }).from(botProfiles)
    .where(eq(botProfiles.id, botId)).limit(1).all();
  owner.assertCurrent();
  if (!profile) throwIpcError('NOT_FOUND', 'Bot 不存在');
  const links = await db.select({ sessionId: botSessionLinks.sessionId }).from(botSessionLinks)
    .where(and(eq(botSessionLinks.botId, botId), ne(botSessionLinks.role, 'channel'))).all();
  owner.assertCurrent();
  const result = await searchConversations({
    query, limit, semanticMode: 'hybrid', filters: { status: 'all', sessionIds: links.map(row => row.sessionId) },
  }, { sessionSources: null, readClient });
  owner.assertCurrent();
  return result;
}
