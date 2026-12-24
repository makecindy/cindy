import { conversationSearchPluginSource, createConversationSearchDirectoryFilter } from '@cindy/maker-shared/conversation-search';
import type { PluginSessionFilter } from '@cindy/maker-shared/mcp-apps';
import { useRetainedHomeState, type HomeViewSession } from './homeViewSession';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { unresponsiveDevicesStore } from '@/device-link/unresponsiveDevicesStore';
import {
  CONVERSATION_SEARCH_LIMIT,
  conversationSearchActiveFilterCount,
  conversationSearchWorkingDirs,
  reconcileConversationSearchProjectSelection,
  scopedConversationSearchOrigins,
  searchConversationsAcrossDevices,
  cachedSessionForSearchResult,
  conversationSearchSessionCacheKey,
  toSearchListItem,
  type ConversationSearchDeviceOrigin,
  type ConversationSearchListItem,
  type ConversationSearchProjectOption,
  type ConversationSearchProjectSelection,
} from '@/session/conversationSearch';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { RemoteSessionListItem } from '@/session/sessionList';
import { useStableCallback } from '@/hooks/useStableCallback';
import { useStableValue } from '@/utils/useStableValue';
import type { ProjectAliasDisplayIndex } from '@cindy/maker-shared/project-alias-sync';
import type {
  ConversationSearchAgentFilter,
  ConversationSearchLastActivityFilter,
  ConversationSearchSortBy,
  ConversationSearchStatusFilter,
  ConversationSearchResponse,
} from '@cindy/maker-shared/conversation-search';

export const CONVERSATION_SEARCH_DEBOUNCE_MS = 250;

export type ConversationSearchStatus = 'idle' | 'searching' | 'ready';

export function useConversationSearchStatusFilter(retainedState?: HomeViewSession) {
  return useRetainedHomeState<ConversationSearchStatusFilter>(retainedState, 'search.statusFilter', 'all');
}

export function useConversationSearch({
  origins,
  enabled,
  retainedState,
  lockedWorkingDirs,
  projects,
  projectsReady = true,
  projectAliases,
  pluginSources,
}: {
  origins: readonly ConversationSearchDeviceOrigin[];
  enabled: boolean;
  retainedState?: HomeViewSession;
  lockedWorkingDirs?: string[] | null;
  projects?: readonly ConversationSearchProjectOption[];
  projectsReady?: boolean;
  projectAliases?: ProjectAliasDisplayIndex;
  pluginSources?: PluginSessionFilter;
}): {
  query: string;
  setQuery: (value: string) => void;
  status: ConversationSearchStatus;
  poolCapped: boolean;
  results: ConversationSearchListItem[];
  canOpenSession: (item: RemoteSessionListItem) => boolean;
  sortBy: ConversationSearchSortBy;
  setSortBy: (value: ConversationSearchSortBy) => void;
  statusFilter: ConversationSearchStatusFilter;
  setStatusFilter: (value: ConversationSearchStatusFilter) => void;
  agentFilter: ConversationSearchAgentFilter;
  setAgentFilter: (value: ConversationSearchAgentFilter) => void;
  lastActivityFilter: ConversationSearchLastActivityFilter;
  setLastActivityFilter: (value: ConversationSearchLastActivityFilter) => void;
  projectSelection: ConversationSearchProjectSelection;
  physicalProjectSelection: ConversationSearchProjectSelection;
  setProjectSelection: (value: ConversationSearchProjectSelection) => void;
  lockedWorkingDirs: string[] | null;
  activeFilterCount: number;
  scopedOrigins: readonly ConversationSearchDeviceOrigin[];
  resetFilters: () => void;
} {
  const { invoke } = useDeviceLinkActions();
  const pluginSource = useMemo(() => conversationSearchPluginSource(pluginSources), [pluginSources]);
  const { t } = useTranslation();
  const [query, setQuery] = useRetainedHomeState(retainedState, 'search.query', '');
  const [status, setStatus] = useState<ConversationSearchStatus>('idle');
  const [results, setResults] = useState<ConversationSearchListItem[]>([]);
  const [poolCapped, setPoolCapped] = useState(false);
  const [sortBy, setSortBy] = useRetainedHomeState<ConversationSearchSortBy>(retainedState, 'search.sortBy', 'relevance');
  const [statusFilter, setStatusFilter] = useConversationSearchStatusFilter(retainedState);
  const [agentFilter, setAgentFilter] = useRetainedHomeState<ConversationSearchAgentFilter>(retainedState, 'search.agentFilter', 'all');
  const [lastActivityFilter, setLastActivityFilter] =
    useRetainedHomeState<ConversationSearchLastActivityFilter>(retainedState, 'search.lastActivityFilter', 'all');
  const [physicalProjectSelection, setPhysicalProjectSelection] =
    useRetainedHomeState<ConversationSearchProjectSelection>(retainedState, 'search.projectSelection', 'all');
  const requestSeq = useRef(0);
  const unnamedLabel = t('session.menu.unnamedTitle');
  const projectKeys = useMemo(() => new Map(
    (projects ?? []).map(project => [project.key, project.physicalProjects?.map(member => member.key) ?? [project.key]]),
  ), [projects]);
  const projectSelection = useMemo(() => {
    if (physicalProjectSelection === 'all' || !projectKeys.size) return physicalProjectSelection;
    const selected = new Set(physicalProjectSelection);
    return [...projectKeys].filter(([, keys]) => keys.some(key => selected.has(key))).map(([key]) => key);
  }, [physicalProjectSelection, projectKeys]);
  const setProjectSelection = useStableCallback((next: ConversationSearchProjectSelection) => {
    if (next === 'all') return setPhysicalProjectSelection('all');
    setPhysicalProjectSelection(previous => {
      const selected = new Set(previous === 'all' ? [] : previous);
      return next.flatMap(key => {
        const keys = projectKeys.get(key) ?? [];
        const retained = keys.filter(id => selected.has(id));
        return retained.length ? retained : keys;
      });
    });
  });
  const lockedDirs = useMemo(
    () => (lockedWorkingDirs?.length ? [...lockedWorkingDirs] : null),
    [lockedWorkingDirs?.join('|') ?? ''],
  );
  const scopedOrigins = useStableValue(
    useMemo(
      () =>
        (lockedDirs
          ? [...origins]
          : scopedConversationSearchOrigins(origins, physicalProjectSelection, projects ?? [])
        )
          .map((origin) => ({
            ...origin,
            workingDirs: origin.workingDirs ? [...origin.workingDirs].sort() : null,
          }))
          .sort((a, b) => a.deviceId.localeCompare(b.deviceId)),
      [lockedDirs, origins, physicalProjectSelection, projects],
    ),
    (a, b) => JSON.stringify(a) === JSON.stringify(b),
  );
  const inDeviceScope = useMemo(() => {
    const directories = new Map(scopedOrigins.map(origin => [
      origin.deviceId, createConversationSearchDirectoryFilter(origin.workingDirs),
    ]));
    return (item: RemoteSessionListItem & Pick<ConversationSearchListItem, 'searchProjectDir'>) =>
      directories.get(item.session.deviceLinkDeviceId ?? '')?.(item.searchProjectDir) ?? false;
  }, [scopedOrigins]);
  const visibleResults = useMemo(() => results.filter(inDeviceScope), [results, inDeviceScope]);
  const currentScope = useRef(inDeviceScope);
  useLayoutEffect(() => {
    currentScope.current = inDeviceScope;
  }, [inDeviceScope]);
  const canOpenSession = useCallback((item: RemoteSessionListItem) =>
    !('searchLocallyCached' in item) || currentScope.current(item), []);

  useEffect(() => {
    if (!projects || !projectsReady) return;
    const visible = [...projectKeys.values()].flat();
    setPhysicalProjectSelection(current => reconcileConversationSearchProjectSelection(current, visible));
  }, [projects, projectsReady, projectKeys, setPhysicalProjectSelection]);

  const workingDirs = useMemo(
    () => conversationSearchWorkingDirs({ lockedWorkingDirs: lockedDirs }),
    [lockedDirs],
  );
  const activeFilterCount = conversationSearchActiveFilterCount({
    agentKind: agentFilter,
    lastActivity: lastActivityFilter,
    lockedWorkingDirs: lockedDirs,
    projectSelection,
    status: statusFilter,
  });
  const resetFilters = useCallback(() => {
    setStatusFilter('all');
    setAgentFilter('all');
    setLastActivityFilter('all');
    setProjectSelection('all');
  }, [setAgentFilter, setLastActivityFilter, setProjectSelection, setStatusFilter]);

  useLayoutEffect(() => {
    const trimmed = query.trim();
    setPoolCapped(false);
    if (!enabled || !trimmed) {
      requestSeq.current += 1;
      setStatus('idle');
      setResults([]);
      return;
    }

    setStatus('searching');
    const seq = ++requestSeq.current;
    const isCurrent = () => seq === requestSeq.current;
    const publishResults = (page: ConversationSearchResponse) => {
      if (!isCurrent()) return;
      setPoolCapped(page.poolCapped);
      const now = Date.now();
      const cachedByKey = new Map(
        remoteSessionStore.getSessions().map((session) => [
          conversationSearchSessionCacheKey(session),
          session,
        ]),
      );
      setResults(page.results.map((item) => (
        toSearchListItem(item, now, unnamedLabel, cachedSessionForSearchResult(item, cachedByKey))
      )));
    };
    const timer = setTimeout(() => {
      void searchConversationsAcrossDevices(
        scopedOrigins,
        {
          query: trimmed,
          limit: CONVERSATION_SEARCH_LIMIT,
          semanticMode: 'keyword',
          sortBy,
          unnamedLabel,
          filters: {
            ...(pluginSource && { pluginSource }),
            agentKind: agentFilter,
            lastActivity: lastActivityFilter,
            status: statusFilter,
            workingDirs,
          },
        },
        {
          invoke,
          isCurrent,
          onProgress: publishResults,
          getCachedSessions: () => remoteSessionStore.getSessions(),
          listKnownSessions: deviceId => remoteSessionStore.getDeviceSessions(deviceId),
          projectAliases,
          isDeviceUnresponsive: (deviceId) => unresponsiveDevicesStore.has(deviceId),
        },
      ).then((page) => {
        if (!isCurrent()) return;
        publishResults(page);
        setStatus('ready');
      }).catch(() => {
        if (seq !== requestSeq.current) return;
        setResults([]);
        setStatus('ready');
      });
    }, CONVERSATION_SEARCH_DEBOUNCE_MS);

    return () => {
      requestSeq.current += 1;
      clearTimeout(timer);
    };
  }, [
    agentFilter,
    enabled,
    invoke,
    lastActivityFilter,
    pluginSource,
    scopedOrigins,
    query,
    sortBy,
    statusFilter,
    unnamedLabel,
    workingDirs,
    projectAliases,
  ]);

  return {
    query,
    setQuery,
    status,
    poolCapped,
    results: visibleResults,
    canOpenSession,
    sortBy,
    setSortBy,
    statusFilter,
    setStatusFilter,
    agentFilter,
    setAgentFilter,
    lastActivityFilter,
    setLastActivityFilter,
    projectSelection,
    physicalProjectSelection,
    setProjectSelection,
    lockedWorkingDirs: lockedDirs,
    activeFilterCount,
    scopedOrigins,
    resetFilters,
  };
}
