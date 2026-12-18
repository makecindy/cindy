import { matchesPluginSessionSource, parsePluginSessionSource } from '@cindy/maker-shared/mcp-apps';
import { PLUGIN_SESSION_SOURCE_SQL } from './sessionQueries.js';
import { normalizeTaskTags } from '@cindy/maker-shared';
import { matchExplicitConversationSearchText, parseConversationSearchQuery } from '@cindy/maker-shared/conversation-search';
import { and, desc, eq, gte, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { normalizeProjectOrderPath } from '@cindy/maker-shared/project-order-sync';
import { directRoomSourceId } from '../companion-cloud/directRoom.js';
import { COMPANION_HISTORY_CLIENT_PREFIX } from '../companion-cloud/mirror.js';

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
import type { DbClient } from './client/DbClient.js';
import { fetchMessageCounts } from './messageCounts.js';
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
  | 'userSendAt' | 'updatedAt' | 'createdAt' | 'pinnedAt' | 'clearedAt'
> & {
  companionJson: string | null;
  pluginSessionJson: string | null;
  companionId: string | null;
  companionName: string | null;
  companionStatus: string | null;
  companionRole: typeof botSessionLinks.$inferSelect.role | null;
};

export interface CompanionCloudSearchHit {
  teammateId: string;
  messageId: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: number;
  sourceSessionId?: string;
}

export interface ConversationSearchHostScope {
  sessionSources?: readonly SessionSource[] | null;
  remoteVisibleOnly?: boolean;
  readClient?: () => DbClient;
  searchCloudCompanions?: (
    botIds: readonly string[],
    query: string,
  ) => Promise<readonly CompanionCloudSearchHit[]>;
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
  const readClient = hostScope.readClient ?? getDbClient;
  const [candidates, aliasRows] = await Promise.all([
    listSearchableSessions(filters, hostScope.sessionSources, readClient),
    hostScope.remoteVisibleOnly
      ? (async () => readClient().drizzle.select().from(projectAliases).orderBy(desc(projectAliases.updatedAt)).all())()
      : Promise.resolve([]),
  ]);
  const aliasesByPath = new Map<string, string>();
  for (const row of aliasRows) {
    if (!row.projectKey.startsWith('local:') || !row.projectKey.slice(6).trim() || !row.alias.trim()) continue;
    const path = normalizeProjectOrderPath(row.projectKey.slice(6));
    if (!aliasesByPath.has(path)) aliasesByPath.set(path, row.alias.trim().toLowerCase());
  }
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
  const allowedSessionRows = new Map(sessionRows.map((row) => [row.id, row]));
  const allowedSessionIds = sessionRows.map((row) => row.id);
  const activityCutoff = cutoffForLastActivity(filters.lastActivity);
  const cloudCandidateBotIds = new Set<string>();
  for (const row of sessionRows) {
    if (!row.companionId || row.companionStatus !== 'active') continue;
    if (row.companionRole === 'canonical' || row.companionRole === 'history') {
      cloudCandidateBotIds.add(row.companionId);
    }
  }
  const cloudBotIds = [...cloudCandidateBotIds];
  const cloudHitsPromise = hostScope.searchCloudCompanions && cloudBotIds.length > 0
    ? hostScope.searchCloudCompanions(cloudBotIds, literalQuery || query).catch(() => [])
    : Promise.resolve<readonly CompanionCloudSearchHit[]>([]);
  const botDirectSessions = hostScope.searchCloudCompanions && cloudBotIds.length > 0
    ? await listBotDirectSessions(cloudBotIds, readClient)
    : new Map<string, SessionRow[]>();

  const titleMatches = sessionRows
    .map((row, index) => {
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
    const hits: Array<{ session: ConversationSearchSessionSummary; hit: ConversationSearchContentHit }> = [];
    const counts = new Map<string, number>();
    const hasUnindexedAlternative = !parsedQuery.all
      && parsedQuery.terms.some((term) => buildMessagesFtsMatch(term.text) === null);
    const match = hasUnindexedAlternative ? null
      : buildMessagesFtsMatch(literalQuery, parsedQuery.all ? 'AND' : 'OR');
    let poolCapped = false;
    for (let page = 0; page < EXPLICIT_CONTENT_MAX_PAGES; page++) {
      const rows = await readClient().query<{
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
    const explicitCloudHits = await resolveCloudCompanionContentHits({
      cloudHits: await cloudHitsPromise,
      botDirectSessions,
      allowedSessionRows,
      sessionSummaries,
      readClient,
      query: literalQuery || query,
      parsedQuery,
      explicit: true,
    });
    const results = mergeConversationSearchResults({
      titleMatches, contentHits: [...hits, ...explicitCloudHits], limit, sortBy,
    });
    return { query, querySyntaxVersion: 1, results: await attachResultMetadata(results, readClient), vectorUsed: false, vectorSkipReason: null, poolCapped };
  }

  const content = await searchContentUntilUniqueSessions({
    query,
    limit,
    allowedSessionIds,
    filters,
    activityCutoff,
    skipVector,
    sessionSources,
    scopedReadClient: hostScope.readClient,
  });

  const contentMessageIds = content.hits.map((hit) => hit.messageId);
  const messageById = await fetchHitMessages(contentMessageIds, readClient);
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

  const cloudContentHits = await resolveCloudCompanionContentHits({
    cloudHits: await cloudHitsPromise,
    botDirectSessions,
    allowedSessionRows,
    sessionSummaries,
    readClient,
    query: literalQuery || query,
    parsedQuery,
    explicit: false,
  });

  const results = mergeConversationSearchResults({
    titleMatches,
    contentHits: [...contentHits, ...cloudContentHits],
    limit,
    sortBy,
  });

  return {
    query,
    results: await attachResultMetadata(results, readClient),
    vectorUsed: content.vectorUsed,
    vectorSkipReason: content.vectorSkipReason,
    poolCapped: content.poolCapped,
  };
}

const DIRECT_CLIENT_PREFIX_START = 'chat-direct:';
const DIRECT_CLIENT_PREFIX_END = 'chat-direct;';
const CLOUD_SEARCH_HITS_PER_BOT = 3;
const SQL_IN_CHUNK_SIZE = 400;

async function resolveCloudCompanionContentHits(input: {
  cloudHits: readonly CompanionCloudSearchHit[];
  botDirectSessions: ReadonlyMap<string, SessionRow[]>;
  allowedSessionRows: ReadonlyMap<string, SessionRow>;
  sessionSummaries: ReadonlyMap<string, ConversationSearchSessionSummary>;
  readClient: () => DbClient;
  query: string;
  parsedQuery: ReturnType<typeof parseConversationSearchQuery>;
  explicit: boolean;
}): Promise<Array<{ session: ConversationSearchSessionSummary; hit: ConversationSearchContentHit }>> {
  if (input.cloudHits.length === 0) return [];
  const hitsByBot = new Map<string, CompanionCloudSearchHit[]>();
  for (const hit of input.cloudHits) {
    const directRows = input.botDirectSessions.get(hit.teammateId);
    if (!directRows || directRows.length === 0) continue;
    if (input.explicit && !matchExplicitConversationSearchText(hit.text, input.parsedQuery)) continue;
    (hitsByBot.get(hit.teammateId) ?? hitsByBot.set(hit.teammateId, []).get(hit.teammateId)!).push(hit);
  }
  if (hitsByBot.size === 0) return [];
  const db = input.readClient().drizzle;
  const fields = { role: messages.role, createdAt: messages.createdAt, clientId: messages.clientId, rewindAt: messages.rewindAt };
  const output: Array<{ session: ConversationSearchSessionSummary; hit: ConversationSearchContentHit }> = [];
  for (const [botId, botHits] of hitsByBot) {
    const directRows = input.botDirectSessions.get(botId) ?? [];
    if (directRows.length === 0) continue;
    const directIds = directRows.map((row) => row.id);
    const directById = new Map(directRows.map((row) => [row.id, row]));
    const duplicateIds = new Set<string>();
    const presentKeys = new Set<string>();
    const recordRow = (row: { role: string; createdAt: number; clientId: string; rewindAt: number | null }) => {
      const removed = row.rewindAt !== null || row.role === 'message_tombstone';
      if (row.clientId.startsWith(COMPANION_HISTORY_CLIENT_PREFIX)) {
        duplicateIds.add(row.clientId.slice(COMPANION_HISTORY_CLIENT_PREFIX.length));
        return;
      }
      const directId = directRoomSourceId(row.clientId);
      if (directId) {
        duplicateIds.add(directId);
        if (!removed) return;
      }
      if (removed) {
        presentKeys.add(`user:${row.createdAt}`);
        presentKeys.add(`assistant:${row.createdAt}`);
      } else {
        presentKeys.add(`${row.role}:${row.createdAt}`);
      }
    };
    const timestamps = [...new Set(botHits.map((hit) => hit.createdAt))];
    const cloudClientIds = [...new Set(botHits.map((hit) => `${COMPANION_HISTORY_CLIENT_PREFIX}${hit.messageId}`))];
    for (let i = 0; i < timestamps.length; i += SQL_IN_CHUNK_SIZE) {
      for (const row of await db.select(fields).from(messages).where(and(inArray(messages.sessionId, directIds),
        inArray(messages.role, ['user', 'assistant', 'message_tombstone']), inArray(messages.createdAt, timestamps.slice(i, i + SQL_IN_CHUNK_SIZE)))).all()) {
        recordRow(row);
      }
    }
    for (let i = 0; i < cloudClientIds.length; i += SQL_IN_CHUNK_SIZE) {
      for (const row of await db.select(fields).from(messages).where(and(inArray(messages.sessionId, directIds),
        inArray(messages.clientId, cloudClientIds.slice(i, i + SQL_IN_CHUNK_SIZE)))).all()) {
        recordRow(row);
      }
    }
    for (const row of await db.select(fields).from(messages).where(and(inArray(messages.sessionId, directIds),
      gte(messages.clientId, DIRECT_CLIENT_PREFIX_START), lt(messages.clientId, DIRECT_CLIENT_PREFIX_END))).all()) {
      recordRow(row);
    }
    const seenCloudIds = new Set<string>();
    let added = 0;
    for (const hit of [...botHits].sort((a, b) => b.createdAt - a.createdAt)) {
      if (added >= CLOUD_SEARCH_HITS_PER_BOT) break;
      if (seenCloudIds.has(hit.messageId)) continue;
      seenCloudIds.add(hit.messageId);
      if (duplicateIds.has(hit.messageId) || presentKeys.has(`${hit.role}:${hit.createdAt}`)) continue;
      const resolvedId = hit.sourceSessionId && directById.has(hit.sourceSessionId)
        ? hit.sourceSessionId
        : directRows.length === 1 ? directRows[0]!.id : null;
      if (!resolvedId) continue;
      const allowedRow = input.allowedSessionRows.get(resolvedId);
      const session = input.sessionSummaries.get(resolvedId);
      if (!allowedRow || !session) continue;
      if (allowedRow.clearedAt !== null && hit.createdAt <= allowedRow.clearedAt) continue;
      const preview = normalizeConversationContentPreview(hit.role, hit.text, input.query, 180, null);
      output.push({
        session,
        hit: {
          messageId: `cloud:${hit.messageId}`, messageClientId: `${COMPANION_HISTORY_CLIENT_PREFIX}${hit.messageId}`,
          role: hit.role, createdAt: new Date(hit.createdAt).toISOString(), snippet: preview.snippet, preview: preview.preview,
          score: input.explicit ? 1 : 0.5, ftsRank: null, vectorRank: null,
        },
      });
      added += 1;
    }
  }
  return output;
}

async function searchContentUntilUniqueSessions({
  query,
  limit,
  allowedSessionIds,
  filters,
  activityCutoff,
  skipVector,
  sessionSources,
  scopedReadClient,
}: {
  query: string;
  limit: number;
  allowedSessionIds: string[];
  filters: NormalizedConversationSearchFilters;
  activityCutoff: number | null;
  skipVector: boolean;
  sessionSources: readonly SessionSource[] | null;
  scopedReadClient?: () => DbClient;
}) {
  const targetUniqueSessions = Math.min(limit * 2, allowedSessionIds.length);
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
  }, scopedReadClient);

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

async function listBotDirectSessions(
  botIds: readonly string[],
  readClient: () => DbClient,
): Promise<Map<string, SessionRow[]>> {
  const result = new Map<string, SessionRow[]>();
  if (botIds.length === 0) return result;
  const db = readClient().drizzle;
  const rows: SessionRow[] = [];
  for (let i = 0; i < botIds.length; i += SQL_IN_CHUNK_SIZE) {
    const chunk = botIds.slice(i, i + SQL_IN_CHUNK_SIZE);
    const selected = await db
      .select(searchSessionSelection)
      .from(sessions)
      .innerJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
      .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
      .where(and(
        inArray(botSessionLinks.botId, chunk),
        inArray(botSessionLinks.role, ['canonical', 'history']),
        eq(botProfiles.status, 'active'),
      ))
      .all();
    rows.push(...selected);
  }
  for (const row of rows) {
    if (!row.companionId) continue;
    const list = result.get(row.companionId) ?? [];
    list.push(row);
    result.set(row.companionId, list);
  }
  return result;
}

const searchSessionSelection = {
  id: sessions.id,
  title: sessions.title,
  workingDir: sessions.workingDir,
  projectDir: sessions.projectDir,
  workspaceKind: sessions.workspaceKind,
  remoteHostId: sessions.remoteHostId,
  pinnedAt: sessions.pinnedAt,
  clearedAt: sessions.clearedAt,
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
};

async function listSearchableSessions(
  filters: NormalizedConversationSearchFilters,
  sessionSources: readonly SessionSource[] | null | undefined,
  readClient: () => DbClient,
): Promise<SessionRow[]> {
  if (sessionSources != null && sessionSources.length === 0) return [];
  const db = readClient().drizzle;
  const statusCond = statusCondition(filters.status);
  const sourceCond = filters.pluginSource === 'ordinary'
    ? or(isNull(sessions.source), ne(sessions.source, 'plugin-page'))
    : filters.pluginSource === undefined ? undefined : eq(sessions.source, 'plugin-page');
  const agentCond = filters.agentKind === 'all' ? undefined : eq(sessions.agentKind, filters.agentKind);
  const sessionIdsCond = filters.sessionIds ? inArray(sessions.id, filters.sessionIds) : undefined;
  const activityCutoff = cutoffForLastActivity(filters.lastActivity);
  const activityCond = activityCutoff === null
    ? undefined
    : or(gte(sessions.updatedAt, activityCutoff), gte(sessions.userSendAt, activityCutoff));
  return db
    .select(searchSessionSelection)
    .from(sessions)
    .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
    .leftJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(and(
      sessionSources == null ? undefined : inArray(sessions.source, sessionSources),
      or(isNull(botProfiles.id), ne(botProfiles.status, 'deleting')),
      statusCond,
      sourceCond,
      agentCond,
      sessionIdsCond,
      activityCond,
    ))
    .orderBy(desc(sessions.updatedAt)).all();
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

async function fetchHitMessages(messageIds: string[], readClient: () => DbClient): Promise<Map<string, { clientId: string; agentMeta: string | null }>> {
  if (messageIds.length === 0) return new Map();
  const rows = await readClient().drizzle
    .select({ id: messages.id, clientId: messages.clientId, agentMeta: messages.agentMeta })
    .from(messages)
    .where(inArray(messages.id, messageIds)).all();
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
  readClient: () => DbClient,
): Promise<T[]> {
  if (results.length === 0) return results;
  const sessionIds = results.map((item) => item.session.id);
  const [countMap, tagRows] = await Promise.all([
    fetchMessageCounts(readClient().drizzle, sessionIds),
    (async () => readClient().drizzle
      .select({ sessionId: sessionTaskTags.sessionId, tag: taskTags })
      .from(sessionTaskTags)
      .innerJoin(taskTags, eq(taskTags.id, sessionTaskTags.tagId))
      .where(inArray(sessionTaskTags.sessionId, sessionIds)).all())(),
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
