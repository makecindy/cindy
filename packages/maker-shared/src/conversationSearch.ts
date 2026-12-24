import { isSearchableSession } from './sessionIdentity.js';
import { matchesPluginSessionSource } from './mcpApps.js';
import type { TaskTag } from './taskTags.js';
import { projectDraftSessionTitle } from './sessionTitle.js';
import { collapseWorktreeDirForGrouping, sessionTaskProjectDirectory } from './worktreePaths.js';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from './cindyMakeFeature.js';

function tokenizeConversationSearchQuery(query: string): string[] {
  const parts: string[] = [];
  let i = 0;
  let noDoubleQuote = false;
  let noCurlyClose = false;
  while (i < query.length) {
    const ch = query[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '"' && !noDoubleQuote) {
      const end = query.indexOf('"', i + 1);
      if (end >= 0) {
        parts.push(query.slice(i, end + 1));
        i = end + 1;
        continue;
      }
      noDoubleQuote = true;
    } else if (ch === '“' && !noCurlyClose) {
      const end = query.indexOf('”', i + 1);
      if (end >= 0) {
        parts.push(query.slice(i, end + 1));
        i = end + 1;
        continue;
      }
      noCurlyClose = true;
    }
    let end = i + 1;
    while (end < query.length && !/\s/.test(query[end]!)) end += 1;
    parts.push(query.slice(i, end));
    i = end;
  }
  return parts;
}

export function parseConversationSearchQuery(query: string) {
  const parts: string[] = tokenizeConversationSearchQuery(query);
  const all = parts.includes('+');
  const terms = parts.filter((part) => part !== '+').map((raw) => {
    const quoted = (raw.startsWith('"') && raw.endsWith('"') && raw.length > 1)
      || (raw.startsWith('“') && raw.endsWith('”'));
    return { raw, text: quoted ? raw.slice(1, -1) : raw, quoted };
  }).filter((term) => term.text.length > 0);
  return { all, terms, explicit: all || parts.some((part) => /^".*"$|^“.*”$/u.test(part)) };
}

export function foldConversationSearchCase(text: string): string {
  return text.toLowerCase().replace(/\u03c2/g, '\u03c3');
}

export function setConversationSearchAll(query: string, all: boolean): string {
  const { terms } = parseConversationSearchQuery(query);
  return `${all ? '+ ' : ''}${terms.map((term) => term.raw).join(' ')}`;
}

export function matchExplicitConversationSearchText(
  text: string,
  parsed: ReturnType<typeof parseConversationSearchQuery>,
): { score: number; indices: number[] } | null {
  const indices = new Set<number>();
  let matched = 0;
  for (const term of parsed.terms) {
    const expression = term.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const hit = new RegExp(expression, 'iu').exec(text);
    if (!hit) continue;
    matched++;
    for (let offset = 0; offset < hit[0].length; offset++) indices.add(hit.index + offset);
  }
  if (!matched || (parsed.all && matched !== parsed.terms.length)) return null;
  return { score: matched, indices: [...indices].sort((a, b) => a - b) };
}

export type ConversationSearchAgentKind = 'cc' | 'codex' | 'pi' | 'acp';
export type ConversationSearchWorkspaceKind = 'project' | 'dialogue';
export type ConversationSearchSessionStatus = 'active' | 'archived' | 'deleted';
export type ConversationSearchOrcaRole = 'lead' | 'worker';
export type ConversationSearchMessageRole =
  | 'user'
  | 'assistant'
  | 'tool_use'
  | 'tool_result'
  | 'ask_user'
  | 'plan_review'
  | 'thinking';

export interface ConversationSearchRequest {
  query: string;
  limit?: number;
  sortBy?: ConversationSearchSortBy;
  semanticMode?: ConversationSearchSemanticMode;
  filters?: ConversationSearchFilters;
  includeArchived?: boolean;
  unnamedLabel?: string;
}

export type ConversationSearchSortBy = 'relevance' | 'activityDesc' | 'activityAsc';
export type ConversationSearchSemanticMode = 'hybrid' | 'keyword';
export type ConversationSearchStatusFilter = 'active' | 'archived' | 'all';

export function conversationSearchStatusScope(
  request: Pick<ConversationSearchRequest, 'filters' | 'includeArchived'>,
): ConversationSearchStatusFilter {
  const status = request.filters?.status;
  if (status === 'active' || status === 'archived' || status === 'all') return status;
  return request.includeArchived === false ? 'active' : 'all';
}
export type ConversationSearchAgentFilter = 'all' | ConversationSearchAgentKind;
export type ConversationSearchLastActivityFilter = 'all' | '1d' | '3d' | '7d' | '30d';

export type ConversationSearchPluginSource = 'ordinary' | 'plugins' | string[];

export function conversationSearchPluginSource(
  filter: import('./mcpApps.js').PluginSessionFilter | undefined,
): ConversationSearchPluginSource | undefined {
  if (filter === 'all' || filter === undefined) return undefined;
  return Array.isArray(filter) ? filter.map(source => source.instanceId) : filter;
}

export interface ConversationSearchFilters {
  pluginSource?: ConversationSearchPluginSource;
  status?: ConversationSearchStatusFilter;
  agentKind?: ConversationSearchAgentFilter;
  lastActivity?: ConversationSearchLastActivityFilter;
  sessionIds?: string[] | null;
  workingDirs?: string[] | null;
  projectTasksOnly?: boolean;
}

export type ConversationSearchMatchKind = 'title' | 'content' | 'both';

export interface ConversationSearchSessionSummary {
  pluginSession?: import('./mcpApps.js').PluginSessionSource;
  tags?: TaskTag[];
  id: string;
  title: string;
  workingDir: string | null;
  projectDir?: string | null;
  taskProjectDir?: string;
  workspaceKind: ConversationSearchWorkspaceKind;
  agentKind: ConversationSearchAgentKind;
  status: ConversationSearchSessionStatus;
  source?: string | null;
  orcaRole?: ConversationSearchOrcaRole | null;
  parentSessionId?: string | null;
  companion?: {
    id: string;
    name: string;
    role: 'canonical' | 'history' | 'channel';
    readOnly: boolean;
  };
  userSendAt: string | null;
  updatedAt: string;
  createdAt: string;
  _count: { messages: number };
  deviceLinkDeviceId?: string | null;
  deviceLinkDeviceName?: string | null;
}

export interface ConversationSearchContentHit {
  messageId: string;
  messageClientId: string;
  role: ConversationSearchMessageRole;
  createdAt: string;
  snippet: string | null;
  preview: string;
  score: number;
  ftsRank: number | null;
  vectorRank: number | null;
}

export interface ConversationSearchResultItem {
  session: ConversationSearchSessionSummary;
  matchKind: ConversationSearchMatchKind;
  titleMatchIndices: number[];
  titleScore: number | null;
  contentHit: ConversationSearchContentHit | null;
  contentHits: ConversationSearchContentHit[];
  rankScore: number;
}

export function conversationSearchTitle(title: string, unnamedLabel?: string | null): string {
  return projectDraftSessionTitle(title, unnamedLabel);
}

export interface ConversationSearchResponse {
  querySyntaxVersion?: 1;
  query: string;
  results: ConversationSearchResultItem[];
  vectorUsed: boolean;
  vectorSkipReason: string | null;
  poolCapped: boolean;
  remoteResults?: ConversationSearchResultItem[];
}

export function enforceExplicitConversationSearchResponse<Item extends ConversationSearchResultItem>(
  response: Omit<ConversationSearchResponse, 'results' | 'remoteResults'> & { results: Item[]; remoteResults?: Item[] },
  request: Pick<ConversationSearchRequest, 'query' | 'unnamedLabel'>,
) {
  const parsed = parseConversationSearchQuery(request.query);
  if (!parsed.explicit || response.querySyntaxVersion === 1) return response;
  const results = response.results.flatMap((item): Item[] => {
    const title = matchExplicitConversationSearchText(item.session.source === 'plugin-page'
      ? item.session.title : conversationSearchTitle(item.session.title, request.unnamedLabel), parsed)
      ?? (item.session.pluginSession && matchExplicitConversationSearchText(item.session.pluginSession.name, parsed));
    const sourceHits = item.contentHits?.length ? item.contentHits : item.contentHit ? [item.contentHit] : [];
    const contentHits = sourceHits.filter((hit) => [hit.preview, hit.snippet?.replace(/<\/?mark>/g, '')]
      .some((text) => text != null && matchExplicitConversationSearchText(text, parsed)));
    if (!title && !contentHits.length) return [];
    return [{ ...item, matchKind: title ? contentHits.length ? 'both' : 'title' : 'content',
      titleMatchIndices: title?.indices ?? [], titleScore: title?.score ?? null,
      contentHits, contentHit: contentHits[0] ?? null }];
  });
  return { ...response, results, vectorUsed: false, poolCapped: true };
}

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
const REMOTE_CONVERSATION_SEARCH_LIMIT = 50;

export function emptyConversationSearchResponse(query = ''): ConversationSearchResponse {
  return {
    query,
    results: [],
    vectorUsed: false,
    vectorSkipReason: null,
    poolCapped: false,
  };
}

export function remoteConversationSearchRequest(
  request: ConversationSearchRequest,
): ConversationSearchRequest {
  return CINDY_MAKE_ENABLED ? request : { ...request, limit: REMOTE_CONVERSATION_SEARCH_LIMIT };
}

export function stampRemoteSearchResponse(
  response: ConversationSearchResponse,
  device: { deviceId: string; deviceName?: string | null },
): ConversationSearchResponse {
  const results = Array.isArray(response?.results) ? response.results : [];
  return {
    ...(response?.querySyntaxVersion != null ? { querySyntaxVersion: response.querySyntaxVersion } : {}),
    query: response?.query ?? '',
    vectorUsed: response?.vectorUsed === true,
    vectorSkipReason: response?.vectorSkipReason ?? null,
    poolCapped: response?.poolCapped === true,
    results: results.map((item) => ({
      ...item,
      session: {
        ...item.session,
        deviceLinkDeviceId: device.deviceId,
        deviceLinkDeviceName: device.deviceName ?? item.session.deviceLinkDeviceName ?? null,
      },
    })),
  };
}

export function conversationSearchResultKey(item: ConversationSearchResultItem): string {
  return `${item.session.deviceLinkDeviceId ?? 'local'}:${item.session.id}`;
}

export function remoteResultsFromFanoutPages(
  pages: readonly ConversationSearchResponse[],
): ConversationSearchResultItem[] {
  const byKey = new Map<string, ConversationSearchResultItem>();
  for (const page of pages) {
    for (const item of page.results) {
      if (!CINDY_MAKE_ENABLED && isCindyMakeSource(item.session.source)) continue;
      if (!item.session.deviceLinkDeviceId) continue;
      const key = conversationSearchResultKey(item);
      const existing = byKey.get(key);
      if (!existing || item.rankScore > existing.rankScore) {
        byKey.set(key, item);
      }
    }
  }
  return [...byKey.values()];
}

export function mergeConversationSearchFanout(
  pages: readonly ConversationSearchResponse[],
  limit: number,
  sortBy: ConversationSearchSortBy = 'relevance',
): ConversationSearchResponse {
  const byKey = new Map<string, ConversationSearchResultItem>();
  for (const page of pages) {
    for (const item of page.results) {
      if (!CINDY_MAKE_ENABLED && isCindyMakeSource(item.session.source)) continue;
      const key = conversationSearchResultKey(item);
      const existing = byKey.get(key);
      if (!existing || item.rankScore > existing.rankScore) {
        byKey.set(key, item);
      }
    }
  }

  const results = [...byKey.values()]
    .sort((a, b) => compareSearchResults(a, b, sortBy))
    .slice(0, Math.max(1, limit));

  return {
    query: pages[0]?.query ?? '',
    results,
    vectorUsed: pages.some((page) => page.vectorUsed),
    vectorSkipReason: pages.find((page) => page.vectorSkipReason)?.vectorSkipReason ?? null,
    poolCapped: pages.some((page) => page.poolCapped),
  };
}

export function remoteIndexedSearchIgnoredWorkingDirs(
  response: ConversationSearchResponse,
  workingDirs: string[] | null | undefined,
): boolean {
  const allowed = normalizeWorkingDirSet(workingDirs);
  if (allowed == null) return false;
  const results = Array.isArray(response?.results) ? response.results : [];
  return results.some((item) => !matchesWorkingDirSet(sessionTaskProjectDirectory(item.session), allowed));
}

export function filterResultsByWorkingDirs(
  response: ConversationSearchResponse,
  workingDirs: string[] | null | undefined,
): ConversationSearchResponse {
  return filterResultsByRequestFilters(response, { filters: { workingDirs } });
}

export function filterResultsByRequestFilters(
  response: ConversationSearchResponse,
  request: Pick<ConversationSearchRequest, 'filters' | 'includeArchived'>,
): ConversationSearchResponse {
  const status = conversationSearchStatusScope(request);
  const matches = createConversationSearchSessionFilter({ ...request.filters, status });
  return { ...response, results: response.results.filter((item) => matches(item.session) && isSearchableSession(item.session, status)) };
}

export function createConversationSearchDirectoryFilter(workingDirs: string[] | null | undefined) {
  const allowedDirs = normalizeWorkingDirSet(workingDirs);
  return (dir: string | null | undefined) => matchesWorkingDirSet(dir, allowedDirs);
}

export function createConversationSearchSessionFilter(
  filters: ConversationSearchRequest['filters'] = {},
  now = Date.now(),
) {
  const matchesDirectory = createConversationSearchDirectoryFilter(filters.workingDirs);
  const activityCutoff = cutoffForLastActivity(filters.lastActivity ?? 'all', now);
  const status = filters.status ?? 'all';
  const agentKind = filters.agentKind ?? 'all';
  return (session: Parameters<typeof sessionTaskProjectDirectory>[0] & Parameters<typeof matchesPluginSessionSource>[0] & {
    status: string;
    agentKind: string;
    userSendAt?: string | null;
    updatedAt: string;
  }): boolean => {
    if (!CINDY_MAKE_ENABLED && isCindyMakeSource(session.source)) return false;
    if (!matchesPluginSessionSource(session, filters.pluginSource)) return false;
    if (!matchesDirectory(sessionTaskProjectDirectory(session))) return false;
    if (!matchesStatus(session.status, status)) return false;
    if (agentKind !== 'all' && (session.source === 'plugin-page' || session.agentKind !== agentKind)) return false;
    return activityCutoff === null || sessionActivityMs(session) >= activityCutoff;
  };
}

function normalizeWorkingDirForGrouping(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (trimmed === '') return null;

  const withoutLongPathPrefix = stripWindowsLongPathPrefix(trimmed);
  const needsWindowsSeparatorRewrite =
    isWindowsPathLike(trimmed) || isWindowsPathLike(withoutLongPathPrefix);
  let out = needsWindowsSeparatorRewrite
    ? withoutLongPathPrefix.replace(/\\/g, '/')
    : withoutLongPathPrefix;
  while (out.length > 1 && out.endsWith('/')) {
    if (/^[A-Za-z]:\/$/.test(out)) break;
    out = out.slice(0, -1);
  }
  const collapsed = collapseWorktreeDirForGrouping(out);
  return isWindowsPathLike(collapsed) ? collapsed.toLowerCase() : collapsed;
}

function stripWindowsLongPathPrefix(value: string): string {
  if (value.startsWith('\\\\?\\UNC\\')) return `\\\\${value.slice('\\\\?\\UNC\\'.length)}`;
  if (value.startsWith('\\\\?\\')) return value.slice('\\\\?\\'.length);
  return value;
}

function isWindowsPathLike(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('//');
}

function normalizeWorkingDirSet(value: string[] | null | undefined): Set<string> | null {
  if (value == null || !Array.isArray(value)) return null;
  const out = new Set<string>();
  for (const item of value) {
    const normalized = normalizeWorkingDirForGrouping(item);
    if (normalized) out.add(normalized);
  }
  return out.size > 0 ? out : null;
}

function matchesWorkingDirSet(
  workingDir: string | null | undefined,
  allowed: Set<string> | null,
): boolean {
  if (allowed == null) return true;
  const key = normalizeWorkingDirForGrouping(workingDir);
  return key != null && allowed.has(key);
}

function matchesStatus(
  status: ConversationSearchSessionStatus | string,
  filter: ConversationSearchStatusFilter,
): boolean {
  if (status === 'deleted') return false;
  if (filter === 'all') return status === 'active' || status === 'archived';
  return status === filter;
}

function cutoffForLastActivity(lastActivity: ConversationSearchLastActivityFilter, now: number): number | null {
  if (lastActivity === 'all') return null;
  return now - LAST_ACTIVITY_DAY_COUNTS[lastActivity] * DAY_MS;
}

function sessionActivityMs(
  session: { userSendAt?: string | null; updatedAt: string },
): number {
  return Math.max(parseActivityMs(session.userSendAt), parseActivityMs(session.updatedAt));
}

function parseActivityMs(value: string | null | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

function compareSearchResults(
  a: ConversationSearchResultItem,
  b: ConversationSearchResultItem,
  sortBy: ConversationSearchSortBy,
): number {
  if (sortBy === 'activityDesc') {
    return sessionActivityMs(b.session) - sessionActivityMs(a.session) || relevanceCompare(a, b);
  }
  if (sortBy === 'activityAsc') {
    return sessionActivityMs(a.session) - sessionActivityMs(b.session) || relevanceCompare(a, b);
  }
  return relevanceCompare(a, b);
}

function relevanceCompare(
  a: ConversationSearchResultItem,
  b: ConversationSearchResultItem,
): number {
  const groupA = a.matchKind === 'title' || a.matchKind === 'both' ? 1 : 0;
  const groupB = b.matchKind === 'title' || b.matchKind === 'both' ? 1 : 0;
  return (
    groupB - groupA ||
    b.rankScore - a.rankScore ||
    sessionActivityMs(b.session) - sessionActivityMs(a.session) ||
    a.session.id.localeCompare(b.session.id)
  );
}
