import { HomeReadingRow } from './HomeReadingRow';
import { HiddenChatGroupsSheet } from './HiddenChatGroups';
import {
  TEAMMATE_AVATAR,
  hasUnacknowledgedPartnerTaskDone,
  mergeTeammateTaskStatus,
  resolveTeammateStatus,
} from '@cindy/maker-shared/teammate-status';
import {
  acknowledgeMobilePartnerTaskDone,
  useMobilePartnerTaskDoneAckMap,
} from './partnerTaskDoneAckStore';
import { comparePartnerActiveTasks } from '@cindy/maker-shared/partner-workspace-tasks';
import { TeammateStatusDot } from './TeammateStatusDot';
import { useTeammateStatus, useRosterActivities, teammateAttention } from './useTeammateStatus';
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement } from 'react';
import { Alert, Keyboard, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { NavigationContext, NavigationRouteContext, useIsFocused } from 'expo-router/react-navigation';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, ChevronUp, CircleUserRound, Eye, LayoutList, Plus, RefreshCw } from 'lucide-react-native';
import { resolveRemoteText } from '@cindy/device-link';
import { deviceDisplayName } from '@/device-link/deviceName';
import { BUDDY_SET_LIMIT, buddySetMemberLabels } from '@cindy/maker-shared/buddy-sets';
import { useAuth } from '@/auth/AuthContext';
import { openManualChatInvite } from '@/chat/chatInviteIntent';
import { useChatClient } from '@/chat/useChatServer';
import { Text } from '@/components/AppText';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { RemoteCompanionAvatar } from '@/components/RemoteCompanionAvatar';
import { CLOUD_ROW_REVISION, cloudActorForRow, cloudCompanionRows } from '@/chat/cloudCompanion';
import { useCloudCompanionHome } from '@/chat/useCloudCompanion';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { isRemoteResourceUnread, remoteResourceCacheRevision, subscribeRemoteResourceCache } from '@/device-link/remoteResourceCache';
import { invokeRemoteResourceAction, type HostedRemoteCollectionItem, type RemoteResourceHostTarget } from '@/device-link/remoteResources';
import { useGuardedPush } from '@/utils/useGuardedPush';
import { useStableValue } from '@/utils/useStableValue';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { useWallpaper } from '@/theme/wallpaper';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { BotGroupDuoAvatar, useBotGroupIdentities } from './BotGroupAvatars';
import { botGroupPictureFromAvatar } from '@cindy/maker-shared/botGroupChat';
import { OFFLINE_AVATAR_OPACITY } from './BotGroupList';
import { botGroupMemberLinks } from './botGroupRemote';
import { botGroupRoute } from './botGroupNavigation';
import { COMPANION_ROW_AVATAR_SIZE } from './CompanionListRow';
import { CompanionPinContextMenu } from './CompanionPinContextMenu';
import {
  isBotGroupRowActive,
  isTeammateRowActive,
  resolveSidebarActiveFill,
  teammateConversationSessionId,
  useHomeActiveSelection,
} from './HomeActiveSelectionContext';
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
import { useBuddySets } from './useBuddySets';
import { BuddySetGroups, toBuddySetRosterRow } from './BuddySetGroups';
import { BuddySetSheet } from './BuddySetSheet';
import { mobileBuddySetCopy, type BuddySetCandidate } from './buddySetCopy';
import { cloudCompanionRoute, hostSupportsTeammatePin, hostTeammatePinState, type TeammatePinState } from './teammateNavigation';
import { botPinFallbackKey, useTeammateLocalPins } from './teammatePinStore';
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
  const activeSelection = useHomeActiveSelection();
  const styles = useThemedStyles(makeStyles);
  const list = useThemedStyles(homeListStyles);
  const guardedPush = useGuardedPush();
  const push = hostPush ?? guardedPush;
  const navigation = useTeammateNavigation(push);
  const { invoke, openLink } = useDeviceLink();
  const focused = useIsFocused() && active;
  const { roster, groups } = shared;
  const cloud = useCloudCompanionHome(focused && visible);
  const items = useMemo(() => {
    const base = cloud.supported ? cloudCompanionRows(roster.items, cloud.actors, cloud.deviceNames, cloud.retiredBotIds) : roster.items;
    return dedupeMigratedTeammateRows(base, roster.isOnline);
  }, [cloud.actors, cloud.deviceNames, cloud.retiredBotIds, cloud.supported, roster.isOnline, roster.items]);
  const listedCompanions = roster.items.map(row => `${row.key}\t${row.item.revision}`).sort().join('\n');
  const refreshCloud = cloud.refresh;
  useEffect(() => { if (cloud.supported) void refreshCloud(); }, [cloud.supported, listedCompanions, refreshCloud, refreshKey]);
  const quietPresence = (row: HostedRemoteCollectionItem) => cloud.supported && !!cloudActorForRow(cloud.actors, row);
  const showGroups = groups.supported || groups.items.length > 0;
  const search = query.trim();
  const owner = navigation.owner;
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
      const serverPinnedAt = typeof result?.pinnedAt === 'number' && Number.isFinite(result.pinnedAt) && result.pinnedAt > 0
        ? result.pinnedAt : nextPinnedAt;
      setOptimisticPins((previous) => {
        if (!previous.has(rowKey)) return previous;
        const next = new Map(previous);
        next.set(rowKey, { pinned: nextPinned, pinnedAt: nextPinned ? serverPinnedAt : 0, baseRevision, confirmed: true });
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
  const [buddySets, updateBuddySets, buddySetsStatus, retryBuddySets, buddySetsSaveFailed, retrySaveBuddySets] = useBuddySets(owner);
  const buddySetCopy = mobileBuddySetCopy(t);
  const [buddySetEdit, setBuddySetEdit] = useState<{ visible: boolean; buddySetId: string | null }>({ visible: false, buddySetId: null });
  const effectiveCindyIds = useMemo(
    () => cindyTeammateIds ?? new Set(cloud.cindyIds ?? []),
    [cloud.cindyIds, cindyTeammateIds],
  );
  const getBuddySetCandidates = useCallback((): BuddySetCandidate[] => {
    const bots = entries.flatMap((entry) => {
      const { id, kind } = toBuddySetRosterRow(entry, effectiveCindyIds);
      if (kind !== 'buddy') return [];
      return [{
        id,
        name: resolveRemoteText(entry.row.item.display.title, i18n.language),
        deviceId: entry.row.host.deviceId,
        deviceName: entry.row.host.deviceName,
      }];
    });
    const deviceNameSources = bots.map(({ deviceId, deviceName }) => ({ deviceId, name: deviceName }));
    const labels = buddySetMemberLabels(bots, ({ deviceId, name }) => deviceDisplayName(deviceId, name, deviceNameSources));
    return bots.map(({ id, name }) => ({ id, name, ...labels.get(id) }));
  }, [entries, effectiveCindyIds, i18n.language]);
  const { user } = useAuth();
  const effectiveCloudIds = useMemo(
    () => cloudTeammateIds ?? new Set(cloud.actors.filter(actor => actor.kind === 'bot').map(actor => actor.externalId)),
    [cloud.actors, cloudTeammateIds],
  );
  const teammateKeyForRow = useCallback(
    (row: HostedRemoteCollectionItem) =>
      taskTeammateKey(row.item.ref.id, row.host.deviceId, effectiveCloudIds, effectiveCindyIds),
    [effectiveCloudIds, effectiveCindyIds],
  );
  const openTeammate = (row: HostedRemoteCollectionItem) => {
    if (swipeRegistry?.closeOpenRow()) return;
    const ackKey = teammateKeyForRow(row);
    const summary = activeTasksByTeammate?.get(ackKey);
    const onOpened = summary && summary.unreadDoneCount > 0
      ? () => { acknowledgeMobilePartnerTaskDone(user?.id ?? '', ackKey, summary.unreadDoneKeys); }
      : undefined;
    const actor = cloud.supported && (row.item.revision === CLOUD_ROW_REVISION || !roster.isOnline(row.host))
      ? cloudActorForRow(cloud.actors, row) : null;
    if (actor) {
      Keyboard.dismiss();
      const route = cloudCompanionRoute(row, actor.id, i18n.language);
      if (onOpened) push(route, onOpened);
      else push(route);
    } else if (onOpened) void navigation.openTeammate(row, { onOpened });
    else void navigation.openTeammate(row);
  };
  const openGroup = (row: HostedRemoteCollectionItem) => {
    if (swipeRegistry?.closeOpenRow()) return;
    Keyboard.dismiss();
    push(botGroupRoute(row.host, row.item.ref.id));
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
  const [collapsedTasksState, setCollapsedTasksState] = useState<{ owner: string; expanded: boolean }>({
    owner: '',
    expanded: false,
  });
  const collapsedTasksExpanded = collapsedTasksState.owner === owner ? collapsedTasksState.expanded : false;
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
    onOpenTask,
  });
  const stored = local?.owner === owner ? local.collapsed : navigation.teammatesCollapsed;
  const effectiveViewMode: HomeTeammatesViewMode = search ? 'list' : viewMode;
  const collapsed = stored && !search;
  const collapsedAvatars = effectiveViewMode === 'list' && collapsed && showCollapsedAvatars;
  const showStrip = (effectiveViewMode === 'icons' && !collapsed) || collapsedAvatars;
  const headerOnly = collapsed && !collapsedAvatars;
  const hasBuddySets = buddySets.sets.length > 0;
  const buddySetsFailed = buddySetsStatus === 'error';
  const buddySetsFailure = buddySetsSaveFailed
    ? { label: buddySetCopy.saveFailed, retry: retrySaveBuddySets }
    : buddySetsFailed
      ? { label: t('devices.resources.loadFailed'), retry: retryBuddySets }
      : null;
  const [showAll, setShowAll] = useRetainedHomeState(getHomeViewSession(), 'teammatesShowAll', false);
  const preview = search ? entries : entries.slice(0, HOME_TEAMMATE_PREVIEW_LIMIT);
  const extra = useMemo(() => search ? [] : entries.slice(HOME_TEAMMATE_PREVIEW_LIMIT), [entries, search]);
  const summaryOnHeader = collapsed || showStrip;
  const summaryEntries = summaryOnHeader ? entries : showAll ? null : extra;
  const { unread, mentioned, hasNonGroupUnread, waiting, errorLabel } = useAttentionSummary(
    visible ? summaryEntries : null,
    activities,
    roster.isOnline,
    groups.isOnline,
    activeTasksByTeammate,
    activeTasksByGroup,
    teammateKeyForRow,
  );
  const attentionLabel = [
    unread ? t('devices.companions.unread') : '',
    mentioned ? t('groupChat.thread.mentioned') : '',
    waiting ? t('devices.companions.awaiting') : errorLabel,
  ].filter(Boolean).join(', ');
  const attentionStyle = [
    styles.unreadDot,
    waiting
      ? styles.attentionDot
      : errorLabel
        ? styles.errorDot
        : mentioned || hasNonGroupUnread
          ? null
          : styles.neutralUnreadDot,
  ];
  const setTeammatesCollapsed = navigation.setTeammatesCollapsed;
  const toggleCollapsed = useCallback(() => {
    if (swipeRegistry?.closeOpenRow()) return;
    const next = !stored;
    runDisclosure(() => {
      setLocal({ owner, collapsed: next });
      if (next) {
        setShowAll(false);
        setCollapsedTasksState({ owner, expanded: false });
      }
    });
    void setTeammatesCollapsed(next);
  }, [stored, owner, runDisclosure, setTeammatesCollapsed, setShowAll, swipeRegistry]);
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
    onNewBuddySet: buddySetsStatus === 'ready' && buddySets.sets.length < BUDDY_SET_LIMIT
      ? () => setBuddySetEdit({ visible: true, buddySetId: null }) : undefined,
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
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [hiddenGroupsOwner, setHiddenGroupsOwner] = useState<string | null>(null);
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
    setOptionsOpen(true);
  }, [swipeRegistry]);
  const closeOptions = useCallback(() => {
    setOptionsOpen(false);
  }, []);
  const handleOptionsClosed = useCallback(() => {
    const action = pendingOptionsAction.current;
    pendingOptionsAction.current = null;
    action?.();
  }, []);
  const runAfterOptionsClose = useCallback((action: () => void) => {
    pendingOptionsAction.current = action;
    setOptionsOpen(false);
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
  const shown = visible && (search ? entries.length > 0
    : hasBuddySets || buddySetsFailed || buddySetsSaveFailed || canInvite || !!error || !(!entries.length && (!canCreate || roster.loading)));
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
  const renderStripActiveTasks = (isCollapsedSection: boolean) =>
    onOpenTask && stripTaskEntries.length > 0 ? (
      <HomeTeammatesStripActiveTasks
        entries={stripTaskEntries}
        expanded={isCollapsedSection ? collapsedTasksExpanded : stripTasksExpanded}
        onToggleExpand={() => runDisclosure(() => (
          isCollapsedSection
            ? setCollapsedTasksState((prev) => ({
                owner,
                expanded: !(prev.owner === owner ? prev.expanded : false),
              }))
            : setStripTasksState((prev) => ({
                owner,
                expanded: !(prev.owner === owner ? prev.expanded : false),
              }))
        ))}
        onOpenTask={onOpenTask}
      />
    ) : null;
  useLayoutEffect(() => {
    onNestedTaskKeys?.(new Set(JSON.parse(reachableTaskKeys) as string[]));
  }, [onNestedTaskKeys, reachableTaskKeys]);
  const title = t('devices.companions.title');
  const create = (trigger: ReactElement) => showCreate ? creator.renderTrigger(trigger) : null;
  const hasMore = extra.length > 0;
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
            summaryOnHeader ? attentionLabel : '', buddySetsFailure?.label].filter(Boolean).join(', ')}
          delayLongPress={SESSION_ROW_LONG_PRESS_MS}
          onLongPress={hasOptions ? openOptions : undefined}
          onPress={toggleCollapsed} onPressIn={prepareDisclosure}
          rowStyle={[list.projectRow, styles.headerToggle]} style={({ pressed }) => pressed && mobileInteractionStyles.pressed} testID="home.teammatesHeader">
          {collapsed
            ? <ChevronRight color={colors.textSecondary} size={iconSize.xl} strokeWidth={iconStroke.regular} />
            : <ChevronDown color={colors.textSecondary} size={iconSize.xl} strokeWidth={iconStroke.regular} />}
          <Text style={list.projectTitle} numberOfLines={1}>{title}</Text>
          {(collapsed && !headerOnly) || !entries.length ? null : <Text style={list.projectCount} numberOfLines={1}>{entries.length}</Text>}
          {summaryOnHeader && attentionLabel ? <View style={attentionStyle} testID="home.teammatesAttention" /> : null}
        </HomeReadingRow>
        {headerOnly && buddySetsFailure ? <Pressable accessibilityRole="button"
          accessibilityLabel={`${buddySetsFailure.label} ${t('devices.resources.retry')}`}
          onPress={buddySetsFailure.retry} hitSlop={spacing.xs}
          style={({ pressed }) => [styles.headerAdd, pressed && mobileInteractionStyles.pressed]}
          testID="home.buddySetsHeaderRetry">
          <RefreshCw size={iconSize.sm} color={colors.textTertiary} strokeWidth={iconStroke.regular} />
        </Pressable> : null}
        {create(<HomeReadingRow accessibilityRole="button" accessibilityLabel={creator.label} onPress={creator.press}
          rowStyle={styles.headerAction} style={({ pressed }) => pressed && mobileInteractionStyles.pressed} testID="home.teammatesCreate">
          <Plus color={colors.textSecondary} size={iconSize.action} strokeWidth={iconStroke.regular} />
        </HomeReadingRow>)}
      </View>
    </SwipeableSectionHeader>
    {headerOnly ? renderStripActiveTasks(true) : <>
      {buddySetsFailed ? <Pressable accessibilityRole="button"
        accessibilityLabel={`${t('devices.resources.loadFailed')} ${t('devices.resources.retry')}`}
        onPress={retryBuddySets} hitSlop={spacing.xs} testID="home.buddySetsRetry"
        style={({ pressed }) => [styles.moreRow, pressed && mobileInteractionStyles.pressed]}>
        <RefreshCw size={iconSize.sm} color={colors.textSecondary} strokeWidth={iconStroke.regular} />
        <Text style={styles.moreText} numberOfLines={1}>{t('devices.resources.retry')}</Text>
      </Pressable> : null}
      {buddySetsSaveFailed ? <Pressable accessibilityRole="button"
        accessibilityLabel={`${buddySetCopy.saveFailed} ${t('devices.resources.retry')}`}
        onPress={retrySaveBuddySets} hitSlop={spacing.xs} testID="home.buddySetsSaveRetry"
        style={({ pressed }) => [styles.moreRow, pressed && mobileInteractionStyles.pressed]}>
        <RefreshCw size={iconSize.sm} color={colors.textSecondary} strokeWidth={iconStroke.regular} />
        <Text style={styles.moreText} numberOfLines={1}>{buddySetCopy.saveFailed}</Text>
      </Pressable> : null}
      {!entries.length ? (hasBuddySets && !showStrip ? <BuddySetGroups
          entries={[]}
          cindyIds={effectiveCindyIds}
          buddySets={buddySets}
          onChange={updateBuddySets}
          onEditSet={(buddySetId) => setBuddySetEdit({ visible: true, buddySetId })}
          renderRow={renderRow}
          query={search}
          runDisclosure={runDisclosure}
          prepareDisclosure={prepareDisclosure}
        /> : null)
        : showStrip ? <DisclosureItem exit>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.strip} testID="home.teammatesStrip">
          {entries.map(entry => <StripCell key={`${entry.kind}:${entry.row.key}`} entry={entry}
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
            onTogglePin={canTogglePin(entry) ? () => { void togglePin(entry); } : undefined} />)}
        </ScrollView>
        {renderStripActiveTasks(collapsed)}
      </DisclosureItem>
      : <DisclosureItem exit>
        <BuddySetGroups
          entries={showAll ? entries : preview}
          cindyIds={effectiveCindyIds}
          buddySets={buddySets}
          onChange={updateBuddySets}
          onEditSet={(buddySetId) => setBuddySetEdit({ visible: true, buddySetId })}
          renderRow={(entry, last) => renderRow(entry, last && !hasMore)}
          query={search}
          runDisclosure={runDisclosure}
          prepareDisclosure={prepareDisclosure}
          exitTailFrom={showAll && hasMore ? preview.length : undefined}
          tailTestID="home.teammatesTail"
        />
        {hasMore ? <HomeReadingRow accessibilityRole="button" accessibilityState={{ expanded: showAll }}
          accessibilityLabel={showAll ? t('devices.companions.section.showLess') : [
            t('devices.companions.section.showAllA11y', { count: entries.length }), attentionLabel,
          ].filter(Boolean).join(', ')}
          onPress={() => runDisclosure(() => setShowAll(value => !value))} onPressIn={prepareDisclosure}
          rowStyle={styles.moreRow} style={({ pressed }) => pressed && mobileInteractionStyles.pressed} testID="home.teammatesShowAll">
          <Text style={styles.moreText} numberOfLines={1}>{t(showAll ? 'devices.companions.section.showLess' : 'devices.companions.section.showAll')}</Text>
          {showAll ? null : <Text style={styles.moreCount} numberOfLines={1}>{entries.length}</Text>}
          {!showAll && attentionLabel ? <View style={attentionStyle} testID="home.teammatesMoreAttention" /> : null}
          {showAll
            ? <ChevronUp color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.medium} />
            : <ChevronDown color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.medium} />}
        </HomeReadingRow> : null}
      </DisclosureItem>}
    </>}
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
            onClose={closeOptions}
            onClosed={handleOptionsClosed}
          />
        )}
      </MountOnFirstOpen>
      <HiddenChatGroupsSheet visible={hiddenGroupsOpen} onClose={closeHiddenGroups} refresh={groups.refresh} />
      {creator.sheets}
      <BuddySetSheet visible={buddySetEdit.visible} buddySetId={buddySetEdit.buddySetId}
        buddySets={buddySets} getCandidates={getBuddySetCandidates} onChange={updateBuddySets}
        onClose={() => setBuddySetEdit({ visible: false, buddySetId: null })} />
    </>
  );
}

function useAttentionSummary(
  entries: readonly TeammateListEntry[] | null,
  activities: ReadonlyMap<string, string>,
  isOnline: (host: RemoteResourceHostTarget) => boolean,
  isGroupOnline: (host: RemoteResourceHostTarget) => boolean,
  activeTasksByTeammate?: ReadonlyMap<string, MobileTeammateTasksSummary>,
  activeTasksByGroup?: ReadonlyMap<string, MobileTeammateTasksSummary>,
  teammateKeyForRow?: (row: HostedRemoteCollectionItem) => string,
) {
  const { user } = useAuth();
  const userId = user?.id ?? '';
  const taskDoneAckByKey = useMobilePartnerTaskDoneAckMap(userId);
  const { t, i18n } = useTranslation();
  const readUnreadKey = useCallback(() => {
    let unread = false;
    let mentioned = false;
    let hasNonGroupUnread = false;
    for (const entry of entries ?? []) {
      const { row } = entry;
      const mainUnread = isRemoteResourceUnread(userId, row.host.deviceId, row.item.ref.id,
        row.item.display.lastReplyAt, entry.kind === 'group' ? row.lastReplySequence : undefined);
      if (entry.kind === 'bot') {
        const tmKey = teammateKeyForRow ? teammateKeyForRow(row) : undefined;
        const summary = activeTasksByTeammate && tmKey ? activeTasksByTeammate.get(tmKey) : undefined;
        const taskDoneAck = tmKey ? { partnerKey: tmKey, acknowledgements: taskDoneAckByKey } : undefined;
        if (mainUnread || hasUnacknowledgedPartnerTaskDone(summary, taskDoneAck)) {
          unread = true;
          hasNonGroupUnread = true;
        }
        continue;
      }
      const groupUnread = row.chatUnread
        ? (mainUnread ? row.chatUnread.count : row.chatUnread.threadCount) > 0
        : mainUnread;
      if (groupUnread) {
        unread = true;
        if (row.chatUnread && (mainUnread ? row.chatUnread.mentioned : row.chatUnread.threadMentioned)) {
          mentioned = true;
        }
      }
    }
    return `${Number(unread)}:${Number(mentioned)}:${Number(hasNonGroupUnread)}`;
  }, [activeTasksByTeammate, entries, taskDoneAckByKey, teammateKeyForRow, userId]);
  const unreadKey = useSyncExternalStore(subscribeRemoteResourceCache, readUnreadKey);
  const unread = unreadKey[0] === '1';
  const mentioned = unreadKey[2] === '1';
  const hasNonGroupUnread = unreadKey[4] === '1';
  const unreadSummary = { unread, mentioned, hasNonGroupUnread };
  let errorLabel = '';
  for (const { kind, row } of entries ?? []) {
    const online = (kind === 'group' ? isGroupOnline : isOnline)(row.host);
    const { waiting, attention } = teammateAttention(row, online, activities, i18n.language);
    if (waiting) return { ...unreadSummary, waiting, errorLabel: '' };
    const summary = kind === 'group'
      ? activeTasksByGroup?.get(row.item.ref.id)
      : activeTasksByTeammate && teammateKeyForRow
        ? activeTasksByTeammate.get(teammateKeyForRow(row))
        : undefined;
    if (summary && summary.awaitingCount > 0) return { ...unreadSummary, waiting: true, errorLabel: '' };
    const hasError = kind !== 'group' && (
      (online && (row.item.display.teammateActivity?.phase === 'error' || activities.get(row.key) === 'error'))
      || Boolean(summary && summary.errorCount > 0)
    );
    errorLabel ||= (kind !== 'group' ? attention : '') || (hasError ? t('devices.companions.avatarStatus.error') : '');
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
const BotStripCell = memo(function BotStripCell({ deviceId, botId, selected, title, pinned, lastReplyAt,
  avatarKind, avatarValue, avatarFallback, avatarColor, connected, quiet, working, onPress, onLongPress, onTogglePin, sessionId, activityPhase, failed, taskSummary, ackKey }: {
  deviceId: string; botId: string; selected?: boolean; title: string; pinned: boolean; lastReplyAt?: number;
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
  const activeFill = selected ? resolveSidebarActiveFill(colors, mode, wallpaper) : undefined;
  const styles = useThemedStyles(makeStyles);
  const { user } = useAuth();
  const userId = user?.id ?? '';
  const taskDoneAckByKey = useMobilePartnerTaskDoneAckMap(userId);
  const readUnread = useCallback(() => isRemoteResourceUnread(userId, deviceId, botId, lastReplyAt),
    [userId, deviceId, botId, lastReplyAt]);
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
  return <HomeReadingRow accessibilityRole="button" disabled={false} accessibilityState={{ disabled: false, ...(selected === undefined ? {} : { selected }) }}
    accessibilityLabel={[title, pinned ? t('devices.companions.pinned') : '', offline, status !== 'idle' ? t(`devices.companions.avatarStatus.${status}`) : '', unread ? t('devices.companions.unread') : ''].filter(Boolean).join(', ')}
    accessibilityActions={onTogglePin ? [{ name: 'togglePin', label: t(pinned ? 'devices.companions.unpin' : 'devices.companions.pin') }] : undefined}
    onAccessibilityAction={onTogglePin ? (event) => { if (event.nativeEvent.actionName === 'togglePin') onTogglePin(); } : undefined}
    delayLongPress={onLongPress ? SESSION_ROW_LONG_PRESS_MS : undefined}
    onPress={onPress} onLongPress={onLongPress} rowStyle={styles.cell} style={({ pressed }) => [selected && { backgroundColor: activeFill }, pressed && mobileInteractionStyles.pressed]}
    testID={`home.teammatesStrip.bot.${deviceId}.${botId}`}>
    <View style={styles.cellAvatar}>
      <View style={dimmed ? { opacity: OFFLINE_AVATAR_OPACITY } : undefined}>
        <StripAvatar avatar={avatar} deviceId={deviceId} name={title} online={connected === true} size={STRIP_AVATAR_SIZE} framed />
      </View>
      <TeammateStatusDot status={status} cutoutColor={activeFill} />
    </View>
    <Text style={styles.cellName} numberOfLines={1}>{title}</Text>
  </HomeReadingRow>;
});

function GroupStripCell({ entry, pinned, selected, online, connected, quiet, taskSummary, onPress, onLongPress, onTogglePin }: Omit<StripCellProps, 'onBeforeMenuOpen'> & { onLongPress?(): void }) {
  const { t, i18n } = useTranslation();
  const { colors, mode } = useTheme();
  const wallpaper = useWallpaper();
  const activeFill = selected ? resolveSidebarActiveFill(colors, mode, wallpaper) : undefined;
  const styles = useThemedStyles(makeStyles);
  const { user } = useAuth();
  const identityFor = useBotGroupIdentities(entry.row.host.deviceId);
  useSyncExternalStore(subscribeRemoteResourceCache, remoteResourceCacheRevision);
  const { row } = entry;
  const display = row.item.display;
  const title = resolveRemoteText(display.title, i18n.language);
  const mainUnread = isRemoteResourceUnread(user?.id ?? '', row.host.deviceId, row.item.ref.id, display.lastReplyAt,
    entry.kind === 'group' ? row.lastReplySequence : undefined);
  const unread = entry.kind === 'group' && row.chatUnread
    ? (mainUnread ? row.chatUnread.count : row.chatUnread.threadCount) > 0 : mainUnread;
  const group = entry.kind === 'group';
  const mentioned = Boolean(group && unread && row.chatUnread && (mainUnread ? row.chatUnread.mentioned : row.chatUnread.threadMentioned));
  const working = !group && online && !!display.generation;
  const activity = group
    ? (display.teammateActivity?.phase === 'needs-interaction' ? display.teammateActivity : undefined)
    : display.teammateActivity;
  const baseStatus = resolveTeammateStatus({ online, unread, working, activities: [activity] });
  const status = group ? mergeTeammateTaskStatus(baseStatus, taskSummary, 'group') : baseStatus;
  const dimmed = group ? !online : connected === false && !quiet;
  const offline = dimmed ? t('devices.resources.hostOffline') : '';
  return <HomeReadingRow accessibilityRole="button" disabled={group && !online} accessibilityState={{ disabled: group && !online, ...(selected === undefined ? {} : { selected }) }}
    accessibilityLabel={[title, pinned ? t('devices.companions.pinned') : '', offline, status !== 'idle' ? t(`devices.companions.avatarStatus.${status}`) : '', mentioned ? t('groupChat.thread.mentioned') : '', unread ? t('devices.companions.unread') : ''].filter(Boolean).join(', ')}
    accessibilityActions={onTogglePin ? [{ name: 'togglePin', label: t(pinned ? 'devices.companions.unpin' : 'devices.companions.pin') }] : undefined}
    onAccessibilityAction={onTogglePin ? (event) => { if (event.nativeEvent.actionName === 'togglePin') onTogglePin(); } : undefined}
    delayLongPress={onLongPress ? SESSION_ROW_LONG_PRESS_MS : undefined}
    onPress={onPress} onLongPress={onLongPress} rowStyle={styles.cell} style={({ pressed }) => [selected && { backgroundColor: activeFill }, pressed && mobileInteractionStyles.pressed]}
    testID={`home.teammatesStrip.${group ? 'group' : 'bot'}.${row.host.deviceId}.${row.item.ref.id}`}>
    <View style={styles.cellAvatar}>
      <View style={dimmed ? { opacity: OFFLINE_AVATAR_OPACITY } : undefined}>
        {group
          ? <BotGroupDuoAvatar deviceId={row.host.deviceId} variant="strip" online={online} picture={{ name: title, url: botGroupPictureFromAvatar(display.avatar) }}
            members={botGroupMemberLinks(row.item, i18n.language).map(member =>
              identityFor(member.botId, member.label, row.groupMembers?.find(identity => identity.botId === member.botId)))} />
          : <RemoteCompanionAvatar avatar={display.avatar} deviceId={row.host.deviceId} name={title} online={connected === true} size={STRIP_AVATAR_SIZE} framed />}
      </View>
      <TeammateStatusDot status={status} group={group} mentioned={mentioned} cutoutColor={activeFill} />
    </View>
    <Text style={styles.cellName} numberOfLines={1}>{title}</Text>
  </HomeReadingRow>;
}

function sameHosts(a: readonly RemoteResourceHostTarget[], b: readonly RemoteResourceHostTarget[]): boolean {
  return a.length === b.length && a.every((host, index) =>
    host.deviceId === b[index].deviceId && host.deviceName === b[index].deviceName);
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center' },
  headerToggle: { flex: 1, backgroundColor: 'transparent' },
  headerAdd: { width: 36, height: 36, marginRight: spacing.sm, alignItems: 'center', justifyContent: 'center', borderRadius: radius.pill },
  headerAction: { alignItems: 'center', justifyContent: 'center', minWidth: 44, minHeight: 44, borderRadius: radius.pill, backgroundColor: 'transparent' },
  strip: { flexDirection: 'row', gap: spacing.sm, paddingHorizontal: spacing.lg, paddingBottom: spacing.md },
  cell: { width: STRIP_CELL_WIDTH, minHeight: TEAMMATE_AVATAR.stripTarget, alignItems: 'center', gap: spacing.xs,
    paddingVertical: (TEAMMATE_AVATAR.stripTarget - STRIP_AVATAR_SIZE) / 2, borderRadius: radius.container },
  cellAvatar: { width: STRIP_AVATAR_SIZE, height: STRIP_AVATAR_SIZE },
  cellName: { width: STRIP_CELL_WIDTH, color: colors.textPrimary, fontSize: typeScale.caption, lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium, textAlign: 'center' },
  unreadDot: { width: TEAMMATE_AVATAR.dot, height: TEAMMATE_AVATAR.dot, borderRadius: radius.pill, backgroundColor: colors.botUnread },
  neutralUnreadDot: { backgroundColor: colors.textTertiary },
  attentionDot: { backgroundColor: colors.statusAwaiting },
  errorDot: { backgroundColor: colors.statusError },
  moreRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, height: SHOW_ALL_ROW_HEIGHT,
    paddingLeft: spacing.lg + COMPANION_ROW_AVATAR_SIZE + spacing.md, paddingRight: spacing.lg },
  moreText: { flexShrink: 1, color: colors.textSecondary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.regular },
  moreCount: { color: colors.textTertiary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.regular,
    fontVariant: ['tabular-nums'] },
  footer: { backgroundColor: colors.border, height: StyleSheet.hairlineWidth },
});
