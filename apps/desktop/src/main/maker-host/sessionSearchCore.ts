import { randomUUID } from 'node:crypto';

import type { SessionSearchOptions, SessionSearchHit } from '@cindy/mcps';
import { stripGoalVerdictBlock } from '@cindy/maker-shared/goal-verdict';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';

import { buildSessionDeepLink } from '../sessionDeepLink.js';
import { getDbClient } from '../localDb/client/current.js';
import { buildMessagesFtsMatch, extractMessagesFtsTokens } from '../localDb/chatHistorySearch.pure.js';
import { visibleMessageText } from '../localDb/conversationSearch.pure.js';
import {
  buildRecallExcerpt,
  buildSnippetFromContent,
  cjkSeg,
  cjkSegAligned,
  SNIPPET_SOURCE_MAX_CHARS,
} from '../localDb/cjkSeg.js';
import { createLogger } from '../logger.js';
import { resolveBotHistoryScope } from '../localDb/botHistoryScope.js';

const log = createLogger('session-search');
const TABLE = 'messages_fts';
const DEFAULT_LIMIT = 10;
const RECALL_CANDIDATE_LIMIT = 200;
const RECALL_VISIBLE_FTS_PREFIX = 'recall_visible_fts_';
const HIGHLIGHT_START = '\u0001';
const HIGHLIGHT_END = '\u0002';

function recallVisibleText(role: string, content: string): string {
  let parsed: unknown = content;
  if (content.startsWith('"')) {
    try {
      parsed = JSON.parse(content);
    } catch {
      parsed = content;
    }
  }
  const visible = visibleMessageText(role, parsed);
  return role === 'assistant' ? stripGoalVerdictBlock(visible) : visible;
}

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

async function matchRecallVisibleText(
  candidates: readonly string[],
  escapedQuery: string,
): Promise<Map<number, number>> {
  if (candidates.length === 0 || !escapedQuery) return new Map();
  const db = getDbClient();
  const table = `${RECALL_VISIBLE_FTS_PREFIX}${randomUUID().replaceAll('-', '')}`;
  await db.exec(`CREATE VIRTUAL TABLE temp.${table} USING fts5(content, tokenize='porter unicode61')`);
  try {
    const placeholders = candidates.map(() => '(?, ?)').join(', ');
    const insertParams = candidates.flatMap((content, i) => [i + 1, cjkSeg(content)]);
    await db.exec(`INSERT INTO temp.${table}(rowid, content) VALUES ${placeholders}`, insertParams);
    const hits = await db.query<{ rowid: number; highlighted: string }>(
      `SELECT rowid, highlight(${table}, 0, ?, ?) AS highlighted
         FROM temp.${table}
        WHERE ${table} MATCH ?`,
      [HIGHLIGHT_START, HIGHLIGHT_END, escapedQuery],
    );
    const anchors = new Map<number, number>();
    for (const hit of hits) {
      const before = hit.highlighted.split(HIGHLIGHT_START, 1)[0] ?? '';
      const aligned = cjkSegAligned(candidates[hit.rowid - 1]!);
      anchors.set(hit.rowid, aligned?.segToOrig[[...before].length] ?? -1);
    }
    return anchors;
  } finally {
    await db.exec(`DROP TABLE IF EXISTS temp.${table}`);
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
           ${recall ? 'm.content' : 'substr(m.content, 1, ?)'} AS content,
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
          COALESCE(json_extract(m.agent_meta, '$.parentUuid'), '') GLOB 'toolu[-_]*'
          OR COALESCE(json_extract(m.agent_meta, '$.parentUuid'), '') GLOB 'call[-_]*'
          OR COALESCE(json_extract(m.agent_meta, '$.parentUuid'), '') GLOB 'chatcmpl-tool-*'
          OR COALESCE(json_extract(m.agent_meta, '$.parentToolUseId'), '') GLOB 'toolu[-_]*'
          OR COALESCE(json_extract(m.agent_meta, '$.parentToolUseId'), '') GLOB 'call[-_]*'
          OR COALESCE(json_extract(m.agent_meta, '$.parentToolUseId'), '') GLOB 'chatcmpl-tool-*'
        )
      )
      AND NOT (
        m.role = 'user'
        AND COALESCE(json_valid(m.agent_meta), 0) = 1
        AND COALESCE(json_extract(m.agent_meta, '$.autoResume'), 0) = 1
      )
      AND NOT (
        COALESCE(json_valid(m.agent_meta), 0) = 1
        AND COALESCE(json_extract(m.agent_meta, '$.botPrivateReply'), 0) = 1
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
    const candidates = recall
      ? rows.flatMap((r) => {
        if (!r.content || isInternalRecallRow(r.agentMeta ?? null)) return [];
        const visible = recallVisibleText(r.role, r.content);
        return visible ? [{ ...r, visible }] : [];
      })
      : [];
    const anchors = recall
      ? await matchRecallVisibleText(candidates.map(c => c.visible), escapedQuery)
      : new Map<number, number>();
    const visibleRows = recall
      ? candidates.flatMap((c, i) => anchors.has(i + 1) ? [{ ...c, anchor: anchors.get(i + 1)! }] : []).slice(0, limit)
      : rows;
    return visibleRows.map((r) => ({
      messageId: r.messageId,
      sessionId: r.sessionId,
      sessionUrl: buildSessionDeepLink(r.sessionId, { deviceId }),
      role: r.role,
      ts: r.ts,
      ...(recall
        ? { snippet: '', excerpt: buildRecallExcerpt(r.visible, r.anchor ?? -1) }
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
