import { useOrcaQuestionRows } from '@/session/useOrcaQuestionRows';
import { TaskSnoozeSheet } from '@/session/TaskSnoozeSheet';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { getSelfHostedRelayRouteGeneration, subscribeSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import { observeDeviceSideChats } from '@/session/runningSideChats';
import { readHomeSessionList } from '@/session/homeDeviceSync';
import { readTeammateTasks } from '@/session/readTeammateTasks';
import { EarlierTasksFooter } from '@/session/EarlierTasksFooter';
import { firstRemoteTaskPage, type RemoteTaskPages } from '@/session/remoteTaskPages';
import { deviceDisplayName } from '@/device-link/deviceName';
import { Redirect, useIsFocused, useLocalSearchParams, useRouter } from 'expo-router';
import { useHeaderHeight } from 'expo-router/react-navigation';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useSharedValue } from 'react-native-reanimated';
import {
  AppState,
  RefreshControl,
  SectionList,
  StyleSheet,
  View,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { ConnectionBanner, useShowConnectionBanner } from '@/components/ConnectionBanner';
import { AgentNetRefusalBanner } from '@/device-link/AgentNetRefusalBanner';
import { resolveVisibleConnectionError } from '@/components/connectionBannerVisibility';
import { useLocalNetworkStatus } from '@/device-link/localNetworkStatus';
import { useUnresponsiveDevices } from '@/device-link/unresponsiveDevicesStore';
import { goBackGuarded } from '@/utils/backGuard';
import { useGuardedPush } from '@/utils/useGuardedPush';
import { mapContentEqual } from '@/utils/valueEquality';
import { useStableValue } from '@/utils/useStableValue';
import {
  MainWindowActionGroup,
  MainWindowEmptyState,
  RemoteListSyncingPlaceholder,
} from '@/components/MobilePrimitives';
import {
  SimpleStackHeader,
  simpleScrollInsetProps,
  simpleScrollScreenSafeAreaEdges,
  usesNativeStackHeader,
} from '@/platform/chrome';
import { buildMainWindowLayout } from '@/components/mainWindowLayout';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { formatRemoteError } from '@/device-link/remoteStatus';
import { withTransientRemoteRetry } from '@/device-link/remoteRetry';
import { useRemoteSyncTask } from '@/device-link/remoteSyncTask';
import { useDeviceSessionListVersionSync } from '@/session/useDeviceSessionListVersionSync';
import { useRemoteProjectAliases } from '@/session/remoteProjectAliases';
import { resolveMobileProjectRouteTitle } from '@/session/projectAliasPresentation';
import {
  automationGroupKey,
  buildRemoteSessionSections,
  deviceSessionEmptyState,
  type RemoteAutomationSessionGroup,
  type RemoteSessionListItem,
  type RemoteSessionScheduleInfo,
  type RemoteSessionStatusFilter,
} from '@/session/sessionList';
import { serializeNewSessionDeviceOptions } from '@/session/newSession';
import { ConversationSearchFilterSheet } from '@/session/ConversationSearchFilterSheet';
import { useConversationSearchFilterMenu } from '@/session/useConversationSearchFilterMenu';
import { HomePullRefreshControl } from '@/session/HomePullRefreshControl';
import { HomeSearchBar } from '@/session/HomeSearchBar';
import {
  listConversationSearchProjects,
  shouldReplaceListWithSearchResults,
} from '@/session/conversationSearch';
import { useConversationSearch } from '@/session/useConversationSearch';
import { selectVisibleDeviceSessions, sessionMatchesProjectDir } from '@/session/mobileHome';
import { HomeListViewportContext, HomeSessionRow } from '@/session/HomeSurface';
import { useTeammateRoster } from '@/session/useTeammateRoster';
import { createDisclosureListCell, ListDisclosureScope, useListDisclosureTransition } from '@/session/listDisclosureTransition';
import { RenameSessionModal } from '@/session/RenameSessionModal';
import { SessionOptionsPresenter } from '@/session/SessionOptionsExpoSheet';
import { SwipeableSessionRow, type SessionSwipeControls } from '@/session/SwipeableSessionRow';
import type { SessionSwipeAction } from '@/session/swipeRowRegistry';
import { useSessionListActions } from '@/session/useSessionListActions';
import { useMobileMakerTransport } from '@/device-link/useMobileMakerTransport';
import {
  isPluginEngineSessionKind,
  prefetchControlledPluginEngineIcons,
  prefetchPluginEngineIcons,
} from '@/session/pluginEngines';
import {
  RemoteSessionStoreSubscriptionGate,
  remoteSessionStore,
  useRemoteMessageVersion,
  useRemoteSessions,
  useRemoteHomeStatusVersion,
} from '@/session/remoteSessionStore';
import {
  applyRemoteScheduleTimingsToIndex,
  remoteScheduleEventStore,
  useRemoteScheduleEventSnapshot,
  useRemoteScheduleMirrorInvalidations,
} from '@/scheduler/remoteScheduleEvents';
import {
  invalidateOfflineScheduleIndexFailureFor,
  invalidateRunningSessionScheduleEntries,
  isCurrentSessionScheduleIndex,
  loadSharedSessionScheduleIndex,
} from '@/session/scheduleIndex';
import { shouldShowCachedHistoryNotice, shouldSuppressRemoteListEmptyState } from '@/session/sessionEmptyState';
import type { RemoteSession } from '@/session/types';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { spacing } from '@/theme/tokens';

const LIST_LIMIT = 200;
type RemoteListStatusFilter = Extract<RemoteSessionStatusFilter, 'active' | 'archived' | 'all'>;

export default function DeviceDetailScreen() {
  const params = useLocalSearchParams<{
    deviceId?: string;
    workingDir?: string;
    automationGroupKey?: string;
  }>();
  const deviceId = readRouteString(params.deviceId);
  const hasScope = Boolean(
    readRouteString(params.workingDir) || readRouteString(params.automationGroupKey),
  );
  const screenFocused = useIsFocused();
  const scrollY = useSharedValue(0);
  const { height: viewportHeight } = useWindowDimensions();
  const viewport = useMemo(() => ({ scrollY, viewportHeight }), [scrollY, viewportHeight]);
  if (!hasScope) {
    return (
      <Redirect
        href={deviceId
          ? { pathname: '/devices/manage/[deviceId]', params: { deviceId } }
          : '/'}
      />
    );
  }
  return (
    <RemoteSessionStoreSubscriptionGate enabled={screenFocused}>
      <HomeListViewportContext.Provider value={viewport}>
        <DeviceDetailScreenContent />
      </HomeListViewportContext.Provider>
    </RemoteSessionStoreSubscriptionGate>
  );
}

const DeviceListCell = createDisclosureListCell();

function DeviceDetailScreenContent() {
  const viewport = useContext(HomeListViewportContext);
  const screenFocused = useIsFocused();
  useTeammateRoster(screenFocused);
  const screenFocusedRef = useRef(screenFocused);
  screenFocusedRef.current = screenFocused;
  const [appStateActive, setAppStateActive] = useState(AppState.currentState === 'active');
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => setAppStateActive(state === 'active'));
    return () => subscription.remove();
  }, []);
  const canLoadScheduleIndex = useCallback(() => screenFocusedRef.current && AppState.currentState === 'active', []);
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t, i18n: i18nInstance } = useTranslation();
  const params = useLocalSearchParams<{
    deviceId: string;
    deviceName?: string;
    name?: string;
    workingDir?: string;
    projectName?: string;
    automationGroupKey?: string;
    automationName?: string;
    automationWorkingDir?: string;
    automationSessionIds?: string;
    statusFilter?: string;
    search?: string;
  }>();
  const deviceId = readRouteString(params.deviceId) ?? '';
  const deviceName = deviceDisplayName(deviceId, readRouteString(params.name) ?? readRouteString(params.deviceName));
  const projectWorkingDir = readRouteString(params.workingDir);
  const routeProjectName = readRouteString(params.projectName);
  const automationScopeKey = readRouteString(params.automationGroupKey);
  const automationScopeName = readRouteString(params.automationName);
  const automationScopeDir = readRouteString(params.automationWorkingDir);
  const automationScopeSessionIds = useMemo(
    () => parseSessionIdsParam(readRouteString(params.automationSessionIds)),
    [params.automationSessionIds],
  );
  const router = useRouter();
  const guardedPush = useGuardedPush();
  const { width: screenWidth } = useWindowDimensions();
  const { connectionEpoch, connectionIssue, getPresenceAvailability, getSubscriptionIdentity, invoke, status, subscribe, unsubscribe } = useDeviceLink();
  const ownerGeneration = useSyncExternalStore(subscribeMobileAuthOwner, getMobileAuthOwner).generation;
  const relayGeneration = useSyncExternalStore(subscribeSelfHostedRelayRoute, getSelfHostedRelayRouteGeneration);
  useEffect(() => {
    if (!screenFocused || !appStateActive || !deviceId || status !== 'online') return;
    return observeDeviceSideChats(invoke, deviceId);
  }, [screenFocused, appStateActive, deviceId, status, invoke, connectionEpoch, ownerGeneration, relayGeneration]);
  const localNetworkStatus = useLocalNetworkStatus();
  const maker = useMobileMakerTransport(deviceId);
  const scheduleEventSnapshot = useRemoteScheduleEventSnapshot(deviceId);
  const scheduleMirrorInvalidations = useRemoteScheduleMirrorInvalidations();
  const allSessions = useRemoteSessions();
  const projectAliases = useRemoteProjectAliases();
  const homeStatusVersion = useRemoteHomeStatusVersion();
  const isOrcaLeadVisible = useCallback((row: RemoteSession) =>
    (row.canonicalDeviceId ?? row.deviceLinkDeviceId) === deviceId
    && (!projectWorkingDir || sessionMatchesProjectDir(row, projectWorkingDir)), [deviceId, projectWorkingDir]);
  const { pendingInteractionIndex, visibleWorkerIds, workerTargets } =
    useOrcaQuestionRows(allSessions, homeStatusVersion, isOrcaLeadVisible);
  const sessions = useMemo(
    () => selectVisibleDeviceSessions(allSessions, deviceId, projectWorkingDir, visibleWorkerIds),
    [allSessions, deviceId, projectWorkingDir, visibleWorkerIds],
  );
  const hasLocalPluginTasks = sessions.some((session) =>
    (session.deviceLinkDeviceId === deviceId || (session.source !== 'plugin-page' && session.canonicalDeviceId === deviceId))
    && session.status === 'active' && isPluginEngineSessionKind(session.agentKind) && !session.agentDeviceId);
  const remotePluginAgentIdsKey = [...new Set(sessions
    .filter((session) =>
      (session.deviceLinkDeviceId === deviceId || (session.source !== 'plugin-page' && session.canonicalDeviceId === deviceId))
      && session.status === 'active'
      && isPluginEngineSessionKind(session.agentKind)
      && !!session.agentDeviceId
      && session.agentDeviceId !== deviceId)
    .map((session) => session.agentDeviceId!))].sort().join('\n');
  useEffect(() => {
    if (!screenFocused || !appStateActive || status !== 'online') return;
    if (hasLocalPluginTasks) void prefetchPluginEngineIcons(deviceId, maker);
    if (remotePluginAgentIdsKey) {
      for (const agentDeviceId of remotePluginAgentIdsKey.split('\n')) {
        void prefetchControlledPluginEngineIcons(deviceId, agentDeviceId, invoke);
      }
    }
  }, [hasLocalPluginTasks, remotePluginAgentIdsKey, screenFocused, appStateActive, status, deviceId, maker, invoke]);
  const projectName = useMemo(() => resolveMobileProjectRouteTitle({
    deviceId,
    workingDir: projectWorkingDir,
    routeTitle: routeProjectName,
    sessions,
    projectAliases,
  }), [deviceId, projectAliases, projectWorkingDir, routeProjectName, sessions]);
  const messageVersion = useRemoteMessageVersion();

  const statusFilter = parseRouteStatusFilter(readRouteString(params.statusFilter));
  const requestedListFilter = automationScopeKey ? 'all' : remoteListStatusFilter(statusFilter);
  const includeScheduleHistory = !!automationScopeKey;
  const listQueryScope = useMemo(
    () => ({ deviceId, filter: requestedListFilter, includeScheduleHistory }),
    [deviceId, requestedListFilter, includeScheduleHistory],
  );
  const listQueryScopeRef = useRef<typeof listQueryScope | null>(listQueryScope);
  useLayoutEffect(() => {
    listQueryScopeRef.current = listQueryScope;
    return () => { listQueryScopeRef.current = null; };
  }, [listQueryScope]);
  const [syncedListQueryScope, setSyncedListQueryScope] = useState<typeof listQueryScope | null>(null);
  const [searchOpen, setSearchOpen] = useState(() => readRouteString(params.search) === '1');
  const [searchFilterOpen, setSearchFilterOpen] = useState(false);
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useLayoutEffect(() => { setError(null); }, [listQueryScope]);
  const unresponsiveDevices = useUnresponsiveDevices();
  const deviceUnresponsive = !!deviceId && unresponsiveDevices.has(deviceId);
  const effectiveError = resolveVisibleConnectionError(error, deviceUnresponsive);
  const showCachedHistoryNotice = localNetworkStatus !== 'unavailable'
    && shouldShowCachedHistoryNotice(status, getPresenceAvailability(deviceId));
  const initialTaskPagesRef = useRef(projectWorkingDir && !automationScopeKey && status === 'online'
    && localNetworkStatus !== 'unavailable' && !deviceUnresponsive && !showCachedHistoryNotice
    ? remoteSessionStore.getDeviceTaskPages(deviceId) : undefined);
  const searchOrigins = useMemo(() => (deviceId ? [{
    deviceId,
    deviceName,
    reachable: !deviceUnresponsive,
  }] : []), [deviceId, deviceName, deviceUnresponsive]);
  const searchProjects = useMemo(
    () => listConversationSearchProjects(sessions, deviceId ? new Set([deviceId]) : undefined, projectAliases),
    [deviceId, sessions, projectAliases],
  );
  const indexedSearch = useConversationSearch({
    enabled: !automationScopeKey && !!deviceId,
    lockedWorkingDirs: projectWorkingDir ? [projectWorkingDir] : null,
    origins: searchOrigins,
    projects: searchProjects,
    projectAliases,
  });
  const searchQuery = indexedSearch.query;
  const setSearchQuery = indexedSearch.setQuery;
  const searchFilterA11y = t('devices.list.search.filterAria', {
    agent: t(`devices.list.search.filter.agent.${indexedSearch.agentFilter}`),
    lastActivity: t(`devices.list.search.filter.lastActivity.${indexedSearch.lastActivityFilter}`),
    projects: projectWorkingDir
      ? (projectName ?? projectWorkingDir)
      : indexedSearch.projectSelection === 'all'
        ? t('devices.list.search.filter.allProjects')
        : t('devices.list.search.filter.selectedProjects', { count: indexedSearch.projectSelection.length }),
    sort: t(`devices.list.search.filter.sort.${indexedSearch.sortBy}`),
    status: t(`devices.list.search.filter.status.${indexedSearch.statusFilter}`),
  });
  const searchFilterMenu = useConversationSearchFilterMenu({
    activeCount: indexedSearch.activeFilterCount,
    agentKind: indexedSearch.agentFilter,
    lastActivity: indexedSearch.lastActivityFilter,
    lockedProjects: !!projectWorkingDir,
    onAgentKindChange: indexedSearch.setAgentFilter,
    onLastActivityChange: indexedSearch.setLastActivityFilter,
    onProjectsChange: indexedSearch.setProjectSelection,
    onReset: indexedSearch.resetFilters,
    onSortChange: indexedSearch.setSortBy,
    onStatusChange: indexedSearch.setStatusFilter,
    projectSelection: indexedSearch.projectSelection,
    projects: searchProjects,
    sortBy: indexedSearch.sortBy,
    status: indexedSearch.statusFilter,
  });
  const showConnectionBanner = useShowConnectionBanner(status, error, connectionIssue, deviceUnresponsive);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [expandedAutomationGroups, setExpandedAutomationGroups] = useState<string[]>([]);
  const [scheduleIndex, setScheduleIndex] = useState<Map<string, RemoteSessionScheduleInfo>>(
    () => new Map(),
  );
  const disclosure = useListDisclosureTransition();
  const runDisclosure = disclosure.run;
  const animateListChange = useCallback((apply: () => void) => runDisclosure(apply, { nested: true }), [runDisclosure]);
  const {
    snoozeSessionTarget, confirmSnooze, closeSnooze, handleSnoozeClosed,
    actionSheetSession,
    allowMenuFork,
    allowMenuMarkUnread,
    closeRenameSession,
    confirmRenameSession,
    handleSessionSheetAction,
    handleSessionSheetClosed,
    renameSessionDraft,
    renameSessionTarget,
    sessionSwipeControls,
    setActionSheetSession,
    setRenameSessionDraft,
    swipeRegistry,
  } = useSessionListActions({
    animateListChange, preferredRpcDeviceId: deviceId,
    isDeviceOffline: () => deviceUnresponsive,
    forkNavigation: screenFocused && deviceId ? { scope: deviceId, open: child => guardedPush({
      pathname: '/sessions/[sessionId]', params: { sessionId: child.id, deviceId, deviceName },
    }) } : undefined,
  });

  useEffect(() => {
    if (!deviceId || !scheduleMirrorInvalidations.has(deviceId)) return;
    setScheduleIndex((current) => invalidateRunningSessionScheduleEntries(
      current,
      sessions.map((session) => session.id),
    ));
  }, [deviceId, scheduleMirrorInvalidations, sessions]);

  const syncSessions = useCallback(async () => {
    if (!deviceId) return;
    const owner = getMobileAuthOwner();
    const isCurrentQuery = () => listQueryScopeRef.current === listQueryScope && isMobileAuthOwnerCurrent(owner);
    if (!isCurrentQuery()) return;
    setLoading(true);
    setError(null);
    try {
      const mutationEpoch = remoteSessionStore.captureDeviceSessionListMutationEpoch(deviceId);
      const initialPages = initialTaskPagesRef.current;
      initialTaskPagesRef.current = undefined;
      const { list, pages, subscription, sideChatCountOrder } = await withTransientRemoteRetry(async () => {
        const previousSubscription = getSubscriptionIdentity?.(deviceId, ['sessions']);
        await subscribe(`device:${deviceId}`, deviceId, ['sessions']);
        const subscription = getSubscriptionIdentity?.(deviceId, ['sessions']);
        const isCurrentList = () => isCurrentQuery() && getSubscriptionIdentity?.(deviceId, ['sessions']) === subscription;
        if (initialPages?.expandedAt && initialPages.filter === requestedListFilter
          && previousSubscription === subscription && isCurrentList()
          && remoteSessionStore.getDeviceTaskPages(deviceId) === initialPages) {
          return { list: null, pages: initialPages, subscription };
        }
        const pages: RemoteTaskPages = { filter: requestedListFilter, cursors: [], legacy: false };
        const sideChatCountOrder = remoteSessionStore.captureSideChatCountOrder();
        const sessions = await readHomeSessionList(requestedListFilter, async status => {
          if (!isCurrentList()) return [];
          const rows = await invoke<unknown>(deviceId, 'local-db:sessions:list', [
            LIST_LIMIT,
            status,
            { includePinned: true, fresh: true, taskPage: true },
          ]);
          return firstRemoteTaskPage(rows, status, pages, LIST_LIMIT);
        });
        if (!isCurrentList()) return { list: null, pages, subscription };
        const list = await readTeammateTasks({ invoke, deviceId, deviceName, scope: JSON.stringify([owner, deviceId, listQueryScope]),
          sessions, previous: remoteSessionStore.getHomeSessions(),
          status: requestedListFilter, limit: LIST_LIMIT, current: isCurrentList,
          publishInitial: rows => {
            if (isCurrentList() && remoteSessionStore.isDeviceSessionListMutationEpochCurrent(deviceId, mutationEpoch)) {
              remoteSessionStore.setDeviceSessions(deviceId, deviceName, rows, { status: requestedListFilter, subscription, sideChatCountOrder });
            }
          },
        });
        return { list, pages, subscription, sideChatCountOrder };
      });
      if (!isCurrentQuery()) return;
      if (getSubscriptionIdentity?.(deviceId, ['sessions']) !== subscription
        || !remoteSessionStore.isDeviceSessionListMutationEpochCurrent(deviceId, mutationEpoch)) {
        remoteSessionStore.requestReseed(deviceId);
        return;
      }
      if (list) remoteSessionStore.setDeviceSessions(deviceId, deviceName, list, { status: requestedListFilter, subscription, sideChatCountOrder }, pages);
      remoteScheduleEventStore.clearDeviceMirrorInvalidation(deviceId);
      invalidateOfflineScheduleIndexFailureFor(deviceId);
      void loadSharedSessionScheduleIndex(deviceId, maker, canLoadScheduleIndex, { includeHistory: includeScheduleHistory })
        .then((nextIndex) => {
          if (!isCurrentQuery() || !canLoadScheduleIndex()) return;
          if (!isCurrentSessionScheduleIndex(deviceId, nextIndex, includeScheduleHistory)) return;
          setScheduleIndex(nextIndex);
        })
        .catch(() => undefined);
      setLastSyncedAt(list ? Date.now() : initialPages?.expandedAt ?? null);
      setSyncedListQueryScope(listQueryScope);
    } catch (err) {
      if (isCurrentQuery()) setError(formatRemoteError(err));
    } finally {
      if (isCurrentQuery()) setLoading(false);
    }
  }, [canLoadScheduleIndex, deviceId, deviceName, getSubscriptionIdentity, includeScheduleHistory, invoke, listQueryScope, maker, requestedListFilter, subscribe]);
  const loadSessions = useRemoteSyncTask(syncSessions);

  useEffect(() => {
    const unregisterReseed = remoteSessionStore.registerReseedHandler(deviceId, () => void loadSessions());
    return () => {
      unregisterReseed();
      void unsubscribe(`device:${deviceId}`, deviceId, ['sessions']).catch(() => undefined);
    };
  }, [deviceId, loadSessions, unsubscribe]);

  useEffect(() => {
    void loadSessions();
  }, [loadSessions, listQueryScope]);

  useDeviceSessionListVersionSync({
    loadSessions,
    screenFocused,
    appStateActive,
    sessionListVersion: scheduleEventSnapshot.sessionListVersion,
  });

  useEffect(() => {
    if (!screenFocused || !appStateActive) return;
    if (
      lastSyncedAt === null
      && scheduleEventSnapshot.sessionIndexVersion === 0
      && scheduleEventSnapshot.scheduleListVersion === 0
      && scheduleEventSnapshot.unreadClearVersion === 0
    ) return;
    const owner = getMobileAuthOwner();
    void loadSharedSessionScheduleIndex(deviceId, maker, canLoadScheduleIndex, { includeHistory: includeScheduleHistory })
      .then((nextIndex) => {
        if (listQueryScopeRef.current !== listQueryScope || !isMobileAuthOwnerCurrent(owner) || !canLoadScheduleIndex()) return;
        if (!isCurrentSessionScheduleIndex(deviceId, nextIndex, includeScheduleHistory)) return;
        setScheduleIndex(nextIndex);
      })
      .catch(() => {
      });
  }, [
    appStateActive,
    canLoadScheduleIndex,
    deviceId,
    includeScheduleHistory,
    listQueryScope,
    maker,
    lastSyncedAt,
    scheduleEventSnapshot.sessionIndexVersion,
    scheduleEventSnapshot.scheduleListVersion,
    scheduleEventSnapshot.unreadClearVersion,
    screenFocused,
  ]);

  const messagePreviewIndexRaw = useMemo(
    () => remoteSessionStore.getSessionListMessagePreviewIndex(sessions),
    [messageVersion, sessions],
  );
  const messagePreviewIndex = useStableValue(messagePreviewIndexRaw, mapContentEqual);
  const effectiveScheduleIndex = useMemo(
    () => applyRemoteScheduleTimingsToIndex(scheduleIndex, scheduleEventSnapshot.scheduleTimings),
    [scheduleEventSnapshot.scheduleTimings, scheduleIndex],
  );

  const sections = useMemo(
    () => buildRemoteSessionSections(sessions, Date.now(), {
      projectAliases,
      projectAliasDeviceId: deviceId,
      messagePreviewIndex,
      pendingInteractionIndex,
      scheduleIndex: effectiveScheduleIndex,
      searchQuery,
      statusFilter: automationScopeKey ? 'all' : statusFilter,
      unnamedLabel: t('session.menu.unnamedTitle'),
      groupAutomations: !automationScopeKey,
    }),
    [
      automationScopeKey,
      deviceId,
      effectiveScheduleIndex,
      projectAliases,
      i18nInstance.language,
      messagePreviewIndex,
      pendingInteractionIndex,
      searchQuery,
      sessions,
      statusFilter,
      t,
    ],
  );
  const displaySections = useMemo(() => {
    if (automationScopeKey || !shouldReplaceListWithSearchResults(searchQuery, indexedSearch.status)) {
      return sections;
    }
    return indexedSearch.results.length > 0
      ? [{ key: 'search', title: '', data: indexedSearch.results }]
      : [];
  }, [automationScopeKey, indexedSearch.results, indexedSearch.status, searchQuery, sections]);
  const windowLayout = buildMainWindowLayout({
    actionCount: 3,
    kind: 'detail',
    metricCount: 4,
    screenWidth,
  });
  const suppressListEmptyState = shouldSuppressRemoteListEmptyState({
    itemCount: 0,
    hasSyncedThisOpen: syncedListQueryScope === listQueryScope,
    loading: loading || indexedSearch.status === 'searching',
    failed: !!effectiveError,
  });

  const { canOpenSession } = indexedSearch;
  const openSession = useCallback((item: RemoteSessionListItem) => {
    if (!canOpenSession(item)) return;
    if (swipeRegistry.closeOpenRow()) return;
    const targetSessionId = item.session.id;
    const focusClientId = 'searchFocusClientId' in item ? (item as { searchFocusClientId?: string }).searchFocusClientId : undefined;
    const worker = !focusClientId ? workerTargets.current.get(targetSessionId) : undefined;
    guardedPush({
      pathname: '/sessions/[sessionId]',
      params: {
        sessionId: worker?.id ?? targetSessionId,
        deviceId: worker?.canonicalDeviceId ?? worker?.deviceLinkDeviceId ?? deviceId,
        deviceName: worker?.deviceLinkDeviceName ?? deviceName,
        ...(focusClientId ? { focusClientId } : {}),
      },
    });
  }, [canOpenSession, deviceId, deviceName, guardedPush, swipeRegistry, workerTargets]);

  const toggleAutomationGroup = useCallback((key: string) => {
    runDisclosure(() => setExpandedAutomationGroups((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
    ));
  }, [runDisclosure]);

  const openAutomationGroup = useCallback((group: RemoteAutomationSessionGroup) => {
    const primaryWorkingDir = (group.items.find((item) => item.session.id === group.primarySessionId) ?? group.items[0])
      ?.session.workingDir?.trim();
    guardedPush({
      pathname: '/devices/[deviceId]',
      params: {
        deviceId,
        name: deviceName,
        automationGroupKey: group.baseKey,
        automationName: group.title,
        ...(primaryWorkingDir ? { automationWorkingDir: primaryWorkingDir } : {}),
        automationSessionIds: JSON.stringify(group.sessionIds),
      },
    });
  }, [deviceId, deviceName, guardedPush]);

  const actionOverlays = (
    <>
      <ConversationSearchFilterSheet
        activeCount={indexedSearch.activeFilterCount}
        agentKind={indexedSearch.agentFilter}
        lastActivity={indexedSearch.lastActivityFilter}
        lockedProjects={!!projectWorkingDir}
        onAgentKindChange={indexedSearch.setAgentFilter}
        onClose={() => setSearchFilterOpen(false)}
        onLastActivityChange={indexedSearch.setLastActivityFilter}
        onProjectsChange={indexedSearch.setProjectSelection}
        onReset={indexedSearch.resetFilters}
        onSortChange={indexedSearch.setSortBy}
        onStatusChange={indexedSearch.setStatusFilter}
        projectSelection={indexedSearch.projectSelection}
        projects={searchProjects}
        sortBy={indexedSearch.sortBy}
        status={indexedSearch.statusFilter}
        topOffset={insets.top + 56}
        visible={searchFilterOpen}
      />
      <SessionListActionOverlays
        snoozeSessionTarget={snoozeSessionTarget} confirmSnooze={confirmSnooze} closeSnooze={closeSnooze} handleSnoozeClosed={handleSnoozeClosed}
        actionSheetSession={actionSheetSession}
        allowFork={allowMenuFork}
        allowMarkUnread={allowMenuMarkUnread}
        closeRenameSession={closeRenameSession}
        confirmRenameSession={confirmRenameSession}
        handleSessionSheetAction={handleSessionSheetAction}
        handleSessionSheetClosed={handleSessionSheetClosed}
        renameSessionDraft={renameSessionDraft}
        renameSessionTarget={renameSessionTarget}
        setActionSheetSession={setActionSheetSession}
        setRenameSessionDraft={setRenameSessionDraft}
      />
    </>
  );

  if (automationScopeKey) {
    const scopeIdSet = new Set(automationScopeSessionIds);
    const allItems = sections.flatMap((section) => section.data);
    const scopeKeys = new Set<string>([automationScopeKey]);
    for (const item of allItems) {
      if (!scopeIdSet.has(item.session.id)) continue;
      const key = automationGroupKey(item);
      if (key) scopeKeys.add(key);
    }
    const runItems = allItems.filter((item) => {
      if (scopeIdSet.has(item.session.id)) return true;
      const key = automationGroupKey(item);
      if (!key || !scopeKeys.has(key)) return false;
      return !automationScopeDir || sessionMatchesProjectDir(item.session, automationScopeDir);
    });
    return (
      <SafeAreaView edges={simpleScrollScreenSafeAreaEdges()} style={styles.safeArea} testID="deviceDetail.screen">
        <SimpleStackHeader
          syncing={localNetworkStatus !== 'unavailable' && !showConnectionBanner && !showCachedHistoryNotice && (loading || status === 'connecting')}
          backTestID="deviceDetail.backButton"
          onBack={() => goBackGuarded(router)}
          title={automationScopeName ?? t('devices.detail.automationScope.title')}
          titleTestID="deviceDetail.title"
        />
        {showConnectionBanner || showCachedHistoryNotice ? (
          <ConnectionBanner
            cachedOnly={showCachedHistoryNotice}
            deviceUnresponsive={deviceUnresponsive}
            error={error}
            issue={connectionIssue}
            lastSyncedAt={lastSyncedAt}
            loading={loading}
            onSync={() => void loadSessions()}
            status={status}
          />
        ) : (
          <AgentNetRefusalBanner />
        )}
        <SectionList
          {...simpleScrollInsetProps}
          sections={runItems.length > 0 ? [{ key: 'automation-runs', title: '', data: runItems }] : []}
          keyExtractor={(item) => item.session.id}
          refreshControl={<RefreshControl refreshing={loading} onRefresh={loadSessions} tintColor={colors.textSecondary} />}
          stickySectionHeadersEnabled={false}
          renderSectionHeader={() => null}
          contentContainerStyle={[styles.listContent, { paddingBottom: spacing.xxl }]}
          testID="deviceDetail.automationRunList"
          renderItem={({ item }) => (
            <DeviceDetailSessionRow
              item={item}
              onOpenSession={openSession}
              swipe={sessionSwipeControls}
              testID={`deviceDetail.automationRunRow.${item.session.id}`}
            />
          )}
          ListEmptyComponent={(suppressListEmptyState ? (
            effectiveError ? null : <RemoteListSyncingPlaceholder testID="deviceDetail.automationSyncing" />
          ) : (
            <MainWindowEmptyState
              centered
              copy={t('devices.detail.automationScope.emptyCopy')}
              style={{
                marginTop: spacing.xxl,
                minHeight: windowLayout.emptyMinHeight,
                padding: windowLayout.emptyPadding,
              }}
              testID="deviceDetail.automationEmpty"
              title={t('devices.detail.automationScope.emptyTitle')}
            />
          )) ?? undefined}
        />
        {actionOverlays}
      </SafeAreaView>
    );
  }

  if (projectWorkingDir) {
    const searchVisible = searchOpen || !!searchQuery.trim();
    const projectItems = sections.flatMap((section) => section.data);
    const connectionBanner = showConnectionBanner || showCachedHistoryNotice ? (
      <ConnectionBanner
        cachedOnly={showCachedHistoryNotice}
        deviceUnresponsive={deviceUnresponsive}
        error={error}
        issue={connectionIssue}
        lastSyncedAt={lastSyncedAt}
        loading={loading}
        onSync={() => void loadSessions()}
        status={status}
      />
    ) : (
      <AgentNetRefusalBanner />
    );
    return (
      <SafeAreaView edges={simpleScrollScreenSafeAreaEdges()} style={styles.safeArea} testID="deviceDetail.screen">
        <SimpleStackHeader
          scrollEdge
          syncing={localNetworkStatus !== 'unavailable' && !showConnectionBanner && !showCachedHistoryNotice && (loading || status === 'connecting')}
          action={{
            label: t('devices.common.create'),
            onPress: () => guardedPush({
              pathname: '/sessions/new',
              params: {
                deviceId,
                deviceName,
                deviceExplicit: '1',
                workingDir: projectWorkingDir,
                deviceOptions: serializeNewSessionDeviceOptions([{ deviceId, name: deviceName }]),
              },
            }),
            testID: 'deviceDetail.newSessionButton',
          }}
          backTestID="deviceDetail.backButton"
          onBack={() => goBackGuarded(router)}
          title={projectName ?? deviceName}
          titleTestID="deviceDetail.title"
        />
        {usesNativeStackHeader()
          ? <View pointerEvents="box-none" style={[styles.projectConnectionAnchor, { top: headerHeight, left: insets.left, right: insets.right }]}>{connectionBanner}</View>
          : connectionBanner}
        <ListDisclosureScope controller={disclosure.controller}>
          <SectionList
            CellRendererComponent={DeviceListCell}
            onScroll={(event) => { if (viewport) viewport.scrollY.value = event.nativeEvent.contentOffset.y; }}
            scrollEventThrottle={16}
            {...simpleScrollInsetProps}
            sections={displaySections}
            keyExtractor={(item) => item.automationGroup?.key ?? item.session.id}
            removeClippedSubviews={false}
            refreshControl={
              <HomePullRefreshControl
                refreshing={loading}
                onOpenSearch={searchVisible || (effectiveError && !projectItems.length) ? undefined : () => setSearchOpen(true)}
                onRefresh={loadSessions}
                tintColor={colors.textSecondary}
              />
            }
            stickySectionHeadersEnabled={false}
            renderSectionHeader={() => null}
            contentContainerStyle={[styles.listContent, { paddingBottom: spacing.xxl }]}
            testID="deviceDetail.projectSessionList"
            ListFooterComponent={!automationScopeKey && projectWorkingDir && !searchQuery.trim() && !loading
              && syncedListQueryScope === listQueryScope && status === 'online' && localNetworkStatus !== 'unavailable'
              && !showConnectionBanner && !showCachedHistoryNotice ? (
                <EarlierTasksFooter deviceId={deviceId} filter={requestedListFilter} invoke={invoke}
                  projectWorkingDir={projectWorkingDir} limit={LIST_LIMIT} />
              ) : undefined}
            ListHeaderComponent={<View style={styles.projectSearchChrome}>
              {searchVisible ? (
                <HomeSearchBar
                  autoFocus={searchOpen && !searchQuery.trim()}
                  filterA11y={searchFilterA11y}
                  filterActions={searchFilterMenu.filterActions}
                  filterActive={indexedSearch.activeFilterCount > 0}
                  searching={indexedSearch.status === 'searching'}
                  poolCapped={indexedSearch.poolCapped}
                  onChangeQuery={setSearchQuery}
                  onDismiss={() => setSearchOpen(false)}
                  onFilterAction={searchFilterMenu.onFilterAction}
                  onOpenFilter={() => setSearchFilterOpen(true)}
                  padded={false}
                  query={searchQuery}
                  testIDs={{
                    clear: 'deviceDetail.projectSearchCloseButton',
                    filter: 'deviceDetail.projectSearchFilterButton',
                    input: 'deviceDetail.projectSearchInput',
                    row: 'deviceDetail.projectSearchRow',
                  }}
                />
              ) : (
                <MainWindowActionGroup
                  density="compact"
                  secondaryActions={[
                    {
                      accessibilityLabel: t('devices.detail.search.openA11y'),
                      active: false,
                      label: t('devices.detail.search.label'),
                      onPress: () => setSearchOpen(true),
                      testID: 'deviceDetail.projectSearchToggleButton',
                    },
                  ]}
                  testID="deviceDetail.projectSearchActions"
                />
              )}
            </View>}
            renderItem={({ item, index, section }) => (
              <DeviceDetailSessionRow
                asBlock
                expandedAutomationGroups={expandedAutomationGroups}
                hideDivider={!!section.data[index + 1]?.automationGroup}
                item={item}
                onOpenAutomationGroup={openAutomationGroup}
                onOpenSession={openSession}
                onToggleAutomationGroup={toggleAutomationGroup}
                suppressBlockTopBorder={!!section.data[index - 1]?.automationGroup}
                swipe={sessionSwipeControls}
                testID={`deviceDetail.projectSessionRow.${item.session.id}`}
              />
            )}
            ListEmptyComponent={(suppressListEmptyState ? (
              effectiveError ? null : <RemoteListSyncingPlaceholder testID="deviceDetail.projectSyncing" />
            ) : (
              <MainWindowEmptyState
                centered
                copy={searchQuery.trim() ? deviceSessionEmptyState(statusFilter, searchQuery).copy : t('devices.detail.projectScope.emptyCopy')}
                style={{
                  marginTop: spacing.xxl,
                  minHeight: windowLayout.emptyMinHeight,
                  padding: windowLayout.emptyPadding,
                }}
                testID="deviceDetail.projectEmpty"
                title={searchQuery.trim() ? deviceSessionEmptyState(statusFilter, searchQuery).title : t('devices.detail.projectScope.emptyTitle')}
              />
            )) ?? undefined}
          />
        </ListDisclosureScope>
        {actionOverlays}
      </SafeAreaView>
    );
  }

  return null;
}

function DeviceDetailSessionRow({
  asBlock = false,
  expandedAutomationGroups,
  hideDivider = false,
  item,
  onOpenAutomationGroup,
  onOpenSession,
  onToggleAutomationGroup,
  suppressBlockTopBorder = false,
  swipe,
  testID,
}: {
  asBlock?: boolean;
  expandedAutomationGroups?: readonly string[];
  hideDivider?: boolean;
  item: RemoteSessionListItem;
  onOpenAutomationGroup?: (group: RemoteAutomationSessionGroup) => void;
  onOpenSession(item: RemoteSessionListItem): void;
  onToggleAutomationGroup?: (key: string) => void;
  suppressBlockTopBorder?: boolean;
  swipe?: SessionSwipeControls;
  testID: string;
}) {
  const row = (
    <HomeSessionRow
      asBlock={asBlock}
      expandedAutomationGroups={expandedAutomationGroups}
      hideDivider={hideDivider}
      hideRemoteIcon
      item={item}
      onOpenAutomationGroup={onOpenAutomationGroup}
      onOpenSession={onOpenSession}
      onToggleAutomationGroup={onToggleAutomationGroup}
      suppressBlockTopBorder={suppressBlockTopBorder}
      swipe={swipe}
      testID={testID}
      titleTestIDPrefix="deviceDetail.sessionRowTitle"
    />
  );
  if (!swipe || item.automationGroup) return row;
  return (
    <SwipeableSessionRow
      onArchive={swipe.onArchive}
      onShowOptions={swipe.onShowOptions}
      onTogglePin={swipe.onTogglePin}
      onMarkRead={swipe.onMarkRead}
      registry={swipe.registry}
      session={item.session as RemoteSession}
      testID={`${testID}.swipe`}
    >
      {row}
    </SwipeableSessionRow>
  );
}

function SessionListActionOverlays({
  allowFork,
  allowMarkUnread,
  snoozeSessionTarget, confirmSnooze, closeSnooze, handleSnoozeClosed,
  actionSheetSession,
  closeRenameSession,
  confirmRenameSession,
  handleSessionSheetAction,
  handleSessionSheetClosed,
  renameSessionDraft,
  renameSessionTarget,
  setActionSheetSession,
  setRenameSessionDraft,
}: {
  allowFork: boolean;
  allowMarkUnread: boolean;
  snoozeSessionTarget: RemoteSession | null;
  confirmSnooze(until: string): void;
  closeSnooze(): void;
  handleSnoozeClosed(): void;
  actionSheetSession: RemoteSession | null;
  closeRenameSession(): void;
  confirmRenameSession(title?: string): void;
  handleSessionSheetAction(action: SessionSwipeAction): void;
  handleSessionSheetClosed(): void;
  renameSessionDraft: string;
  renameSessionTarget: RemoteSession | null;
  setActionSheetSession(session: RemoteSession | null): void;
  setRenameSessionDraft(value: string): void;
}) {
  return (
    <>
      <TaskSnoozeSheet visible={snoozeSessionTarget !== null} onClose={closeSnooze}
        onClosed={handleSnoozeClosed} onConfirm={confirmSnooze} />
      <SessionOptionsPresenter
        allowFork={allowFork}
        allowMarkUnread={allowMarkUnread}
        session={actionSheetSession}
        onAction={handleSessionSheetAction}
        onClose={() => setActionSheetSession(null)}
        onClosed={handleSessionSheetClosed}
        pinnedAt={actionSheetSession?.pinnedAt}
        status={actionSheetSession?.status}
        visible={actionSheetSession !== null}
      />
      <RenameSessionModal
        draft={renameSessionDraft}
        onCancel={closeRenameSession}
        onChangeDraft={setRenameSessionDraft}
        onConfirm={confirmRenameSession}
        saving={false}
        visible={renameSessionTarget !== null}
      />
    </>
  );
}

function remoteListStatusFilter(filter: RemoteSessionStatusFilter): RemoteListStatusFilter {
  if (filter === 'archived') return 'archived';
  if (filter === 'all' || filter === 'waiting' || filter === 'automation') return 'all';
  return 'active';
}

function parseSessionIdsParam(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function parseRouteStatusFilter(value: string | null): RemoteSessionStatusFilter {
  if (
    value === 'active'
    || value === 'waiting'
    || value === 'automation'
    || value === 'archived'
    || value === 'all'
  ) {
    return value;
  }
  return 'active';
}

function readRouteString(value: unknown): string | null {
  if (Array.isArray(value)) {
    const first = value.find((item) => typeof item === 'string' && item.trim().length > 0);
    return first ?? null;
  }
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: colors.surface },
  listContent: { paddingHorizontal: spacing.lg, paddingVertical: spacing.sm },
  projectConnectionAnchor: { left: 0, position: 'absolute', right: 0 },
  projectSearchChrome: { paddingBottom: spacing.sm },
});
