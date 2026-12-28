import type { SessionSearchOptions, SessionSearchHit } from '@cindy/mcps';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';

import { buildSessionDeepLink } from '../sessionDeepLink.js';
import { getDbClient } from '../localDb/client/current.js';
import {
  buildMessagesFtsMatch,
  extractMessagesFtsTokens,
  findVisibleMessagesFtsMatchAnchor,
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
  WHEN json_type(m.content) NOT IN ('array', 'object') THEN CAST(json_extract(m.content, '$') AS TEXT)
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
function isInternalRecallRow(agentMeta: string | null): boolean {
  if (!agentMeta) return false;
  try {
    const parsed = JSON.parse(agentMeta) as {
      parentToolUseId?: unknown;
      parent_tool_use_id?: unknown;
      parentUuid?: unknown;
    };
    const parent = parsed.parentToolUseId ?? parsed.parent_tool_use_id ?? parsed.parentUuid;
    return typeof parent === 'string' && isSubagentParentToolUseId(parent);
  } catch {
    return false;
  }
}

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
           ${recall ? 'm.agent_meta AS agentMeta,' : ''}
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
      AND NOT (
        COALESCE(json_valid(m.agent_meta), 0) = 1 AND (
          json_extract(m.agent_meta, '$.parentUuid') GLOB 'toolu[-_]*'
          OR json_extract(m.agent_meta, '$.parentUuid') GLOB 'call[-_]*'
          OR json_extract(m.agent_meta, '$.parentUuid') GLOB 'chatcmpl-tool-*'
          OR json_extract(m.agent_meta, '$.parentToolUseId') GLOB 'toolu[-_]*'
          OR json_extract(m.agent_meta, '$.parentToolUseId') GLOB 'call[-_]*'
          OR json_extract(m.agent_meta, '$.parentToolUseId') GLOB 'chatcmpl-tool-*'
        )
      )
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
      agentMeta?: string | null;
      score: number;
    }>(sql, params);
    const deviceId = scopeOptions.readDeviceId();
    const visibleRows = recall
      ? rows.filter(r => r.content !== null
        && !isInternalRecallRow(r.agentMeta ?? null)
        && visibleTextMatchesMessagesFtsQuery(r.content, query, 'AND')).slice(0, limit)
      : rows;
    return visibleRows.map((r) => ({
      messageId: r.messageId,
      sessionId: r.sessionId,
      sessionUrl: buildSessionDeepLink(r.sessionId, { deviceId }),
      role: r.role,
      ts: r.ts,
      ...(recall
        ? {
          snippet: '',
          excerpt: buildRecallExcerpt(
            r.content,
            findVisibleMessagesFtsMatchAnchor(r.content, query),
            queryTokens,
          ),
        }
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
