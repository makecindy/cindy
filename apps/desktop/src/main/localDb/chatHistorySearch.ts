import { inArray, sql } from 'drizzle-orm';

import type {
  SearchChatHistoryArgs,
  SearchChatHistoryResult,
  SearchChatHistoryHit,
  SearchChatHistoryContextMessage,
  SearchChatHistorySessionMeta,
  HistoryRole,
} from '@cindy/mcps';

import { historyCompanionJson, parseHistoryCompanion } from './historyCompanion';
import type { DbClient } from './client/DbClient.js';
import { getDbClient } from './client/current';
import { HistoryPageBudget } from './historyPageBudget';
import { messages as messagesTable, sessions as sessionsTable } from './schema';
import { messageToCamel, projectStoredMessageContent } from './mapper';
import {
  fuseRRF,
  buildMessagesFtsMatch,
  buildMessagesFtsPhrase,
  buildRawSubTokenOrMessagesFtsMatch,
  classifyVisibleFtsMatchTier,
  extractMessagesFtsTokens,
  extractSqlLowerLiteralUnderscoreTokens,
} from './chatHistorySearch.pure';
import {
  normalizeConversationContentPreview,
  visibleMessageTextForConversationSearch,
} from './conversationSearch.pure';
import { buildSnippetFromContent, SNIPPET_SOURCE_MAX_CHARS } from './cjkSeg';
import { resolveStoredWorkingDirCandidates } from './workingDirHistoryFilter';
import { remoteVisibleSessionSql } from './ipc/botRemoteVisibility.js';
import { createLogger } from '../logger';
import { getEmbeddingService } from '../embedding-host';
import {
  CHAT_EMBED_MODEL_ID,
  CHAT_VEC_TABLE,
  isChatEmbeddingEnabled,
} from '../embedders/chat-history-embedder';
import type { SessionSource } from '../../shared/sessionSource.js';

const log = createLogger('chat-history-search');

type MessageRow = typeof messagesTable.$inferSelect;
type QueryEmbeddingCache = Map<string, number[]>;

const ARM_POOL = 50;
const VEC_OVERFETCH = 5;
const FUSE_POOL_CAP = 100;
const MAX_INTERNAL_POOL = 500;
const MAX_VISIBLE_FTS_PAGES = 4;
const CONTEXT_BATCH_SIZE = 16;
const BUDGET_CONTEXT_BATCH_SIZE = 8;

interface ArmRow {
  messageId: string;
  sessionId: string;
  role: string;
  createdAt: number;
  snippet: string | null;
  distance: number | null;
}

interface FtsArmResult {
  rows: ArmRow[];
  truncated: boolean;
}

interface HitMeta {
  sessionId: string;
  role: string;
  createdAt: number;
  snippet: string | null;
  distance: number | null;
}

type SearchSessionStatus = 'active' | 'archived' | 'deleted';

interface SearchChatHistoryEngineArgs extends SearchChatHistoryArgs {
  historyToolPageBudget?: boolean;
  remoteVisibleOnly?: boolean;
  sessionSources?: readonly SessionSource[] | null;
  sessionStatuses?: readonly SearchSessionStatus[] | null;
  excludeCleared?: boolean;
  sessionActivityFromMs?: number | null;
  skipVector?: boolean;
  filterVisibleConversationHits?: boolean;
  ftsPoolLimit?: number;
  vectorPoolLimit?: number;
  fusePoolLimit?: number;
  queryEmbeddingCache?: QueryEmbeddingCache;
}

export async function searchChatHistoryHybrid(
  args: SearchChatHistoryEngineArgs,
): Promise<SearchChatHistoryResult> {
  const fetchPage = await prepareChatHistorySearch(args);
  return fetchPage({ limit: args.limit, offset: args.offset });
}

type SearchChatHistoryQueryArgs = Omit<SearchChatHistoryEngineArgs, 'limit' | 'offset'>;
type SearchChatHistoryPage = Pick<SearchChatHistoryEngineArgs, 'limit' | 'offset'>;

export async function prepareChatHistorySearch(
  args: SearchChatHistoryQueryArgs,
  readClient?: () => DbClient,
): Promise<(page: SearchChatHistoryPage) => Promise<SearchChatHistoryResult>> {
  if (args.sessionIds !== null && args.sessionIds.length === 0) {
    return async () => ({
      hits: [],
      sessions: {},
      vectorUsed: false,
      vectorSkipReason: '当前任务没有可访问的历史。',
      nextOffset: null,
      hasMore: false,
      poolSize: 0,
      poolCapped: false,
    });
  }
  const workdirCandidates =
    args.workdir != null ? await resolveStoredWorkingDirCandidates(args.workdir, readClient) : null;
  if (!args.remoteVisibleOnly && workdirCandidates !== null && workdirCandidates.length === 0) {
    return async () => ({
      hits: [],
      sessions: {},
      vectorUsed: false,
      vectorSkipReason: 'workdir 过滤在历史库中无匹配目录, 已短路跳过检索。',
      nextOffset: null,
      hasMore: false,
      poolSize: 0,
      poolCapped: false,
    });
  }
  const fts = await runFtsArm(args, workdirCandidates, readClient);
  const ftsRows = fts.rows;
  const vec = await runVectorArm(args, workdirCandidates, readClient);

  const metaById = new Map<string, HitMeta>();
  for (const r of vec.rows) {
    metaById.set(r.messageId, {
      sessionId: r.sessionId,
      role: r.role,
      createdAt: r.createdAt,
      snippet: null,
      distance: r.distance,
    });
  }
  for (const r of ftsRows) {
    const e = metaById.get(r.messageId);
    if (e) {
      e.snippet = r.snippet;
    } else {
      metaById.set(r.messageId, {
        sessionId: r.sessionId,
        role: r.role,
        createdAt: r.createdAt,
        snippet: r.snippet,
        distance: null,
      });
    }
  }

  const fused = fuseRRF(
    ftsRows.map((r) => r.messageId),
    vec.rows.map((r) => r.messageId),
  );

  const fusePoolLimit = clampInternalPoolLimit(args.fusePoolLimit, FUSE_POOL_CAP);
  const poolCapped =
    fused.length > fusePoolLimit || (args.filterVisibleConversationHits === true && fts.truncated);
  const pool = fused.length > fusePoolLimit ? fused.slice(0, fusePoolLimit) : fused;
  if (poolCapped) {
    log.info(
      JSON.stringify({
        event: 'chatHistorySearch.poolCapped',
        total: fused.length,
        cap: fusePoolLimit,
      }),
    );
  }
  return async ({ offset, limit }) => {
    const start = Math.max(0, Math.min(offset, pool.length));
    const pageEntries = pool.slice(start, start + limit);
    let nextOffset = start + limit < pool.length ? start + limit : null;
    const pageBudget = args.historyToolPageBudget === true ? new HistoryPageBudget() : null;

    const anchorContexts =
      args.contextRadius <= 0 && !pageBudget
        ? await fetchAnchorContexts(pageEntries.map((entry) => entry.messageId), readClient)
        : null;

    const pageAnchors = pageEntries.flatMap((entry, pageIndex) => {
      const meta = metaById.get(entry.messageId);
      return meta
        ? [
            {
              pageIndex,
              anchorId: entry.messageId,
              sessionId: meta.sessionId,
              createdAt: meta.createdAt,
            },
          ]
        : [];
    });
    const batchedContexts =
      args.contextRadius > 0 && !pageBudget
        ? await fetchContextWindowsBatched(pageAnchors, args.roles, args.contextRadius, readClient)
        : null;

    const hits: SearchChatHistoryHit[] = [];
    let pageIndex = 0;
    let budgetBatchSize = 1;
    pageLoop: while (pageIndex < pageEntries.length) {
      if (pageBudget?.full) {
        nextOffset = start + pageIndex;
        break;
      }
      const batchEnd = pageBudget
        ? Math.min(pageEntries.length, pageIndex + budgetBatchSize)
        : pageEntries.length;
      const budgetContexts = pageBudget
        ? await fetchContextWindowsBatched(
            pageAnchors.filter(
              (anchor) => anchor.pageIndex >= pageIndex && anchor.pageIndex < batchEnd,
            ),
            args.roles,
            args.contextRadius,
            readClient,
          )
        : null;

      for (; pageIndex < batchEnd; pageIndex += 1) {
        if (pageBudget?.full) {
          nextOffset = start + pageIndex;
          break pageLoop;
        }
        const fe = pageEntries[pageIndex];
        const meta = metaById.get(fe.messageId);
        if (!meta) continue;
        const context =
          anchorContexts?.get(fe.messageId) ??
          (anchorContexts ? [] : ((budgetContexts ?? batchedContexts)?.get(pageIndex) ?? []));
        const hit: SearchChatHistoryHit = {
          messageId: fe.messageId,
          sessionId: meta.sessionId,
          role: meta.role,
          createdAt: meta.createdAt,
          snippet: meta.snippet,
          score: fe.score,
          ftsRank: fe.ftsRank,
          vectorRank: fe.vectorRank,
          vectorDistance: meta.distance,
          context,
        };
        if (pageBudget && !pageBudget.tryAdd(hit)) {
          nextOffset = start + pageIndex;
          break pageLoop;
        }
        hits.push(hit);
      }
      budgetBatchSize = BUDGET_CONTEXT_BATCH_SIZE;
    }

    const sessions = await fetchSessionsMeta(hits.map((h) => h.sessionId), readClient);

    return {
      hits,
      sessions,
      vectorUsed: vec.skipReason === null,
      vectorSkipReason: vec.skipReason,
      nextOffset,
      hasMore: nextOffset !== null,
      poolSize: pool.length,
      poolCapped,
      ...(pageBudget && offset === 0 ? { candidateMessageIds: pool.map(row => row.messageId) } : {}),
    };
  };
}

async function fetchAnchorContexts(
  anchorIds: readonly string[],
  readClient: (() => DbClient) | undefined,
): Promise<Map<string, SearchChatHistoryContextMessage[]>> {
  const uniqueIds = [...new Set(anchorIds)];
  if (uniqueIds.length === 0) return new Map();

  const request = (readClient ?? getDbClient)()
    .drizzle.select()
    .from(messagesTable)
    .where(inArray(messagesTable.id, uniqueIds));
  const rows = await (readClient ? request.all() : request);

  return new Map(rows.map((row) => [row.id, [rowToContext(row, true)]]));
}

async function runFtsArm(
  args: SearchChatHistoryQueryArgs,
  workdirCandidates: string[] | null,
  readClient: (() => DbClient) | undefined,
): Promise<FtsArmResult> {
  const queryTokens = extractMessagesFtsTokens(args.query);
  const orMatch = buildMessagesFtsMatch(args.query, 'OR');
  if (!orMatch) return { rows: [], truncated: false };
  const phraseMatch = buildMessagesFtsPhrase(args.query);
  const andMatch = buildMessagesFtsMatch(args.query, 'AND');
  const subTokenOrMatch = buildRawSubTokenOrMessagesFtsMatch(args.query);
  const underscoreLiterals = extractSqlLowerLiteralUnderscoreTokens(args.query);
  const filterVisible = args.filterVisibleConversationHits === true;
  const includeSubTokenFallback =
    subTokenOrMatch !== null &&
    subTokenOrMatch !== orMatch &&
    (filterVisible || (queryTokens.length === 1 && underscoreLiterals.length > 0));
  const stages: Array<{ match: string; requiredLiterals: readonly string[]; stageTier: 1 | 2 | 3 }> = [];
  if (phraseMatch && phraseMatch !== orMatch) {
    stages.push({ match: phraseMatch, requiredLiterals: underscoreLiterals, stageTier: 3 });
  }
  if (andMatch && andMatch !== orMatch && andMatch !== phraseMatch) {
    stages.push({ match: andMatch, requiredLiterals: underscoreLiterals, stageTier: 2 });
  }
  stages.push({
    match: orMatch,
    requiredLiterals: queryTokens.length === 1 ? underscoreLiterals : [],
    stageTier: includeSubTokenFallback && queryTokens.length === 1 ? 3 : 1,
  });
  if (includeSubTokenFallback) {
    stages.push({
      match: subTokenOrMatch,
      requiredLiterals: queryTokens.length === 1 ? underscoreLiterals : [],
      stageTier: queryTokens.length === 1 && filterVisible && underscoreLiterals.length > 0 ? 2 : 1,
    });
  }
  if (filterVisible && queryTokens.length === 1 && underscoreLiterals.length > 0) {
    stages.push({
      match: subTokenOrMatch ?? orMatch,
      requiredLiterals: [],
      stageTier: 1,
    });
  }
  const { clause, params } = buildFilterClause(args, workdirCandidates);
  const limit = clampInternalPoolLimit(args.ftsPoolLimit, ARM_POOL);
  const maxPages = filterVisible ? MAX_VISIBLE_FTS_PAGES : 1;
  try {
    const client = (readClient ?? getDbClient)();
    type CandidateEntry = {
      row: ArmRow;
      tier: 1 | 2 | 3;
      sourceRank: number;
      sourceStage: number;
    };
    const candidates = new Map<string, CandidateEntry>();
    const hiddenIds = new Set<string>();
    let truncated = false;

    for (let stageIndex = 0; stageIndex < stages.length; stageIndex += 1) {
      const stage = stages[stageIndex]!;
      const literalClause = stage.requiredLiterals.map(() => 'AND instr(lower(m.content), ?) > 0').join('\n       ');
      const extraSelect = filterVisible
        ? ',\n           m.client_id   AS clientId,\n           m.agent_meta  AS agentMeta,\n           length(m.content) AS contentLength'
        : '';
      let stageAccepted = 0;
      let stageTruncated = false;

      for (let page = 0; page < maxPages; page += 1) {
        const offset = page * limit;
        const offsetClause = offset > 0 ? ' OFFSET ?' : '';
        const sql = `
    SELECT m.id          AS messageId,
           m.session_id  AS sessionId,
           m.role        AS role,
           m.created_at  AS createdAt,
           substr(m.content, 1, ?) AS content${extraSelect}
      FROM messages_fts
      JOIN messages m ON m.id = messages_fts.message_id
      JOIN sessions s ON s.id = m.session_id
     WHERE messages_fts MATCH ?
       AND messages_fts.rank MATCH 'bm25()'
       AND ${clause}
       ${literalClause}
     ORDER BY messages_fts.rank
     LIMIT ?${offsetClause}`;
        const queryParams = offset > 0
          ? [SNIPPET_SOURCE_MAX_CHARS, stage.match, ...params, ...stage.requiredLiterals, limit, offset]
          : [SNIPPET_SOURCE_MAX_CHARS, stage.match, ...params, ...stage.requiredLiterals, limit];
        const rows = await client.query<{
          messageId: string;
          sessionId: string;
          role: string;
          createdAt: number;
          content: string;
          clientId?: string | null;
          agentMeta?: string | null;
          contentLength?: number;
        }>(sql, queryParams);

        let fullContentById: Map<string, string> | null = null;
        if (filterVisible) {
          const longIds = rows
            .filter(
              (r) =>
                !hiddenIds.has(r.messageId) &&
                !candidates.has(r.messageId) &&
                (r.contentLength ?? 0) > SNIPPET_SOURCE_MAX_CHARS,
            )
            .map((r) => r.messageId);
          if (longIds.length > 0) {
            const fullRows = await client.query<{ id: string; content: string }>(
              'SELECT id, content FROM messages WHERE id IN (SELECT value FROM json_each(?))',
              [JSON.stringify(longIds)],
            );
            fullContentById = new Map(fullRows.map((row) => [row.id, row.content]));
          }
        }

        for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
          const r = rows[rowIndex]!;
          if (hiddenIds.has(r.messageId)) continue;
          const existing = candidates.get(r.messageId);
          if (existing) {
            stageAccepted += 1;
            continue;
          }
          let tier: 1 | 2 | 3 = stage.stageTier;
          if (filterVisible) {
            const projectedContent = projectStoredMessageContent(
              r.role,
              fullContentById?.get(r.messageId) ?? r.content,
              r.clientId,
              r.agentMeta,
            );
            const visibleText = visibleMessageTextForConversationSearch(r.role, projectedContent, r.agentMeta);
            const preview = normalizeConversationContentPreview(r.role, projectedContent, args.query, 180, r.agentMeta);
            const visibleTier = classifyVisibleFtsMatchTier(
              visibleText,
              args.query,
              preview.keywordMatchedVisibleText,
            );
            if (visibleTier === 0) {
              hiddenIds.add(r.messageId);
              continue;
            }
            tier = visibleTier;
          }
          stageAccepted += 1;
          candidates.set(r.messageId, {
            row: {
              messageId: r.messageId,
              sessionId: r.sessionId,
              role: r.role,
              createdAt: r.createdAt,
              snippet: buildSnippetFromContent(r.content, queryTokens),
              distance: null,
            },
            tier,
            sourceRank: offset + rowIndex,
            sourceStage: stageIndex,
          });
        }

        if (rows.length < limit) {
          stageTruncated = false;
          break;
        }
        stageTruncated = true;
        if (stageAccepted >= limit) break;
      }

      if (stageTruncated) truncated = true;
    }

    const ranked = [...candidates.values()].sort(
      (a, b) =>
        b.tier - a.tier ||
        a.sourceRank - b.sourceRank ||
        a.sourceStage - b.sourceStage,
    );
    if (ranked.length > limit) truncated = true;
    return {
      rows: ranked.slice(0, limit).map((entry) => entry.row),
      truncated,
    };
  } catch (e) {
    log.warn(JSON.stringify({ event: 'chatHistorySearch.fts.error', error: String(e) }));
    return { rows: [], truncated: false };
  }
}

async function runVectorArm(
  args: SearchChatHistoryQueryArgs,
  workdirCandidates: string[] | null,
  readClient: (() => DbClient) | undefined,
): Promise<{ rows: ArmRow[]; skipReason: string | null }> {
  if (args.skipVector === true) {
    return { rows: [], skipReason: '本次请求已禁用语义检索, 仅用 FTS。' };
  }
  if (!isChatEmbeddingEnabled()) {
    return { rows: [], skipReason: '聊天记录语义索引未启用, 本次仅用 FTS 全文检索。' };
  }
  if (!isDbClientVecAvailable(readClient)) {
    return { rows: [], skipReason: 'sqlite-vec 扩展未加载, 本次仅用 FTS 全文检索。' };
  }
  const { clause, params } = buildFilterClause(args, workdirCandidates);
  const eligibleRowids =
    args.remoteVisibleOnly || args.teammateId || args.source
      ? `rowid IN (
        SELECT j.rowid FROM embedding_jobs j
        JOIN messages m ON m.id = j.source_id
        JOIN sessions s ON s.id = m.session_id
        WHERE ${clause}
      )`
      : '';
  try {
    const probe = await (readClient ?? getDbClient)().queryOne<{ rowid: number }>(
      `SELECT rowid FROM "${CHAT_VEC_TABLE}" ${eligibleRowids ? `WHERE ${eligibleRowids}` : ''} LIMIT 1`,
      eligibleRowids ? params : [],
    );
    if (!probe) {
      return {
        rows: [],
        skipReason: '尚无已嵌入的聊天向量(未开启"聊天记录语义索引"或嵌入未完成), 本次仅用 FTS。',
      };
    }
  } catch (e) {
    return { rows: [], skipReason: `向量表不可用(${errMsg(e)}), 本次仅用 FTS。` };
  }
  const cacheKey = queryEmbeddingCacheKey(args.query);
  let queryVec = args.queryEmbeddingCache?.get(cacheKey);
  if (!queryVec) {
    let service: ReturnType<typeof getEmbeddingService>;
    try {
      service = getEmbeddingService();
    } catch {
      return { rows: [], skipReason: 'embedding host 未启动, 本次仅用 FTS。' };
    }
    try {
      const resp = await service.embedSync([args.query], { modelId: CHAT_EMBED_MODEL_ID });
      if (!resp.embeddings || resp.embeddings.length === 0 || resp.embeddings[0].length === 0) {
        return { rows: [], skipReason: 'query 嵌入返回空, 本次仅用 FTS。' };
      }
      queryVec = resp.embeddings[0];
      args.queryEmbeddingCache?.set(cacheKey, queryVec);
    } catch (e) {
      log.warn(JSON.stringify({ event: 'chatHistorySearch.embed.error', error: errMsg(e) }));
      return { rows: [], skipReason: `query 嵌入失败(${errMsg(e)}), 本次仅用 FTS。` };
    }
  }

  const f32 = Buffer.from(Float32Array.from(queryVec).buffer);
  const vectorPoolLimit = clampInternalPoolLimit(args.vectorPoolLimit, ARM_POOL);
  const sql = `
    WITH knn AS (
      SELECT rowid, distance
        FROM "${CHAT_VEC_TABLE}"
       WHERE embedding MATCH ?
         ${eligibleRowids ? `AND ${eligibleRowids}` : ''}
       ORDER BY distance
       LIMIT ?
    )
    SELECT m.id          AS messageId,
           m.session_id  AS sessionId,
           m.role        AS role,
           m.created_at  AS createdAt,
           knn.distance  AS distance
      FROM knn
      JOIN embedding_jobs j ON j.rowid     = knn.rowid
      JOIN messages       m ON m.id        = j.source_id
      JOIN sessions       s ON s.id        = m.session_id
     WHERE ${clause}
     ORDER BY knn.distance
     LIMIT ?`;
  try {
    const rows = await (readClient ?? getDbClient)().query<{
      messageId: string;
      sessionId: string;
      role: string;
      createdAt: number;
      distance: number;
    }>(sql, [
      f32,
      ...(eligibleRowids ? params : []),
      vectorPoolLimit * VEC_OVERFETCH,
      ...params,
      vectorPoolLimit,
    ]);
    return {
      rows: rows.map((r) => ({
        messageId: r.messageId,
        sessionId: r.sessionId,
        role: r.role,
        createdAt: r.createdAt,
        snippet: null,
        distance: r.distance,
      })),
      skipReason: null,
    };
  } catch (e) {
    log.warn(JSON.stringify({ event: 'chatHistorySearch.knn.error', error: errMsg(e) }));
    return { rows: [], skipReason: `向量检索失败(${errMsg(e)}), 本次仅用 FTS。` };
  }
}

function buildFilterClause(
  args: SearchChatHistoryQueryArgs,
  workdirCandidates: string[] | null,
): { clause: string; params: unknown[] } {
  const conds: string[] = ['m.rewind_at IS NULL'];
  if (args.remoteVisibleOnly) conds.push(remoteVisibleSessionSql('s'));
  const params: unknown[] = [];
  if (args.teammateId) {
    conds.push(
      'EXISTS (SELECT 1 FROM bot_session_links hcf WHERE hcf.session_id = s.id AND hcf.bot_id = ?)',
    );
    params.push(args.teammateId);
  }
  if (args.source) {
    conds.push('s.source = ?');
    params.push(args.source);
  }
  if (args.sessionIds && args.sessionIds.length > 0) {
    conds.push(`m.session_id IN (${args.sessionIds.map(() => '?').join(',')})`);
    params.push(...args.sessionIds);
  }
  if (args.workdir) {
    if (!workdirCandidates || workdirCandidates.length === 0) {
      conds.push('1 = 0');
    } else {
      conds.push(`s.working_dir IN (${workdirCandidates.map(() => '?').join(',')})`);
      params.push(...workdirCandidates);
    }
  }
  if (args.fromMs !== null) {
    conds.push('m.created_at >= ?');
    params.push(args.fromMs);
  }
  if (args.toMs !== null) {
    conds.push('m.created_at < ?');
    params.push(args.toMs);
  }
  if (args.agentKind) {
    conds.push('s.agent_kind = ?');
    params.push(args.agentKind);
  }
  if (args.sessionSources && args.sessionSources.length > 0) {
    conds.push(`s.source IN (${args.sessionSources.map(() => '?').join(',')})`);
    params.push(...args.sessionSources);
  }
  if (args.sessionStatuses && args.sessionStatuses.length > 0) {
    conds.push(`s.status IN (${args.sessionStatuses.map(() => '?').join(',')})`);
    params.push(...args.sessionStatuses);
  }
  if (args.sessionActivityFromMs !== undefined && args.sessionActivityFromMs !== null) {
    conds.push('(s.updated_at >= ? OR (s.user_send_at IS NOT NULL AND s.user_send_at >= ?))');
    params.push(args.sessionActivityFromMs, args.sessionActivityFromMs);
  }
  if (args.excludeCleared === true) {
    conds.push('(s.cleared_at IS NULL OR m.created_at > s.cleared_at)');
  }
  if (args.roles && args.roles.length > 0) {
    conds.push(`m.role IN (${args.roles.map(() => '?').join(',')})`);
    params.push(...args.roles);
  }
  return { clause: conds.join(' AND '), params };
}

interface ContextAnchor {
  pageIndex: number;
  anchorId: string;
  sessionId: string;
  createdAt: number;
}

type ContextBatchRow = MessageRow & {
  _anchorOrder: number;
  _side: 0 | 1 | 2;
};

function contextBranchSql(side: 'before' | 'anchor' | 'after', roleCount: number): string {
  const sideOrder = side === 'before' ? 0 : side === 'anchor' ? 1 : 2;
  const projection = `? AS _anchorOrder, ${sideOrder} AS _side,
    m.id AS id, m.client_id AS clientId, m.session_id AS sessionId, m.role AS role,
    m.content AS content, m.tool_use_id AS toolUseId, m.agent_meta AS agentMeta,
    m.agent_kind AS agentKind, m.created_at AS createdAt, m.rewind_at AS rewindAt`;
  if (side === 'anchor') {
    return `SELECT ${projection} FROM messages m WHERE m.id = ? LIMIT 1`;
  }
  const comparison =
    side === 'before'
      ? 'm.created_at <= ? AND (m.created_at < ? OR m.id < ?)'
      : 'm.created_at >= ? AND (m.created_at > ? OR m.id > ?)';
  const order = side === 'before' ? 'DESC' : 'ASC';
  const roleClause =
    roleCount > 0
      ? ` AND m.role IN (${Array.from({ length: roleCount }, () => '?').join(',')})`
      : '';
  return `SELECT ${projection} FROM messages m INDEXED BY idx_messages_session_created
    WHERE m.session_id = ? AND m.rewind_at IS NULL${roleClause} AND ${comparison}
    ORDER BY m.created_at ${order}, m.id ${order} LIMIT ?`;
}

async function fetchContextWindowsBatched(
  anchors: readonly ContextAnchor[],
  roles: HistoryRole[] | null,
  radius: number,
  readClient: (() => DbClient) | undefined,
): Promise<Map<number, SearchChatHistoryContextMessage[]>> {
  const contexts = new Map<number, SearchChatHistoryContextMessage[]>();
  if (anchors.length === 0) return contexts;
  const uniqueRoles = roles ? [...new Set(roles)] : [];

  for (let start = 0; start < anchors.length; start += CONTEXT_BATCH_SIZE) {
    const batch = anchors.slice(start, start + CONTEXT_BATCH_SIZE);
    const parts: string[] = [];
    const params: unknown[] = [];
    for (const anchor of batch) {
      if (radius > 0) {
        parts.push(`SELECT * FROM (${contextBranchSql('before', uniqueRoles.length)})`);
        params.push(
          anchor.pageIndex,
          anchor.sessionId,
          ...uniqueRoles,
          anchor.createdAt,
          anchor.createdAt,
          anchor.anchorId,
          radius,
        );
      }
      parts.push(`SELECT * FROM (${contextBranchSql('anchor', uniqueRoles.length)})`);
      params.push(anchor.pageIndex, anchor.anchorId);
      if (radius > 0) {
        parts.push(`SELECT * FROM (${contextBranchSql('after', uniqueRoles.length)})`);
        params.push(
          anchor.pageIndex,
          anchor.sessionId,
          ...uniqueRoles,
          anchor.createdAt,
          anchor.createdAt,
          anchor.anchorId,
          radius,
        );
      }
    }

    const rows = await (readClient ?? getDbClient)().query<ContextBatchRow>(
      `SELECT * FROM (${parts.join(' UNION ALL ')})
       ORDER BY _anchorOrder ASC, _side ASC, createdAt ASC, id ASC`,
      params,
    );
    const grouped = new Map<number, ContextBatchRow[]>();
    for (const row of rows) {
      const bucket = grouped.get(row._anchorOrder) ?? [];
      bucket.push(row);
      grouped.set(row._anchorOrder, bucket);
    }
    for (const anchor of batch) {
      const windowRows = grouped.get(anchor.pageIndex) ?? [];
      if (!windowRows.some((row) => row._side === 1)) {
        contexts.set(anchor.pageIndex, []);
        continue;
      }
      contexts.set(
        anchor.pageIndex,
        windowRows.map((row) => rowToContext(row, row._side === 1)),
      );
    }
  }
  return contexts;
}

function rowToContext(row: MessageRow, isHit: boolean): SearchChatHistoryContextMessage {
  const camel = messageToCamel(row);
  return {
    id: camel.id,
    sessionId: camel.sessionId,
    role: camel.role,
    content: camel.content,
    toolUseId: camel.toolUseId,
    agentMeta: camel.agentMeta,
    createdAt: row.createdAt,
    rewindAt: row.rewindAt,
    isHit,
  };
}

async function fetchSessionsMeta(
  sessionIds: string[],
  readClient: (() => DbClient) | undefined,
): Promise<Record<string, SearchChatHistorySessionMeta>> {
  const uniq = [...new Set(sessionIds)];
  if (uniq.length === 0) return {};
  const db = (readClient ?? getDbClient)().drizzle;
  const request = db
    .select({
      id: sessionsTable.id,
      workingDir: sessionsTable.workingDir,
      agentKind: sessionsTable.agentKind,
      title: sessionsTable.title,
      source: sessionsTable.source,
      companionJson: historyCompanionJson(sql`${sessionsTable.id}`),
    })
    .from(sessionsTable)
    .where(inArray(sessionsTable.id, uniq));
  const rows = await (readClient ? request.all() : request);
  const out: Record<string, SearchChatHistorySessionMeta> = {};
  for (const r of rows) {
    out[r.id] = {
      workingDir: r.workingDir,
      agentKind: r.agentKind,
      title: r.title,
      source: r.source,
      companion: parseHistoryCompanion(r.companionJson),
    };
  }
  return out;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isDbClientVecAvailable(readClient: (() => DbClient) | undefined): boolean {
  try {
    return (readClient ?? getDbClient)().vecAvailable;
  } catch {
    return false;
  }
}

function clampInternalPoolLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(Math.floor(value), MAX_INTERNAL_POOL));
}

function queryEmbeddingCacheKey(query: string): string {
  return `${CHAT_EMBED_MODEL_ID}\0${query}`;
}
