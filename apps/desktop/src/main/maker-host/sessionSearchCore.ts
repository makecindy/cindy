import type { SessionSearchOptions, SessionSearchHit } from '@cindy/mcps';

import { buildSessionDeepLink } from '../sessionDeepLink.js';
import { getDbClient } from '../localDb/client/current.js';
import {
  buildMessagesFtsMatch,
  extractMessagesFtsTokens,
} from '../localDb/chatHistorySearch.pure.js';
import { buildSnippetFromContent, SNIPPET_SOURCE_MAX_CHARS } from '../localDb/cjkSeg.js';
import { createLogger } from '../logger.js';
import { resolveBotHistoryScope } from '../localDb/botHistoryScope.js';

const log = createLogger('session-search');
const TABLE = 'messages_fts';
const DEFAULT_LIMIT = 10;

export async function searchSessionsWithBotScopeCore(
  query: string,
  opts: SessionSearchOptions,
  scopeOptions: { botAccountWide: boolean; readDeviceId: () => string },
): Promise<SessionSearchHit[]> {
  if (!query || query.trim().length === 0) return [];
  const limit = Math.max(1, Math.min(opts.limit ?? DEFAULT_LIMIT, 50));
  const escapedQuery = buildMessagesFtsMatch(query, 'AND');
  if (!escapedQuery) return [];

  try {
    getDbClient();
  } catch (e) {
    log.warn('session_search: DbClient not ready', { error: String(e) });
    throw new Error('DbClient not ready');
  }

  const queryTokens = extractMessagesFtsTokens(query);

  const callerScope = await resolveBotHistoryScope(
    opts.callerSessionId,
    opts.callerMemoryScopeKey,
  );
  if (callerScope.kind === 'denied') return [];
  let sql = `
    SELECT m.id AS messageId,
           m.session_id AS sessionId,
           m.role AS role,
           m.created_at AS ts,
           substr(m.content, 1, ?) AS content,
           bm25(${TABLE}) AS score
    FROM ${TABLE}
    JOIN messages m ON m.id = ${TABLE}.message_id
    WHERE ${TABLE} MATCH ?
      AND m.rewind_at IS NULL
  `;
  const params: unknown[] = [SNIPPET_SOURCE_MAX_CHARS, escapedQuery];
  if (opts.sessionId) {
    sql += ` AND m.session_id = ?`;
    params.push(opts.sessionId);
  }
  if (callerScope.kind === 'bot' && !scopeOptions.botAccountWide) {
    sql += ` AND m.session_id IN (
      SELECT scoped.session_id
        FROM bot_session_links scoped
       WHERE scoped.bot_id = ?
      UNION
      SELECT delegated.child_session_id
        FROM bot_delegations delegated
       WHERE delegated.requesting_bot_id = ?
         AND delegated.child_session_id IS NOT NULL
    )`;
    params.push(callerScope.botId, callerScope.botId);
  }
  if (opts.role) {
    sql += ` AND m.role = ?`;
    params.push(opts.role);
  }
  sql += ` ORDER BY score LIMIT ?`;
  params.push(limit);

  try {
    const rows = await getDbClient().query<{
      messageId: string;
      sessionId: string;
      role: string;
      ts: number;
      content: string;
      score: number;
    }>(sql, params);
    const deviceId = scopeOptions.readDeviceId();
    return rows.map((r) => ({
      messageId: r.messageId,
      sessionId: r.sessionId,
      sessionUrl: buildSessionDeepLink(r.sessionId, { deviceId }),
      role: r.role,
      ts: r.ts,
      snippet: buildSnippetFromContent(r.content, queryTokens),
      score: r.score,
    }));
  } catch (e) {
    const msg = (e as Error).message;
    if (msg.includes('fts5') || msg.includes('syntax error')) return [];
    log.warn('session_search: query failed', { error: msg });
    throw e;
  }
}
