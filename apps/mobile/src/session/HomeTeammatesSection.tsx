import { HomeReadingRow } from './HomeReadingRow';
import { HiddenChatGroupsSheet } from './HiddenChatGroups';
import { useHomePopupState } from './homePopupState';
import {
  TEAMMATE_AVATAR,
  formatTeammateUnreadBadgeCount,
  hasUnacknowledgedPartnerTaskDone,
  mergeTeammateTaskStatus,
  resolveTeammateStatus,
} from '@cindy/maker-shared/teammate-status';
import {
  acknowledgeMobilePartnerTaskDone,
  useMobilePartnerTaskDoneAckMap,
} from './partnerTaskDoneAckStore';
import { comparePartnerActiveTasks } from '@cindy/maker-shared/partner-workspace-tasks';
import { usePartnerConversationVisitAcknowledgements } from './partnerConversationVisits';
import { TeammateStatusDot } from './TeammateStatusDot';
import { useTeammateStatus, useRosterActivities, teammateAttention } from './useTeammateStatus';
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement } from 'react';
import { Alert, Keyboard, ScrollView, StyleSheet, View } from 'react-native';
import { NavigationContext, NavigationRouteContext, useIsFocused } from 'expo-router/react-navigation';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, ChevronUp, CircleUserRound, Eye, LayoutList, Plus, RefreshCw } from 'lucide-react-native';
import { resolveRemoteText } from '@cindy/device-link';
import { useAuth } from '@/auth/AuthContext';
import { openManualChatInvite } from '@/chat/chatInviteIntent';
import { useChatClient } from '@/chat/useChatServer';
import { Text } from '@/components/AppText';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { RemoteCompanionAvatar } from '@/components/RemoteCompanionAvatar';
import { CLOUD_ROW_REVISION, cloudActorForRow, cloudCompanionRows } from '@/chat/cloudCompanion';
import { useCloudCompanionHome } from '@/chat/useCloudCompanion';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { peekRemoteCollectionCache } from '@/device-link/remoteResourceAvailability';
import { cachedBotItem, isRemoteResourceUnread, remoteResourceCacheRevision, subscribeRemoteResourceCache } from '@/device-link/remoteResourceCache';
import { invokeRemoteResourceAction, type HostedRemoteCollectionItem, type RemoteResourceHostTarget } from '@/device-link/remoteResources';
import { useGuardedPush, useNavigationReady } from '@/utils/useGuardedPush';
import { useStableValue } from '@/utils/useStableValue';
import { useTheme, type ThemeColors } from '@/theme';
import { useReadingThemedStyles, type ReadingLayout } from '@/theme/useReadingStyles';
import { useWallpaper } from '@/theme/wallpaper';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { BotGroupDuoAvatar, useBotGroupIdentities } from './BotGroupAvatars';
import { botGroupAvatarMembers } from './botGroupRemote';
import { botGroupPictureFromAvatar } from '@cindy/maker-shared/botGroupChat';
import { OFFLINE_AVATAR_OPACITY } from './BotGroupList';
import { resolveMobileBotGroupOuterState } from './botGroupOuterStatus';
import { botGroupRoute } from './botGroupNavigation';
import { COMPANION_ROW_AVATAR_SIZE } from './CompanionListRow';
import { CompanionPinContextMenu } from './CompanionPinContextMenu';
import {
  isBotGroupRowActive,
  isTeammateRowActive,
  resolveSidebarActiveFill,
  teammateConversationSessionId,
  useHighlightedHomeSelection,
} from './HomeActiveSelectionContext';
import { PendingOpenFill } from './PendingOpenFill';
import { usePendingOpen, useShownSelection } from './pendingOpen';
import { homeListStyles, SESSION_ROW_LONG_PRESS_MS } from './HomeListVisuals';
import { HomeSectionOptionsSheet, type HomeSectionOptionsGroup } from './HomeSectionOptionsSheet';
import { HomeTeammatesStripActiveTasks, type MobileStripPartnerTaskEntry } from './HomeTeammateTasks';
import { useHomeRoster } from './HomeRosterContext';
import { DisclosureItem } from './listDisclosureTransition';
import { MountOnFirstOpen } from './MountOnFirstOpen';
import { SwipeableSectionHeader } from './SwipeableSectionHeader';
import type { SwipeRowRegistry } from './swipeRowRegistry';
import { useTeammateCreateController } from './TeammateCreateController';
import { useTeammateEntries, useTeammateRowRenderer, type TeammateListEntry } from './TeammateList';
import {
  cloudCompanionRoute,
  hasTeammateConversation,
  hostSupportsTeammatePin,
  hostTeammatePinState,
  shouldOpenCloudCompanionRoute,
  withTeammateConversationSession,
  type TeammatePinState,
} from './teammateNavigation';
import { hasTopicUnread, teammateUnread } from './teammateUnread';
import { botPinFallbackKey, useTeammateLocalPins } from './teammatePinStore';
import { companionThreadRoute } from './companionThreadRoute';
import { remoteSessionStore } from './remoteSessionStore';
import { dedupeMigratedTeammateRows } from './companionHomeResolution';
import { taskTeammateKey } from './teammateTaskSource';
import {
  mobileSessionIdentityKey,
  type MobileTeammateTasksSummary,
} from './teammateWorkspaceTasks';
import type { RemoteSession } from './types';
import { useTeammateNavigation } from './useTeammateNavigation';
import { getHomeViewSession, useRetainedHomeState } from './homeViewSession';
import type { HomeTeammatesViewMode } from './homeViewPreferenceStore';

export const HOME_TEAMMATE_PREVIEW_LIMIT = 3;
const STRIP_AVATAR_SIZE = TEAMMATE_AVATAR.strip;
const STRIP_CELL_WIDTH = TEAMMATE_AVATAR.stripTarget;
const STRIP_PIN_DIVIDER_HEIGHT = 20;
const SHOW_ALL_ROW_HEIGHT = 48;

export function useHomeTeammatesSectionContext() {
  const navigation = useContext(NavigationContext);
  const route = useContext(NavigationRouteContext);
  const shared = useHomeRoster();
  return useMemo(() => ({ navigation, route, shared }), [navigation, route, shared]);
}

export function HomeTeammatesSection({ context, active, refreshKey, visible, query, viewMode = 'list', onChangeViewMode, showCollapsedAvatars, onChangeShowCollapsedAvatars, showFooter, push, swipeRegistry, runDisclosure, prepareDisclosure, activeTasksByTeammate, activeTasksByGroup, cloudTeammateIds, cindyTeammateIds, onOpenTask, onNestedTaskKeys }: {
  context: ReturnType<typeof useHomeTeammatesSectionContext>;
  active: boolean;
  refreshKey: number;
  visible: boolean;
  query: string;
  showFooter: boolean;
  viewMode?: HomeTeammatesViewMode;
  onChangeViewMode?(mode: HomeTeammatesViewMode): void;
  showCollapsedAvatars: boolean;
  onChangeShowCollapsedAvatars?(value: boolean): void;
  push?: ReturnType<typeof useGuardedPush>;
  swipeRegistry?: SwipeRowRegistry;
  runDisclosure(apply: () => void): void;
  prepareDisclosure(): void;
  activeTasksByTeammate?: ReadonlyMap<string, MobileTeammateTasksSummary>;
  activeTasksByGroup?: ReadonlyMap<string, MobileTeammateTasksSummary>;
  cloudTeammateIds?: ReadonlySet<string>;
  cindyTeammateIds?: ReadonlySet<string>;
  onOpenTask?(session: RemoteSession): void;
  onNestedTaskKeys?(keys: ReadonlySet<string>): void;
}) {
  const { navigation, route, shared } = context;
  if (!shared) return null;
  return <NavigationContext.Provider value={navigation}><NavigationRouteContext.Provider value={route}>
    <SectionContent shared={shared} active={active} refreshKey={refreshKey} visible={visible} query={query} viewMode={viewMode} onChangeViewMode={onChangeViewMode} showCollapsedAvatars={showCollapsedAvatars} onChangeShowCollapsedAvatars={onChangeShowCollapsedAvatars} showFooter={showFooter}
      push={push} swipeRegistry={swipeRegistry} runDisclosure={runDisclosure} prepareDisclosure={prepareDisclosure}
      activeTasksByTeammate={activeTasksByTeammate} activeTasksByGroup={activeTasksByGroup} cloudTeammateIds={cloudTeammateIds} cindyTeammateIds={cindyTeammateIds} onOpenTask={onOpenTask} onNestedTaskKeys={onNestedTaskKeys} />
  </NavigationRouteContext.Provider></NavigationContext.Provider>;
}

function SectionContent({ shared, active, refreshKey, visible, query, viewMode, onChangeViewMode, showCollapsedAvatars, onChangeShowCollapsedAvatars, showFooter, push: hostPush, swipeRegistry, runDisclosure, prepareDisclosure, activeTasksByTeammate, activeTasksByGroup, cloudTeammateIds, cindyTeammateIds, onOpenTask, onNestedTaskKeys }: {
  shared: NonNullable<ReturnType<typeof useHomeRoster>>;
  active: boolean; refreshKey: number; visible: boolean; query: string; showFooter: boolean;
  viewMode: HomeTeammatesViewMode;
  onChangeViewMode?(mode: HomeTeammatesViewMode): void;
  showCollapsedAvatars: boolean;
  onChangeShowCollapsedAvatars?(value: boolean): void;
  push?: ReturnType<typeof useGuardedPush>;
  swipeRegistry?: SwipeRowRegistry;
  runDisclosure(apply: () => void): void; prepareDisclosure(): void;
  activeTasksByTeammate?: ReadonlyMap<string, MobileTeammateTasksSummary>;
  activeTasksByGroup?: ReadonlyMap<string, MobileTeammateTasksSummary>;
  cloudTeammateIds?: ReadonlySet<string>;
  cindyTeammateIds?: ReadonlySet<string>;
  onOpenTask?(session: RemoteSession): void;
  onNestedTaskKeys?(keys: ReadonlySet<string>): void;
}) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const activeSelection = useHighlightedHomeSelection();
  const styles = useReadingThemedStyles(makeStyles);
  const list = useReadingThemedStyles(homeListStyles);
  const guardedPush = useGuardedPush();
  const push = hostPush ?? guardedPush;
  const navigationReady = useNavigationReady();
  const beginPendingOpen = usePendingOpen();
  const navigation = useTeammateNavigation(push);
  const { invoke, openLink } = useDeviceLinkActions();
  const focused = useIsFocused() && active;
  const { roster, groups } = shared;
  const cloud = useCloudCompanionHome(focused && visible);
  const items = useMemo(() => {
    const base = cloud.supported ? cloudCompanionRows(roster.items, cloud.actors, cloud.deviceNames, cloud.retiredBotIds) : roster.items;
    return dedupeMigratedTeammateRows(base, roster.isOnline);
  }, [cloud.actors, cloud.deviceNames, cloud.retiredBotIds, cloud.supported, roster.isOnline, roster.items]);
  const owner = navigation.owner;
  const listedCompanions = roster.items.map(row => `${row.key}\t${row.item.revision}`).sort().join('\n');
  const refreshCloud = cloud.refresh;
  const lastCloudSyncRef = useRef<{ owner: string; listed: string; refreshKey: number } | null>(null);
  useEffect(() => {
    const previous = lastCloudSyncRef.current;
    lastCloudSyncRef.current = { owner, listed: listedCompanions, refreshKey };
    if (!cloud.supported || !previous || previous.owner !== owner) return;
    if (previous.listed === listedCompanions && previous.refreshKey === refreshKey) return;
    void refreshCloud();
  }, [cloud.supported, listedCompanions, owner, refreshCloud, refreshKey]);
  const quietPresence = (row: HostedRemoteCollectionItem) => cloud.supported && !!cloudActorForRow(cloud.actors, row);
  const showGroups = groups.supported || groups.items.length > 0;
  const search = query.trim();
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const localPins = useTeammateLocalPins(owner);
  type OptimisticPin = TeammatePinState & { baseRevision: string; confirmed: boolean };
  const [optimisticPins, setOptimisticPins] = useState<ReadonlyMap<string, OptimisticPin>>(() => new Map());
  const optimisticPinsRef = useRef(optimisticPins);
  optimisticPinsRef.current = optimisticPins;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const inFlightPins = useRef(new Map<string, number>());
  const nextPinLockToken = useRef(0);
  const attemptedFallbackCleanups = useRef(new Set<string>());
  const reconcileOptimisticPins = useCallback((currentItems: readonly HostedRemoteCollectionItem[]) => {
    setOptimisticPins((current) => {
      if (!current.size) return current;
      const byKey = new Map(currentItems.map((row) => [row.key, row]));
      let changed = false;
      const next = new Map(current);
      for (const [key, expected] of current) {
        const row = byKey.get(key);
        const settled = !inFlightPins.current.has(`bot:${key}`);
        if (
          !row
          || (settled && hostSupportsTeammatePin(row) && (
            hostTeammatePinState(row).pinned === expected.pinned
            || (expected.confirmed && row.item.revision !== expected.baseRevision)
          ))
        ) {
          next.delete(key);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, []);
  useEffect(() => {
    setOptimisticPins(new Map());
    inFlightPins.current.clear();
    attemptedFallbackCleanups.current.clear();
  }, [owner]);
  useEffect(() => {
    reconcileOptimisticPins(items);
    if (!localPins.hydrated) return;
    for (const row of items) {
      if (!hostSupportsTeammatePin(row)) continue;
      const fallbackKey = botPinFallbackKey(row.host.deviceId, row.item.ref.id);
      if (fallbackKey in localPins.bots && !attemptedFallbackCleanups.current.has(fallbackKey)) {
        attemptedFallbackCleanups.current.add(fallbackKey);
        void localPins.clearBotFallback(fallbackKey);
      }
    }
  }, [items, localPins.bots, localPins.clearBotFallback, localPins.hydrated, reconcileOptimisticPins]);
  const pinStateOf = useCallback((entry: TeammateListEntry): TeammatePinState => {
    if (entry.kind === 'group') {
      const pinnedAt = localPins.groups[entry.row.item.ref.id] ?? 0;
      return { pinned: pinnedAt > 0, pinnedAt };
    }
    const optimistic = optimisticPins.get(entry.row.key);
    if (optimistic) return optimistic;
    if (hostSupportsTeammatePin(entry.row)) return hostTeammatePinState(entry.row);
    const pinnedAt = localPins.bots[botPinFallbackKey(entry.row.host.deviceId, entry.row.item.ref.id)] ?? 0;
    return { pinned: pinnedAt > 0, pinnedAt };
  }, [localPins.bots, localPins.groups, optimisticPins]);
  const entries = useTeammateEntries(items, showGroups ? groups.items : undefined, search, pinStateOf);
  const canTogglePin = useCallback((entry: TeammateListEntry): boolean => {
    if (entry.kind === 'group') return Boolean(owner);
    if (hostSupportsTeammatePin(entry.row)) return roster.isOnline(entry.row.host);
    return Boolean(owner);
  }, [owner, roster]);
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const togglePin = useCallback(async (entry: TeammateListEntry) => {
    const capturedOwner = ownerRef.current;
    const entryKey = `${entry.kind}:${entry.row.key}`;
    if (inFlightPins.current.has(entryKey)) return;
    swipeRegistry?.closeOpenRow();
    const currentPin = pinStateOf(entry);
    const nextPinned = !currentPin.pinned;
    const maxPinnedAt = Math.max(
      0,
      ...Object.values(localPins.groups),
      ...Object.values(localPins.bots),
      ...entriesRef.current.map((candidate) => pinStateOf(candidate).pinnedAt),
    );
    const nextPinnedAt = nextPinned ? Math.max(Date.now(), maxPinnedAt + 1) : 0;

    if (entry.kind === 'group') {
      if (!capturedOwner) return;
      const lockToken = ++nextPinLockToken.current;
      inFlightPins.current.set(entryKey, lockToken);
      prepareDisclosure();
      try {
        const ok = await localPins.setGroupPinned(entry.row.item.ref.id, nextPinned, nextPinned ? nextPinnedAt : undefined);
        if (!ok && mountedRef.current && ownerRef.current === capturedOwner) {
          Alert.alert(t('devices.companions.pinFailed'));
        }
      } finally {
        if (inFlightPins.current.get(entryKey) === lockToken) inFlightPins.current.delete(entryKey);
      }
      return;
    }

    if (!hostSupportsTeammatePin(entry.row)) {
      if (!capturedOwner) return;
      const lockToken = ++nextPinLockToken.current;
      inFlightPins.current.set(entryKey, lockToken);
      prepareDisclosure();
      try {
        const fallbackKey = botPinFallbackKey(entry.row.host.deviceId, entry.row.item.ref.id);
        const ok = await localPins.setBotFallbackPinned(fallbackKey, nextPinned, nextPinned ? nextPinnedAt : undefined);
        if (!ok && mountedRef.current && ownerRef.current === capturedOwner) {
          Alert.alert(t('devices.companions.pinFailed'));
        }
      } finally {
        if (inFlightPins.current.get(entryKey) === lockToken) inFlightPins.current.delete(entryKey);
      }
      return;
    }

    if (!roster.isOnline(entry.row.host)) {
      Alert.alert(t('devices.companions.pinFailed'), t('devices.resources.hostOffline'));
      return;
    }

    const lockToken = ++nextPinLockToken.current;
    inFlightPins.current.set(entryKey, lockToken);
    const rowKey = entry.row.key;
    const baseRevision = entry.row.item.revision;
    const previousOptimistic = optimisticPinsRef.current.get(rowKey);
    prepareDisclosure();
    setOptimisticPins((previous) => {
      const next = new Map(previous);
      next.set(rowKey, { pinned: nextPinned, pinnedAt: nextPinnedAt, baseRevision, confirmed: false });
      return next;
    });
    let succeeded = false;
    try {
      await openLink(entry.row.host.deviceId);
      const result = await invokeRemoteResourceAction(invoke, entry.row.host, {
        collectionId: entry.row.item.ref.collectionId,
        actionId: 'pin',
        resourceRef: entry.row.item.ref,
        input: { pinned: nextPinned },
      }, i18n.language) as { pinnedAt?: unknown } | undefined;
      if (!mountedRef.current || ownerRef.current !== capturedOwner) return;
      succeeded = true;
      const confirmedRevision = itemsRef.current.find(row => row.key === rowKey)?.item.revision ?? baseRevision;
      const serverPinnedAt = typeof result?.pinnedAt === 'number' && Number.isFinite(result.pinnedAt) && result.pinnedAt > 0
        ? result.pinnedAt : nextPinnedAt;
      setOptimisticPins((previous) => {
        if (!previous.has(rowKey)) return previous;
        const next = new Map(previous);
        next.set(rowKey, { pinned: nextPinned, pinnedAt: nextPinned ? serverPinnedAt : 0, baseRevision: confirmedRevision, confirmed: true });
        return next;
      });
    } catch {
      if (!mountedRef.current || ownerRef.current !== capturedOwner) return;
      setOptimisticPins((previous) => {
        if (!previous.has(rowKey)) return previous;
        const next = new Map(previous);
        if (previousOptimistic) next.set(rowKey, previousOptimistic);
        else next.delete(rowKey);
        return next;
      });
      Alert.alert(t('devices.companions.pinFailed'));
    } finally {
      if (inFlightPins.current.get(entryKey) === lockToken) inFlightPins.current.delete(entryKey);
      if (succeeded && mountedRef.current && ownerRef.current === capturedOwner) {
        reconcileOptimisticPins(itemsRef.current);
        void roster.refresh();
      }
    }
  }, [i18n.language, invoke, localPins, openLink, pinStateOf, prepareDisclosure, reconcileOptimisticPins, roster, swipeRegistry, t]);

  const { user, accountGeneration } = useAuth();
  const effectiveCloudIds = useMemo(
    () => cloudTeammateIds ?? new Set(cloud.actors.filter(actor => actor.kind === 'bot').map(actor => actor.externalId)),
    [cloud.actors, cloudTeammateIds],
  );
  const effectiveCindyIds = useMemo(
    () => cindyTeammateIds ?? new Set(cloud.cindyIds ?? []),
    [cloud.cindyIds, cindyTeammateIds],
  );
  const teammateKeyForRow = useCallback(
    (row: HostedRemoteCollectionItem) =>
      taskTeammateKey(row.item.ref.id, row.host.deviceId, effectiveCloudIds, effectiveCindyIds),
    [effectiveCloudIds, effectiveCindyIds],
  );
  usePartnerConversationVisitAcknowledgements({
    userId: user?.id ?? '', rows: items, summaries: activeTasksByTeammate, keyForRow: teammateKeyForRow,
  });
  const openTeammate = (row: HostedRemoteCollectionItem) => {
    if (swipeRegistry?.closeOpenRow()) return;
    const request = navigationReady() && beginPendingOpen({ kind: 'companion', id: row.item.ref.id, deviceId: row.host.deviceId });
    if (!request) return;
    const ackKey = teammateKeyForRow(row);
    const summary = activeTasksByTeammate?.get(ackKey);
    const onOpened = summary && summary.unreadDoneCount > 0
      ? () => { acknowledgeMobilePartnerTaskDone(user?.id ?? '', ackKey, summary.unreadDoneKeys); }
      : undefined;
    const actor = cloud.supported ? cloudActorForRow(cloud.actors, row) : null;
    const online = roster.isOnline(row.host);
    const pending = roster.isHostPending?.(row.host);
    const collectionOwner = `${user?.id ?? ''}:${accountGeneration ?? 0}`;
    const targetRow = !online && pending === true && !hasTeammateConversation(row)
      ? resolveCachedTeammateRow(row, user?.id ?? '', collectionOwner) ?? row
      : row;
    if (actor && shouldOpenCloudCompanionRoute(row, {
      cloudSupported: cloud.supported,
      hasCloudActor: true,
      online,
      pending,
      hasCachedConversation: hasTeammateConversation(targetRow),
    })) {
      Keyboard.dismiss();
      const route = cloudCompanionRoute(row, actor.id, i18n.language);
      request.go(() => onOpened ? push(route, onOpened) : push(route));
    } else if (!online && hasTeammateConversation(targetRow)) {
      void navigation.openTeammate(targetRow, { watchForOffline: true, onOpened, request });
    } else void navigation.openTeammate(targetRow, { onOpened, request, ...(online ? { replyEpochs: roster.replyEpochs } : {}) });
  };
  const openGroup = (row: HostedRemoteCollectionItem) => {
    if (swipeRegistry?.closeOpenRow()) return;
    const request = navigationReady() && beginPendingOpen({ kind: 'group', id: row.item.ref.id, deviceId: row.host.deviceId });
    if (!request) return;
    Keyboard.dismiss();
    request.go(() => push(botGroupRoute(row.host, row.item.ref.id)));
  };
  const activities = useRosterActivities(items);
  const [local, setLocal] = useState<{ owner: string; collapsed: boolean } | null>(null);
  const [nestedExpandState, setNestedExpandState] = useState<{ owner: string; map: Record<string, boolean> }>({
    owner: '',
    map: {},
  });
  const nestedExpandOverrides = useMemo(
    () => (nestedExpandState.owner === owner ? nestedExpandState.map : {}),
    [nestedExpandState, owner],
  );
  const [stripTasksState, setStripTasksState] = useState<{ owner: string; expanded: boolean }>({
    owner: '',
    expanded: false,
  });
  const stripTasksExpanded = stripTasksState.owner === owner ? stripTasksState.expanded : false;
  const toggleTeammateTasks = useCallback((tmKey: string, currentExpanded: boolean) => {
    runDisclosure(() => {
      setNestedExpandState((prev) => ({
        owner,
        map: { ...(prev.owner === owner ? prev.map : {}), [tmKey]: !currentExpanded },
      }));
    });
  }, [owner, runDisclosure]);
  const primaryRowKeyByTeammateKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of entries) {
      if (entry.kind !== 'bot') continue;
      const tmKey = teammateKeyForRow(entry.row);
      if (!map.has(tmKey)) map.set(tmKey, entry.row.key);
    }
    return map;
  }, [entries, teammateKeyForRow]);
  const scopedTeammateKeyForRow = useCallback(
    (row: HostedRemoteCollectionItem) => {
      const tmKey = teammateKeyForRow(row);
      return primaryRowKeyByTeammateKey.get(tmKey) === row.key ? tmKey : '';
    },
    [primaryRowKeyByTeammateKey, teammateKeyForRow],
  );
  const renderRow = useTeammateRowRenderer({
    items, isOnline: roster.isOnline, connectionState: roster.connectionState, quietPresence, onSelect: openTeammate, activities,
    swipeRegistry,
    isPinned: (entry) => pinStateOf(entry).pinned,
    canPin: canTogglePin,
    onTogglePin: (entry) => { void togglePin(entry); },
    groups: showGroups ? { items: groups.items, isOnline: groups.isOnline, onSelect: openGroup } : undefined,
    taskSummaries: activeTasksByTeammate,
    groupTaskSummaries: activeTasksByGroup,
    teammateKeyForRow: scopedTeammateKeyForRow,
    expandedTasksByKey: nestedExpandOverrides,
    onToggleTeammateTasks: toggleTeammateTasks,
    threads: {
      active: active && visible,
      refreshKey,
      onOpen(row, session, thread) {
        if (swipeRegistry?.closeOpenRow()) return;
        const { deviceId, deviceName } = row.host;
        const request = navigationReady() && beginPendingOpen({ kind: 'task', id: thread.sessionId, deviceId });
        if (!request) return;
        Keyboard.dismiss();
        remoteSessionStore.upsertDeviceSession(deviceId, deviceName, session);
        request.go(() => push(companionThreadRoute(deviceId, deviceName, row.item.ref.id, thread.sessionId, thread.rootSessionId, thread.rootClientId)));
      },
    },
    onOpenTask,
  });
  const stored = local?.owner === owner ? local.collapsed : navigation.teammatesCollapsed;
  const effectiveViewMode: HomeTeammatesViewMode = search ? 'list' : viewMode;
  const collapsed = stored && !search;
  const collapsedAvatars = effectiveViewMode === 'list' && collapsed && showCollapsedAvatars;
  const showStrip = (effectiveViewMode === 'icons' && !collapsed) || collapsedAvatars;
  const headerOnly = collapsed && !collapsedAvatars;
  const [showAll, setShowAll] = useRetainedHomeState(getHomeViewSession(), 'teammatesShowAll', false);
  const extra = useMemo(() => search ? [] : entries.slice(HOME_TEAMMATE_PREVIEW_LIMIT), [entries, search]);
  const { folded, hidden } = useMemo(() => {
    const split = { folded: entries.slice(0, HOME_TEAMMATE_PREVIEW_LIMIT), hidden: [] as typeof entries };
    for (const entry of extra) (entry.kind === 'bot' && hasTopicUnread(entry.row.item.display) ? split.folded : split.hidden).push(entry);
    return split;
  }, [entries, extra]);
  const hasMore = hidden.length > 0;
  const preview = !hasMore ? entries : showAll ? entries.slice(0, HOME_TEAMMATE_PREVIEW_LIMIT) : folded;
  const summaryOnHeader = collapsed || showStrip;
  const summaryEntries = summaryOnHeader ? entries : showAll ? null : hidden;
  const {
    hasNonGroupUnread,
    mentioned,
    ordinaryGroupUnreadTotal,
    waiting,
    errorLabel,
  } = useAttentionSummary(
    visible ? summaryEntries : null,
    activities,
    roster.isOnline,
    groups.isOnline,
    activeTasksByTeammate,
    teammateKeyForRow,
  );
  const [stripWidth, setStripWidth] = useState(0);
  const [stripContentWidth, setStripContentWidth] = useState(0);
  const stripOverflows = showStrip && stripWidth > 0 && stripContentWidth > stripWidth + 0.5;
  const showHeaderUnread = (headerOnly || stripOverflows) && ordinaryGroupUnreadTotal > 0;
  const strongAttentionLabel = [
    hasNonGroupUnread ? t('devices.companions.unread') : '',
    mentioned ? t('groupChat.thread.mentioned') : '',
    waiting ? t('devices.companions.awaiting') : errorLabel,
  ].filter(Boolean).join(', ');
  const ordinaryGroupUnreadLabel = ordinaryGroupUnreadTotal > 0
    ? `${t('devices.companions.unread')} ${ordinaryGroupUnreadTotal > 99 ? '99+' : ordinaryGroupUnreadTotal}`
    : '';
  const summaryA11yLabel = [strongAttentionLabel, ordinaryGroupUnreadLabel].filter(Boolean).join(', ');
  const attentionStyle = [
    styles.unreadDot,
    waiting
      ? styles.attentionDot
      : errorLabel
        ? styles.errorDot
        : null,
  ];
  const setTeammatesCollapsed = navigation.setTeammatesCollapsed;
  const toggleCollapsed = useCallback(() => {
    if (swipeRegistry?.closeOpenRow()) return;
    const next = !stored;
    runDisclosure(() => {
      setLocal({ owner, collapsed: next });
      if (next) setShowAll(false);
    });
    void setTeammatesCollapsed(next);
  }, [stored, owner, runDisclosure, setTeammatesCollapsed, setShowAll, swipeRegistry]);
  const expandAllForUnread = useCallback(() => {
    if (swipeRegistry?.closeOpenRow()) return;
    runDisclosure(() => {
      if (stored) setLocal({ owner, collapsed: false });
      setShowAll(true);
    });
    if (stored) void setTeammatesCollapsed(false);
    if (viewMode === 'icons') onChangeViewMode?.('list');
  }, [onChangeViewMode, owner, runDisclosure, setShowAll, setTeammatesCollapsed, stored, swipeRegistry, viewMode]);
  const createTargets = useStableValue(roster.createTargets, sameHosts);
  const groupCreateTargets = useStableValue(roster.groupTargets, sameHosts);
  const canCreate = createTargets.length > 0 || groupCreateTargets.length > 0;
  const chatClient = useChatClient();
  const canInvite = !!user;
  const canRecoverGroups = canInvite && chatClient.enabled;
  const showCreate = (canCreate || canInvite) && !search;
  const creator = useTeammateCreateController({ targets: createTargets, groupTargets: groupCreateTargets,
    isOnline: (kind, host) => kind === 'bot' ? roster.isOnline(host) : groups.isOnline(host),
    preferredDeviceId: navigation.lastTeammate?.deviceId,
    onInvite: canInvite ? () => { Keyboard.dismiss(); openManualChatInvite(); } : undefined,
    onCreated: (host, ref) => { void navigation.openCreatedTeammate(host, ref); },
    onGroupCreated: (host, groupId) => push(botGroupRoute(host, groupId)) });
  const error = groups.error ?? roster.error ?? cloud.error;
  const errorKey = error === 'CHAT_ENDPOINT_UNAVAILABLE' ? 'groupChat.server.endpointUnavailable'
    : error === 'CHAT_LIST_FAILED' ? 'groupChat.server.loadFailed'
    : entries.length ? 'devices.companions.stale' : 'devices.resources.loadFailed';
  const retrying = roster.refreshing || groups.refreshing;
  const retry = useCallback(() => {
    if (roster.error) void roster.refresh();
    if (groups.error) void groups.refresh();
    if (cloud.error) void refreshCloud();
  }, [cloud.error, groups, refreshCloud, roster]);
  const [optionsPresentation, setOptionsPresentation] = useHomePopupState<symbol | null>(null);
  const optionsOpen = optionsPresentation !== null;
  const [hiddenGroupsOwner, setHiddenGroupsOwner] = useHomePopupState<string | null>(null);
  const hiddenGroupsOpen = canRecoverGroups && hiddenGroupsOwner === owner;
  const openHiddenGroups = useCallback(() => {
    setHiddenGroupsOwner(owner);
  }, [owner]);
  const closeHiddenGroups = useCallback(() => {
    setHiddenGroupsOwner(null);
  }, []);
  const pendingOptionsAction = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    closeHiddenGroups();
    pendingOptionsAction.current = null;
  }, [owner, closeHiddenGroups]);
  const openOptions = useCallback(() => {
    swipeRegistry?.closeOpenRow();
    pendingOptionsAction.current = null;
    setOptionsPresentation(Symbol());
  }, [swipeRegistry]);
  const closeOptions = useCallback(() => {
    setOptionsPresentation(null);
  }, []);
  const handleOptionsClosed = useCallback(() => {
    const action = pendingOptionsAction.current;
    pendingOptionsAction.current = null;
    action?.();
  }, []);
  const runAfterOptionsClose = useCallback((action: () => void) => {
    pendingOptionsAction.current = action;
    setOptionsPresentation(null);
  }, []);
  const selectViewMode = useCallback((mode: HomeTeammatesViewMode) => {
    if (!onChangeViewMode) return;
    if (mode === 'icons' && stored && showCollapsedAvatars) {
      runDisclosure(() => { setLocal({ owner, collapsed: false }); });
      void setTeammatesCollapsed(false);
    }
    onChangeViewMode(mode);
  }, [onChangeViewMode, owner, runDisclosure, setTeammatesCollapsed, showCollapsedAvatars, stored]);
  const optionSections = useMemo<readonly HomeSectionOptionsGroup[]>(() => {
    const sections: HomeSectionOptionsGroup[] = [];
    if (onChangeViewMode) {
      sections.push({
        id: 'display',
        title: t('devices.list.menu.displayHeading'),
        items: (['list', 'icons'] as const).map((mode) => ({
          id: `view.${mode}`,
          title: t(mode === 'icons' ? 'devices.list.menu.view.avatars' : 'devices.list.menu.view.list'),
          sfSymbol: mode === 'icons' ? 'person.crop.circle' : 'list.bullet.rectangle.portrait',
          icon: mode === 'icons' ? CircleUserRound : LayoutList,
          selected: viewMode === mode,
          testID: `home.teammatesOptions.view.${mode}`,
          onPress: () => selectViewMode(mode),
        })),
      });
    }
    if (viewMode === 'list' && onChangeShowCollapsedAvatars) {
      sections.push({
        id: 'collapsedDisplay',
        title: onChangeViewMode ? undefined : t('devices.list.menu.displayHeading'),
        items: [{
          id: 'showCollapsedAvatars',
          title: t('devices.list.menu.showCollapsedTeammateAvatars'),
          selected: showCollapsedAvatars,
          testID: 'home.teammatesOptions.showCollapsedAvatars',
          onPress: () => onChangeShowCollapsedAvatars(!showCollapsedAvatars),
        }],
      });
    }
    if (canRecoverGroups) {
      sections.push({
        id: 'hiddenGroups',
        items: [{
          id: 'hiddenGroups',
          title: t('groupChat.hiddenGroups.title'),
          sfSymbol: 'eye',
          icon: Eye,
          testID: 'home.teammatesOptions.hiddenGroups',
          closesOnSelect: true,
          onPress: () => runAfterOptionsClose(openHiddenGroups),
        }],
      });
    }
    if (error) {
      sections.push({
        id: 'retry',
        items: [{
          id: 'retry',
          title: t('devices.resources.retry'),
          subtitle: t(errorKey),
          sfSymbol: 'arrow.clockwise',
          icon: RefreshCw,
          disabled: retrying,
          testID: 'home.teammatesOptions.retry',
          closesOnSelect: true,
          onPress: () => runAfterOptionsClose(retry),
        }],
      });
    }
    return sections;
  }, [
    canRecoverGroups,
    error,
    errorKey,
    onChangeShowCollapsedAvatars,
    onChangeViewMode,
    openHiddenGroups,
    retry,
    retrying,
    runAfterOptionsClose,
    selectViewMode,
    showCollapsedAvatars,
    t,
    viewMode,
  ]);
  const hasOptions = !search && optionSections.length > 0;
  const shown = visible && (search ? entries.length > 0 : canInvite || !!error || !(!entries.length && (!canCreate || roster.loading)));
  const reachableTaskKeys = JSON.stringify([...new Set(
    shown && onOpenTask
      ? entries.flatMap(entry => {
          if (entry.kind === 'group') {
            const summary = activeTasksByGroup?.get(entry.row.item.ref.id);
            const owned = [...(summary?.allTasks ?? []), ...(summary?.sidebarTasks ?? [])];
            return owned
              .filter(({ session }) => session.status !== 'archived' && session.status !== 'deleted' && !session.pinnedAt)
              .map(({ session }) => mobileSessionIdentityKey(session));
          }
          const tmKey = teammateKeyForRow(entry.row);
          const summary = activeTasksByTeammate?.get(tmKey);
          const owned = [...(summary?.allTasks ?? []), ...(summary?.sidebarTasks ?? [])];
          return owned
            .filter(({ session }) => session.status !== 'archived' && session.status !== 'deleted' && !session.pinnedAt)
            .map(({ session }) => mobileSessionIdentityKey(session));
        })
      : [],
  )].sort());
  const stripTaskEntries = useMemo(() => {
    if ((!activeTasksByTeammate && !activeTasksByGroup) || !onOpenTask) return [];
    const next: MobileStripPartnerTaskEntry[] = [];
    const seenKeys = new Set<string>();
    for (const entry of entries) {
      if (entry.kind === 'group') {
        const groupId = entry.row.item.ref.id;
        const groupKey = `group:${groupId}`;
        if (seenKeys.has(groupKey)) continue;
        seenKeys.add(groupKey);
        const summary = activeTasksByGroup?.get(groupId);
        if (!summary || summary.sidebarTasks.length === 0) continue;
        const groupName = resolveRemoteText(entry.row.item.display.title, i18n.language);
        const online = groups.isOnline(entry.row.host);
        for (const item of summary.sidebarTasks) {
          next.push({
            teammateKey: groupKey,
            teammateName: groupName,
            deviceId: entry.row.host.deviceId,
            avatar: entry.row.item.display.avatar,
            online,
            item,
          });
        }
        continue;
      }
      const tmKey = teammateKeyForRow(entry.row);
      if (seenKeys.has(tmKey)) continue;
      seenKeys.add(tmKey);
      const summary = activeTasksByTeammate?.get(tmKey);
      if (!summary || summary.sidebarTasks.length === 0) continue;
      const teammateName = resolveRemoteText(entry.row.item.display.title, i18n.language);
      const online = roster.isOnline(entry.row.host);
      for (const item of summary.sidebarTasks) {
        next.push({
          teammateKey: tmKey,
          teammateName,
          deviceId: entry.row.host.deviceId,
          avatar: entry.row.item.display.avatar,
          online,
          item,
        });
      }
    }
    next.sort((a, b) => comparePartnerActiveTasks(a.item, b.item));
    return next;
  }, [activeTasksByGroup, activeTasksByTeammate, entries, groups, i18n.language, onOpenTask, roster, teammateKeyForRow]);
  const stripActiveTasks = !collapsed && onOpenTask && stripTaskEntries.length > 0 ? (
    <HomeTeammatesStripActiveTasks
      entries={stripTaskEntries}
      expanded={stripTasksExpanded}
      onToggleExpand={() => runDisclosure(() => setStripTasksState((prev) => ({
        owner,
        expanded: !(prev.owner === owner ? prev.expanded : false),
      })))}
      onOpenTask={onOpenTask}
    />
  ) : null;
  useLayoutEffect(() => {
    onNestedTaskKeys?.(new Set(JSON.parse(reachableTaskKeys) as string[]));
  }, [onNestedTaskKeys, reachableTaskKeys]);
  const title = t('devices.companions.title');
  const create = (trigger: ReactElement) => showCreate ? creator.renderTrigger(trigger) : null;
  const body = shown ? <DisclosureItem clip testID="home.teammates">
    <SwipeableSectionHeader
      rowKey="teammates:header"
      registry={swipeRegistry}
      enabled={hasOptions}
      onOptions={openOptions}
      testID="home.teammatesHeader.swipe"
      actionTestID="home.teammatesSettings"
    >
      <View style={styles.header}>
        <HomeReadingRow accessibilityRole="button" accessibilityState={{ expanded: !collapsed, disabled: !!search }} disabled={!!search}
          accessibilityActions={hasOptions ? [{ name: 'options', label: t('session.row.moreOptions') }] : undefined}
          onAccessibilityAction={hasOptions ? (event) => {
            if (event.nativeEvent.actionName === 'options') openOptions();
          } : undefined}
          accessibilityLabel={[t(collapsed ? 'devices.list.a11y.expand' : 'devices.list.a11y.collapse', { title }),
            summaryOnHeader ? summaryA11yLabel : ''].filter(Boolean).join(', ')}
          delayLongPress={SESSION_ROW_LONG_PRESS_MS}
          onLongPress={hasOptions ? openOptions : undefined}
          onPress={toggleCollapsed} onPressIn={prepareDisclosure}
          rowStyle={[list.projectRow, styles.headerToggle, showHeaderUnread && styles.headerToggleCompact]} style={({ pressed }) => pressed && mobileInteractionStyles.pressed} testID="home.teammatesHeader">
          {collapsed
            ? <ChevronRight color={colors.textSecondary} size={iconSize.xl} strokeWidth={iconStroke.regular} />
            : <ChevronDown color={colors.textSecondary} size={iconSize.xl} strokeWidth={iconStroke.regular} />}
          <Text style={list.projectTitle} numberOfLines={1}>{title}</Text>
          {(collapsed && !headerOnly) || !entries.length ? null : <Text style={list.projectCount} numberOfLines={1}>{entries.length}</Text>}
          {summaryOnHeader && strongAttentionLabel ? <View style={attentionStyle} testID="home.teammatesAttention" /> : null}
        </HomeReadingRow>
        {showHeaderUnread ? (
          <HomeReadingRow
            accessibilityRole="button"
            accessibilityLabel={ordinaryGroupUnreadLabel}
            onPress={expandAllForUnread}
            onPressIn={prepareDisclosure}
            rowStyle={styles.headerUnreadAction}
            style={({ pressed }) => pressed && mobileInteractionStyles.pressed}
            testID="home.teammatesHeaderUnread"
          >
            <View style={styles.unreadCountPill}>
              <Text style={styles.unreadCountPillText} numberOfLines={1}>
                {ordinaryGroupUnreadTotal > 99 ? '99+' : String(ordinaryGroupUnreadTotal)}
              </Text>
            </View>
          </HomeReadingRow>
        ) : null}
        {create(<HomeReadingRow accessibilityRole="button" accessibilityLabel={creator.label} onPress={creator.press}
          rowStyle={styles.headerAction} style={({ pressed }) => pressed && mobileInteractionStyles.pressed} testID="home.teammatesCreate">
          <Plus color={colors.textSecondary} size={iconSize.action} strokeWidth={iconStroke.regular} />
        </HomeReadingRow>)}
      </View>
    </SwipeableSectionHeader>
    {headerOnly || !entries.length ? null
      : showStrip ? (() => {
        const pinnedEntries: TeammateListEntry[] = [];
        const unpinnedEntries: TeammateListEntry[] = [];
        for (const entry of entries) {
          if (pinStateOf(entry).pinned) pinnedEntries.push(entry);
          else unpinnedEntries.push(entry);
        }
        const renderStripCell = (entry: TeammateListEntry) => (
          <StripCell key={`${entry.kind}:${entry.row.key}`} entry={entry}
            pinned={pinStateOf(entry).pinned}
            selected={!activeSelection.highlightSidebarSelection ? undefined : entry.kind === 'group'
              ? isBotGroupRowActive(activeSelection, { groupId: entry.row.item.ref.id, deviceId: entry.row.host.deviceId })
              : isTeammateRowActive(activeSelection, {
                  botId: entry.row.item.ref.id,
                  deviceId: entry.row.host.deviceId,
                  conversationSessionId: teammateConversationSessionId(entry.row),
                })}
            online={entry.kind === 'group' ? groups.isOnline(entry.row.host) : roster.isOnline(entry.row.host)}
            connected={entry.kind === 'bot' ? (roster.connectionState ? roster.connectionState(entry.row.host) : roster.isOnline(entry.row.host)) : null}
            quiet={entry.kind === 'bot' && quietPresence(entry.row)}
            taskSummary={
              entry.kind === 'group'
                ? activeTasksByGroup?.get(entry.row.item.ref.id)
                : activeTasksByTeammate?.get(teammateKeyForRow(entry.row))
            }
            ackKey={entry.kind === 'bot' ? teammateKeyForRow(entry.row) : undefined}
            onPress={() => entry.kind === 'group' ? openGroup(entry.row) : openTeammate(entry.row)}
            onBeforeMenuOpen={swipeRegistry ? () => { swipeRegistry.closeOpenRow(); } : undefined}
            onTogglePin={canTogglePin(entry) ? () => { void togglePin(entry); } : undefined} />
        );
        return (
          <DisclosureItem exit>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.strip} testID="home.teammatesStrip"
              onLayout={event => setStripWidth(event.nativeEvent.layout.width)}
              onContentSizeChange={setStripContentWidth}>
              {pinnedEntries.map(renderStripCell)}
              {pinnedEntries.length > 0 && unpinnedEntries.length > 0 ? (
                <View
                  style={styles.stripPinDivider}
                  testID="home.teammatesStrip.pinDivider"
                  accessibilityElementsHidden
                  importantForAccessibility="no"
                />
              ) : null}
              {unpinnedEntries.map(renderStripCell)}
            </ScrollView>
            {stripActiveTasks}
          </DisclosureItem>
        );
      })()
      : <DisclosureItem exit>
        {preview.map((entry, index) => renderRow(entry, !hasMore && index === preview.length - 1))}
        {hasMore && showAll ? <DisclosureItem exit>{extra.map(entry => renderRow(entry, false))}</DisclosureItem> : null}
        {hasMore ? <HomeReadingRow accessibilityRole="button" accessibilityState={{ expanded: showAll }}
          accessibilityLabel={showAll ? t('devices.companions.section.showLess') : [
            t('devices.companions.section.showAllA11y', { count: entries.length }), summaryA11yLabel,
          ].filter(Boolean).join(', ')}
          onPress={() => runDisclosure(() => setShowAll(value => !value))} onPressIn={prepareDisclosure}
          rowStyle={styles.moreRow} style={({ pressed }) => pressed && mobileInteractionStyles.pressed} testID="home.teammatesShowAll">
          <Text style={styles.moreText} numberOfLines={1}>{t(showAll ? 'devices.companions.section.showLess' : 'devices.companions.section.showAll')}</Text>
          {showAll ? null : <Text style={styles.moreCount} numberOfLines={1}>{entries.length}</Text>}
          {!showAll && ordinaryGroupUnreadTotal > 0 ? (
            <View style={styles.unreadCountPill} testID="home.teammatesMoreUnread">
              <Text style={styles.unreadCountPillText} numberOfLines={1}>
                {ordinaryGroupUnreadTotal > 99 ? '99+' : String(ordinaryGroupUnreadTotal)}
              </Text>
            </View>
          ) : null}
          {!showAll && strongAttentionLabel ? <View style={attentionStyle} testID="home.teammatesMoreAttention" /> : null}
          {showAll
            ? <ChevronUp color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.medium} />
            : <ChevronDown color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.medium} />}
        </HomeReadingRow> : null}
      </DisclosureItem>}
    {showFooter ? <View style={styles.footer} /> : null}
  </DisclosureItem> : null;
  return (
    <>
      {body}
      <MountOnFirstOpen open={optionsOpen}>
        {() => (
          <HomeSectionOptionsSheet
            visible={optionsOpen}
            title={title}
            sections={optionSections}
            testID="home.teammatesOptionsSheet"
            presentationKey={optionsPresentation}
            onClose={closeOptions}
            onClosed={handleOptionsClosed}
          />
        )}
      </MountOnFirstOpen>
      <HiddenChatGroupsSheet visible={hiddenGroupsOpen} onClose={closeHiddenGroups} refresh={groups.refresh} />
      {creator.sheets}
    </>
  );
}

function useAttentionSummary(
  entries: readonly TeammateListEntry[] | null,
  activities: ReadonlyMap<string, string>,
  isOnline: (host: RemoteResourceHostTarget) => boolean,
  isGroupOnline: (host: RemoteResourceHostTarget) => boolean,
  activeTasksByTeammate?: ReadonlyMap<string, MobileTeammateTasksSummary>,
  teammateKeyForRow?: (row: HostedRemoteCollectionItem) => string,
) {
  const { user } = useAuth();
  const userId = user?.id ?? '';
  const taskDoneAckByKey = useMobilePartnerTaskDoneAckMap(userId);
  const { t, i18n } = useTranslation();
  const readUnreadKey = useCallback(() => {
    let mentioned = false;
    let hasNonGroupUnread = false;
    let ordinaryGroupUnreadTotal = 0;
    for (const entry of entries ?? []) {
      const { row } = entry;
      if (entry.kind === 'bot') {
        const tmKey = teammateKeyForRow ? teammateKeyForRow(row) : undefined;
        const summary = activeTasksByTeammate && tmKey ? activeTasksByTeammate.get(tmKey) : undefined;
        const taskDoneAck = tmKey ? { partnerKey: tmKey, acknowledgements: taskDoneAckByKey } : undefined;
        if (teammateUnread(userId, row.host.deviceId, row.item.ref.id, row.item.display).unread || hasUnacknowledgedPartnerTaskDone(summary, taskDoneAck)) {
          hasNonGroupUnread = true;
        }
        continue;
      }
      const outer = resolveMobileBotGroupOuterState(row, userId, isGroupOnline(row.host));
      if (outer.mentioned) mentioned = true;
      ordinaryGroupUnreadTotal += outer.ordinaryUnreadCount;
    }
    return `${Number(hasNonGroupUnread)}:${Number(mentioned)}:${ordinaryGroupUnreadTotal}`;
  }, [activeTasksByTeammate, entries, isGroupOnline, taskDoneAckByKey, teammateKeyForRow, userId]);
  const unreadKey = useSyncExternalStore(subscribeRemoteResourceCache, readUnreadKey);
  const [nonGroupPart, mentionedPart, ordinaryPart] = unreadKey.split(':');
  const hasNonGroupUnread = nonGroupPart === '1';
  const mentioned = mentionedPart === '1';
  const ordinaryGroupUnreadTotal = Number(ordinaryPart) || 0;
  const unreadSummary = { hasNonGroupUnread, mentioned, ordinaryGroupUnreadTotal };
  let errorLabel = '';
  for (const { kind, row } of entries ?? []) {
    if (kind === 'group') continue;
    const online = isOnline(row.host);
    const { waiting, attention } = teammateAttention(row, online, activities, i18n.language);
    if (waiting) return { ...unreadSummary, waiting, errorLabel: '' };
    const summary = activeTasksByTeammate && teammateKeyForRow
      ? activeTasksByTeammate.get(teammateKeyForRow(row))
      : undefined;
    if (summary && summary.awaitingCount > 0) return { ...unreadSummary, waiting: true, errorLabel: '' };
    const hasError = (online && (row.item.display.teammateActivity?.phase === 'error' || activities.get(row.key) === 'error'))
      || Boolean(summary && summary.errorCount > 0);
    errorLabel ||= attention || (hasError ? t('devices.companions.avatarStatus.error') : '');
  }
  return { ...unreadSummary, waiting: false, errorLabel };
}

interface StripCellProps {
  entry: TeammateListEntry; pinned: boolean; selected?: boolean; online: boolean; connected: boolean | null; quiet: boolean;
  taskSummary?: MobileTeammateTasksSummary;
  ackKey?: string;
  onPress(): void;
  onBeforeMenuOpen?(): void;
  onTogglePin?(): void;
}

function StripCell({ entry, pinned, selected, online, connected, quiet, taskSummary, ackKey, onPress, onBeforeMenuOpen, onTogglePin }: StripCellProps) {
  const { i18n } = useTranslation();
  const currentPress = useRef(onPress);
  const currentBeforeMenuOpen = useRef(onBeforeMenuOpen);
  const currentTogglePin = useRef(onTogglePin);
  useLayoutEffect(() => {
    currentPress.current = onPress;
    currentBeforeMenuOpen.current = onBeforeMenuOpen;
    currentTogglePin.current = onTogglePin;
  }, [onPress, onBeforeMenuOpen, onTogglePin]);
  const press = useCallback(() => currentPress.current(), []);
  const beforeMenuOpen = useCallback(() => currentBeforeMenuOpen.current?.(), []);
  const togglePin = useCallback(() => currentTogglePin.current?.(), []);
  const { row } = entry;
  const menuEnabled = Boolean(onTogglePin) && (entry.kind === 'group' ? online : true);
  const menuTestID = `home.teammatesStrip.menu.${entry.kind}.${row.host.deviceId}.${row.item.ref.id}`;
  return (
    <CompanionPinContextMenu
      pinned={pinned}
      enabled={menuEnabled}
      layout="cell"
      onTogglePin={onTogglePin ? togglePin : undefined}
      onBeforeOpen={onBeforeMenuOpen ? beforeMenuOpen : undefined}
      testID={menuTestID}
    >
      {({ onLongPress }) => {
        if (entry.kind === 'group') {
          return <GroupStripCell entry={entry} pinned={pinned} selected={selected} online={online} connected={connected} quiet={quiet}
            taskSummary={taskSummary} onPress={press} onLongPress={onLongPress} onTogglePin={onTogglePin ? togglePin : undefined} />;
        }
        const { display } = row.item;
        return <BotStripCell deviceId={row.host.deviceId} botId={row.item.ref.id} selected={selected}
          title={resolveRemoteText(display.title, i18n.language)} pinned={pinned} lastReplyAt={display.lastReplyAt}
          lastReadAt={display.lastReadAt} unreadCount={display.unreadCount} topicUnreadCount={display.topicUnreadCount}
          avatarKind={display.avatar?.kind} avatarValue={display.avatar?.value}
          avatarFallback={display.avatar?.fallbackText} avatarColor={display.avatar?.color}
          sessionId={teammateConversationSessionId(entry.row)} activityPhase={display.teammateActivity?.phase}
          failed={display.status?.tone === 'warning' || display.status?.tone === 'critical'}
          connected={connected} quiet={quiet} working={online && !!display.generation}
          taskSummary={taskSummary}
          ackKey={ackKey}
          onPress={press} onLongPress={onLongPress} onTogglePin={onTogglePin ? togglePin : undefined} />;
      }}
    </CompanionPinContextMenu>
  );
}

const StripAvatar = memo(RemoteCompanionAvatar);
const BotStripCell = memo(function BotStripCell({ deviceId, botId, selected: isCurrent, title, pinned, lastReplyAt, lastReadAt, unreadCount, topicUnreadCount,
  avatarKind, avatarValue, avatarFallback, avatarColor, connected, quiet, working, onPress, onLongPress, onTogglePin, sessionId, activityPhase, failed, taskSummary, ackKey }: {
  deviceId: string; botId: string; selected?: boolean; title: string; pinned: boolean; lastReplyAt?: number;
  lastReadAt?: number; unreadCount?: number; topicUnreadCount?: number;
  sessionId?: string | null; activityPhase?: string; failed: boolean;
  avatarKind?: string; avatarValue?: string; avatarFallback?: string; avatarColor?: string;
  connected: boolean | null; quiet: boolean; working: boolean;
  taskSummary?: MobileTeammateTasksSummary;
  ackKey?: string;
  onPress(): void; onLongPress?(): void; onTogglePin?(): void;
}) {
  const { t } = useTranslation();
  const { colors, mode } = useTheme();
  const wallpaper = useWallpaper();
  const opens = { kind: 'companion', id: botId, deviceId } as const;
  const selected = useShownSelection(isCurrent, opens);
  const activeFill = selected ? resolveSidebarActiveFill(colors, mode, wallpaper) : undefined;
  const styles = useReadingThemedStyles(makeStyles);
  const { user } = useAuth();
  const userId = user?.id ?? '';
  const taskDoneAckByKey = useMobilePartnerTaskDoneAckMap(userId);
  const readUnread = useCallback(() => teammateUnread(userId, deviceId, botId, { lastReplyAt, lastReadAt, unreadCount, topicUnreadCount }).unread,
    [userId, deviceId, botId, lastReplyAt, lastReadAt, unreadCount, topicUnreadCount]);
  const unread = useSyncExternalStore(subscribeRemoteResourceCache, readUnread);
  const baseStatus = useTeammateStatus({ sessionId, deviceId, activities: activityPhase ? [{ phase: activityPhase }] : [],
    online: connected, quietOffline: quiet, working, failed, unread });
  const taskDoneAck = ackKey ? { partnerKey: ackKey, acknowledgements: taskDoneAckByKey } : undefined;
  const status = mergeTeammateTaskStatus(baseStatus, taskSummary, 'bot', { taskDoneAck });
  const avatar = useMemo(() => avatarKind === undefined ? undefined : {
    kind: avatarKind, value: avatarValue ?? '', fallbackText: avatarFallback ?? '', color: avatarColor,
  }, [avatarKind, avatarValue, avatarFallback, avatarColor]);
  const dimmed = connected === false && !quiet;
  const offline = dimmed ? t('devices.resources.hostOffline') : '';
  return <HomeReadingRow accessibilityRole="button" disabled={false} accessibilityState={{ disabled: false, ...(isCurrent === undefined ? {} : { selected: isCurrent }) }}
    accessibilityLabel={[title, pinned ? t('devices.companions.pinned') : '', offline, status !== 'idle' ? t(`devices.companions.avatarStatus.${status}`) : '', unread ? t('devices.companions.unread') : ''].filter(Boolean).join(', ')}
    accessibilityActions={onTogglePin ? [{ name: 'togglePin', label: t(pinned ? 'devices.companions.unpin' : 'devices.companions.pin') }] : undefined}
    onAccessibilityAction={onTogglePin ? (event) => { if (event.nativeEvent.actionName === 'togglePin') onTogglePin(); } : undefined}
    delayLongPress={onLongPress ? SESSION_ROW_LONG_PRESS_MS : undefined}
    onPress={onPress} onLongPress={onLongPress} rowStyle={styles.cell} style={({ pressed }) => [selected && { backgroundColor: activeFill }, pressed && mobileInteractionStyles.pressed]}
    testID={`home.teammatesStrip.bot.${deviceId}.${botId}`}>
    <PendingOpenFill {...opens} hidden={selected} style={styles.cellFill} />
    <View style={styles.cellAvatar}>
      <View style={dimmed ? { opacity: OFFLINE_AVATAR_OPACITY } : undefined}>
        <StripAvatar avatar={avatar} deviceId={deviceId} name={title} online={connected === true} size={STRIP_AVATAR_SIZE} framed />
      </View>
      <TeammateStatusDot status={status} cutoutColor={activeFill} />
    </View>
    <Text style={styles.cellName} numberOfLines={1}>{title}</Text>
  </HomeReadingRow>;
});

function GroupStripCell({ entry, pinned, selected: isCurrent, online, connected, quiet, taskSummary, onPress, onLongPress, onTogglePin }: Omit<StripCellProps, 'onBeforeMenuOpen'> & { onLongPress?(): void }) {
  const { t, i18n } = useTranslation();
  const { colors, mode } = useTheme();
  const wallpaper = useWallpaper();
  const opens = { kind: 'group', id: entry.row.item.ref.id, deviceId: entry.row.host.deviceId } as const;
  const selected = useShownSelection(isCurrent, opens);
  const activeFill = selected ? resolveSidebarActiveFill(colors, mode, wallpaper) : undefined;
  const styles = useReadingThemedStyles(makeStyles);
  const { user } = useAuth();
  const identityFor = useBotGroupIdentities(entry.row.host.deviceId);
  useSyncExternalStore(subscribeRemoteResourceCache, remoteResourceCacheRevision);
  const { row } = entry;
  const display = row.item.display;
  const title = resolveRemoteText(display.title, i18n.language);
  const group = entry.kind === 'group';
  const groupOuter = group ? resolveMobileBotGroupOuterState(row, user?.id ?? '', online) : null;
  const unread = groupOuter
    ? groupOuter.unread
    : isRemoteResourceUnread(user?.id ?? '', row.host.deviceId, row.item.ref.id, display.lastReplyAt);
  const groupUnreadCount = groupOuter && groupOuter.unread
    ? Math.max(1, groupOuter.unreadCount ?? 1)
    : undefined;
  const mutedUnread = groupOuter ? groupOuter.mutedUnread : false;
  const mentioned = groupOuter ? groupOuter.mentioned : false;
  const working = !group && online && !!display.generation;
  const baseStatus = groupOuter
    ? groupOuter.status
    : resolveTeammateStatus({ online, unread, working, activities: [display.teammateActivity] });
  const status = group ? mergeTeammateTaskStatus(baseStatus, taskSummary, 'group') : baseStatus;
  const dimmed = group ? !online : connected === false && !quiet;
  const offline = dimmed ? t('devices.resources.hostOffline') : '';
  return <HomeReadingRow accessibilityRole="button" disabled={group && !online} accessibilityState={{ disabled: group && !online, ...(isCurrent === undefined ? {} : { selected: isCurrent }) }}
    accessibilityLabel={[
      title,
      pinned ? t('devices.companions.pinned') : '',
      offline,
      status !== 'idle' ? t(`devices.companions.avatarStatus.${status}`) : '',
      mentioned ? t('groupChat.thread.mentioned') : '',
      groupUnreadCount !== undefined
        ? `${t('devices.companions.unread')} ${formatTeammateUnreadBadgeCount(groupUnreadCount)}`
        : unread
          ? t('devices.companions.unread')
          : mutedUnread
            ? t('groupChat.settings.notifications.mentions')
            : '',
    ].filter(Boolean).join(', ')}
    accessibilityActions={onTogglePin ? [{ name: 'togglePin', label: t(pinned ? 'devices.companions.unpin' : 'devices.companions.pin') }] : undefined}
    onAccessibilityAction={onTogglePin ? (event) => { if (event.nativeEvent.actionName === 'togglePin') onTogglePin(); } : undefined}
    delayLongPress={onLongPress ? SESSION_ROW_LONG_PRESS_MS : undefined}
    onPress={onPress} onLongPress={onLongPress} rowStyle={styles.cell} style={({ pressed }) => [selected && { backgroundColor: activeFill }, pressed && mobileInteractionStyles.pressed]}
    testID={`home.teammatesStrip.${group ? 'group' : 'bot'}.${row.host.deviceId}.${row.item.ref.id}`}>
    <PendingOpenFill {...opens} hidden={selected} style={styles.cellFill} />
    <View style={styles.cellAvatar}>
      <View style={dimmed ? { opacity: OFFLINE_AVATAR_OPACITY } : undefined}>
        {group
          ? <BotGroupDuoAvatar deviceId={row.host.deviceId} variant="strip" online={online} picture={{ name: title, url: botGroupPictureFromAvatar(display.avatar) }}
            members={botGroupAvatarMembers(row, i18n.language, identityFor)} />
          : <RemoteCompanionAvatar avatar={display.avatar} deviceId={row.host.deviceId} name={title} online={connected === true} size={STRIP_AVATAR_SIZE} framed />}
      </View>
      <TeammateStatusDot
        status={status}
        group={group}
        mentioned={mentioned}
        unreadCount={groupUnreadCount}
        mutedUnread={mutedUnread}
        cutoutColor={activeFill}
      />
    </View>
    <Text style={styles.cellName} numberOfLines={1}>{title}</Text>
  </HomeReadingRow>;
}

function resolveCachedTeammateRow(
  row: HostedRemoteCollectionItem,
  userId: string,
  collectionOwner: string,
): HostedRemoteCollectionItem | null {
  const collectionId = row.item.ref.collectionId;
  const botId = row.item.ref.id;
  const deviceId = row.host.deviceId;
  if (!botId || !deviceId) return null;
  const memoryRow = peekRemoteCollectionCache(collectionOwner, collectionId).find(
    (candidate) => candidate.host.deviceId === deviceId
      && candidate.item.ref.kind === 'bot'
      && candidate.item.ref.id === botId
      && candidate.item.revision !== CLOUD_ROW_REVISION
      && hasTeammateConversation(candidate),
  );
  if (memoryRow) return memoryRow;
  const snapshotItem = userId ? cachedBotItem?.(userId, collectionId, deviceId, botId) ?? null : null;
  if (snapshotItem) {
    const snapshotRow: HostedRemoteCollectionItem = { ...row, item: snapshotItem };
    if (hasTeammateConversation(snapshotRow)) return snapshotRow;
  }
  const canonicalSession = remoteSessionStore.getSessions?.().find((session) =>
    session.source === 'bot'
    && session.status !== 'deleted'
    && !session.creationPreviewOnly
    && session.companion?.id === botId
    && session.companion?.role === 'canonical'
    && (session.deviceLinkDeviceId ?? remoteSessionStore.getSessionDeviceId?.(session.id)) === deviceId,
  );
  return canonicalSession ? withTeammateConversationSession(row, canonicalSession.id) : null;
}

function sameHosts(a: readonly RemoteResourceHostTarget[], b: readonly RemoteResourceHostTarget[]): boolean {
  return a.length === b.length && a.every((host, index) =>
    host.deviceId === b[index].deviceId && host.deviceName === b[index].deviceName);
}

const makeStyles = (colors: ThemeColors, reading: ReadingLayout) => StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center' },
  headerToggle: { flex: 1, backgroundColor: 'transparent' },
  headerToggleCompact: { paddingRight: spacing.xs },
  headerUnreadAction: { alignItems: 'center', justifyContent: 'center', minWidth: 44, minHeight: 44, paddingHorizontal: spacing.xs, backgroundColor: 'transparent' },
  headerAction: { alignItems: 'center', justifyContent: 'center', minWidth: 44, minHeight: 44, borderRadius: radius.pill, backgroundColor: 'transparent' },
  strip: { flexDirection: 'row', gap: spacing.sm, paddingHorizontal: spacing.lg, paddingBottom: spacing.md },
  stripPinDivider: {
    width: 1,
    height: STRIP_PIN_DIVIDER_HEIGHT,
    marginTop: (TEAMMATE_AVATAR.stripTarget - STRIP_AVATAR_SIZE) / 2 + (STRIP_AVATAR_SIZE - STRIP_PIN_DIVIDER_HEIGHT) / 2,
    backgroundColor: colors.border,
  },
  cell: { width: STRIP_CELL_WIDTH, minHeight: TEAMMATE_AVATAR.stripTarget, alignItems: 'center', gap: spacing.xs,
    paddingVertical: (TEAMMATE_AVATAR.stripTarget - STRIP_AVATAR_SIZE) / 2, borderRadius: radius.container },
  cellFill: { borderRadius: radius.container },
  cellAvatar: { width: STRIP_AVATAR_SIZE, height: STRIP_AVATAR_SIZE },
  cellName: { width: STRIP_CELL_WIDTH, color: colors.textPrimary, fontSize: typeScale.caption, lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium, textAlign: 'center' },
  unreadCountPill: { minWidth: reading.scale(20), height: reading.scale(20), paddingHorizontal: 6, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center',
    backgroundColor: colors.surfaceChip },
  unreadCountPillText: { color: colors.textPrimary, fontSize: typeScale.caption, lineHeight: lineHeight.micro,
    fontWeight: fontWeight.medium, fontVariant: ['tabular-nums'] },
  unreadDot: { width: TEAMMATE_AVATAR.dot, height: TEAMMATE_AVATAR.dot, borderRadius: radius.pill, backgroundColor: colors.botUnread },
  attentionDot: { backgroundColor: colors.statusAwaiting },
  errorDot: { backgroundColor: colors.statusError },
  moreRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, height: SHOW_ALL_ROW_HEIGHT,
    paddingLeft: spacing.lg + COMPANION_ROW_AVATAR_SIZE + spacing.md, paddingRight: spacing.lg },
  moreText: { flexShrink: 1, color: colors.textSecondary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.regular },
  moreCount: { color: colors.textTertiary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.regular,
    fontVariant: ['tabular-nums'] },
  footer: { backgroundColor: colors.border, height: StyleSheet.hairlineWidth },
});
