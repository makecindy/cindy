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
  CLOUD_HISTORY_FTS_ROWIDS_SQL,
  buildCloudHistorySegmentedCjkFtsMatch,
  buildJsonWhitespaceFtsMatch,
  buildMessagesFtsMatch,
  buildMessagesFtsMatchForTokens,
  buildMessagesFtsPhrase,
  buildRawSubTokenOrMessagesFtsMatch,
  buildRawSubTokenOrMessagesFtsMatchForTokens,
  classifyVisibleFtsMatchTier,
  partitionMessagesFtsCompoundTokens,
  queryHasNonHanToken,
  visibleTextMatchesMessagesFtsQuery,
} from './chatHistorySearch.pure';
import {
  normalizeConversationContentPreview,
  visibleMessageTextForConversationSearch,
} from './conversationSearch.pure';
import { buildSnippetFromContent, SNIPPET_SOURCE_MAX_CHARS } from './cjkSeg';
import {
  CLOUD_HISTORY_MULTI_BLOCK_GLOB,
  CLOUD_HISTORY_PREFIX_END,
  CLOUD_HISTORY_PREFIX_START,
  listCloudHistoryRowids,
  listNewestCloudReplyIds,
  readCloudReplies,
} from './cloudHistoryRows';
import { createRankedFtsReader } from './rankedFtsHits';
import { resolveStoredWorkingDirCandidates } from './workingDirHistoryFilter';
import { remoteVisibleSessionSql } from './ipc/botRemoteVisibility.js';
import { describeErrorChain } from '../utils/errorChain.js';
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
const QUERY_EMBED_TIMEOUT_MS = 3_000;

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
  failed: boolean;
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
    fused.length > fusePoolLimit ||
    fts.failed ||
    (args.filterVisibleConversationHits === true && fts.truncated);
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

function isDbNotReadyError(error: unknown): boolean {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'HOST_NOT_READY'
  ) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /(?:localDb|DbClient) not ready/i.test(message);
}

interface FtsStage {
  match: string;
  allRequiredLiterals: readonly string[];
  anyRequiredLiterals: readonly string[];
  stageTier: 1 | 2 | 3;
  cloudHistoryOnly?: boolean;
  requireVisibleToken?: boolean;
}

interface FtsQueryRow {
  messageId: string;
  sessionId: string;
  role: string;
  createdAt: number;
  content: string;
  clientId?: string | null;
  agentMeta?: string | null;
  contentLength?: number;
}

async function runFtsArm(
  args: SearchChatHistoryQueryArgs,
  workdirCandidates: string[] | null,
  readClient: (() => DbClient) | undefined,
): Promise<FtsArmResult> {
  const {
    queryTokens,
    compoundLiteralRawTokens,
    compoundLiterals,
    otherTokens,
    allCompoundTokens,
  } = partitionMessagesFtsCompoundTokens(args.query);
  const orMatch = buildMessagesFtsMatch(args.query, 'OR');
  if (!orMatch) return { rows: [], truncated: false, failed: false };
  const phraseMatch = buildMessagesFtsPhrase(args.query);
  const andMatch = buildMessagesFtsMatch(args.query, 'AND');
  const filterVisible = args.filterVisibleConversationHits === true;
  const allowsAssistant = !args.roles || args.roles.length === 0 || args.roles.includes('assistant');

  const stages: FtsStage[] = [];
  if (phraseMatch && phraseMatch !== orMatch) {
    stages.push({
      match: phraseMatch,
      allRequiredLiterals: compoundLiterals,
      anyRequiredLiterals: [],
      stageTier: 3,
    });
  }
  if (andMatch && andMatch !== orMatch && andMatch !== phraseMatch) {
    stages.push({
      match: andMatch,
      allRequiredLiterals: compoundLiterals,
      anyRequiredLiterals: [],
      stageTier: 2,
    });
  }

  let hasCompoundSubToken = false;
  if (compoundLiterals.length === 0) {
    const subTokenOrMatch = buildRawSubTokenOrMessagesFtsMatch(args.query);
    const includeSubTokenFallback =
      subTokenOrMatch !== null && subTokenOrMatch !== orMatch && filterVisible;
    stages.push({
      match: orMatch,
      allRequiredLiterals: [],
      anyRequiredLiterals: [],
      stageTier: includeSubTokenFallback && queryTokens.length === 1 ? 3 : 1,
    });
    if (includeSubTokenFallback) {
      stages.push({
        match: subTokenOrMatch,
        allRequiredLiterals: [],
        anyRequiredLiterals: [],
        stageTier: 1,
      });
    }
  } else {
    const compoundOrMatch = buildMessagesFtsMatchForTokens(compoundLiteralRawTokens, 'OR');
    const compoundSubTokenOrMatch =
      buildRawSubTokenOrMessagesFtsMatchForTokens(compoundLiteralRawTokens);
    hasCompoundSubToken =
      compoundSubTokenOrMatch !== null && compoundSubTokenOrMatch !== compoundOrMatch;
    const isSingleCompoundQuery = queryTokens.length === 1;
    if (compoundOrMatch) {
      stages.push({
        match: compoundOrMatch,
        allRequiredLiterals: [],
        anyRequiredLiterals: compoundLiterals,
        stageTier: isSingleCompoundQuery && hasCompoundSubToken ? 3 : 1,
      });
    }
    if (hasCompoundSubToken) {
      stages.push({
        match: compoundSubTokenOrMatch!,
        allRequiredLiterals: [],
        anyRequiredLiterals: compoundLiterals,
        stageTier: isSingleCompoundQuery ? 2 : 1,
      });
    }
    if (otherTokens.length > 0) {
      const otherOrMatch = buildMessagesFtsMatchForTokens(otherTokens, 'OR');
      const otherSubTokenOrMatch = buildRawSubTokenOrMessagesFtsMatchForTokens(otherTokens);
      if (otherOrMatch) {
        stages.push({
          match: otherOrMatch,
          allRequiredLiterals: [],
          anyRequiredLiterals: [],
          stageTier: 1,
        });
      }
      if (
        filterVisible &&
        otherSubTokenOrMatch !== null &&
        otherSubTokenOrMatch !== otherOrMatch
      ) {
        stages.push({
          match: otherSubTokenOrMatch,
          allRequiredLiterals: [],
          anyRequiredLiterals: [],
          stageTier: 1,
        });
      }
    }
  }

  const whitespaceMatch = filterVisible ? buildJsonWhitespaceFtsMatch(args.query) : null;
  if (whitespaceMatch) {
    stages.push({
      match: whitespaceMatch,
      allRequiredLiterals: [],
      anyRequiredLiterals: [],
      stageTier: 1,
      requireVisibleToken: true,
    });
  }

  const cloudStageMaxTier: 1 | 2 | 3 =
    queryTokens.length === 1 ? (compoundLiterals.length > 0 && hasCompoundSubToken ? 2 : 1) : 3;

  if (allowsAssistant) {
    const cloudCompoundMatch =
      allCompoundTokens.length > 0
        ? buildRawSubTokenOrMessagesFtsMatchForTokens(allCompoundTokens)
        : null;
    if (cloudCompoundMatch) {
      stages.push({
        match: cloudCompoundMatch,
        allRequiredLiterals: [],
        anyRequiredLiterals: [],
        stageTier: cloudStageMaxTier,
        cloudHistoryOnly: true,
      });
    }
    const cloudCjkMatch = buildCloudHistorySegmentedCjkFtsMatch(queryTokens);
    if (cloudCjkMatch && cloudCjkMatch !== cloudCompoundMatch) {
      stages.push({
        match: cloudCjkMatch,
        allRequiredLiterals: [],
        anyRequiredLiterals: [],
        stageTier: cloudStageMaxTier,
        cloudHistoryOnly: true,
      });
    }
  }

  const { clause, params } = buildFilterClause(args, workdirCandidates);
  const rankedFilter = buildFilterClause(args, workdirCandidates, RANKED_HIT_COLUMNS);
  const limit = clampInternalPoolLimit(args.ftsPoolLimit, ARM_POOL);
  const baseResolveClient = readClient ?? getDbClient;
  const searchClient = baseResolveClient();
  const resolveClient = (): DbClient => {
    const current = baseResolveClient();
    if (current !== searchClient) throw new Error('DbClient not ready');
    return current;
  };

  type CandidateEntry = {
    row: ArmRow;
    tier: 1 | 2 | 3;
    cloudFallback: 0 | 1;
    sourceRank: number;
    sourceStage: number;
  };
  const candidates = new Map<string, CandidateEntry>();
  const hiddenIds = new Set<string>();
  let truncated = false;
  let failed = false;

  const handleQueryError = (error: unknown) => {
    if (isDbNotReadyError(error)) throw error;
    resolveClient();
    log.warn(
      JSON.stringify({
        event: 'chatHistorySearch.fts.error',
        error: describeErrorChain(error),
      }),
    );
    truncated = true;
    failed = true;
  };

  const evaluateProjectedRow = (
    row: FtsQueryRow,
    fullContentById: Map<string, string> | null,
    isCloudStage: boolean,
    existing: CandidateEntry | undefined,
    sourceRank: number,
    sourceStage: number,
  ): boolean => {
    const projectedContent = projectStoredMessageContent(
      row.role,
      fullContentById?.get(row.messageId) ?? row.content,
      row.clientId,
      row.agentMeta,
    );
    const visibleText = visibleMessageTextForConversationSearch(
      row.role,
      projectedContent,
      row.agentMeta,
      { alreadyProjected: true },
    );
    if (
      (isCloudStage || stages[sourceStage]?.requireVisibleToken) &&
      !visibleTextMatchesMessagesFtsQuery(visibleText, args.query)
    ) {
      if (!existing) hiddenIds.add(row.messageId);
      return false;
    }
    const preview = normalizeConversationContentPreview(
      row.role,
      projectedContent,
      args.query,
      180,
      row.agentMeta,
      { alreadyProjected: true },
    );
    const visibleTier = classifyVisibleFtsMatchTier(
      visibleText,
      args.query,
      preview.keywordMatchedVisibleText,
    );
    if (visibleTier === 0) {
      if (!existing) hiddenIds.add(row.messageId);
      return false;
    }
    const tier: 1 | 2 | 3 = isCloudStage && !filterVisible
      ? (Math.min(visibleTier, cloudStageMaxTier) as 1 | 2 | 3)
      : visibleTier;
    if (existing) {
      if (isCloudStage && !filterVisible && tier > existing.tier) {
        existing.tier = tier;
        existing.cloudFallback = 1;
        existing.row.snippet = buildSnippetFromContent(visibleText, queryTokens);
      }
      return false;
    }
    candidates.set(row.messageId, {
      row: {
        messageId: row.messageId,
        sessionId: row.sessionId,
        role: row.role,
        createdAt: row.createdAt,
        snippet: buildSnippetFromContent(isCloudStage ? visibleText : row.content, queryTokens),
        distance: null,
      },
      tier,
      cloudFallback: isCloudStage ? 1 : 0,
      sourceRank,
      sourceStage,
    });
    return true;
  };

  const hydratePageLongContents = async (
    pageRows: readonly FtsQueryRow[],
    isCloudStage: boolean,
  ): Promise<Map<string, string> | null> => {
    const longIds = pageRows
      .filter((r) => {
        if (hiddenIds.has(r.messageId) || (r.contentLength ?? 0) <= SNIPPET_SOURCE_MAX_CHARS) {
          return false;
        }
        const existing = candidates.get(r.messageId);
        if (!existing) return true;
        return isCloudStage && !filterVisible && existing.tier < cloudStageMaxTier;
      })
      .map((r) => r.messageId);
    if (longIds.length === 0) return null;
    const hydrateClient = resolveClient();
    const fullRows = await hydrateClient.query<{ id: string; content: string }>(
      'SELECT id, content FROM messages WHERE id IN (SELECT value FROM json_each(?))',
      [JSON.stringify(longIds)],
    );
    return new Map(fullRows.map((row) => [row.id, row.content]));
  };

  let cloudRowids: number[] | null = null;
  const loadCloudRowids = async (): Promise<number[]> => {
    if (cloudRowids) return cloudRowids;
    const scope = buildSessionFilter(args, workdirCandidates, 's.id');
    const tasks = await resolveClient().query<{ id: string }>(
      `SELECT s.id AS id FROM sessions s${scope.conds.length > 0 ? ` WHERE ${scope.conds.join(' AND ')}` : ''}`,
      scope.params,
    );
    cloudRowids = await listCloudHistoryRowids(resolveClient, tasks.map((task) => task.id));
    return cloudRowids;
  };

  stageLoop: for (let stageIndex = 0; stageIndex < stages.length; stageIndex += 1) {
    const stage = stages[stageIndex]!;
    const isCloudStage = stage.cloudHistoryOnly === true;
    if (isCloudStage) {
      try {
        if ((await loadCloudRowids()).length === 0) continue;
      } catch (e) {
        handleQueryError(e);
        break;
      }
    }
    const needsProjection = filterVisible || isCloudStage;
    const maxPages = needsProjection ? MAX_VISIBLE_FTS_PAGES : 1;
    const queryLimit = needsProjection ? limit + 1 : limit;

    const extraConds: string[] = [];
    const extraParams: unknown[] = [];
    if (isCloudStage) {
      extraConds.push(
        `+messages_fts.rowid IN (${CLOUD_HISTORY_FTS_ROWIDS_SQL})`,
        "m.role = 'assistant'",
        'm.client_id >= ?',
        'm.client_id < ?',
        'm.content GLOB ?',
      );
      extraParams.push(
        CLOUD_HISTORY_PREFIX_START,
        CLOUD_HISTORY_PREFIX_END,
        CLOUD_HISTORY_MULTI_BLOCK_GLOB,
      );
    }
    for (const literal of stage.allRequiredLiterals) {
      extraConds.push('instr(lower(m.content), ?) > 0');
      extraParams.push(literal);
    }
    if (stage.anyRequiredLiterals.length > 0) {
      extraConds.push(
        `(${stage.anyRequiredLiterals.map(() => 'instr(lower(m.content), ?) > 0').join(' OR ')})`,
      );
      extraParams.push(...stage.anyRequiredLiterals);
    }
    const extraClause = extraConds.map((cond) => `AND ${cond}`).join('\n       ');
    const extraSelect = needsProjection
      ? ',\n           m.client_id   AS clientId,\n           m.agent_meta  AS agentMeta,\n           length(m.content) AS contentLength'
      : '';
    const rowSelect = `m.id          AS messageId,
           m.session_id  AS sessionId,
           m.role        AS role,
           m.created_at  AS createdAt,
           substr(m.content, 1, ?) AS content${extraSelect}`;
    const readRankedRows = isCloudStage
      ? null
      : createRankedFtsReader<FtsQueryRow>(resolveClient, {
          match: stage.match,
          select: rowSelect,
          selectParams: [SNIPPET_SOURCE_MAX_CHARS],
          where: `${rankedFilter.clause}\n       ${extraClause}`,
          whereParams: [...rankedFilter.params, ...extraParams],
          firstReadSize: queryLimit,
        });
    let stageAccepted = 0;
    let stageTruncated = false;

    for (let page = 0; page < maxPages; page += 1) {
      const offset = page * limit;
      const offsetClause = offset > 0 ? ' OFFSET ?' : '';
      const querySql = `
    SELECT ${rowSelect}
      FROM messages_fts
      CROSS JOIN messages m ON m.id = messages_fts.message_id
      CROSS JOIN sessions s ON s.id = m.session_id
     WHERE messages_fts MATCH ?
       AND messages_fts.rank MATCH 'bm25()'
       AND ${clause}
       ${extraClause}
     ORDER BY +messages_fts.rank, messages_fts.rowid
     LIMIT ?${offsetClause}`;
      const queryParams = offset > 0
        ? [SNIPPET_SOURCE_MAX_CHARS, stage.match, ...params, ...extraParams, queryLimit, offset]
        : [SNIPPET_SOURCE_MAX_CHARS, stage.match, ...params, ...extraParams, queryLimit];

      let rows: FtsQueryRow[];
      try {
        rows = readRankedRows
          ? await readRankedRows(offset, queryLimit)
          : await resolveClient().query<FtsQueryRow>(querySql, queryParams);
      } catch (e) {
        handleQueryError(e);
        break stageLoop;
      }

      const hasMoreRows = needsProjection ? rows.length > limit : rows.length >= limit;
      const pageRows = needsProjection && rows.length > limit ? rows.slice(0, limit) : rows;

      let fullContentById: Map<string, string> | null = null;
      if (needsProjection) {
        try {
          fullContentById = await hydratePageLongContents(pageRows, isCloudStage);
        } catch (e) {
          handleQueryError(e);
          break stageLoop;
        }
      }

      for (let rowIndex = 0; rowIndex < pageRows.length; rowIndex += 1) {
        const r = pageRows[rowIndex]!;
        if (hiddenIds.has(r.messageId)) continue;
        const existing = candidates.get(r.messageId);
        if (existing) {
          if (!isCloudStage) {
            stageAccepted += 1;
            continue;
          }
          if (!filterVisible && existing.tier < cloudStageMaxTier) {
            evaluateProjectedRow(r, fullContentById, true, existing, offset + rowIndex, stageIndex);
          }
          continue;
        }
        if (needsProjection) {
          if (
            evaluateProjectedRow(
              r,
              fullContentById,
              isCloudStage,
              undefined,
              offset + rowIndex,
              stageIndex,
            )
          ) {
            stageAccepted += 1;
          }
          continue;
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
          tier: stage.stageTier,
          cloudFallback: 0,
          sourceRank: offset + rowIndex,
          sourceStage: stageIndex,
        });
      }

      if (!hasMoreRows) {
        stageTruncated = false;
        break;
      }
      stageTruncated = true;
      if (stageAccepted >= limit) break;
    }

    if (stageTruncated) truncated = true;
  }

  if (!failed && allowsAssistant && queryHasNonHanToken(queryTokens)) {
    const cloudScanStageIndex = stages.length;
    let stageAccepted = 0;
    let stageTruncated = false;
    const scanRowCap = MAX_VISIBLE_FTS_PAGES * limit;
    const replyFilter = { clause, params };
    const replySelect = `m.id          AS messageId,
           m.session_id  AS sessionId,
           m.role        AS role,
           m.created_at  AS createdAt,
           m.client_id   AS clientId,
           m.agent_meta  AS agentMeta,
           length(m.content) AS contentLength,
           substr(m.content, 1, ?) AS content`;

    let replyIds: string[] = [];
    try {
      replyIds = await listNewestCloudReplyIds(
        resolveClient,
        await loadCloudRowids(),
        replyFilter,
        scanRowCap + 1,
      );
    } catch (e) {
      handleQueryError(e);
    }

    for (let page = 0; replyIds.length > 0 && page < MAX_VISIBLE_FTS_PAGES; page += 1) {
      const pageStart = page * limit;
      const hasMoreRows = replyIds.length > pageStart + limit;

      let pageRows: FtsQueryRow[];
      let fullContentById: Map<string, string> | null = null;
      try {
        pageRows = await readCloudReplies<FtsQueryRow>(
          resolveClient(),
          replyIds.slice(pageStart, pageStart + limit),
          replySelect,
          [SNIPPET_SOURCE_MAX_CHARS],
          replyFilter,
        );
        fullContentById = await hydratePageLongContents(pageRows, true);
      } catch (e) {
        handleQueryError(e);
        break;
      }

      for (let rowIndex = 0; rowIndex < pageRows.length; rowIndex += 1) {
        const r = pageRows[rowIndex]!;
        if (hiddenIds.has(r.messageId)) continue;
        const existing = candidates.get(r.messageId);
        if (existing) {
          if (!filterVisible && existing.tier < cloudStageMaxTier) {
            evaluateProjectedRow(
              r,
              fullContentById,
              true,
              existing,
              pageStart + rowIndex,
              cloudScanStageIndex,
            );
          }
          continue;
        }
        if (
          evaluateProjectedRow(
            r,
            fullContentById,
            true,
            undefined,
            pageStart + rowIndex,
            cloudScanStageIndex,
          )
        ) {
          stageAccepted += 1;
        }
      }

      if (!hasMoreRows) {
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
      a.cloudFallback - b.cloudFallback ||
      a.sourceRank - b.sourceRank ||
      a.sourceStage - b.sourceStage,
  );
  if (ranked.length > limit) truncated = true;
  return {
    rows: ranked.slice(0, limit).map((entry) => entry.row),
    truncated,
    failed,
  };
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
      const resp = await service.embedSync([args.query], {
        modelId: CHAT_EMBED_MODEL_ID,
        timeoutMs: QUERY_EMBED_TIMEOUT_MS,
      });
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

const MESSAGE_COLUMNS = { sessionId: 'm.session_id', role: 'm.role' };
const RANKED_HIT_COLUMNS = { sessionId: 's.id', role: 'ranked.role' };

function buildSessionFilter(
  args: SearchChatHistoryQueryArgs,
  workdirCandidates: string[] | null,
  sessionIdColumn: string,
): { conds: string[]; params: unknown[] } {
  const conds: string[] = [];
  const params: unknown[] = [];
  if (args.remoteVisibleOnly) conds.push(remoteVisibleSessionSql('s'));
  if (args.teammateId) {
    conds.push(
      's.id IN (SELECT hcf.session_id FROM bot_session_links hcf WHERE hcf.bot_id = ?)',
    );
    params.push(args.teammateId);
  }
  if (args.source) {
    conds.push('s.source = ?');
    params.push(args.source);
  }
  if (args.sessionIds && args.sessionIds.length > 0) {
    conds.push(`${sessionIdColumn} IN (${args.sessionIds.map(() => '?').join(',')})`);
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
  return { conds, params };
}

function buildFilterClause(
  args: SearchChatHistoryQueryArgs,
  workdirCandidates: string[] | null,
  columns: typeof MESSAGE_COLUMNS = MESSAGE_COLUMNS,
): { clause: string; params: unknown[] } {
  const scope = buildSessionFilter(args, workdirCandidates, columns.sessionId);
  const conds: string[] = ['m.rewind_at IS NULL', ...scope.conds];
  const params: unknown[] = [...scope.params];
  if (args.fromMs !== null) {
    conds.push('m.created_at >= ?');
    params.push(args.fromMs);
  }
  if (args.toMs !== null) {
    conds.push('m.created_at < ?');
    params.push(args.toMs);
  }
  if (args.excludeCleared === true) {
    conds.push('(s.cleared_at IS NULL OR m.created_at > s.cleared_at)');
  }
  if (args.roles && args.roles.length > 0) {
    conds.push(`${columns.role} IN (${args.roles.map(() => '?').join(',')})`);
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

type ContextSide = 'before' | 'after';

interface ContextRoleScan {
  indexedRoles: string;
  roles: readonly HistoryRole[];
}

const VISIBLE_ROLES: readonly HistoryRole[] = ['user', 'assistant'];
const AUTHORITY_ROLES: readonly HistoryRole[] = ['user', 'ask_user', 'plan_review'];

function indexedContextRoleScans(roles: readonly HistoryRole[]): ContextRoleScan[] {
  const visible = {
    indexedRoles: "('user', 'assistant')",
    roles: roles.filter((role) => VISIBLE_ROLES.includes(role)),
  };
  const authority = {
    indexedRoles: "('user', 'ask_user', 'plan_review')",
    roles: roles.filter((role) => AUTHORITY_ROLES.includes(role)),
  };
  if (roles.length === 0) return [];
  if (authority.roles.length === roles.length) return [authority];
  if (visible.roles.length === roles.length) return [visible];
  const covered = new Set([...visible.roles, ...authority.roles]);
  return covered.size === roles.length ? [visible, authority] : [];
}

function contextProjection(side: 0 | 1 | 2): string {
  return `? AS _anchorOrder, ${side} AS _side,
    m.id AS id, m.client_id AS clientId, m.session_id AS sessionId, m.role AS role,
    m.content AS content, m.tool_use_id AS toolUseId, m.agent_meta AS agentMeta,
    m.agent_kind AS agentKind, m.created_at AS createdAt, m.rewind_at AS rewindAt`;
}

function contextAnchorQuery(anchor: ContextAnchor): { sql: string; params: unknown[] } {
  return {
    sql: `SELECT ${contextProjection(1)} FROM messages m WHERE m.id = ? LIMIT 1`,
    params: [anchor.pageIndex, anchor.anchorId],
  };
}

function contextSideQuery(
  anchor: ContextAnchor,
  side: ContextSide,
  roles: readonly HistoryRole[],
  radius: number,
): { sql: string; params: unknown[] } {
  const projection = contextProjection(side === 'before' ? 0 : 2);
  const comparison = `(m.created_at, m.id) ${side === 'before' ? '<' : '>'} (?, ?)`;
  const order = side === 'before' ? 'DESC' : 'ASC';
  const nearest = (select: string, roleClause: string): string => `SELECT ${select} FROM messages m
    WHERE m.session_id = ? AND m.rewind_at IS NULL${roleClause} AND ${comparison}
    ORDER BY m.created_at ${order}, m.id ${order} LIMIT ?`;
  const roleFilter = (scanRoles: readonly HistoryRole[]): string =>
    ` AND m.role IN (${scanRoles.map(() => '?').join(',')})`;
  const nearestParams = (scanRoles: readonly HistoryRole[]): unknown[] => [
    anchor.sessionId,
    ...scanRoles,
    anchor.createdAt,
    anchor.anchorId,
    radius,
  ];

  const scans = indexedContextRoleScans(roles);
  if (scans.length === 0) {
    return {
      sql: nearest(projection, roles.length > 0 ? roleFilter(roles) : ''),
      params: [anchor.pageIndex, ...nearestParams(roles)],
    };
  }
  const candidates = scans.map(
    (scan) =>
      `SELECT * FROM (${nearest(
        'm.id AS id, m.created_at AS createdAt',
        ` AND m.role IN ${scan.indexedRoles}${roleFilter(scan.roles)}`,
      )})`,
  );
  return {
    sql: `SELECT ${projection} FROM messages m WHERE m.id IN (
      SELECT id FROM (${candidates.join(' UNION ')}) ORDER BY createdAt ${order}, id ${order} LIMIT ?)`,
    params: [anchor.pageIndex, ...scans.flatMap((scan) => nearestParams(scan.roles)), radius],
  };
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
      const queries =
        radius > 0
          ? [
              contextSideQuery(anchor, 'before', uniqueRoles, radius),
              contextAnchorQuery(anchor),
              contextSideQuery(anchor, 'after', uniqueRoles, radius),
            ]
          : [contextAnchorQuery(anchor)];
      for (const query of queries) {
        parts.push(`SELECT * FROM (${query.sql})`);
        params.push(...query.params);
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
