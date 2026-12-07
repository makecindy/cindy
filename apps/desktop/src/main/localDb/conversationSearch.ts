import { matchesPluginSessionSource, parsePluginSessionSource } from '@cindy/maker-shared/mcp-apps';
import { PLUGIN_SESSION_SOURCE_SQL } from './sessionQueries.js';
import { normalizeTaskTags } from '@cindy/maker-shared';
import { matchExplicitConversationSearchText, parseConversationSearchQuery } from '@cindy/maker-shared/conversation-search';
import { and, count, desc, eq, gte, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { normalizeProjectOrderPath } from '@cindy/maker-shared/project-order-sync';

import type {
  ConversationSearchAgentFilter,
  ConversationSearchContentHit,
  ConversationSearchFilters,
  ConversationSearchLastActivityFilter,
  ConversationSearchRequest,
  ConversationSearchResponse,
  ConversationSearchSessionSummary,
  ConversationSearchSessionStatus,
  ConversationSearchSortBy,
  ConversationSearchStatusFilter,
} from '../../shared/conversationSearch.js';
import { conversationSearchTitle } from '../../shared/conversationSearch.js';
import { projectIdentityKey, projectKeyComparisonKey } from '../../shared/projectKeys.js';
import type { SessionSource } from '../../shared/sessionSource.js';
import { normalizeWorkingDirForComparison, normalizeWorkingDirForGrouping } from '../../shared/workingDir.js';
import { getDbClient } from './client/current.js';
import { historyCompanionJson, parseHistoryCompanion } from './historyCompanion.js';
import { botProfiles, botSessionLinks, messages, projectAliases, sessions, sessionTaskTags, taskTags } from './schema.js';
import { prepareChatHistorySearch } from './chatHistorySearch.js';
import { normalizeDbEngineKind } from '../../shared/agentKindConversion.js';
import { buildMessagesFtsMatch, visibleTextMatchesMessagesFtsQuery } from './chatHistorySearch.pure.js';
import {
  collectContentHitsUntilUniqueSessions,
  fuzzyTitleMatch,
  mergeConversationSearchResults,
  normalizeConversationContentPreview,
  visibleMessageTextForConversationSearch,
} from './conversationSearch.pure.js';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const CONTENT_PAGE_LIMIT = 50;
const CONTENT_MAX_PAGES = 3;
const CONTENT_POOL_LIMIT = CONTENT_PAGE_LIMIT * CONTENT_MAX_PAGES;
const EXPLICIT_CONTENT_PAGE_LIMIT = 200;
const EXPLICIT_CONTENT_MAX_PAGES = 5;
const SEARCH_ROLES = ['user', 'assistant', 'ask_user', 'plan_review'] as const;
const ACTIVE_STATUSES = ['active'] as const;
const VISIBLE_STATUSES = ['active', 'archived'] as const;
const LAST_ACTIVITY_DAY_COUNTS: Record<
  Exclude<ConversationSearchLastActivityFilter, 'all'>,
  number
> = {
  '1d': 1,
  '3d': 3,
  '7d': 7,
  '30d': 30,
};
const DAY_MS = 24 * 60 * 60 * 1000;

type SessionRow = Pick<typeof sessions.$inferSelect,
  | 'id' | 'title' | 'workingDir' | 'projectDir' | 'workspaceKind' | 'remoteHostId'
  | 'agentKind' | 'status' | 'source' | 'orcaRole' | 'parentSessionId'
  | 'userSendAt' | 'updatedAt' | 'createdAt' | 'pinnedAt'
> & {
  companionJson: string | null;
  pluginSessionJson: string | null;
  companionId: string | null;
  companionName: string | null;
  companionStatus: string | null;
  companionRole: typeof botSessionLinks.$inferSelect.role | null;
};

export interface ConversationSearchHostScope {
  /**
   * Optional host-owned source restriction. Global owner search includes every
   * task source, including records omitted from the default sidebar.
   */
  sessionSources?: readonly SessionSource[] | null;
  remoteVisibleOnly?: boolean;
}

export async function searchConversations(
  request: ConversationSearchRequest,
  hostScope: ConversationSearchHostScope = {},
): Promise<ConversationSearchResponse> {
  const query = request.query.trim();
  if (!query) {
    return {
      query: '',
      results: [],
      vectorUsed: false,
      vectorSkipReason: null,
      poolCapped: false,
    };
  }

  const limit = clampLimit(request.limit);
  const parsedQuery = parseConversationSearchQuery(query);
  if (parsedQuery.explicit && parsedQuery.terms.length === 0) {
    return { query, querySyntaxVersion: 1, results: [], vectorUsed: false, vectorSkipReason: null, poolCapped: false };
  }
  const literalQuery = parsedQuery.terms.map((term) => term.text).join(' ');
  const filters = normalizeFilters(request);
  // Linked personal history may retain an imported IM source. Candidate selection
  // below owns the boundary; content retrieval uses those exact ids.
  const sessionSources = hostScope.sessionSources ?? null;
  const sortBy = normalizeSortBy(request.sortBy);
  const skipVector = request.semanticMode === 'keyword' || parsedQuery.explicit;
  if (filters.sessionIds && filters.sessionIds.length === 0) {
    return {
      query,
      querySyntaxVersion: 1,
      results: [],
      vectorUsed: false,
      vectorSkipReason: null,
      poolCapped: false,
    };
  }
  // Remote callers cannot expand alias hits from their bounded home cache.
  // Read the host's local aliases alongside the full, already-authorized candidate
  // set, before ranking/limiting. Local renderer search keeps its existing behavior.
  const [candidates, aliasRows] = await Promise.all([
    listSearchableSessions(filters, hostScope.sessionSources),
    hostScope.remoteVisibleOnly
      ? getDbClient().drizzle.select().from(projectAliases).orderBy(desc(projectAliases.updatedAt))
      : Promise.resolve([]),
  ]);
  const aliasesByPath = new Map<string, string>();
  for (const row of aliasRows) {
    if (!row.projectKey.startsWith('local:') || !row.projectKey.slice(6).trim() || !row.alias.trim()) continue;
    const path = normalizeProjectOrderPath(row.projectKey.slice(6));
    // Same newest-first identity resolution as the mobile alias snapshot.
    if (!aliasesByPath.has(path)) aliasesByPath.set(path, row.alias.trim().toLowerCase());
  }
  // The receipt projection is already included in the candidate SELECT.
  // Limit both title and message search to these sources before rank/limit.
  const pluginSource = filters.pluginSource;
  const sourceCandidates = Array.isArray(pluginSource) ? candidates.filter(row =>
    matchesPluginSessionSource({ source: row.source, pluginSession: readSearchPluginSource(row) }, pluginSource),
  ) : candidates;
  let sessionRows = applyWorkingDirFilter(sourceCandidates, filters.workingDirs, request.filters?.projectTasksOnly);
  if (request.filters?.pinnedProjectKeys) {
    const pinned = new Set(request.filters.pinnedProjectKeys);
    sessionRows = sessionRows.filter(row => {
      const taskDir = parseHistoryCompanion(row.companionJson)?.taskProjectDir;
      const dir = normalizeWorkingDirForGrouping(taskDir ?? row.projectDir ?? row.workingDir);
      const key = dir && (row.workspaceKind === 'project' || taskDir)
        ? projectKeyComparisonKey(projectIdentityKey(row.remoteHostId ? 'remote' : 'local', dir, row.remoteHostId), process.platform)
        : null;
      return row.pinnedAt != null || (key != null && pinned.has(key));
    });
  }
  if (sessionRows.length === 0) {
    return {
      query,
      querySyntaxVersion: 1,
      results: [],
      vectorUsed: false,
      vectorSkipReason: null,
      poolCapped: false,
    };
  }
  const sessionSummaries = new Map(
    sessionRows.map((row) => [row.id, sessionSummaryFromRow(row, 0)]),
  );
  const allowedSessionIds = sessionRows.map((row) => row.id);
  const activityCutoff = cutoffForLastActivity(filters.lastActivity);

  const titleMatches = sessionRows
    .map((row, index) => {
      // 匹配与命中下标都按**界面上显示的**标题算:未起名会话行上显示的是本地化兜底
      // 文案,拿原始哨兵匹配会两头错位 —— 搜可见文案一条都搜不到,搜 "New Maker" 反而
      // 命中一堆不显示这个词的行,高亮下标也会落在别的字上(PR #1031 review P1)。
      // renderer 渲染时调同一个 conversationSearchTitle,两端逐字一致。
      const displayTitle = row.source === 'plugin-page'
        ? row.title
        : conversationSearchTitle(row.title, request.unnamedLabel);
      let match = parsedQuery.explicit
        ? matchExplicitConversationSearchText(displayTitle, parsedQuery)
        : fuzzyTitleMatch(displayTitle, query);
      const sourceName = sessionSummaries.get(row.id)?.pluginSession?.name;
      if (!match && sourceName) {
        const sourceMatch = parsedQuery.explicit
          ? matchExplicitConversationSearchText(sourceName, parsedQuery) : fuzzyTitleMatch(sourceName, query);
        if (sourceMatch) match = { score: sourceMatch.score, indices: [] };
      }
      const taskProjectDir = parseHistoryCompanion(row.companionJson)?.taskProjectDir;
      const projectDir = taskProjectDir ?? row.projectDir ?? row.workingDir;
      if (!parsedQuery.explicit && !match && (taskProjectDir || row.workspaceKind === 'project') && !row.remoteHostId && projectDir
        && aliasesByPath.get(normalizeProjectOrderPath(projectDir))?.includes(query.toLowerCase())) {
        // Alias-only hits have no highlight positions in the task's title.
        match = { score: 0, indices: [] };
      }
      if (!match) return null;
      const session = sessionSummaries.get(row.id);
      if (!session) return null;
      return { session, score: match.score, indices: match.indices, index };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort((a, b) => b.score - a.score || activityMs(b.session) - activityMs(a.session) || a.index - b.index);

  if (parsedQuery.explicit) {
    // Verify the complete visible message before limiting results. An indexed
    // hit on hidden attachment metadata must not satisfy any query term.
    const hits: Array<{ session: ConversationSearchSessionSummary; hit: ConversationSearchContentHit }> = [];
    const counts = new Map<string, number>();
    // An OR alternative with no FTS tokens (emoji or punctuation) can match on
    // its own. Filtering by only the indexed alternatives would lose that hit.
    // Reuse the bounded visible-message scan in that case. AND can still use
    // indexed terms to narrow candidates before verifying every literal term.
    const hasUnindexedAlternative = !parsedQuery.all
      && parsedQuery.terms.some((term) => buildMessagesFtsMatch(term.text) === null);
    const match = hasUnindexedAlternative ? null
      : buildMessagesFtsMatch(literalQuery, parsedQuery.all ? 'AND' : 'OR');
    let poolCapped = false;
    for (let page = 0; page < EXPLICIT_CONTENT_MAX_PAGES; page++) {
      const rows = await getDbClient().query<{
        rowid: number; id: string; sessionId: string; clientId: string;
        role: ConversationSearchContentHit['role']; content: string; agentMeta: string | null; createdAt: number;
      }>(`SELECT m.rowid, m.id, m.session_id AS sessionId, m.client_id AS clientId,
          m.role, m.content, m.agent_meta AS agentMeta, m.created_at AS createdAt
          FROM messages m JOIN sessions s ON s.id = m.session_id
          WHERE m.session_id IN (SELECT value FROM json_each(?))
            AND m.rewind_at IS NULL AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
            AND m.role IN ('user', 'assistant', 'ask_user', 'plan_review')
            ${match ? 'AND m.id IN (SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?)' : ''}
          ORDER BY m.created_at DESC, m.id DESC LIMIT ? OFFSET ?`, [
            JSON.stringify(allowedSessionIds), ...(match ? [match] : []),
            EXPLICIT_CONTENT_PAGE_LIMIT + 1, page * EXPLICIT_CONTENT_PAGE_LIMIT,
          ]);
      for (const row of rows.slice(0, EXPLICIT_CONTENT_PAGE_LIMIT)) {
        const visible = visibleMessageTextForConversationSearch(row.role, row.content, row.agentMeta);
        if (!matchExplicitConversationSearchText(visible, parsedQuery)) continue;
        const count = counts.get(row.sessionId) ?? 0;
        if (count >= 3) continue;
        counts.set(row.sessionId, count + 1);
        const preview = normalizeConversationContentPreview(row.role, row.content, literalQuery, 180, row.agentMeta);
        hits.push({ session: sessionSummaries.get(row.sessionId)!, hit: {
          messageId: row.id, messageClientId: row.clientId, role: row.role,
          createdAt: new Date(row.createdAt).toISOString(), snippet: preview.snippet,
          preview: preview.preview, score: 1, ftsRank: 1, vectorRank: null,
        } });
      }
      if (rows.length <= EXPLICIT_CONTENT_PAGE_LIMIT) break;
      poolCapped = page === EXPLICIT_CONTENT_MAX_PAGES - 1;
    }
    const results = mergeConversationSearchResults({
      titleMatches, contentHits: hits, limit, sortBy,
    });
    return { query, querySyntaxVersion: 1, results: await attachResultMetadata(results), vectorUsed: false, vectorSkipReason: null, poolCapped };
  }

  const content = await searchContentUntilUniqueSessions({
    query,
    limit,
    allowedSessionIds,
    filters,
    activityCutoff,
    skipVector,
    sessionSources,
  });

  const contentMessageIds = content.hits.map((hit) => hit.messageId);
  const messageById = await fetchHitMessages(contentMessageIds);
  const contentHits: Array<{
    session: ConversationSearchSessionSummary;
    hit: ConversationSearchContentHit;
  }> = [];

  for (const hit of content.hits) {
    const session = sessionSummaries.get(hit.sessionId);
    if (!session) continue;
    const message = messageById.get(hit.messageId);
    const messageClientId = message?.clientId;
    if (!messageClientId) continue;
    const hitContext = hit.context.find((item) => item.isHit) ?? hit.context[0] ?? null;
    const preview = normalizeConversationContentPreview(hit.role, hitContext?.content ?? '', query, 180, message?.agentMeta);
    // 可见文本对 query 字面不匹配时，仍可能是 FTS 命中（「边，界」按字相邻）。
    // 不要只靠 keywordRanges 清掉 ftsRank，否则这类命中会被整条丢弃。
    // 但附件文件名、内部 citation 等隐藏字段命中不能当可见结果：
    // preview 非空只说明消息有正文，不能证明 MATCH 落在可见字上。
    const visibleText = visibleMessageTextForConversationSearch(
      hit.role,
      hitContext?.content ?? '',
      message?.agentMeta,
    );
    const ftsRank =
      preview.keywordMatchedVisibleText || visibleTextMatchesMessagesFtsQuery(visibleText, query)
        ? hit.ftsRank
        : null;
    if (ftsRank === null && hit.vectorRank === null) continue;
    contentHits.push({
      session,
      hit: {
        messageId: hit.messageId,
        messageClientId,
        role: hit.role as ConversationSearchContentHit['role'],
        createdAt: new Date(hit.createdAt).toISOString(),
        snippet: preview.snippet,
        preview: preview.preview,
        score: hit.score,
        ftsRank,
        vectorRank: hit.vectorRank,
      },
    });
  }

  // Annotations remain searchable before sending, without inserting a fake user turn.
  // Candidate session IDs above already enforce the same account/filter/remote boundary.
  if (allowedSessionIds.length) {
    const annotationRows = await getDbClient().query<{
      sessionId: string; messageId: string; messageClientId: string; comment: string; quote: string; createdAt: number;
    }>(`SELECT a.session_id AS sessionId, m.id AS messageId, m.client_id AS messageClientId,
      a.comment, json_extract(a.anchor_json, '$.quote') AS quote, a.created_at AS createdAt
      FROM message_annotations a JOIN messages m ON m.id = a.message_id JOIN sessions s ON s.id = a.session_id
      WHERE m.rewind_at IS NULL AND m.role = 'assistant'
      AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
      AND a.session_id IN (SELECT value FROM json_each(?))
      AND (instr(lower(a.comment), lower(?)) > 0 OR instr(lower(json_extract(a.anchor_json, '$.quote')), lower(?)) > 0)
      ORDER BY a.created_at DESC LIMIT 150`, [JSON.stringify(allowedSessionIds), query, query]);
    for (const row of annotationRows) {
      const session = sessionSummaries.get(row.sessionId);
      if (!session) continue;
      const preview = normalizeConversationContentPreview('user', `${row.quote}\n${row.comment}`, query, 180);
      contentHits.push({ session, hit: {
        messageId: row.messageId, messageClientId: row.messageClientId, role: 'assistant',
        createdAt: new Date(row.createdAt).toISOString(), snippet: preview.snippet, preview: preview.preview,
        score: 1, ftsRank: 1, vectorRank: null,
      } });
    }
  }
  const results = mergeConversationSearchResults({ titleMatches, contentHits, limit, sortBy });

  return {
    query,
    results: await attachResultMetadata(results),
    vectorUsed: content.vectorUsed,
    vectorSkipReason: content.vectorSkipReason,
    poolCapped: content.poolCapped,
  };
}

async function searchContentUntilUniqueSessions({
  query,
  limit,
  allowedSessionIds,
  filters,
  activityCutoff,
  skipVector,
  sessionSources,
}: {
  query: string;
  limit: number;
  allowedSessionIds: string[];
  filters: NormalizedConversationSearchFilters;
  activityCutoff: number | null;
  skipVector: boolean;
  sessionSources: readonly SessionSource[] | null;
}) {
  const targetUniqueSessions = Math.min(limit * 2, allowedSessionIds.length);
  // Keep the ranked pool within this invocation. Pages hydrate only their own
  // hits, but do not repeat FTS/KNN retrieval or fusion for concentrated matches.
  const fetchPage = await prepareChatHistorySearch({
    query,
    sessionIds: allowedSessionIds,
    workdir: null,
    fromMs: null,
    toMs: null,
    agentKind: filters.agentKind === 'all' ? null : filters.agentKind,
    roles: [...SEARCH_ROLES],
    contextRadius: 0,
    sessionSources,
    sessionStatuses: sessionStatusesForFilter(filters.status),
    excludeCleared: true,
    sessionActivityFromMs: activityCutoff,
    skipVector,
    ftsPoolLimit: CONTENT_POOL_LIMIT + 1,
    vectorPoolLimit: CONTENT_POOL_LIMIT + 1,
    fusePoolLimit: CONTENT_POOL_LIMIT,
  });

  return collectContentHitsUntilUniqueSessions({
    maxPages: CONTENT_MAX_PAGES,
    pageLimit: CONTENT_PAGE_LIMIT,
    targetUniqueSessions,
    fetchPage,
  });
}

interface NormalizedConversationSearchFilters {
  pluginSource: ConversationSearchFilters['pluginSource'];
  status: ConversationSearchStatusFilter;
  agentKind: ConversationSearchAgentFilter;
  lastActivity: ConversationSearchLastActivityFilter;
  sessionIds: string[] | null;
  workingDirs: string[] | null;
}

function normalizeFilters(request: ConversationSearchRequest): NormalizedConversationSearchFilters {
  const input = request.filters ?? {};
  const status = normalizeStatusFilter(input.status, request.includeArchived);
  const agentKind = normalizeAgentFilter(input.agentKind);
  const lastActivity = normalizeLastActivity(input.lastActivity);
  const sessionIds = normalizeSessionIds(input.sessionIds);
  const workingDirs = normalizeWorkingDirs(input.workingDirs);
  return { status, agentKind, lastActivity, sessionIds, workingDirs, pluginSource: input.pluginSource };
}

function normalizeStatusFilter(
  value: ConversationSearchFilters['status'],
  includeArchived: boolean | undefined,
): ConversationSearchStatusFilter {
  if (value === 'active' || value === 'archived' || value === 'all') return value;
  if (includeArchived === true) return 'all';
  if (includeArchived === false) return 'active';
  return 'all';
}

function normalizeAgentFilter(value: ConversationSearchFilters['agentKind']): ConversationSearchAgentFilter {
  return value === 'cc' || value === 'codex' || value === 'pi' || value === 'acp' ? value : 'all';
}

function normalizeLastActivity(
  value: ConversationSearchFilters['lastActivity'],
): ConversationSearchLastActivityFilter {
  return value === '1d' || value === '3d' || value === '7d' || value === '30d'
    ? value
    : 'all';
}

function normalizeSessionIds(value: ConversationSearchFilters['sessionIds']): string[] | null {
  if (value == null) return null;
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeWorkingDirs(value: ConversationSearchFilters['workingDirs']): string[] | null {
  if (value == null || !Array.isArray(value)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const normalized = normalizeWorkingDirForGrouping(item);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out.length > 0 ? out : null;
}

function applyWorkingDirFilter(
  rows: SessionRow[],
  workingDirs: string[] | null,
  projectTasksOnly = false,
): SessionRow[] {
  if (workingDirs == null && !projectTasksOnly) return rows;
  const allowed = workingDirs && new Set(workingDirs.map((dir) => normalizeWorkingDirForComparison(dir)));
  return rows.filter((row) => {
    const taskDir = parseHistoryCompanion(row.companionJson)?.taskProjectDir;
    if (projectTasksOnly && row.workspaceKind === 'dialogue' && !taskDir) return false;
    if (!allowed) return true;
    const key = normalizeWorkingDirForComparison(taskDir ?? row.projectDir ?? row.workingDir);
    return key != null && allowed.has(key);
  });
}

function normalizeSortBy(value: ConversationSearchSortBy | undefined): ConversationSearchSortBy {
  return value === 'activityDesc' || value === 'activityAsc' ? value : 'relevance';
}

async function listSearchableSessions(
  filters: NormalizedConversationSearchFilters,
  sessionSources: readonly SessionSource[] | null | undefined,
): Promise<SessionRow[]> {
  if (sessionSources != null && sessionSources.length === 0) return [];
  const db = getDbClient().drizzle;
  const statusCond = statusCondition(filters.status);
  const sourceCond = filters.pluginSource === 'ordinary'
    ? or(isNull(sessions.source), ne(sessions.source, 'plugin-page'))
    : filters.pluginSource === undefined ? undefined : eq(sessions.source, 'plugin-page');
  const agentCond = filters.agentKind === 'all' ? undefined : eq(sessions.agentKind, filters.agentKind);
  const sessionIdsCond = filters.sessionIds ? inArray(sessions.id, filters.sessionIds) : undefined;
  const activityCutoff = cutoffForLastActivity(filters.lastActivity);
  // 兼容存量 DB 行：旧版 touchUserSendInDb 只写 user_send_at 不 bump updated_at，
  // 侧栏排序用 max(userSendAt, updatedAt)，这里也同步用 OR 避免漏掉这些行。
  const activityCond = activityCutoff === null
    ? undefined
    : or(gte(sessions.updatedAt, activityCutoff), gte(sessions.userSendAt, activityCutoff));
  return db
    .select({
      id: sessions.id,
      title: sessions.title,
      workingDir: sessions.workingDir,
      projectDir: sessions.projectDir,
      workspaceKind: sessions.workspaceKind,
      remoteHostId: sessions.remoteHostId,
      pinnedAt: sessions.pinnedAt,
      agentKind: sessions.agentKind,
      status: sessions.status,
      source: sessions.source,
      pluginSessionJson: PLUGIN_SESSION_SOURCE_SQL,
      orcaRole: sessions.orcaRole,
      parentSessionId: sessions.parentSessionId,
      userSendAt: sessions.userSendAt,
      updatedAt: sessions.updatedAt,
      createdAt: sessions.createdAt,
      companionJson: historyCompanionJson(sql`${sessions.id}`),
      companionId: botProfiles.id,
      companionName: botProfiles.displayName,
      companionStatus: botProfiles.status,
      companionRole: botSessionLinks.role,
    })
    .from(sessions)
    .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
    .leftJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(and(
      // Search is an explicit owner read, independent of the default sidebar scope.
      sessionSources == null ? undefined : inArray(sessions.source, sessionSources),
      or(isNull(botProfiles.id), ne(botProfiles.status, 'deleting')),
      statusCond,
      sourceCond,
      agentCond,
      sessionIdsCond,
      activityCond,
    ))
    .orderBy(desc(sessions.updatedAt));
}

function statusCondition(status: ConversationSearchStatusFilter) {
  if (status === 'active') return eq(sessions.status, 'active');
  if (status === 'archived') return eq(sessions.status, 'archived');
  return ne(sessions.status, 'deleted');
}

function sessionStatusesForFilter(
  status: ConversationSearchStatusFilter,
): readonly ConversationSearchSessionStatus[] {
  if (status === 'active') return ACTIVE_STATUSES;
  if (status === 'archived') return ['archived'] as const;
  return VISIBLE_STATUSES;
}

function cutoffForLastActivity(lastActivity: ConversationSearchLastActivityFilter): number | null {
  if (lastActivity === 'all') return null;
  return Date.now() - LAST_ACTIVITY_DAY_COUNTS[lastActivity] * DAY_MS;
}

async function fetchMessageCounts(sessionIds: string[]): Promise<Map<string, number>> {
  if (sessionIds.length === 0) return new Map();
  const rows = await getDbClient().drizzle
    .select({
      sessionId: messages.sessionId,
      cnt: count(messages.id),
    })
    .from(messages)
    .where(and(inArray(messages.sessionId, sessionIds), isNull(messages.rewindAt)))
    .groupBy(messages.sessionId);
  return new Map(rows.map((row) => [row.sessionId, Number(row.cnt)]));
}

async function fetchHitMessages(messageIds: string[]): Promise<Map<string, { clientId: string; agentMeta: string | null }>> {
  if (messageIds.length === 0) return new Map();
  const rows = await getDbClient().drizzle
    .select({ id: messages.id, clientId: messages.clientId, agentMeta: messages.agentMeta })
    .from(messages)
    .where(inArray(messages.id, messageIds));
  return new Map(rows.map((row) => [row.id, row]));
}

function readSearchPluginSource(row: SessionRow) {
  return row.pluginSessionJson ? parsePluginSessionSource(JSON.parse(row.pluginSessionJson)) : undefined;
}

function sessionSummaryFromRow(
  row: SessionRow,
  messageCount: number,
): ConversationSearchSessionSummary {
  const taskProjectDir = parseHistoryCompanion(row.companionJson)?.taskProjectDir;
  const pluginSession = readSearchPluginSource(row);
  return {
    id: row.id,
    ...(pluginSession ? { pluginSession } : {}),
    title: row.title,
    workingDir: row.workingDir,
    projectDir: row.projectDir,
    ...(taskProjectDir ? { taskProjectDir } : {}),
    workspaceKind: row.workspaceKind,
    agentKind: normalizeDbEngineKind(row.agentKind),
    status: row.status,
    source: row.source,
    orcaRole: row.orcaRole,
    parentSessionId: row.parentSessionId,
    ...(row.companionId && row.companionName != null
      && (row.companionRole === 'canonical' || row.companionRole === 'history' || row.companionRole === 'channel')
      ? { companion: {
          id: row.companionId,
          name: row.companionName,
          role: row.companionRole,
          readOnly: row.companionRole === 'history' || row.companionRole === 'channel'
            || row.status !== 'active' || row.companionStatus !== 'active',
        } }
      : {}),
    userSendAt: row.userSendAt === null ? null : new Date(row.userSendAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
    createdAt: new Date(row.createdAt).toISOString(),
    _count: { messages: messageCount },
  };
}

async function attachResultMetadata<T extends { session: ConversationSearchSessionSummary }>(
  results: T[],
): Promise<T[]> {
  if (results.length === 0) return results;
  const sessionIds = results.map((item) => item.session.id);
  // Enrich only the final page, in one batch, including tasks outside the sidebar cache.
  const [countMap, tagRows] = await Promise.all([
    fetchMessageCounts(sessionIds),
    getDbClient().drizzle
      .select({ sessionId: sessionTaskTags.sessionId, tag: taskTags })
      .from(sessionTaskTags)
      .innerJoin(taskTags, eq(taskTags.id, sessionTaskTags.tagId))
      .where(inArray(sessionTaskTags.sessionId, sessionIds)),
  ]);
  const tagsBySession = new Map<string, unknown[]>();
  for (const { sessionId, tag } of tagRows) {
    const tags = tagsBySession.get(sessionId) ?? [];
    tags.push(tag);
    tagsBySession.set(sessionId, tags);
  }
  return results.map((item) => ({
    ...item,
    session: {
      ...item.session,
      _count: { messages: countMap.get(item.session.id) ?? 0 },
      tags: normalizeTaskTags(tagsBySession.get(item.session.id)),
    },
  }));
}

function activityMs(session: ConversationSearchSessionSummary): number {
  const value = session.userSendAt ?? session.updatedAt;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

function clampLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}
