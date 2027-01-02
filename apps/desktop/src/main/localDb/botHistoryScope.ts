import type { DbClient } from './client/DbClient.js';
import { getDbClient } from './client/current.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { attachedSessionIds, createdSessionIds, readTaskResponsibilities } from '../maker-ipc/botTaskResponsibility.js';
import { createLogger } from '../logger.js';

const log = createLogger('bot-history-scope');

export type BotHistoryScope =
  | { kind: 'unscoped' }
  | { kind: 'bot'; botId: string }
  | { kind: 'denied' };

export async function resolveBotHistoryScope(
  callerSessionId: string | undefined,
  callerMemoryScopeKey: string | undefined,
  client: DbClient = getDbClient(),
): Promise<BotHistoryScope> {
  if (!callerSessionId) {
    return callerMemoryScopeKey?.startsWith('bot:') ? { kind: 'denied' } : { kind: 'unscoped' };
  }
  const row = await client.queryOne<{ source: string; botId: string | null }>(
    `SELECT s.source AS source,
            bsl.bot_id AS botId
       FROM sessions s
       LEFT JOIN bot_session_links bsl ON bsl.session_id = s.id
      WHERE s.id = ?
      LIMIT 1`,
    [callerSessionId],
  );
  if (!row) return { kind: 'denied' };
  if (row.source !== 'bot') return { kind: 'unscoped' };
  if (!row.botId) {
    log.warn('Bot Session is missing its ownership link', { sessionId: callerSessionId });
    return { kind: 'denied' };
  }
  return { kind: 'bot', botId: row.botId };
}

export async function resolveBotHistorySessionIds(
  callerSessionId: string | undefined,
  callerMemoryScopeKey: string | undefined,
  client: DbClient = getDbClient(),
): Promise<string[] | null> {
  const scope = await resolveBotHistoryScope(callerSessionId, callerMemoryScopeKey, client);
  if (scope.kind === 'unscoped') return null;
  if (scope.kind === 'denied') return [];
  const rows = await client.query<{ sessionId: string }>(
    `SELECT sessionId FROM (
       SELECT session_id AS sessionId, created_at AS createdAt
         FROM bot_session_links
        WHERE bot_id = ?
       UNION
       SELECT child_session_id AS sessionId, created_at AS createdAt
         FROM bot_delegations
        WHERE requesting_bot_id = ? AND child_session_id IS NOT NULL
     )
     ORDER BY createdAt DESC`,
    [scope.botId, scope.botId],
  );
  let responsibilityIds: string[] = [];
  try {
    const records = await readTaskResponsibilities(ownerScopedUserDataPath(), scope.botId);
    responsibilityIds = [...createdSessionIds(records), ...attachedSessionIds(records)];
  } catch {
  }
  return [...new Set([...rows.map((row) => row.sessionId), ...responsibilityIds])];
}

export interface BotRecallSessionIds {
  sessionIds: string[];
  chatsTruncated: boolean;
}

export async function listBotRecallSessionIds(
  callerSessionId: string,
  limit: number,
  client: DbClient = getDbClient(),
  assertCurrent?: () => void,
): Promise<BotRecallSessionIds> {
  const scope = await resolveBotHistoryScope(callerSessionId, undefined, client);
  if (scope.kind !== 'bot' || limit <= 0) return { sessionIds: [], chatsTruncated: false };
  const db = client;
  assertCurrent?.();
  const chats = await db.query<{ sessionId: string }>(
    `SELECT l.session_id AS sessionId FROM bot_session_links l
      WHERE l.bot_id = ? AND l.role IN ('canonical', 'history')
        AND (l.route_key IS NULL OR l.route_key NOT LIKE 'delegation:%')
        AND NOT EXISTS (
          SELECT 1 FROM bot_delegations d
           WHERE d.child_session_id = l.session_id AND d.target_bot_id = ?
        )
      ORDER BY l.created_at DESC LIMIT ?`,
    [scope.botId, scope.botId, limit + 1],
  );
  const chatsTruncated = chats.length > limit;
  const ids = new Set(chats.slice(0, limit).map((row) => row.sessionId));
  const remaining = limit - ids.size;
  if (remaining > 0) {
    assertCurrent?.();
    const tasks = await db.query<{ sessionId: string }>(
      `SELECT child_session_id AS sessionId FROM bot_delegations
        WHERE requesting_bot_id = ? AND child_session_id IS NOT NULL
        ORDER BY created_at DESC LIMIT ?`,
      [scope.botId, remaining],
    );
    for (const row of tasks) ids.add(row.sessionId);
  }
  return { sessionIds: [...ids], chatsTruncated };
}

export async function listBotTeammates(input: {
  excludeBotId: string;
}): Promise<{ id: string; name: string; description?: string | null }[]> {
  const rows = await getDbClient().query<{
    id: string;
    name: string;
    description: string | null;
  }>(
    `SELECT id, display_name AS name, description
       FROM bot_profiles
      WHERE id <> ?
        AND status = 'active'
      ORDER BY display_name ASC`,
    [input.excludeBotId],
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
  }));
}
