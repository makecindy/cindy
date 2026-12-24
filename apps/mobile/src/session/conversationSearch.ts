import { isSearchableSession, isTaskListSession } from '@cindy/maker-shared/session-identity';
import { isSharedTaskPeer, type SharedTaskListItem } from '@cindy/device-link';
import type { HomeDeviceRosterState } from './homeDeviceRosterPublisher';
import { indexOwnedSharedHomeSessions, isSharedHomeSession } from './sharedHomeGroup';
import {
  enforceExplicitConversationSearchResponse,
  foldConversationSearchCase,
  matchExplicitConversationSearchText,
  parseConversationSearchQuery,
  conversationSearchResultKey,
  conversationSearchStatusScope,
  createConversationSearchSessionFilter,
  emptyConversationSearchResponse,
  filterResultsByRequestFilters,
  mergeConversationSearchFanout,
  remoteIndexedSearchIgnoredWorkingDirs,
  remoteConversationSearchRequest,
  stampRemoteSearchResponse,
  type ConversationSearchAgentFilter,
  type ConversationSearchLastActivityFilter,
  type ConversationSearchRequest,
  type ConversationSearchResponse,
  type ConversationSearchResultItem,
  type ConversationSearchSessionSummary,
  type ConversationSearchStatusFilter,
} from '@cindy/maker-shared/conversation-search';
import { matchesPluginSessionSource } from '@cindy/maker-shared/mcp-apps';
import { stripTrailingPathSeparators } from '@cindy/maker-shared/path-text';
import { resolveProjectAliasForSessions, type ProjectAliasDisplayIndex } from '@cindy/maker-shared/project-alias-sync';
import {
  remoteSessionDisplayTitle,
  sessionRowMessagePreview,
  toRemoteSessionListItem,
  type RemoteSessionListItem,
} from '@cindy/maker-shared/session-list';
import type { DeviceAccessState } from '@cindy/maker-shared/device-list';
import { collapseWorktreeDirForGrouping, sessionTaskProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { parsePluginSessionSource, type PluginSessionSource } from '@cindy/maker-shared/mcp-apps';
import { mobilePresentationLocalizer } from '@/i18n/presentationLocalizer';
import { createMobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { deviceMirrorCleanupDisposition } from '@/device-link/presenceDevices';
import { buildDeviceIdentity, resolveCanonicalDeviceId, type DeviceIdentityIndex, type MobileHomeDeviceLike, type MobileHomeSessionLike } from '@cindy/maker-shared/mobile-home';
import type { RemoteSession } from '@/session/types';

export const CONVERSATION_SEARCH_LIMIT = 24;

export type ConversationSearchInvoke = <T>(
  deviceId: string,
  channel: string,
  args?: unknown[],
  options?: { preSend?: () => void },
) => Promise<T>;

export interface ConversationSearchDeviceOrigin {
  deviceId: string;
  deviceName: string | null;
  reachable: boolean;
  physicalOnly?: boolean;
  workingDirs?: string[] | null;
}

export interface ConversationSearchDeviceModel {
  canOpen: boolean;
  deviceId: string;
  name: string | null;
  state: DeviceAccessState;
}

export function conversationSearchOriginsFromDeviceModels(
  devices: readonly ConversationSearchDeviceModel[],
  options: {
    selectedDeviceId?: string | null;
    unresponsiveDeviceIds?: ReadonlySet<string>;
  } = {},
): ConversationSearchDeviceOrigin[] {
  const selectedDeviceId = options.selectedDeviceId ?? null;
  const unresponsiveDeviceIds = options.unresponsiveDeviceIds;
  const targets = devices.filter(item =>
    (!selectedDeviceId || item.deviceId === selectedDeviceId) && deviceMirrorCleanupDisposition(item.state) !== 'hard');
  return targets.map((item) => ({
    deviceId: item.deviceId,
    deviceName: item.name,
    reachable: item.canOpen && !unresponsiveDeviceIds?.has(item.deviceId),
  }));
}

interface HomeSearchDeviceScope {
  selectedDeviceId?: string | null;
  revokedDeviceIds: ReadonlySet<string>;
  identity?: DeviceIdentityIndex;
}

export function homeSearchProjectsReady(input: {
  deviceIdentityCacheReady: boolean;
  hasSyncedOnce: boolean;
  directoryBudgetObservedExpired: boolean;
}): boolean {
  return input.deviceIdentityCacheReady && input.hasSyncedOnce && !input.directoryBudgetObservedExpired;
}

export function homeSearchDeviceIdentity(devices: readonly MobileHomeDeviceLike[], sessions: readonly MobileHomeSessionLike[]) {
  return buildDeviceIdentity(devices, sessions.flatMap(session =>
    !CINDY_MAKE_ENABLED && isCindyMakeSource(session.source) ? [] :
      [{ deviceId: session.deviceLinkDeviceId, name: session.deviceLinkDeviceName }]));
}

function homeSearchDeviceKey(
  session: Pick<MobileHomeSessionLike, 'canonicalDeviceId' | 'deviceLinkDeviceId' | 'deviceLinkDeviceName'>,
  scope?: HomeSearchDeviceScope,
  matchDisplayScope?: 'display',
): string | undefined {
  const { canonicalDeviceId, deviceLinkDeviceId: physicalId, deviceLinkDeviceName } = session;
  const original = canonicalDeviceId ?? physicalId;
  if (!scope) return original ?? undefined;
  const { identity, revokedDeviceIds, selectedDeviceId } = scope;
  if ((physicalId && revokedDeviceIds.has(physicalId)) || (canonicalDeviceId && revokedDeviceIds.has(canonicalDeviceId))) {
    return undefined;
  }
  const displayed = identity && !isSharedTaskPeer(physicalId)
    ? resolveCanonicalDeviceId(physicalId, deviceLinkDeviceName, identity) : physicalId;
  if (displayed && revokedDeviceIds.has(displayed)) return undefined;
  if (matchDisplayScope && identity && selectedDeviceId && selectedDeviceId !== displayed) return undefined;
  if (selectedDeviceId && selectedDeviceId !== physicalId && selectedDeviceId !== canonicalDeviceId
    && selectedDeviceId !== displayed) return undefined;
  return displayed && displayed !== physicalId ? displayed : original ?? undefined;
}

export function cachedHomeSearchOrigins(
  sessions: readonly Pick<RemoteSession, 'canonicalDeviceId' | 'deviceLinkDeviceId' | 'deviceLinkDeviceName'>[],
  devices: readonly ConversationSearchDeviceModel[],
  options: HomeSearchDeviceScope & {
    rosterState: HomeDeviceRosterState;
    budgetExpired: boolean;
  },
): ConversationSearchDeviceOrigin[] {
  if (options.budgetExpired || (options.rosterState !== 'none' && options.rosterState !== 'partial')) return [];
  const knownDevices = new Set(devices.map(device => device.deviceId));
  const origins = new Map<string, ConversationSearchDeviceOrigin>();
  for (const session of sessions) {
    const physicalId = session.deviceLinkDeviceId;
    const deviceId = homeSearchDeviceKey(session, options);
    if (!deviceId || isSharedTaskPeer(physicalId)) continue;
    if (knownDevices.has(deviceId) || (physicalId && knownDevices.has(physicalId))) continue;
    if (!origins.has(deviceId)) origins.set(deviceId, {
      deviceId, deviceName: session.deviceLinkDeviceName ?? null, reachable: false,
    });
  }
  return [...origins.values()];
}

export interface SearchConversationsAcrossDevicesDeps {
  projectAliases?: ProjectAliasDisplayIndex;
  invoke: ConversationSearchInvoke;
  getCachedSessions: () => readonly RemoteSession[];
  listKnownSessions?: (deviceId: string) => readonly RemoteSession[];
  isDeviceUnresponsive?: (deviceId: string) => boolean;
  isCurrent?: () => boolean;
  onProgress?: (page: ConversationSearchResponse) => void;
}

export function isConversationSearchChannelNotAllowed(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : String(error);
  return `${typeof code === 'string' ? code : ''} ${message}`.includes('CHANNEL_NOT_ALLOWED');
}

export function sessionBelongsToDevice(
  session: Pick<RemoteSession, 'canonicalDeviceId' | 'deviceLinkDeviceId'>,
  deviceId: string,
): boolean {
  return (session.canonicalDeviceId ?? session.deviceLinkDeviceId) === deviceId;
}

export async function searchConversationsAcrossDevices(
  origins: readonly ConversationSearchDeviceOrigin[],
  request: ConversationSearchRequest,
  deps: SearchConversationsAcrossDevicesDeps,
): Promise<ConversationSearchResponse> {
  const query = request.query.trim();
  if (!query || origins.length === 0 || deps.isCurrent?.() === false) {
    return emptyConversationSearchResponse(query);
  }

  const keywordRequest: ConversationSearchRequest = {
    ...request,
    query,
    limit: request.limit ?? CONVERSATION_SEARCH_LIMIT,
    semanticMode: 'keyword',
  };

  const pages: (ConversationSearchResponse | null)[] = origins.map(() => null);
  let merged = emptyConversationSearchResponse(query);
  await Promise.all(origins.map(async (origin, index) => {
    const page = await searchOneDevice(origin, keywordRequest, deps);
    if (deps.isCurrent?.() === false) return;
    pages[index] = page;
    merged = mergeDevicePages(origins, pages, keywordRequest, deps);
    deps.onProgress?.(merged);
  }));
  return merged;
}

function mergeDevicePages(
  origins: readonly ConversationSearchDeviceOrigin[],
  pages: readonly (ConversationSearchResponse | null)[],
  keywordRequest: ConversationSearchRequest,
  deps: SearchConversationsAcrossDevicesDeps,
): ConversationSearchResponse {
  const query = keywordRequest.query;
  const present = pages.filter((page): page is ConversationSearchResponse => page != null);
  if (deps.projectAliases?.size && !parseConversationSearchQuery(query).explicit) {
    const existingKeys = new Set(present.flatMap((page) => page.results.map(conversationSearchResultKey)));
    const foldedAliasQuery = foldConversationSearchCase(query);
    const aliasMatches = deps.getCachedSessions().filter((session) => {
      if (existingKeys.has(conversationSearchSessionCacheKey(session)) || session.workspaceKind !== 'project') {
        return false;
      }
      const alias = resolveProjectAliasForSessions([session], deps.projectAliases);
      return alias != null && foldConversationSearchCase(alias).includes(foldedAliasQuery);
    });
    for (const origin of origins) present.push(searchCachedDeviceSessions(
      origin, requestForOrigin(origin, keywordRequest), aliasMatches, deps.projectAliases,
    ));
  }
  if (present.length === 0) return emptyConversationSearchResponse(query);

  const known = new Map<string, RemoteSession>();
  for (const { deviceId } of origins) {
    for (const row of deps.listKnownSessions?.(deviceId) ?? []) {
      known.set(`${deviceId}:${row.id}`, row);
    }
  }
  const status = conversationSearchStatusScope(keywordRequest);
  return mergeConversationSearchFanout(
    present.map(page => filterResultsByRequestFilters({
      ...page,
      results: page.results.filter(item => {
        const cached = cachedSessionForSearchResult(item, known);
        return isSearchableSession(cached ? {
          status: item.session.status,
          orcaRole: cached.orcaRole ?? item.session.orcaRole,
          orcaRemoteLead: cached.orcaRemoteLead,
        } : item.session, status);
      }),
    }, keywordRequest)),
    keywordRequest.limit ?? CONVERSATION_SEARCH_LIMIT,
    keywordRequest.sortBy ?? 'relevance',
  );
}

async function searchOneDevice(
  origin: ConversationSearchDeviceOrigin,
  request: ConversationSearchRequest,
  deps: SearchConversationsAcrossDevicesDeps,
): Promise<ConversationSearchResponse | null> {
  if (deps.isCurrent?.() === false) return null;
  const unresponsive = deps.isDeviceUnresponsive?.(origin.deviceId) === true;
  if (!origin.reachable || unresponsive) {
    return searchCachedDeviceSessions(origin, requestForOrigin(origin, request), deps.getCachedSessions());
  }

  try {
    const maker = createMobileMakerTransport({
      deviceId: origin.deviceId,
      invoke: deps.isCurrent ? (deviceId, channel, args) => deps.invoke(deviceId, channel, args, {
        preSend: () => {
          if (deps.isCurrent?.() === false) throw new Error('Conversation search superseded');
        },
      }) : deps.invoke,
    });
    const deviceRequest = requestForOrigin(origin, request);
    const raw = await maker.searchConversations(remoteConversationSearchRequest(deviceRequest));
    if (deps.isCurrent?.() === false) return null;
    if (remoteIndexedSearchIgnoredWorkingDirs(raw, deviceRequest.filters?.workingDirs)) {
      return searchCachedDeviceSessions(origin, deviceRequest, deps.getCachedSessions());
    }
    return finalizeRemotePage(raw, origin, deviceRequest, deps);
  } catch (error) {
    if (deps.isCurrent?.() === false) return null;
    return searchCachedDeviceSessions(origin, requestForOrigin(origin, request), deps.getCachedSessions());
  }
}

function finalizeRemotePage(
  response: ConversationSearchResponse,
  origin: ConversationSearchDeviceOrigin,
  request: ConversationSearchRequest,
  deps: Pick<SearchConversationsAcrossDevicesDeps, 'getCachedSessions'>,
): ConversationSearchResponse {
  const selected = request.filters?.pluginSource;
  const needsPluginIdentity = Array.isArray(selected) && selected.length > 0;
  const indexed = needsPluginIdentity && Array.isArray(response?.results)
    ? {
        ...response,
        results: response.results.filter((item) => {
          const session = item?.session;
          return session?.source === 'plugin-page' && typeof session.id === 'string' && session.id.trim().length > 0
            && (session.pluginSession === undefined || parsePluginSessionSource(session.pluginSession) !== undefined);
        }),
      }
    : response;
  const verified = stampRemoteSearchResponse(enforceExplicitConversationSearchResponse(indexed, request), {
    deviceId: origin.deviceId,
    deviceName: origin.deviceName,
  });
  return filterResultsByRequestFilters(
    needsPluginIdentity ? withCachedPluginIdentities(verified, origin.deviceId, deps) : verified,
    request,
  );
}

function withCachedPluginIdentities(
  page: ConversationSearchResponse,
  deviceId: string,
  deps: Pick<SearchConversationsAcrossDevicesDeps, 'getCachedSessions'>,
): ConversationSearchResponse {
  const missing = new Set(page.results.filter(({ session }) => session.pluginSession === undefined).map(({ session }) => session.id));
  if (!missing.size) return page;
  const evidence = new Map<string, PluginSessionSource | null>();
  for (const row of deps.getCachedSessions()) {
    if (!missing.has(row.id) || !sessionBelongsToDevice(row, deviceId)) continue;
    const source = row.source === 'plugin-page' ? parsePluginSessionSource(row.pluginSession) ?? null : null;
    const previous = evidence.get(row.id);
    if (previous === undefined) evidence.set(row.id, source);
    else if (previous?.instanceId !== source?.instanceId) evidence.set(row.id, null);
  }
  return {
    ...page,
    results: page.results.map((item) => {
      const pluginSession = item.session.pluginSession === undefined ? evidence.get(item.session.id) : null;
      return pluginSession ? { ...item, session: { ...item.session, pluginSession } } : item;
    }),
  };
}

export function searchCachedDeviceSessions(
  origin: ConversationSearchDeviceOrigin,
  request: ConversationSearchRequest,
  sessions: readonly RemoteSession[],
  projectAliases?: ProjectAliasDisplayIndex,
): ConversationSearchResponse {
  const trimmedQuery = request.query.trim();
  if (!trimmedQuery) return emptyConversationSearchResponse('');

  const foldedQuery = foldConversationSearchCase(trimmedQuery);
  const parsed = parseConversationSearchQuery(trimmedQuery);
  const matches = parsed.explicit
    ? (text: string) => !!matchExplicitConversationSearchText(text, parsed)
    : (text: string) => foldConversationSearchCase(text).includes(foldedQuery);
  const hits: ConversationSearchResultItem[] = [];
  const status = conversationSearchStatusScope(request);
  sessions.forEach((session, index) => {
    if (!CINDY_MAKE_ENABLED && isCindyMakeSource(session.source)) return;
    if (!sessionBelongsToDevice(session, origin.deviceId) || !isSearchableSession(session, status)) return;
    if (origin.physicalOnly && session.deviceLinkDeviceId !== origin.deviceId) return;
    if (!matchesPluginSessionSource(session, request.filters?.pluginSource)) return;
    const alias = !parsed.explicit && projectAliases && (session.companion?.taskProjectDir || session.workspaceKind === 'project')
      ? resolveProjectAliasForSessions([session], projectAliases, origin.deviceId) : undefined;
    const titleHit = matches(remoteSessionDisplayTitle(session, request.unnamedLabel))
      || (session.source === 'plugin-page' && session.pluginSession && matches(session.pluginSession.name))
      || (alias && matches(alias));
    const contentHit = matches(sessionRowMessagePreview(session) ?? '');
    if (!titleHit && !contentHit) return;
    hits.push({
      session: sessionToSearchSummary(session, origin),
      matchKind: titleHit && contentHit ? 'both' : titleHit ? 'title' : 'content',
      titleMatchIndices: [],
      titleScore: null,
      contentHit: null,
      contentHits: [],
      rankScore: 1_000_000 - index,
    });
  });

  return filterResultsByRequestFilters(
    {
      query: request.query.trim(),
      results: hits,
      vectorUsed: false,
      vectorSkipReason: null,
      poolCapped: parsed.explicit,
    },
    request,
  );
}

function sessionToSearchSummary(
  session: RemoteSession,
  origin: ConversationSearchDeviceOrigin,
): ConversationSearchSessionSummary {
  return {
    id: session.id,
    ...(session.pluginSession ? { pluginSession: session.pluginSession } : {}),
    title: session.title,
    tags: session.tags,
    workingDir: session.workingDir,
    projectDir: session.projectDir,
    ...(session.companion?.taskProjectDir ? { taskProjectDir: session.companion.taskProjectDir } : {}),
    workspaceKind: session.workspaceKind,
    agentKind: session.agentKind === 'codex' || session.agentKind === 'pi' ? session.agentKind : 'cc',
    status: session.status,
    source: session.source ?? null,
    orcaRole: session.orcaRole === 'lead' || session.orcaRole === 'worker' ? session.orcaRole : null,
    parentSessionId: session.parentSessionId ?? null,
    userSendAt: session.userSendAt,
    updatedAt: session.updatedAt,
    createdAt: session.createdAt,
    _count: { messages: session._count?.messages ?? 0 },
    deviceLinkDeviceId: origin.deviceId,
    deviceLinkDeviceName: origin.deviceName ?? session.deviceLinkDeviceName ?? null,
  };
}

export type ConversationSearchListItem = RemoteSessionListItem & {
  searchFocusClientId?: string;
  searchCompanion?: ConversationSearchSessionSummary['companion'];
  searchProjectDir?: string | null;
  searchLocallyCached: boolean;
};

export function conversationSearchSessionCacheKey(
  session: Pick<RemoteSession, 'id'> & {
    canonicalDeviceId?: string | null;
    deviceLinkDeviceId?: string | null;
  },
): string {
  return `${session.canonicalDeviceId ?? session.deviceLinkDeviceId ?? 'local'}:${session.id}`;
}

export function conversationSearchAllowsLocalWrites(item: object): boolean {
  return !('searchLocallyCached' in item);
}

export function cachedSessionForSearchResult(
  item: ConversationSearchResultItem,
  sessionsByCacheKey: ReadonlyMap<string, RemoteSession>,
): RemoteSession | undefined {
  const deviceId = item.session.deviceLinkDeviceId;
  if (!deviceId) return undefined;
  return sessionsByCacheKey.get(`${deviceId}:${item.session.id}`);
}

export function toSearchListItem(
  item: ConversationSearchResultItem,
  now: number,
  unnamedLabel?: string,
  cached?: RemoteSession,
): ConversationSearchListItem {
  const deviceId = item.session.deviceLinkDeviceId ?? cached?.deviceLinkDeviceId;
  const stamped = cached
    ? {
        ...cached,
        status: item.session.status,
        tags: item.session.tags ?? cached.tags,
        pluginSession: item.session.pluginSession ?? cached.pluginSession,
        canonicalDeviceId: deviceId ?? cached.canonicalDeviceId,
        deviceLinkDeviceId: deviceId,
        deviceLinkDeviceName: item.session.deviceLinkDeviceName ?? cached.deviceLinkDeviceName,
      }
    : {
        id: item.session.id,
        title: item.session.title,
        tags: item.session.tags,
        pluginSession: item.session.pluginSession,
        workingDir: item.session.workingDir,
        projectDir: item.session.projectDir,
        workspaceKind: item.session.workspaceKind,
        agentKind: item.session.agentKind,
        status: item.session.status,
        source: item.session.source ?? null,
        orcaRole: item.session.orcaRole,
        userSendAt: item.session.userSendAt,
        updatedAt: item.session.updatedAt,
        createdAt: item.session.createdAt,
        model: '',
        _count: item.session._count,
        deviceLinkDeviceId: item.session.deviceLinkDeviceId,
        deviceLinkDeviceName: item.session.deviceLinkDeviceName,
      };
  const listItem = toRemoteSessionListItem(
    stamped,
    now,
    undefined,
    0,
    item.contentHit?.preview ?? cached?.preview ?? null,
    null,
    unnamedLabel,
    mobilePresentationLocalizer,
  );
  const searchFocusClientId = item.contentHit?.messageClientId?.trim();
  return {
    ...listItem,
    ...(item.session.companion ? {
      title: `${item.session.companion.name} · ${listItem.title}`,
      searchCompanion: item.session.companion,
    } : {}),
    searchProjectDir: sessionTaskProjectDirectory(item.session),
    searchLocallyCached: !!cached,
    ...(searchFocusClientId ? { searchFocusClientId } : {}),
  };
}

function requestForOrigin(
  origin: ConversationSearchDeviceOrigin,
  request: ConversationSearchRequest,
): ConversationSearchRequest {
  if (!origin.workingDirs?.length) return request;
  return {
    ...request,
    filters: {
      ...request.filters,
      workingDirs: origin.workingDirs,
    },
  };
}

export type ConversationSearchProjectSelection = 'all' | string[];

export interface ConversationSearchProjectOption {
  count: number;
  deviceId: string;
  deviceName: string | null;
  key: string;
  physicalProjects?: { deviceId: string; key: string }[];
  title: string;
  workingDir: string;
}

export function shouldReplaceListWithSearchResults(
  query: string,
  status: 'idle' | 'searching' | 'ready',
): boolean {
  return query.trim().length > 0 && status !== 'idle';
}

export function conversationSearchStatusFilter(
  status: string | undefined,
): ConversationSearchStatusFilter {
  if (status === 'active' || status === 'archived' || status === 'all') return status;
  return 'all';
}

export function conversationSearchActiveFilterCount(input: {
  agentKind?: ConversationSearchAgentFilter;
  lastActivity?: ConversationSearchLastActivityFilter;
  lockedWorkingDirs?: string[] | null;
  projectSelection?: ConversationSearchProjectSelection;
  status?: ConversationSearchStatusFilter;
}): number {
  let count = 0;
  if ((input.status ?? 'all') !== 'all') count += 1;
  if ((input.agentKind ?? 'all') !== 'all') count += 1;
  if ((input.lastActivity ?? 'all') !== 'all') count += 1;
  if (!input.lockedWorkingDirs?.length && input.projectSelection && input.projectSelection !== 'all') {
    count += 1;
  }
  return count;
}

export function nextConversationSearchProjectSelection(
  prev: ConversationSearchProjectSelection,
  projectKey: string,
): ConversationSearchProjectSelection {
  if (prev === 'all') return [projectKey];
  if (prev.includes(projectKey)) {
    const next = prev.filter((key) => key !== projectKey);
    return next.length > 0 ? next : 'all';
  }
  return [...prev, projectKey];
}

export function reconcileConversationSearchProjectSelection(
  selection: ConversationSearchProjectSelection,
  visibleKeys: readonly string[],
): ConversationSearchProjectSelection {
  if (selection === 'all') return 'all';
  const visible = new Set(visibleKeys);
  const next = selection.filter((key) => visible.has(key));
  if (next.length === selection.length && next.length > 0) return selection;
  return next.length > 0 ? next : 'all';
}

export function conversationSearchWorkingDirs(input: {
  lockedWorkingDirs?: string[] | null;
}): string[] | null {
  if (input.lockedWorkingDirs?.length) return [...input.lockedWorkingDirs];
  return null;
}

export function selectedProjectDirectories(
  selection: string[],
  projects: readonly ConversationSearchProjectOption[],
  target: 'indexed' | 'home',
) {
  const selected = new Set(selection);
  const dirsByDevice = new Map<string, string[]>();
  for (const project of projects) {
    for (const { deviceId, key } of project.physicalProjects ?? [project]) {
      if (!selected.has(key) || (target === 'indexed' && deviceId !== project.deviceId)) continue;
      const dirs = dirsByDevice.get(deviceId) ?? [];
      if (!dirs.includes(project.workingDir)) dirs.push(project.workingDir);
      dirsByDevice.set(deviceId, dirs);
    }
  }
  return dirsByDevice;
}

export function scopedConversationSearchOrigins(
  origins: readonly ConversationSearchDeviceOrigin[],
  selection: ConversationSearchProjectSelection,
  projects: readonly ConversationSearchProjectOption[],
): ConversationSearchDeviceOrigin[] {
  if (selection === 'all') return [...origins];
  const dirsByDevice = selectedProjectDirectories(selection, projects, 'indexed');
  const physicalOnly = projects.some(project => project.physicalProjects);
  return origins.flatMap((origin) => {
    const dirs = dirsByDevice.get(origin.deviceId);
    if (!dirs?.length) return [];
    return [{ ...origin, workingDirs: dirs, ...(physicalOnly && { physicalOnly }) }];
  });
}

export function createHomeSearchSessionFilter(
  origins: readonly ConversationSearchDeviceOrigin[],
  filters: Pick<NonNullable<ConversationSearchRequest['filters']>, 'agentKind' | 'lastActivity' | 'status'>,
  now: number,
  sharing: {
    owned?: readonly SharedTaskListItem[];
    projects: ConversationSearchProjectSelection;
    projectOptions?: readonly ConversationSearchProjectOption[];
    cachedOrigins?: readonly ConversationSearchDeviceOrigin[];
    deviceScope?: HomeSearchDeviceScope;
  },
): (session: MobileHomeSessionLike) => boolean {
  const ownedKeys = indexOwnedSharedHomeSessions(sharing.owned ?? []);
  const filtersByDevice = new Map([...origins, ...(sharing.cachedOrigins ?? [])].map(({ deviceId, workingDirs }) => [
    deviceId, createConversationSearchSessionFilter({ ...filters, workingDirs }, now),
  ]));
  const projectFilters = sharing.projects !== 'all' && sharing.projectOptions
    ? new Map([...selectedProjectDirectories(sharing.projects, sharing.projectOptions, 'home')].map(([id, workingDirs]) => [
      id, createConversationSearchSessionFilter({ workingDirs }, now),
    ]))
    : null;
  const sharedFilter = sharing.projects === 'all'
    ? createConversationSearchSessionFilter(filters, now)
    : null;
  return (session) => {
    const deviceId = homeSearchDeviceKey(session, sharing.deviceScope);
    if (!deviceId) return false;
    const deviceFilter = filtersByDevice.get(deviceId);
    if (deviceFilter) {
      const physicalId = session.deviceLinkDeviceId;
      if (projectFilters && (!physicalId || !projectFilters.get(physicalId)?.(session))) return false;
      return deviceFilter(session);
    }
    if (sharedFilter && isSharedHomeSession(session, ownedKeys)) return sharedFilter(session);
    return false;
  };
}

export function listConversationSearchProjects(
  sessions: readonly Pick<RemoteSession, 'canonicalDeviceId' | 'deviceLinkDeviceId' | 'deviceLinkDeviceName' | 'orcaRole' | 'orcaRemoteLead' | 'workingDir' | 'projectDir' | 'companion' | 'workspaceKind' | 'remoteHostId'>[],
  deviceIds?: ReadonlySet<string>,
  projectAliases?: ProjectAliasDisplayIndex,
  deviceScope?: HomeSearchDeviceScope,
): ConversationSearchProjectOption[] {
  const byKey = new Map<string, ConversationSearchProjectOption>();
  const groupedSessions = new Map<string, typeof sessions[number][]>();
  for (const session of sessions) {
    if (!isTaskListSession(session) || (deviceScope && !session.deviceLinkDeviceId)) continue;
    const deviceId = homeSearchDeviceKey(session, deviceScope, 'display');
    if (!deviceId || (deviceIds && !deviceIds.has(deviceId))) continue;
    if (session.workspaceKind === 'dialogue' && !session.companion?.taskProjectDir) continue;
    const workingDir = stripTrailingPathSeparators(sessionTaskProjectDirectory(session)?.trim() ?? '');
    if (!workingDir || (isTeammateProjectPath(workingDir) && !session.companion?.taskProjectDir)) continue;
    const dirKey = collapseWorktreeDirForGrouping(workingDir) ?? workingDir;
    const key = `${deviceId}:${dirKey}`;
    const group = groupedSessions.get(key) ?? [];
    group.push(session);
    groupedSessions.set(key, group);
    const existing = byKey.get(key);
    if (existing) {
      existing.count += 1;
      continue;
    }
    byKey.set(key, {
      count: 1,
      deviceId,
      deviceName: session.deviceLinkDeviceName ?? null,
      key,
      title: conversationSearchProjectTitle(dirKey),
      workingDir: dirKey,
    });
  }
  for (const [key, project] of byKey) {
    const members = groupedSessions.get(key) ?? [];
    if (deviceScope) {
      const physicalIds = new Set(members.flatMap(row => row.deviceLinkDeviceId ? [row.deviceLinkDeviceId] : []));
      project.physicalProjects = [...physicalIds].map(deviceId => ({ deviceId, key: `${deviceId}:${project.workingDir}` }));
    }
    if (projectAliases) project.title = resolveProjectAliasForSessions(members, projectAliases) ?? project.title;
  }
  return [...byKey.values()].sort((a, b) => (
    a.title.localeCompare(b.title) || a.deviceId.localeCompare(b.deviceId) || a.key.localeCompare(b.key)
  ));
}

function conversationSearchProjectTitle(workingDir: string): string {
  const trimmed = stripTrailingPathSeparators(workingDir);
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || workingDir;
}
