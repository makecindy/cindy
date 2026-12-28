import type { SessionSearchOptions, SessionSearchHit } from '@cindy/mcps';

import { buildSessionDeepLink } from '../sessionDeepLink.js';
import { getDbClient } from '../localDb/client/current.js';
import {
  buildMessagesFtsMatch,
  extractMessagesFtsTokens,
  visibleTextMatchesMessagesFtsQuery,
} from '../localDb/chatHistorySearch.pure.js';
import { buildRecallExcerpt, buildSnippetFromContent, SNIPPET_SOURCE_MAX_CHARS } from '../localDb/cjkSeg.js';
import { createLogger } from '../logger.js';
import { resolveBotHistoryScope } from '../localDb/botHistoryScope.js';

const log = createLogger('session-search');
const TABLE = 'messages_fts';
const DEFAULT_LIMIT = 10;
const RECALL_CANDIDATE_LIMIT = 200;

const RECALL_TEXT_SQL = `CASE
  WHEN NOT json_valid(m.content) THEN m.content
  WHEN json_type(m.content) = 'text' THEN json_extract(m.content, '$')
  WHEN json_type(m.content) = 'object' AND json_type(m.content, '$.text') = 'text'
    THEN json_extract(m.content, '$.text')
  WHEN json_type(m.content) = 'array' THEN (
    SELECT group_concat(block.value ->> '$.text', char(10, 10))
      FROM json_each(m.content) AS block
     WHERE CASE WHEN block.type = 'object' THEN
       block.value ->> '$.type' = 'text' AND json_type(block.value, '$.text') = 'text'
     END
  )
END`;
export async function searchSessionsWithBotScopeCore(
  query: string,
  opts: SessionSearchOptions,
  scopeOptions: { botAccountWide: boolean; readDeviceId: () => string },
): Promise<SessionSearchHit[]> {
  if (!query || query.trim().length === 0) return [];
  const recall = opts.currentSessionOnly === true;
  const targetSessionId = recall ? opts.callerSessionId : opts.sessionId;
  if (recall && (!targetSessionId || targetSessionId.includes('::'))) return [];
  const limit = Math.max(1, Math.min(opts.limit ?? (recall ? 3 : DEFAULT_LIMIT), recall ? 5 : 50));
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
           ${recall ? RECALL_TEXT_SQL : 'substr(m.content, 1, ?)'} AS content,
           bm25(${TABLE}) AS score
    FROM ${TABLE}
    JOIN messages m ON m.id = ${TABLE}.message_id
    WHERE ${TABLE} MATCH ?
      AND m.rewind_at IS NULL
  `;
  const params: unknown[] = recall ? [escapedQuery] : [SNIPPET_SOURCE_MAX_CHARS, escapedQuery];
  if (targetSessionId) {
    sql += ` AND m.session_id = ?`;
    params.push(targetSessionId);
  }
  if (recall) {
    sql += ` AND m.role IN ('user', 'assistant')
      AND EXISTS (
        SELECT 1 FROM sessions s WHERE s.id = m.session_id
          AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
      )`;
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
  params.push(recall ? RECALL_CANDIDATE_LIMIT : limit);

  try {
    const rows = await getDbClient().query<{
      messageId: string;
      sessionId: string;
      role: string;
      ts: number;
      content: string | null;
      score: number;
    }>(sql, params);
    const deviceId = scopeOptions.readDeviceId();
    const visibleRows = recall
      ? rows.filter(r => r.content !== null && visibleTextMatchesMessagesFtsQuery(r.content, query, 'AND')).slice(0, limit)
      : rows;
    return visibleRows.map((r) => ({
      messageId: r.messageId,
      sessionId: r.sessionId,
      sessionUrl: buildSessionDeepLink(r.sessionId, { deviceId }),
      role: r.role,
      ts: r.ts,
      ...(recall
        ? { snippet: '', excerpt: buildRecallExcerpt(r.content, queryTokens) }
        : { snippet: buildSnippetFromContent(r.content, queryTokens) }),
      score: r.score,
    }));
  } catch (e) {
    const msg = (e as Error).message;
    if (msg.includes('fts5') || msg.includes('syntax error')) return [];
    log.warn('session_search: query failed', { error: msg });
    throw e;
  }
}
