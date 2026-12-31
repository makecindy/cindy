import { companionDragProps } from './companionDragProps';
import { partnerTaskDoneVisitRoute } from './PartnerTaskDoneVisit';
import { createLogger } from '@/lib/logger';
import { extractIpcError } from '@/utils/ipcError';
import { BotRosterLoadError } from './BotRosterLoadError';
import { TeammateStatusDot, TeammateRowStatus, TeammateRunningPreview } from './TeammateStatusDot';
import { companionCatTaskStatus } from './companionCatTaskStatus';
import {
  aggregateTeammateStatus,
  mergeTeammateTaskStatus,
} from '@cindy/maker-shared/teammate-status';
import { comparePartnerActiveTasks } from '@cindy/maker-shared/partner-workspace-tasks';
import {
  localBotActivitySessionIds,
  localCompanionAvatarActivity,
  localTeammateStatus,
  remoteTeammateStatus,
  groupTeammateStatus,
} from './teammateRosterStatus';
import { companionAvatarOwnerKey, type CompanionAvatarActivity } from './animated-avatar/companionAvatarState';
import type { AgentIslandSessionActivity } from '../../../shared/agentIsland';
import { RemoteCompanionAvatar } from './animated-avatar/RemoteCompanionAvatar';
import { isLiveBlackCatAvatar } from './botAvatarIdentity';
import type { CompanionCatState } from './companionCatState';
import { BotGenerationLabel } from './BotGenerationLabel';
import { botRosterLabel } from '../../../shared/botCreation';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type ReactElement, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import {
  BotIconStripActiveTasks,
  BotNestedExpandToggle,
  BotSidebarNestedTasks,
  type BotNestedTaskAction,
  type CompletePartnerTask,
  type IconStripPartnerTaskEntry,
  useStableIconStripEntries,
} from './BotSidebarNestedTasks';
import { useTeammateMenuPointerGuard } from './useTeammateMenuPointerGuard';
import type { SidebarPartnerDescriptor } from './useBotWorkspaceData';
import { useCompanionNestedTasks } from './useCompanionNestedTasks';
import { useWaitingSessionIds } from './localSessionWaits';
import { acknowledgePartnerTaskDone, usePartnerTaskDoneAckMap } from './partnerTaskDoneAckStore';
import { resetBotGlanceToOverview, useActiveBotGlanceTaskId } from '@/features/right-sidebar/lib/openBotGlanceTab';
import {
  ArrowDown,
  ArrowUp,
  Check,
  Folder,
  CircleUserRound,
  LayoutList,
  List,
  AlertTriangle,
  AppWindow,
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  Pin,
  Settings,
  Trash2,
} from 'lucide-react';
import { matchPath, useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { useAuth } from '@/contexts/AuthContext';
import { Tip } from '@/components/ui/tooltip';
import { CountBadge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { SectionCollapse } from '@/features/cc-agent/sidebar/SectionCollapse';
import { SidebarScrollAnchorProbe, type SidebarScrollAnchorTracker } from '@/features/cc-agent/sidebar/SidebarScrollAnchor';
import { RailPanelBody, RailPanelHead, RailPanelShell } from '@/features/cc-agent/sidebar/RailPanelShell';
import { railPanelStore } from '@/features/cc-agent/sidebar/railPanelStore';
import { COMPACT_TEAMMATE_ROW_CLASS } from './teammateRowStyle';
import { SIDEBAR_LIST_ROW_ACTIVE_CLASS, SIDEBAR_LIST_ROW_HEIGHT_CLASS } from '@/features/cc-agent/sidebar/listRowStyle';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type { BotGroupSummary } from '../../../shared/botGroupChat';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  getSidebarNewWindowShortcutKey,
  isSidebarNewWindowActivation,
  openTargetInNewWindow,
  preventMiddleClickAutoscroll,
  type SidebarClickModifiers,
} from '@/lib/sidebarNewWindowActivation';
import { useStableCallback } from '@/hooks/useStableCallback';
import { useAgentIslandActivitiesFor } from '@/state/agentIslandActivity';
import { useRemoteBots, useRemoteCindyIds } from './useRemoteBots';
import { companionCloudApi, refreshCompanionCloud, useCompanionCloud } from './companionCloudStore';
import { cloudRemoteBots, isCloudCompanionRemote, withoutShadowedBots } from './companionCloudPresentation';
import { prepareRemoteCompanionWallpaperCleanup } from './companionWallpaperKey';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { makerChatStore } from '@/lib/makerChatStore';
import { remoteBotKey, remoteBotUnread, withLatestRemoteTopic, type RemoteBot } from './remoteBotRoster';
import { BotConnectionStatus } from './BotConnectionStatus';
import { CindyDeviceRow } from './CindyDeviceRow';
import { cindyDeviceKey, isCindyDeviceBot, legacyCindyDeviceOptions, legacyCindyMemberKeys, taskCreatorFilterKey } from './cindyDeviceRoster';
import { BotAvatar } from './BotAvatar';
import { resolveCompanionCatState } from './companionCatState';
import { companionPresenceKey } from './companionSidebarVisibility';
import {
  isCompanionTypingActive,
  isCompanionVoiceActive,
  useCompanionTypingActiveIds,
  useCompanionVoiceActiveIds,
} from './companionVoiceActivity';
import { BotCreateMenu } from './BotCreateMenu';
import { BotDeleteDialog } from './BotDeleteDialog';
import { BotConfigSyncDialog, useOnlineControllableComputers } from './BotConfigSyncDialog';
import type { BotConfigSyncSource } from './botConfigSync';
import { BotGroupSidebarRow } from './BotGroupSidebarRow';
import { BotGroupSidebarAvatar } from './BotGroupAvatars';
import { refreshBotGroups, useBotGroupList } from './botGroupStore';
import { HiddenChatGroupsDialog } from './HiddenChatGroupsDialog';
import { preloadBotGroupDetail } from './botGroupDetailCache';
import { BOT_GROUP_SETTINGS_PARAM, botGroupActivityAt } from './botGroupPresentation';
import { preloadBotChatRoute } from './botRoutePreload';
import { chatErrorKey } from './chatError';
import { subscribeBotReadState, getBotLastReadAtMap, isBotGroupUnread, botGroupUnreadCount } from './botReadState';
import { withoutBotHiddenLanes } from './botGroupLane';
import { BotRelativeTimestamp } from './BotRelativeTimestamp';
import { botListSubtitleText } from './botListDisplay';
import {
  botDeviceLabel,
  partitionBotRoster,
  partitionRemoteBotRoster,
  pruneHiddenRemoteBotKeys,
} from './botRosterDisplay';
import { botOpenRoute } from './botNavigation';
import {
  isCollapsedTeammateAvatarsStorageEvent,
  isPinnedBotGroupsStorageEvent,
  readCollapsedTeammateAvatars,
  readLocallyHiddenBotGroupIds,
  readPinnedBotGroups,
  readTeammatesSectionCollapsed,
  readLastTeammatesListMode,
  readTeammatesViewMode,
  type TeammatesViewMode,
  unpinBotGroup,
  useHiddenRemoteBotKeys,
  writeCollapsedTeammateAvatars,
  writeHiddenRemoteBotKeys,
  writePinnedBotGroups,
  writeTeammatesSectionCollapsed,
  writeTeammatesViewMode,
} from './teammatesSectionPrefs';
import { toast } from '@/lib/toast';
import { TeammateFolderDialog, TeammateFolderList, type TeammateFolderDialogRequest } from './TeammateFolders';
import { hasTeammateOrganization, LEGACY_CINDY_ORGANIZATION_KEY, mergedCindyOrganizationKey, singletonCindyKey, teammateFolderPath, teammatePinnedKeys, type TeammateOrganizationAction } from './teammateOrganization';
import { useTeammateOrganization } from './useTeammateOrganization';
import {
  BotModelSelectionRequiredError,
  canonicalBotSessionId,
  duplicateBotProfile,
  setBotHidden,
  useBotProfiles,
  useBotProfilesLoadState,
  hasLoadedBotProfiles,
  useBotUnreadCounts,
  type BotProfile,
} from './botStore';
import { botTopicUnreadCount, withLatestTopicMessage, withTopicUnreadCounts } from './botTopicUnread';

const log = createLogger('TeammatesSection');
const readTeammatesRailAnchor = () => {
  const { openSection, anchor } = railPanelStore.getSnapshot();
  return openSection === 'teammates' ? anchor : null;
};
const readRevision = () => JSON.stringify(getBotLastReadAtMap());

const HEADER_HOVER_ACTION_CLASS = cn(
  'pointer-events-none opacity-0 transition-opacity duration-150',
  'group-hover/sidebar-header:pointer-events-auto group-hover/sidebar-header:opacity-100',
  'has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100',
  'has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100',
);
const HEADER_ICON_BUTTON_CLASS =
  'flex h-5 w-5 shrink-0 items-center justify-center rounded-lg text-[var(--sidebar-list-muted)] transition-colors hover:text-[var(--sidebar-nav-text)]';

const AVATAR_SLOT_PX = 44;
const CHAT_PREVIEW_LIMIT = 5;
const groupOrganizationKey = (id: string) => JSON.stringify(['chat-group', id]);
const HIDDEN_ORGANIZATION_TARGET = '[hidden], [inert], [data-sidebar-section-collapsed]';
const chatActivityAt = (bot: BotProfile | RemoteBot) => 'deviceId' in bot
  ? withLatestRemoteTopic(bot).activityAt : withLatestTopicMessage(bot).lastMessageAt ?? bot.createdAt;
const topicUnreadOf = (bot: BotProfile | RemoteBot) => 'deviceId' in bot ? bot.topicUnreadCount ?? 0 : botTopicUnreadCount(bot);
const TEAMMATE_VIEWS = [
  { mode: 'icons', label: 'bots.list.viewIcons', Icon: CircleUserRound },
  { mode: 'list', label: 'ccAgent.sidebar.viewStyleListWide', Icon: LayoutList },
  { mode: 'compact', label: 'bots.list.viewCompact', Icon: List },
] as const;

const NO_ICON_TASK_ENTRIES: readonly IconStripPartnerTaskEntry[] = [];

function useAvatarRowCapacity(element: HTMLDivElement | null): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      setWidth(Math.floor(entries[0]?.contentRect.width ?? 0));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return width > 0 ? Math.max(1, Math.floor((width + 4) / AVATAR_SLOT_PX)) : Number.POSITIVE_INFINITY;
}

interface TeammateCatProps {
  liveState?: CompanionCatState;
  livePriority?: 'high' | 'normal';
  sidebarPresenceKey?: string;
  interactive?: boolean;
}

interface TeammateAvatarProps extends TeammateCatProps {
  deviceId?: string;
  sessionId?: string | null;
  ownerId: string;
  name: string;
  avatar: string;
  avatarUrl?: string | null;
  avatarColor: string;
  ownerKey: string;
  size: 'row' | 'strip';
  activity: CompanionAvatarActivity | null;
}

function sameTeammateAvatarActivity(
  previous: CompanionAvatarActivity | null,
  next: CompanionAvatarActivity | null,
): boolean {
  if (!previous || !next) return !previous && !next;
  return previous.phase === next.phase
    && previous.workingPhase === next.workingPhase
    && previous.lastActivityAtMs === next.lastActivityAtMs
    && previous.gracefulStopState === next.gracefulStopState
    && previous.turnGeneration === next.turnGeneration
    && previous.eventId === next.eventId
    && previous.sessionId === next.sessionId
    && previous.ownerId === next.ownerId
    && previous.deviceId === next.deviceId
    && previous.stream === next.stream
    && previous.liveGeneration === next.liveGeneration;
}

function sameTeammateAvatarProps(previous: TeammateAvatarProps, next: TeammateAvatarProps): boolean {
  return previous.deviceId === next.deviceId
    && previous.sessionId === next.sessionId
    && previous.ownerId === next.ownerId
    && previous.name === next.name
    && previous.avatar === next.avatar
    && previous.avatarUrl === next.avatarUrl
    && previous.avatarColor === next.avatarColor
    && previous.ownerKey === next.ownerKey
    && previous.size === next.size
    && previous.liveState === next.liveState
    && previous.livePriority === next.livePriority
    && previous.sidebarPresenceKey === next.sidebarPresenceKey
    && previous.interactive === next.interactive
    && sameTeammateAvatarActivity(previous.activity, next.activity);
}

export const TeammateAvatar = memo(function TeammateAvatar({
  deviceId,
  sessionId,
  ownerId,
  name,
  avatar,
  avatarUrl,
  avatarColor,
  ownerKey,
  size,
  activity,
  liveState,
  livePriority,
  sidebarPresenceKey,
  interactive,
}: TeammateAvatarProps): ReactElement {
  if (isLiveBlackCatAvatar(avatar)) {
    return (
      <BotAvatar
        bot={{ deviceId, name, avatar, avatarUrl, avatarColor }}
        size={size}
        liveState={liveState}
        livePriority={livePriority}
        sidebarPresenceKey={sidebarPresenceKey}
        interactive={interactive}
      />
    );
  }
  if (deviceId) {
    return (
      <RemoteCompanionAvatar
        deviceId={deviceId}
        sessionId={sessionId ?? null}
        ownerId={ownerId}
        name={name}
        avatar={avatar}
        avatarUrl={avatarUrl}
        avatarColor={avatarColor}
        ownerKey={ownerKey}
        size={size}
      />
    );
  }
  return (
    <BotAvatar
      bot={{ name, avatar, avatarUrl, avatarColor }}
      size={size}
      motion={{ ownerKey, activity }}
    />
  );
}, sameTeammateAvatarProps);

export function localCompanionAvatarProps(
  bot: BotProfile,
  activities: ReadonlyMap<string, AgentIslandSessionActivity>,
): CompanionAvatarActivity | null {
  const activity = localCompanionAvatarActivity(bot, activities);
  if (!activity) return null;
  return {
    phase: activity.phase,
    workingPhase: activity.workingPhase,
    lastActivityAtMs: activity.lastActivityAtMs,
    gracefulStopState: activity.gracefulStopState,
    turnGeneration: activity.turnGeneration,
    sessionId: activity.sessionId,
  };
}

function botAvatarUrl(bot: BotProfile | RemoteBot): string | null {
  const candidate = (bot as BotProfile & { avatarUrl?: string | null }).avatarUrl;
  return typeof candidate === 'string' ? candidate : null;
}

export function TeammatesSection({ railCollapsed = false, onNestedTaskKeys, inboxNow, onTaskAction, onCompleteTask, scrollAnchor }: {
  railCollapsed?: boolean;
  onNestedTaskKeys?: (keys: ReadonlySet<string>) => void;
  inboxNow?: number;
  onTaskAction?: BotNestedTaskAction;
  onCompleteTask?: CompletePartnerTask;
  scrollAnchor?: SidebarScrollAnchorTracker;
} = {}) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const navigate = useNavigate();
  const { pathname, key: locationKey } = useLocation();
  const railAnchor = useSyncExternalStore(railPanelStore.subscribe, readTeammatesRailAnchor);
  useEffect(() => {
    if (railCollapsed && readTeammatesRailAnchor()) railPanelStore.closeAll();
  }, [locationKey, railCollapsed]);
  const { dataOwnerId } = useAuth();
  const [folderDialog, setFolderDialog] = useState<{
    request: TeammateFolderDialogRequest;
    owner: ReturnType<typeof getDataOwnerGeneration>;
    origin: HTMLElement | null;
  } | null>(null);
  const [hiddenGroupsOwner, setHiddenGroupsOwner] = useState<string>();
  const canRecoverGroups = !!dataOwnerId && !!window.electronAPI?.maker?.chatServer?.hiddenGroups;
  const remoteRoute = matchPath('/bots/remote/:deviceId/:botId', pathname);
  const localRoute = [
    '/bots/:botId',
    '/bots/:botId/session/:sessionId',
    '/bots/:botId/history/:sessionId',
    '/bots/:botId/direct/:threadId',
  ].map(pattern => matchPath(pattern, pathname)).find(Boolean);
  const botId = remoteRoute?.params.botId ?? localRoute?.params.botId;
  const deviceId = remoteRoute?.params.deviceId;
  const selectedGroupId = matchPath('/bots/groups/:groupId', pathname)?.params.groupId;
  const [collapsed, setCollapsed] = useState(() => readTeammatesSectionCollapsed(dataOwnerId));
  const [keepSelectedChat, setKeepSelectedChat] = useState(true);
  const [viewMode, setViewMode] = useState(() => readTeammatesViewMode(dataOwnerId));
  const [temporaryListSource, setTemporaryListSource] = useState<'overflow' | 'folders' | null>(null);
  const showTemporaryList = temporaryListSource !== null;
  const viewStyleRef = useRef<HTMLButtonElement>(null);
  const returnToAvatarsRef = useRef<HTMLButtonElement>(null);
  const [showCollapsedAvatars, setShowCollapsedAvatars] = useState(() => readCollapsedTeammateAvatars(dataOwnerId));
  const changeCollapsedAvatars = (enabled: boolean) => {
    setShowCollapsedAvatars(enabled);
    writeCollapsedTeammateAvatars(dataOwnerId, enabled);
  };
  const changeViewMode = (mode: TeammatesViewMode) => {
    setTemporaryListSource(null);
    setViewMode(mode);
    writeTeammatesViewMode(dataOwnerId, mode);
  };
  const [showAllChats, setShowAllChats] = useState(false);
  const hiddenRemoteKeys = useHiddenRemoteBotKeys(dataOwnerId);
  const [pinnedGroupsState, setPinnedGroupsState] = useState<{ ownerId: string | null; map: Record<string, number> }>(() => ({
    ownerId: dataOwnerId,
    map: readPinnedBotGroups(dataOwnerId),
  }));
  const pinnedGroups = pinnedGroupsState.ownerId === dataOwnerId
    ? pinnedGroupsState.map
    : readPinnedBotGroups(dataOwnerId);
  const [avatarRowElement, setAvatarRowElement] = useState<HTMLDivElement | null>(null);
  const avatarCapacity = useAvatarRowCapacity(avatarRowElement);
  useEffect(() => {
    setHiddenGroupsOwner(undefined);
    setCollapsed(readTeammatesSectionCollapsed(dataOwnerId));
    setViewMode(readTeammatesViewMode(dataOwnerId));
    setTemporaryListSource(null);
    setShowCollapsedAvatars(readCollapsedTeammateAvatars(dataOwnerId));
    setPinnedGroupsState({ ownerId: dataOwnerId, map: readPinnedBotGroups(dataOwnerId) });
    setShowHidden(false);
    setShowAllChats(false);
    setIconTasksState({ ownerId: dataOwnerId, expanded: false });
    setNestedExpandState({ ownerId: dataOwnerId, map: {} });
  }, [dataOwnerId, setShowAllChats]);
  useEffect(() => {
    if (!dataOwnerId || typeof window === 'undefined') return undefined;
    const onStorage = (event: StorageEvent) => {
      if (isCollapsedTeammateAvatarsStorageEvent(event, dataOwnerId)) {
        setShowCollapsedAvatars(readCollapsedTeammateAvatars(dataOwnerId));
      }
      if (isPinnedBotGroupsStorageEvent(event, dataOwnerId)) {
        setPinnedGroupsState({ ownerId: dataOwnerId, map: readPinnedBotGroups(dataOwnerId) });
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [dataOwnerId]);
  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    if (next) {
      setShowAllChats(false);
      setTemporaryListSource(null);
      setKeepSelectedChat(Boolean(selectedChat && needsAttention(selectedChat)));
      setIconTasksExpanded(false);
      setNestedExpandState({ ownerId: dataOwnerId, map: {} });
    }
    writeTeammatesSectionCollapsed(dataOwnerId, next);
  };
  const openFullList = (source: 'overflow' | 'folders') => {
    if (collapsed) toggleCollapsed();
    if (viewMode === 'icons') setTemporaryListSource(source);
    else setShowAllChats(true);
  };
  const cloud = useCompanionCloud();
  const rosterRemoteBots = useRemoteBots();
  const controllablePeers = useOnlineControllableComputers();
  const [configSyncSource, setConfigSyncSource] = useState<BotConfigSyncSource | null>(null);
  const remoteBots = useMemo(() => cloudRemoteBots(cloud, rosterRemoteBots), [rosterRemoteBots, cloud]);
  const devices = useDeviceLinkDeviceList();
  const self = devices?.find((device) => device.isSelf);
  const rosterDevices = [
    ...(self ? [self] : []),
    ...remoteBots.map((bot) => ({ deviceId: bot.deviceId, name: bot.deviceName })),
  ];
  const allBots = useBotProfiles();
  const profileLoadState = useBotProfilesLoadState();
  const profilesLoaded = hasLoadedBotProfiles();
  const { organization, update: updateOrganization, buddyOrganizationKey, resolveBuddyKey, isRetainedCloudBuddy } = useTeammateOrganization(
    dataOwnerId, profilesLoaded ? singletonCindyKey(allBots, [...rosterRemoteBots, ...remoteBots]) : undefined,
  );
  const bots = useMemo(() => withoutShadowedBots(allBots, cloud), [allBots, cloud]);
  const { groups } = useBotGroupList();
  useSyncExternalStore(subscribeBotReadState, readRevision, readRevision);
  const mainUnreadByBotId = useBotUnreadCounts();
  const unreadByBotId = useMemo(() => withTopicUnreadCounts(allBots, mainUnreadByBotId), [allBots, mainUnreadByBotId]);
  const rosterBots = bots.filter((bot) => bot.status !== 'archived');
  const archivedBots = bots.filter((bot) => bot.status === 'archived');
  const [showHidden, setShowHidden] = useState(false);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const archiveBusyRef = useRef(false);
  const [archiveError, setArchiveError] = useState('');
  const [duplicatingBotId, setDuplicatingBotId] = useState<string | null>(null);
  const duplicatingRef = useRef(false);
  const [contextMenu, setContextMenu] = useState<{
    kind: 'bot' | 'remote' | 'group';
    id: string;
    x: number;
    y: number;
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<BotProfile | null>(null);
  const [remoteDeleteTarget, setRemoteDeleteTarget] = useState<RemoteBot | null>(null);
  const menuOriginRef = useRef<HTMLButtonElement | null>(null);
  const menuOriginKeyRef = useRef<string | undefined>(undefined);
  const menuOwnerRef = useRef<ReturnType<typeof getDataOwnerGeneration> | null>(null);
  const menuPointerGuard = useTeammateMenuPointerGuard(contextMenu);
  const menuRestoreFocusRef = useRef(true);
  const sidebarRef = useRef<HTMLDivElement | null>(null);
  const avatarOverflowRef = useRef<HTMLButtonElement>(null);
  const previousSelectedGroupRef = useRef(groups.find(group => group.id === selectedGroupId));
  const pendingArchiveFocusRef = useRef<{ groupId: string; archived: boolean; origin: HTMLElement | null } | null>(null);

  const openContextMenu = (kind: 'bot' | 'remote' | 'group', id: string, origin: HTMLButtonElement, x: number, y: number) => {
    menuOriginRef.current = origin;
    menuOriginKeyRef.current = origin.closest<HTMLElement>('[data-teammate-organization-key]')?.dataset.teammateOrganizationKey;
    menuOwnerRef.current = getDataOwnerGeneration();
    menuRestoreFocusRef.current = true;
    setContextMenu({ kind, id, x, y });
  };
  const botMenuProps = (id: string) => ({
    'aria-haspopup': 'menu' as const,
    onContextMenu: (event: MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      openContextMenu('bot', id, event.currentTarget, event.clientX, event.clientY);
    },
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      openContextMenu('bot', id, event.currentTarget, rect.left + 10, rect.bottom);
    },
  });

  const setGroupPinned = (groupId: string, pinned: boolean) => {
    if (!pinned) {
      if (unpinBotGroup(dataOwnerId, groupId)) return true;
      toast.error(t('bots.list.pinFailed'));
      return false;
    }
    const next = readPinnedBotGroups(dataOwnerId);
    const maxPinnedAt = Math.max(0, ...Object.values(next), ...bots.map((bot) => bot.pinnedAt ?? 0));
    next[groupId] = Math.max(Date.now(), maxPinnedAt + 1);
    if (writePinnedBotGroups(dataOwnerId, next)) return true;
    toast.error(t('bots.list.pinFailed'));
    return false;
  };

  const changeGroupArchive = async (group: BotGroupSummary) => {
    if (archiveBusyRef.current || group.dissolvedAt) return;
    archiveBusyRef.current = true;
    setArchiveBusy(true);
    setArchiveError('');
    const owner = getDataOwnerGeneration();
    const origin = menuOriginRef.current;
    let focusArchived = !!group.archived;
    const actionKey = 'bots.groupChat.server.settings.' + (group.archived ? 'unarchive' : 'archive');
    const reportError = (message: string) => {
      if (railCollapsed) toast.error(message);
      else setArchiveError(message);
    };
    try {
      const accepted = await confirm({ title: t(actionKey),
        description: t(actionKey + 'Hint'), confirmText: t(actionKey),
        cancelText: t('bots.cancel'), confirmVariant: 'destructive' });
      if (!accepted || !isDataOwnerGenerationCurrent(owner)) return;
      const result = await window.electronAPI.maker.chatServer.manage({ groupId: group.id,
        action: { type: 'archive', archived: !group.archived, expectedRevision: group.revision! } });
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (!result.ok) reportError(t(chatErrorKey(result.errorCode)));
      else {
        focusArchived = !group.archived;
        if (!group.archived) setGroupPinned(group.id, false);
        refreshBotGroups();
      }
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) reportError(t(chatErrorKey('REQUEST_FAILED')));
    } finally {
      if (isDataOwnerGenerationCurrent(owner)) {
        pendingArchiveFocusRef.current = { groupId: group.id, archived: focusArchived, origin };
      }
      archiveBusyRef.current = false;
      setArchiveBusy(false);
    }
  };

  const hideCloudGroup = async (group: BotGroupSummary) => {
    if (archiveBusyRef.current || !group.serverBacked || group.supportsListRemoval !== true) return;
    archiveBusyRef.current = true;
    setArchiveBusy(true);
    setArchiveError('');
    const owner = getDataOwnerGeneration();
    try {
      const accepted = await confirm({
        title: t('bots.groupChat.lifecycle.hide'),
        description: t('bots.groupChat.lifecycle.hideNote'),
        confirmText: t('bots.groupChat.lifecycle.hide'),
        cancelText: t('bots.cancel'),
        confirmVariant: 'destructive',
      });
      if (!accepted || !isDataOwnerGenerationCurrent(owner)) return;
      const result = await window.electronAPI.maker.chatServer.manage({ groupId: group.id, action: { type: 'hide' } });
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (!result.ok) toast.error(t(chatErrorKey(result.errorCode)));
      else {
        setGroupPinned(group.id, false);
        refreshBotGroups();
        if (selectedGroupId === group.id) navigate('/bots');
      }
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) toast.error(t(chatErrorKey('REQUEST_FAILED')));
    } finally {
      archiveBusyRef.current = false;
      setArchiveBusy(false);
    }
  };

  const rosterAction = (action: Promise<unknown>, failedKey: 'bots.list.hideFailed') => {
    const owner = getDataOwnerGeneration();
    action.catch(() => {
      if (isDataOwnerGenerationCurrent(owner)) toast.error(t(failedKey));
    });
  };

  const duplicateBot = async (bot: BotProfile) => {
    if (duplicatingRef.current) return;
    duplicatingRef.current = true;
    setDuplicatingBotId(bot.id);
    const owner = getDataOwnerGeneration();
    try {
      const copy = await duplicateBotProfile(bot.id);
      if (isDataOwnerGenerationCurrent(owner)) navigate(`/bots/${copy.id}`);
    } catch (error) {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      toast.error(t(error instanceof BotModelSelectionRequiredError
        ? 'bots.list.duplicateModelRequired' : 'bots.list.duplicateFailed'));
    } finally {
      duplicatingRef.current = false;
      setDuplicatingBotId(null);
    }
  };

  const teammateActivitySessionIds = useMemo(() => localBotActivitySessionIds(allBots), [allBots]);
  const islandActivity = useAgentIslandActivitiesFor(teammateActivitySessionIds);
  const waitingSessionIds = useWaitingSessionIds(teammateActivitySessionIds);
  const voiceActiveIds = useCompanionVoiceActiveIds();
  const typingActiveIds = useCompanionTypingActiveIds();
  const botRunningActivity = (bot: BotProfile) => {
    const canonicalSessionId = canonicalBotSessionId(bot);
    const canonicalActivity = canonicalSessionId ? islandActivity.get(canonicalSessionId) : undefined;
    if (canonicalActivity?.phase === 'running') return canonicalActivity;
    return withoutBotHiddenLanes(bot.sessions).map((session) => islandActivity.get(session.id))
      .find((activity) => activity?.phase === 'running');
  };
  const roster = partitionBotRoster(rosterBots, { query: '', showHidden });
  const hiddenRemoteKeySet = useMemo(() => new Set(hiddenRemoteKeys), [hiddenRemoteKeys]);
  const remoteRoster = useMemo(
    () => partitionRemoteBotRoster(remoteBots, hiddenRemoteKeySet),
    [remoteBots, hiddenRemoteKeySet],
  );
  const visibleRemoteBots = remoteRoster.visible;
  const hiddenRemoteBots = remoteRoster.hidden;
  const hiddenCount = roster.hidden.length + hiddenRemoteBots.length;
  const showHiddenSection = hiddenCount > 0;
  const showHiddenRows = showHiddenSection && showHidden;
  useEffect(() => {
    if (hiddenCount === 0) setShowHidden(false);
  }, [hiddenCount]);
  useEffect(() => {
    if (hiddenRemoteKeys.length === 0) return;
    const pruned = pruneHiddenRemoteBotKeys(hiddenRemoteKeys, {
      remoteBots,
      localBots: bots,
      cloud,
    });
    if (pruned.length === hiddenRemoteKeys.length) return;
    writeHiddenRemoteBotKeys(dataOwnerId, pruned);
  }, [hiddenRemoteKeys, remoteBots, bots, cloud, dataOwnerId]);
  const hasAggregatePreferences = hasTeammateOrganization(organization, LEGACY_CINDY_ORGANIZATION_KEY);
  const aggregateMembers = hasAggregatePreferences ? organization.aggregateCindyMemberKeys : undefined;
  const observedLegacyCindyKeys = useMemo(() => legacyCindyMemberKeys(cloud, bots, remoteBots, isRetainedCloudBuddy),
    [cloud, bots, remoteBots, isRetainedCloudBuddy]);
  useEffect(() => {
    if (hasAggregatePreferences && !aggregateMembers && !organization.singletonCindyDeviceKey && observedLegacyCindyKeys.length > 1) {
      updateOrganization(null, undefined, observedLegacyCindyKeys);
    }
  }, [hasAggregatePreferences, aggregateMembers, organization.singletonCindyDeviceKey, observedLegacyCindyKeys, updateOrganization]);
  const cindyOptions = legacyCindyDeviceOptions(cloud, bots, visibleRemoteBots, isRetainedCloudBuddy,
    devices ?? [], unreadByBotId, t('bots.devicePicker.local')).filter(option => !aggregateMembers || aggregateMembers.includes(option.key));
  const statusForBot = (bot: BotProfile | (typeof remoteBots)[number]) => 'deviceId' in bot
    ? remoteTeammateStatus(bot, remoteBotUnread(bot).unread, isCloudCompanionRemote(cloud, bot))
    : localTeammateStatus(bot, islandActivity, (unreadByBotId[bot.id] ?? 0) > 0, waitingSessionIds);
  const avatarActivityForBot = (bot: BotProfile | (typeof remoteBots)[number]): CompanionAvatarActivity | null =>
    'deviceId' in bot ? null : localCompanionAvatarProps(bot, islandActivity);
  const avatarPropsForBot = (bot: BotProfile | (typeof remoteBots)[number], cat: TeammateCatProps = {}) => ({
    ...cat,
    deviceId: 'deviceId' in bot ? bot.deviceId : undefined,
    sessionId: 'deviceId' in bot ? bot.sessionId : null,
    ownerId: bot.id,
    name: bot.name,
    avatar: bot.avatar,
    avatarUrl: botAvatarUrl(bot),
    avatarColor: bot.avatarColor,
    ownerKey: companionAvatarOwnerKey(bot),
    activity: avatarActivityForBot(bot),
  });
  const cindyStatus = aggregateTeammateStatus(cindyOptions.map(option => statusForBot(option.bot)));
  const hasMultipleCindys = cindyOptions.length > 1;
  const routeCindy = cindyOptions.find(option => option.key === cindyDeviceKey({ id: botId ?? '', deviceId }));
  const currentCindy = routeCindy ?? cindyOptions[0];
  const showCindy = hasMultipleCindys && Boolean(currentCindy);
  const mergedCindyKey = mergedCindyOrganizationKey(organization, cindyOptions.map(option => buddyOrganizationKey(option.bot)));
  const retainsAggregate = cindyOptions.length === 1 && hasAggregatePreferences &&
    (aggregateMembers !== undefined || observedLegacyCindyKeys.length > 1);
  const rowOrganizationKey = (bot: (typeof bots)[number] | (typeof remoteBots)[number]) =>
    (showCindy || retainsAggregate) && cindyOptions.some(option => option.bot === bot) ? mergedCindyKey : buddyOrganizationKey(bot);
  const visibleBots = [
    ...roster.visible.filter(bot => !hasMultipleCindys || !cindyOptions.some(option => option.bot === bot)),
    ...visibleRemoteBots.filter(bot => !hasMultipleCindys || !cindyOptions.some(option => option.bot === bot)),
  ];
  const hiddenGroupIds = useMemo(() => new Set(readLocallyHiddenBotGroupIds(dataOwnerId)), [dataOwnerId, groups]);
  const visibleGroups = groups.filter(group => !group.archived && !hiddenGroupIds.has(group.id));

  useEffect(() => {
    const previous = previousSelectedGroupRef.current;
    previousSelectedGroupRef.current = groups.find(group => group.id === selectedGroupId);
    if (previous && !previous.archived && !pendingArchiveFocusRef.current &&
      (selectedGroupId === previous.id || pathname === '/bots/list') &&
      groups.some(group => group.id === previous.id && group.archived)) {
      pendingArchiveFocusRef.current = { groupId: previous.id, archived: true, origin: null };
    }
  }, [groups, selectedGroupId, pathname]);

  useEffect(() => {
    const pending = pendingArchiveFocusRef.current;
    if (!pending) return;
    const updatedGroup = groups.find(group => group.id === pending.groupId);
    if (!updatedGroup || updatedGroup.archived !== pending.archived) return;

    let timer: number | undefined;
    let cancelled = false;
    const restoreFocus = () => {
      if (cancelled) return;
      if (document.querySelector('[role="alertdialog"]')) {
        timer = window.setTimeout(restoreFocus, 50);
        return;
      }

      const active = document.activeElement;
      if (active !== pending.origin && active !== document.body) {
        pendingArchiveFocusRef.current = null;
        return;
      }

      const row = Array.from(document.querySelectorAll<HTMLElement>('[data-bot-group-id]'))
        .find(element => element.dataset.botGroupId === pending.groupId);
      const rowIsVisible = visibleGroups.some(group => group.id === pending.groupId);
      if (row && rowIsVisible) {
        pendingArchiveFocusRef.current = null;
        (row.matches('button') ? row : row.querySelector<HTMLButtonElement>('button'))?.focus();
        return;
      }

      if (pending.archived) {
        pendingArchiveFocusRef.current = null;
        const target = sidebarRef.current?.querySelector<HTMLButtonElement>('button');
        target?.focus();
        return;
      }

      pendingArchiveFocusRef.current = null;
    };

    timer = window.setTimeout(restoreFocus, 0);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [groups, visibleGroups]);
  const cindyPinnedAt = Math.max(0, ...cindyOptions.map(({ bot }) => 'deviceId' in bot ? 0 : bot.pinnedAt ?? 0));
  const visibleChats = [
    ...visibleBots.map(bot => ({ kind: 'bot' as const, bot,
      legacyPinnedAt: bot.pinnedAt ?? 0,
      activityAt: chatActivityAt(bot) })),
    ...visibleGroups.map(group => ({ kind: 'group' as const, group,
      legacyPinnedAt: pinnedGroups[group.id] ?? 0, activityAt: botGroupActivityAt(group) })),
    ...(showCindy && currentCindy ? [{ kind: 'cindy' as const, legacyPinnedAt: Math.max(cindyPinnedAt, ...cindyOptions.map(({ bot }) => 'deviceId' in bot ? bot.pinnedAt ?? 0 : 0)),
      activityAt: Math.max(...cindyOptions.map(option => chatActivityAt(option.bot))) }] : []),
  ];

  const organizationKeys = new Map(visibleChats.map(entry => [entry, entry.kind === 'group'
    ? groupOrganizationKey(entry.group.id)
    : entry.kind === 'cindy' ? mergedCindyKey : rowOrganizationKey(entry.bot)]));
  const organizationKey = (entry: (typeof visibleChats)[number]) => organizationKeys.get(entry)!;
  const legacyPinnedChats = visibleChats.filter(entry => entry.legacyPinnedAt > 0)
    .sort((a, b) => b.legacyPinnedAt - a.legacyPinnedAt || organizationKey(a).localeCompare(organizationKey(b)));
  const legacyPins = legacyPinnedChats.filter(entry => entry.kind !== 'group').map(organizationKey);
  const buddyPinOrder = teammatePinnedKeys(organization, legacyPins);
  const pinnedAtByKey = new Map(legacyPinnedChats.map(entry => [organizationKey(entry), entry.legacyPinnedAt]));
  const pinnedOrder = [...buddyPinOrder];
  for (const group of legacyPinnedChats.filter(entry => entry.kind === 'group')) {
    const index = pinnedOrder.findIndex(key => (pinnedAtByKey.get(key) ?? 0) < group.legacyPinnedAt);
    pinnedOrder.splice(index === -1 ? pinnedOrder.length : index, 0, organizationKey(group));
  }
  const pinnedRanks = new Map(pinnedOrder.map((key, rank) => [key, rank]));
  const organizedChats = [...visibleChats].sort((left, right) => {
    const a = pinnedRanks.get(organizationKey(left)) ?? Infinity;
    const b = pinnedRanks.get(organizationKey(right)) ?? Infinity;
    return a === b ? right.activityAt - left.activityAt : a - b;
  });
  const pinnedChats = organizedChats.filter(entry => pinnedRanks.has(organizationKey(entry)));
  const unpinnedChats = organizedChats.filter(entry => !pinnedRanks.has(organizationKey(entry)));
  const selectedChat = organizedChats.find(entry => entry.kind === 'group'
    ? entry.group.id === selectedGroupId
    : entry.kind === 'cindy' ? Boolean(routeCindy)
      : entry.bot.id === botId && ('deviceId' in entry.bot ? entry.bot.deviceId === deviceId : !deviceId));
  const hasTopicUnread = (entry: (typeof visibleChats)[number]) => entry.kind === 'cindy'
    ? cindyOptions.some(({ bot }) => topicUnreadOf(bot) > 0)
    : entry.kind === 'bot' && topicUnreadOf(entry.bot) > 0;
  const topPreviewChats = unpinnedChats.slice(0, Math.max(0, CHAT_PREVIEW_LIMIT - pinnedChats.length));
  if (selectedChat && unpinnedChats.includes(selectedChat) && !topPreviewChats.includes(selectedChat)) {
    topPreviewChats[Math.max(0, topPreviewChats.length - 1)] = selectedChat;
  }
  const previewChats = unpinnedChats.filter(entry => topPreviewChats.includes(entry) || hasTopicUnread(entry));
  const nestedPartners = useMemo<SidebarPartnerDescriptor[]>(() => {
    const list: SidebarPartnerDescriptor[] = [];
    for (const entry of visibleChats) {
      if (entry.kind === 'group') continue;
      if (entry.kind === 'cindy') {
        if (!currentCindy) continue;
        const bot = currentCindy.bot;
        list.push({
          rowKey: 'cindy-devices',
          bot: {
            id: bot.id,
            templateId: bot.templateId,
            deviceId: 'deviceId' in bot ? bot.deviceId : undefined,
            sessionId: 'deviceId' in bot ? bot.sessionId : canonicalBotSessionId(bot) ?? null,
          },
        });
        continue;
      }
      const bot = entry.bot;
      const rowKey = 'deviceId' in bot ? remoteBotKey(bot) : `local:${bot.id}`;
      list.push({
        rowKey,
        bot: {
          id: bot.id,
          templateId: bot.templateId,
          deviceId: 'deviceId' in bot ? bot.deviceId : undefined,
          sessionId: 'deviceId' in bot ? bot.sessionId : canonicalBotSessionId(bot) ?? null,
        },
      });
    }
    return list;
  }, [currentCindy, visibleChats]);
  const { nestedTasksByGroup, nestedTasksByPartner } = useCompanionNestedTasks(nestedPartners, groups, inboxNow);
  const cindyIds = useRemoteCindyIds();
  const taskDoneAckByKey = usePartnerTaskDoneAckMap(dataOwnerId);
  const ackKeyForBot = (bot: { id: string; deviceId?: string; templateId?: string } | undefined) => {
    if (!bot) return null;
    const normalized = cindyIds.has(bot.id) ? { ...bot, templateId: 'cindy' } : bot;
    return taskCreatorFilterKey(normalized, cloud);
  };
  const taskDoneAckForBot = (bot: { id: string; deviceId?: string; templateId?: string } | undefined) => {
    const key = ackKeyForBot(bot);
    return key ? { partnerKey: key, acknowledgements: taskDoneAckByKey } : undefined;
  };
  const nestedKeyForBot = (bot: { id: string; deviceId?: string; templateId?: string }) =>
    showCindy && (isCindyDeviceBot(bot) || cindyIds.has(bot.id))
      ? 'cindy-devices'
      : 'deviceId' in bot && bot.deviceId
        ? remoteBotKey({ id: bot.id, deviceId: bot.deviceId })
        : `local:${bot.id}`;
  const acknowledgeBotTaskDone = (
    bot: { id: string; deviceId?: string; templateId?: string } | undefined,
    nestedKey?: string,
  ) => {
    if (!bot) return false;
    const summary = nestedTasksByPartner.get(nestedKey ?? nestedKeyForBot(bot));
    if (!summary) return false;
    const ackKey = ackKeyForBot(bot);
    if (!ackKey) return false;
    acknowledgePartnerTaskDone(
      dataOwnerId,
      ackKey,
      summary.unreadDoneKeys,
    );
    return summary.initialSnapshotReady === true;
  };
  const acknowledgedPartnerRoute = (route: string, bot: { id: string; deviceId?: string; templateId?: string }, nestedKey?: string) =>
    acknowledgeBotTaskDone(bot, nestedKey) ? partnerTaskDoneVisitRoute(route, dataOwnerId) : route;
  const openPartnerInNewWindow = (
    route: string,
    bot?: { id: string; deviceId?: string; templateId?: string },
    nestedKey?: string,
  ) => {
    const owner = getDataOwnerGeneration();
    const ackKey = ackKeyForBot(bot);
    const summary = bot ? nestedTasksByPartner.get(nestedKey ?? nestedKeyForBot(bot)) : undefined;
    const completions = summary?.unreadDoneKeys;
    const target = summary?.initialSnapshotReady === true ? partnerTaskDoneVisitRoute(route, dataOwnerId) : route;
    void openTargetInNewWindow(target)?.then(() => {
      if (ackKey && completions && isDataOwnerGenerationCurrent(owner)) {
        acknowledgePartnerTaskDone(dataOwnerId, ackKey, completions);
      }
    }, error => { log.warn('Companion window activation failed', { phase: 'open-window', code: extractIpcError(error)?.code ?? 'INTERNAL' }); });
  };
  const needsAttention = (entry: (typeof visibleChats)[number]) => {
    const unread = entry.kind === 'group' ? isBotGroupUnread(entry.group)
      : entry.kind === 'cindy' ? cindyOptions.some(option => option.unread)
        : 'deviceId' in entry.bot ? remoteBotUnread(entry.bot).unread : (unreadByBotId[entry.bot.id] ?? 0) > 0;
    if (entry.kind === 'group') {
      if (entry.group.notificationMode === 'none') return false;
      if (!unread) return false;
      if (entry.group.notificationMode === 'mentions') return entry.group.serverUnread?.mentioned === true;
      return true;
    }
    const baseStatus = entry.kind === 'cindy' ? cindyStatus : statusForBot(entry.bot);
    return unread || baseStatus === 'awaiting' || baseStatus === 'error';
  };
  const selectedChatKey = selectedChat?.kind === 'group' ? `group:${selectedChat.group.id}`
    : selectedChat?.kind === 'cindy' ? 'cindy-devices'
      : selectedChat ? ('deviceId' in selectedChat.bot ? remoteBotKey(selectedChat.bot) : `local:${selectedChat.bot.id}`) : null;
  const selectedNeedsAttention = Boolean(selectedChat && needsAttention(selectedChat));
  useEffect(() => {
    setKeepSelectedChat(true);
  }, [selectedChatKey, dataOwnerId]);
  useEffect(() => {
    if (selectedNeedsAttention) setKeepSelectedChat(true);
  }, [selectedNeedsAttention]);
  const attentionChats = unpinnedChats.filter(entry =>
    (keepSelectedChat && entry === selectedChat) || needsAttention(entry));
  const hasFolders = organization.folders.length > 0;
  const displayedUnpinned = showAllChats || showTemporaryList || hasFolders ? unpinnedChats : previewChats;
  const displayedChats = [...pinnedChats, ...(collapsed ? attentionChats : displayedUnpinned)];
  const collapsedAvatars = viewMode !== 'icons' && collapsed && showCollapsedAvatars;
  const showIconStrip = (viewMode === 'icons' && !showTemporaryList) || collapsedAvatars;
  const iconChats = collapsed && !collapsedAvatars ? displayedChats : organizedChats;
  const compact = (showTemporaryList ? readLastTeammatesListMode(dataOwnerId) : viewMode) === 'compact';
  const ViewIcon = TEAMMATE_VIEWS.find(view => view.mode === viewMode)?.Icon ?? LayoutList;

  const [nestedExpandState, setNestedExpandState] = useState<{ ownerId: string | null; map: Record<string, boolean> }>({
    ownerId: dataOwnerId,
    map: {},
  });
  const nestedExpandOverrides = useMemo(
    () => (nestedExpandState.ownerId === dataOwnerId ? nestedExpandState.map : {}),
    [dataOwnerId, nestedExpandState],
  );
  const [iconTasksState, setIconTasksState] = useState<{ ownerId: string | null; expanded: boolean }>({
    ownerId: dataOwnerId,
    expanded: false,
  });
  const iconTasksExpanded = iconTasksState.ownerId === dataOwnerId ? iconTasksState.expanded : false;
  const setIconTasksExpanded = (updater: boolean | ((prev: boolean) => boolean)) => {
    setIconTasksState((prev) => {
      const current = prev.ownerId === dataOwnerId ? prev.expanded : false;
      const next = typeof updater === 'function' ? updater(current) : updater;
      return { ownerId: dataOwnerId, expanded: next };
    });
  };
  const toggleNestedExpand = (rowKey: string, currentExpanded: boolean) => {
    setNestedExpandState((prev) => ({
      ownerId: dataOwnerId,
      map: { ...(prev.ownerId === dataOwnerId ? prev.map : {}), [rowKey]: !currentExpanded },
    }));
  };
  const visibleNestedTaskKeys = JSON.stringify([...new Set([
    ...[...nestedTasksByPartner.values()].flatMap((summary) =>
      [...summary.allTasks, ...summary.sidebarTasks]
        .filter(({ session }) => session.status !== 'archived' && session.status !== 'deleted' && !session.pinnedAt)
        .map(({ session }) => `${session.deviceLinkDeviceId ?? ''}:${session.id}`),
    ),
    ...[...nestedTasksByGroup.values()].flatMap((summary) =>
      [...summary.allTasks, ...summary.sidebarTasks]
        .filter(({ session }) => session.status !== 'archived' && session.status !== 'deleted' && !session.pinnedAt)
        .map(({ session }) => `${session.deviceLinkDeviceId ?? ''}:${session.id}`),
    ),
  ])].sort());
  useLayoutEffect(() => {
    onNestedTaskKeys?.(new Set(JSON.parse(visibleNestedTaskKeys) as string[]));
  }, [onNestedTaskKeys, visibleNestedTaskKeys]);
  const selectedPartnerSessionId = useMemo(() => {
    if (!selectedChat || selectedChat.kind === 'group') return null;
    if (selectedChat.kind === 'cindy') {
      const bot = currentCindy?.bot;
      if (!bot) return null;
      return 'deviceId' in bot ? (bot.sessionId ?? null) : (canonicalBotSessionId(bot) ?? null);
    }
    const bot = selectedChat.bot;
    return 'deviceId' in bot ? (bot.sessionId ?? null) : (canonicalBotSessionId(bot) ?? null);
  }, [currentCindy, selectedChat]);
  const activeGlanceTaskId = useActiveBotGlanceTaskId(selectedPartnerSessionId);
  const activeMainTaskId = matchPath('/cc-agent/:sessionId', pathname)?.params.sessionId ?? null;
  const isCloudHomeBot = (id: string) =>
    cloud.enabled && cloud.actors.some((actor) => actor.externalId === id && Boolean(actor.homeDeviceId));
  const chatRoute = (entry: (typeof visibleChats)[number]) => {
    if (entry.kind === 'group') return `/bots/groups/${encodeURIComponent(entry.group.id)}`;
    if (entry.kind === 'cindy') return currentCindy?.route;
    const bot = entry.bot;
    return 'deviceId' in bot ? `/bots/remote/${encodeURIComponent(bot.deviceId)}/${encodeURIComponent(bot.id)}` : `/bots/${encodeURIComponent(bot.id)}`;
  };
  const collectIconTaskEntries = (sourceChats: typeof visibleChats): IconStripPartnerTaskEntry[] => {
    const entries: IconStripPartnerTaskEntry[] = [];
    for (const entry of sourceChats) {
      if (entry.kind === 'group') {
        const summary = nestedTasksByGroup.get(entry.group.id);
        if (!summary || summary.sidebarTasks.length === 0) continue;
        const groupRoute = `/bots/groups/${encodeURIComponent(entry.group.id)}`;
        for (const item of summary.sidebarTasks) {
          entries.push({
            partnerKey: `group:${entry.group.id}`,
            bot: null,
            groupName: entry.group.name,
            partnerRoute: groupRoute,
            partnerSelected: entry.group.id === selectedGroupId,
            cloudHome: false,
            item,
          });
        }
        continue;
      }
      if (entry.kind === 'cindy') {
        if (!currentCindy) continue;
        const bot = currentCindy.bot;
        const local = 'deviceId' in bot ? null : bot;
        const summary = nestedTasksByPartner.get('cindy-devices');
        if (!summary || summary.sidebarTasks.length === 0) continue;
        const direct = local ? botOpenRoute(local) : { to: currentCindy.route };
        const identity = {
          id: bot.id,
          name: bot.name,
          templateId: bot.templateId,
          deviceId: 'deviceId' in bot ? bot.deviceId : undefined,
          deviceName: 'deviceId' in bot ? bot.deviceName : undefined,
          sessionId: 'deviceId' in bot ? bot.sessionId : canonicalBotSessionId(bot) ?? null,
          avatar: bot.avatar,
          avatarColor: bot.avatarColor,
        };
        for (const item of summary.sidebarTasks) {
          entries.push({
            partnerKey: 'cindy-devices',
            bot: identity,
            partnerRoute: direct.to,
            partnerRouteState: 'state' in direct ? direct.state : undefined,
            partnerSelected: Boolean(routeCindy),
            cloudHome: isCloudHomeBot(bot.id),
            item,
          });
        }
        continue;
      }
      const bot = entry.bot;
      const rowKey = 'deviceId' in bot ? remoteBotKey(bot) : `local:${bot.id}`;
      const summary = nestedTasksByPartner.get(rowKey);
      if (!summary || summary.sidebarTasks.length === 0) continue;
      const isRemote = 'deviceId' in bot;
      const direct = isRemote ? { to: chatRoute(entry) ?? null } : botOpenRoute(bot);
      const selected = isRemote
        ? bot.id === botId && bot.deviceId === deviceId
        : !deviceId && bot.id === botId;
      const identity = {
        id: bot.id,
        name: isRemote ? bot.name : botRosterLabel(bot, bots),
        templateId: bot.templateId,
        deviceId: isRemote ? bot.deviceId : undefined,
        deviceName: isRemote ? bot.deviceName : undefined,
        sessionId: isRemote ? bot.sessionId ?? null : canonicalBotSessionId(bot) ?? null,
        avatar: bot.avatar,
        avatarColor: bot.avatarColor,
      };
      for (const item of summary.sidebarTasks) {
        entries.push({
          partnerKey: rowKey,
          bot: identity,
          partnerRoute: direct.to,
          partnerRouteState: 'state' in direct ? direct.state : undefined,
          partnerSelected: selected,
          cloudHome: isCloudHomeBot(bot.id),
          item,
        });
      }
    }
    entries.sort((a, b) => comparePartnerActiveTasks(
      { status: a.item.status, unreadDone: a.item.unreadDone, activityAtMs: a.item.activityAt },
      { status: b.item.status, unreadDone: b.item.unreadDone, activityAtMs: b.item.activityAt },
    ));
    return entries;
  };
  const iconStripTaskEntries = useStableIconStripEntries(
    showIconStrip && !collapsed ? collectIconTaskEntries(visibleChats) : NO_ICON_TASK_ENTRIES,
  );
  const toggleIconTasksExpanded = useStableCallback(() => setIconTasksExpanded((value) => !value));
  const isNestedExpanded = (rowKey: string) => nestedExpandOverrides[rowKey] ?? false;
  const hasActiveNestedTask = (rowKey: string, selected: boolean): boolean => {
    if (!selected || !activeGlanceTaskId || !isNestedExpanded(rowKey)) return false;
    const summary = nestedTasksByPartner.get(rowKey);
    return Boolean(summary?.sidebarTasks.some((item) => item.session.id === activeGlanceTaskId));
  };
  const resetPartnerGlanceToOverview = (sessionId: string | null | undefined) => {
    if (!sessionId) return;
    void resetBotGlanceToOverview(sessionId);
  };
  const renderNestedWorkingBadge = (_rowKey: string, fallback: ReactNode): ReactNode => fallback;
  const renderNestedToggle = (rowKey: string): ReactNode => {
    const summary = nestedTasksByPartner.get(rowKey);
    if (!summary || summary.sidebarTasks.length === 0) return null;
    const expanded = isNestedExpanded(rowKey);
    return (
      <BotNestedExpandToggle
        expanded={expanded}
        count={summary.awaitingCount}
        hasNestedTasks
        onToggle={() => toggleNestedExpand(rowKey, expanded)}
      />
    );
  };
  const renderNestedTasks = (
    rowKey: string,
    identity: {
      id: string;
      name: string;
      templateId?: string;
      deviceId?: string;
      deviceName?: string;
      sessionId?: string | null;
      avatar?: string | null;
      avatarColor?: string | null;
    },
    partnerRoute: string | null,
    selected: boolean,
    partnerRouteState?: unknown,
  ) => {
    const summary = nestedTasksByPartner.get(rowKey);
    if (!summary || summary.sidebarTasks.length === 0) return null;
    return (
      <BotSidebarNestedTasks
        onCompleteTask={onCompleteTask}
        bot={identity}
        partnerRoute={partnerRoute}
        partnerRouteState={partnerRouteState}
        partnerSelected={selected}
        cloudHome={isCloudHomeBot(identity.id)}
        summary={summary}
        expanded={isNestedExpanded(rowKey)}
        activeTaskId={(selected ? activeGlanceTaskId : null) ?? activeMainTaskId}
        onTaskAction={onTaskAction}
      />
    );
  };

  const renderContextMenu = (kind: 'bot' | 'remote' | 'group', id: string, children: ReactNode) => (
    <DropdownMenu
      open={contextMenu?.kind === kind && contextMenu.id === id}
      onOpenChange={(open) => { if (!open) setContextMenu(null); }}
    >
      <DropdownMenuTrigger asChild>
        <span
          aria-hidden="true"
          className="pointer-events-none fixed h-0 w-0"
          style={{ left: contextMenu?.x ?? 0, top: contextMenu?.y ?? 0 }}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        {...menuPointerGuard}
        align="start"
        className="min-w-40"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (menuRestoreFocusRef.current && menuOwnerRef.current && isDataOwnerGenerationCurrent(menuOwnerRef.current)) {
            const origin = menuOriginRef.current;
            if (origin?.isConnected && !origin.closest(HIDDEN_ORGANIZATION_TARGET)) {
              origin.focus({ preventScroll: true });
            } else {
              const originKey = menuOriginKeyRef.current;
              const key = originKey ? resolveBuddyKey(originKey) : undefined;
              focusOrganization(key, key ? organization.membership[key] : undefined);
            }
          }
        }}
        onInteractOutside={() => { menuRestoreFocusRef.current = false; }}
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const openFolderDialog = (request: TeammateFolderDialogRequest, origin: HTMLElement | null) => {
    menuRestoreFocusRef.current = false;
    setFolderDialog({ request, origin, owner: getDataOwnerGeneration() });
  };
  const focusOrganization = (key?: string, folderId?: string, preferredFolderId?: string) => {
    const rows = [...(sidebarRef.current?.querySelectorAll<HTMLElement>('[data-teammate-organization-key]') ?? [])];
    const row = rows.find(element => element.dataset.teammateOrganizationKey === key && !element.closest(HIDDEN_ORGANIZATION_TARGET));
    const toggles = [...(sidebarRef.current?.querySelectorAll<HTMLElement>('[data-teammate-folder-toggle]') ?? [])];
    const folderIds = teammateFolderPath(organization.folders, folderId).map(folder => folder.id).reverse();
    if (preferredFolderId) folderIds.unshift(preferredFolderId);
    const header = folderIds.map(id => toggles.find(button => button.dataset.teammateFolderToggle === id && !button.closest(HIDDEN_ORGANIZATION_TARGET))).find(Boolean);
    const rowButton = row instanceof HTMLButtonElement ? row : row?.querySelector<HTMLElement>('button');
    (rowButton ?? header ?? avatarOverflowRef.current ?? sidebarRef.current?.querySelector<HTMLElement>('button'))?.focus();
  };
  const restoreOrganizationMenuFocus = (key?: string, folderId?: string) => {
    const owner = menuOwnerRef.current;
    const origin = menuOriginRef.current;
    const railPanel = origin?.closest<HTMLElement>('[data-rail-panel]');
    menuRestoreFocusRef.current = false;
    requestAnimationFrame(() => {
      if (!owner || !isDataOwnerGenerationCurrent(owner)) return;
      if (railPanel) {
        if (railPanel.isConnected && origin?.isConnected && !origin.closest(HIDDEN_ORGANIZATION_TARGET)) {
          origin.focus({ preventScroll: true });
        }
      } else focusOrganization(key, folderId);
    });
  };
  const applyOrganization = (action: TeammateOrganizationAction, key?: string, folderId?: string) => {
    if (!updateOrganization(action, undefined, observedLegacyCindyKeys)) { toast.error(t('bots.folders.saveFailed')); return; }
    if (folderId || key) restoreOrganizationMenuFocus(key, folderId);
  };
  const organizationMenuItems = (key: string, name: string) => {
    const folderId = organization.membership[key];
    const inheritedCindyMembers = showCindy && mergedCindyKey !== LEGACY_CINDY_ORGANIZATION_KEY
      ? cindyOptions.map(option => option.key) : undefined;
    const mergedCindyMembers = key === mergedCindyKey ? inheritedCindyMembers : undefined;
    const shownPins = pinnedChats.filter(entry => entry.kind !== 'group').map(organizationKey);
    const position = shownPins.indexOf(key);
    return (
      <>
        <DropdownMenuItem onSelect={() => {
          const owner = menuOwnerRef.current;
          if (!owner || !isDataOwnerGenerationCurrent(owner)) return;
          applyOrganization({ type: 'pin', key, pinned: position < 0, legacy: legacyPins, mergedCindyMembers },
            mergedCindyMembers ? LEGACY_CINDY_ORGANIZATION_KEY : key, folderId);
        }}>
          <Pin size={14} className="mr-2" />{t(position < 0 ? 'bots.list.pin' : 'bots.list.unpin')}
        </DropdownMenuItem>
        {hasFolders && <DropdownMenuItem onSelect={() => {
          const owner = menuOwnerRef.current;
          if (owner && isDataOwnerGenerationCurrent(owner)) {
            openFolderDialog({ kind: 'move-buddy', key, name, mergedCindyMembers }, menuOriginRef.current);
          }
        }}>
          <Folder size={14} className="mr-2" />{t('bots.folders.moveBuddy')}
        </DropdownMenuItem>}
        {position >= 0 && folderId && <DropdownMenuItem onSelect={() => {
          openFullList('folders');
          applyOrganization({ type: 'reveal', id: folderId }, undefined, folderId);
        }}>
          <Folder size={14} className="mr-2" />{t('bots.folders.reveal')}
        </DropdownMenuItem>}
        {position >= 0 && shownPins.length > 1 && ([[-1, ArrowUp, 'up'], [1, ArrowDown, 'down']] as const).map(([offset, Icon, label]) => (
          <DropdownMenuItem key={label} disabled={!shownPins[position + offset]}
            onSelect={() => {
              const owner = menuOwnerRef.current;
              const adjacent = shownPins[position + offset];
              if (!owner || !isDataOwnerGenerationCurrent(owner) || !adjacent) return;
              const reorderFromNeighbor = adjacent === mergedCindyKey && inheritedCindyMembers;
              applyOrganization({ type: 'reorder', key: reorderFromNeighbor ? adjacent : key,
                adjacent: reorderFromNeighbor ? key : adjacent, legacy: legacyPins, visiblePins: shownPins,
                mergedCindyMembers: reorderFromNeighbor || mergedCindyMembers },
                mergedCindyMembers ? LEGACY_CINDY_ORGANIZATION_KEY : key, folderId);
            }}>
            <Icon size={14} className="mr-2" />{t(label === 'up' ? 'bots.folders.pinUp' : 'bots.folders.pinDown')}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
      </>
    );
  };
  const newWindowShortcut = t(getSidebarNewWindowShortcutKey());

  const renderBotContextMenu = (bot: BotProfile, selected: boolean) => renderContextMenu('bot', bot.id, <>
        {organizationMenuItems(rowOrganizationKey(bot), bot.name)}
        <DropdownMenuItem onSelect={() => openPartnerInNewWindow(`/bots/${encodeURIComponent(bot.id)}`, bot)}>
          <AppWindow size={14} className="mr-2" />
          {t('ccAgent.sidebar.sessionMenu.openInNewWindow')}
          <DropdownMenuShortcut aria-hidden>{newWindowShortcut}</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => {
            rosterAction(setBotHidden(bot.id, true).then(() => {
              if (!selected) return;
              const fallback = roster.visible.find(
                (candidate) => candidate.id !== bot.id,
              );
              navigate(fallback ? `/bots/${fallback.id}` : '/bots');
            }), 'bots.list.hideFailed');
          }}
        >
          <EyeOff size={14} className="mr-2" />
          {t('bots.list.hide')}
        </DropdownMenuItem>
        {bot.templateId !== 'cindy' && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={duplicatingBotId !== null}
              onSelect={() => void duplicateBot(bot)}
            >
              <Copy size={14} className="mr-2" />
              {t('bots.list.duplicate')}
            </DropdownMenuItem>
            {controllablePeers.length > 0 ? (
              <DropdownMenuItem onSelect={() => setConfigSyncSource({ kind: 'local', bot })}>
                <Copy size={14} className="mr-2" />
                {t('bots.configSync.syncToComputer')}
              </DropdownMenuItem>
            ) : null}
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="danger" onSelect={() => setDeleteTarget(bot)}
        >
          <Trash2 size={14} className="mr-2" />
          {t('bots.lifecycle.delete')}
        </DropdownMenuItem>
  </>);

  const setRemoteBotHidden = (bot: RemoteBot, hidden: boolean, selected = false) => {
    const key = remoteBotKey(bot);
    if (hidden) setContextMenu((current) => (current?.kind === 'remote' && current.id === key ? null : current));
    const nextKeys = hidden
      ? (hiddenRemoteKeySet.has(key) ? hiddenRemoteKeys : [...hiddenRemoteKeys, key])
      : hiddenRemoteKeys.filter((item) => item !== key);
    if (!writeHiddenRemoteBotKeys(dataOwnerId, nextKeys) || !hidden || !selected) return;
    const fallbackLocal = roster.visible[0];
    const fallbackRemote = visibleRemoteBots.find((candidate) => remoteBotKey(candidate) !== key);
    navigate(
      fallbackLocal
        ? `/bots/${encodeURIComponent(fallbackLocal.id)}`
        : fallbackRemote
          ? `/bots/remote/${encodeURIComponent(fallbackRemote.deviceId)}/${encodeURIComponent(fallbackRemote.id)}`
          : '/bots',
    );
  };

  const remoteBotMenuProps = (bot: RemoteBot) => {
    const key = remoteBotKey(bot);
    return {
      'aria-haspopup': 'menu' as const,
      onContextMenu: (event: MouseEvent<HTMLButtonElement>) => {
        event.preventDefault();
        event.stopPropagation();
        openContextMenu('remote', key, event.currentTarget, event.clientX, event.clientY);
      },
      onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
        if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        openContextMenu('remote', key, event.currentTarget, rect.left + 10, rect.bottom);
      },
    };
  };

  const menuRemoteBot = contextMenu?.kind === 'remote'
    ? visibleRemoteBots.find((item) => remoteBotKey(item) === contextMenu.id)
    : undefined;

  const groupMenuProps = (id: string) => ({
    'aria-haspopup': 'menu' as const,
    onContextMenu: (event: MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      openContextMenu('group', id, event.currentTarget, event.clientX, event.clientY);
    },
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      openContextMenu('group', id, event.currentTarget, rect.left + 10, rect.bottom);
    },
  });

  const menuGroup = contextMenu?.kind === 'group' ? groups.find(item => item.id === contextMenu.id) : undefined;
  const menuLocalBot = contextMenu?.kind === 'bot' ? roster.visible.find(bot => bot.id === contextMenu.id) : undefined;
  const toggleGroupNested = useStableCallback((groupId: string, expanded: boolean) =>
    toggleNestedExpand('group:' + groupId, expanded));
  const openGroupRow = useStableCallback((groupId: string, event?: SidebarClickModifiers) => {
    const route = '/bots/groups/' + encodeURIComponent(groupId);
    if (event && isSidebarNewWindowActivation(event)) {
      void openTargetInNewWindow(route);
      return;
    }
    navigate(route);
  });
  const openGroupRowMenu = useStableCallback((groupId: string, origin: HTMLButtonElement, x: number, y: number) =>
    openContextMenu('group', groupId, origin, x, y));
  const renderGroupRow = (group: BotGroupSummary) => {
    const groupKey = 'group:' + group.id;
    const groupSummary = nestedTasksByGroup.get(group.id);
    const groupStatus = mergeTeammateTaskStatus(
      groupTeammateStatus(group, bots, islandActivity, isBotGroupUnread(group)),
      groupSummary,
      'group',
    );
    return (
      <BotGroupSidebarRow
        key={groupKey}
        compact={compact}
        group={group}
        bots={bots}
        selected={group.id === selectedGroupId}
        pinned={Boolean(pinnedGroups[group.id])}
        statusOverride={groupStatus}
        nestedSummary={groupSummary && groupSummary.sidebarTasks.length > 0 ? groupSummary : undefined}
        nestedExpanded={isNestedExpanded(groupKey)}
        activeTaskId={activeMainTaskId}
        onToggleNested={toggleGroupNested}
        onOpenGroup={openGroupRow}
        onOpenMenu={openGroupRowMenu}
        onTaskAction={onTaskAction}
        onCompleteTask={onCompleteTask}
      />
    );
  };

  const ToggleIcon = collapsed ? ChevronRight : ChevronDown;
  const toggleLabel = collapsed ? t('bots.list.sectionExpand') : t('bots.list.sectionCollapse');
  const openLocalBot = (bot: BotProfile) => {
    resetPartnerGlanceToOverview(canonicalBotSessionId(bot) ?? null);
    const { to, state } = botOpenRoute(bot);
    const target = acknowledgedPartnerRoute(to, bot);
    if (state) navigate(target, { state });
    else navigate(target);
  };
  const preloadLocalBotIntent = (bot: BotProfile, selected: boolean) => {
    if (selected) return;
    preloadBotChatRoute(botOpenRoute(bot).state ? 'local' : 'home');
  };
  const isPlainPrimaryPointerDown = (event: PointerEvent) =>
    event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
  const prefetchLocalBotOnPointerDown = (event: PointerEvent, bot: BotProfile, selected: boolean) => {
    if (selected || !isPlainPrimaryPointerDown(event)) return;
    const open = botOpenRoute(bot);
    preloadBotChatRoute(open.state ? 'local' : 'home');
    const canonicalId = open.state ? canonicalBotSessionId(bot) : undefined;
    if (canonicalId) makerChatStore.ensureInitialMessages(canonicalId);
  };
  const preloadRemoteBotIntent = (selected: boolean) => {
    if (!selected) preloadBotChatRoute('remote');
  };
  const prefetchRemoteBotOnPointerDown = (event: PointerEvent, bot: RemoteBot, selected: boolean) => {
    if (selected || !isPlainPrimaryPointerDown(event)) return;
    preloadBotChatRoute('remote');
    if (bot.online && bot.sessionId && remoteProjectsStore.getSessionDeviceId(bot.sessionId) === bot.deviceId) {
      makerChatStore.ensureInitialMessages(bot.sessionId);
    }
  };
  const preloadEntryIntent = (entry: (typeof visibleChats)[number], selected: boolean) => {
    if (selected) return;
    if (entry.kind === 'group') {
      preloadBotChatRoute('group');
      return;
    }
    const bot = entry.kind === 'cindy' ? currentCindy?.bot : entry.bot;
    if (!bot) return;
    if ('deviceId' in bot) preloadRemoteBotIntent(false);
    else preloadLocalBotIntent(bot, false);
  };
  const prefetchEntryOnPointerDown = (
    event: PointerEvent,
    entry: (typeof visibleChats)[number],
    selected: boolean,
  ) => {
    if (selected || !isPlainPrimaryPointerDown(event)) return;
    if (entry.kind === 'group') {
      const direct = entry.group.conversationKind === 'direct';
      preloadBotChatRoute('group');
      if (entry.group.serverBacked) void preloadBotGroupDetail(entry.group.id, direct);
      return;
    }
    const bot = entry.kind === 'cindy' ? currentCindy?.bot : entry.bot;
    if (!bot) return;
    if ('deviceId' in bot) prefetchRemoteBotOnPointerDown(event, bot, false);
    else prefetchLocalBotOnPointerDown(event, bot, false);
  };

  const renderHiddenSection = () => (
    <div className="mt-3 border-t border-[var(--border-default)] pt-3">
      <button
        type="button"
        onClick={() => setShowHidden((value) => !value)}
        className="mb-1 flex w-full items-center gap-2 px-2.5 text-left text-10 font-medium text-[var(--sidebar-list-muted)]"
        aria-expanded={showHiddenRows}
      >
        {showHiddenRows ? <EyeOff size={12} /> : <Eye size={12} />}
        <span>{t('bots.list.hidden', { count: hiddenCount })}</span>
      </button>
      {showHiddenRows ? (
        <>
          {roster.hidden.map((bot) => {
            const selected = !deviceId && bot.id === botId;
            return (
            <div
              key={bot.id}
              className="group flex w-full items-center rounded-lg text-[var(--sidebar-list-muted)] hover:bg-sidebar-item-hover"
            >
              <button
                type="button"
                {...companionDragProps(`/bots/${encodeURIComponent(bot.id)}`, bot.name)}
                onMouseEnter={() => preloadLocalBotIntent(bot, selected)}
                onFocus={() => preloadLocalBotIntent(bot, selected)}
                onPointerDown={(event) => prefetchLocalBotOnPointerDown(event, bot, selected)}
                onMouseDown={preventMiddleClickAutoscroll}
                onClick={(event) => {
                  const route = `/bots/${encodeURIComponent(bot.id)}`;
                  if (isSidebarNewWindowActivation(event)) {
                    event.preventDefault();
                    openPartnerInNewWindow(route, bot);
                    return;
                  }
                  openLocalBot(bot);
                }}
                onAuxClick={(event) => {
                  if (event.button !== 1) return;
                  event.preventDefault();
                  event.stopPropagation();
                  openPartnerInNewWindow(`/bots/${encodeURIComponent(bot.id)}`, bot);
                }}
                className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left opacity-60"
              >
                <BotAvatar bot={bot} size="sm" />
                <span className="min-w-0 flex-1 truncate text-13 font-medium">
                  {botRosterLabel(bot, bots)}
                </span>
              </button>
              <button
                type="button"
                onClick={() => rosterAction(setBotHidden(bot.id, false), 'bots.list.hideFailed')}
                className="mr-1 flex h-7 w-7 items-center justify-center rounded-lg hover:bg-[var(--surface-hover)]"
                aria-label={t('bots.list.unhideNamed', { name: bot.name })}
              >
                <Eye size={14} />
              </button>
              <Tip text={t('bots.lifecycle.deleteTitle')}>
                <Button
                  variant="secondary"
                  tone="danger"
                  size="sm"
                  onClick={() => setDeleteTarget(bot)}
                  className="mr-1 w-7 px-0"
                  aria-label={t('bots.lifecycle.deleteTitle')}
                >
                  <Trash2 size={14} aria-hidden />
                </Button>
              </Tip>
            </div>
            );
          })}
          {hiddenRemoteBots.map((bot) => {
            const route = `/bots/remote/${encodeURIComponent(bot.deviceId)}/${encodeURIComponent(bot.id)}`;
            const deviceName = botDeviceLabel({ deviceId: bot.deviceId, name: bot.deviceName }, rosterDevices);
            const selected = bot.id === botId && bot.deviceId === deviceId;
            return (
              <div
                key={remoteBotKey(bot)}
                className={cn(
                  'group flex w-full items-center rounded-lg transition-colors',
                  selected
                    ? SIDEBAR_LIST_ROW_ACTIVE_CLASS
                    : 'text-[var(--sidebar-list-muted)] hover:bg-sidebar-item-hover',
                )}
              >
                <button
                  type="button"
                  aria-current={selected ? 'page' : undefined}
                  {...companionDragProps(route, bot.name)}
                  onMouseEnter={() => preloadRemoteBotIntent(selected)}
                  onFocus={() => preloadRemoteBotIntent(selected)}
                  onPointerDown={(event) => prefetchRemoteBotOnPointerDown(event, bot, selected)}
                  onMouseDown={preventMiddleClickAutoscroll}
                  onClick={(event) => {
                    if (isSidebarNewWindowActivation(event)) {
                      event.preventDefault();
                      openPartnerInNewWindow(route, bot);
                      return;
                    }
                    resetPartnerGlanceToOverview(bot.sessionId ?? null);
                    navigate(acknowledgedPartnerRoute(route, bot));
                  }}
                  onAuxClick={(event) => {
                    if (event.button !== 1) return;
                    event.preventDefault();
                    event.stopPropagation();
                    openPartnerInNewWindow(route, bot);
                  }}
                  className={cn(
                    'flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                    !selected && 'opacity-60',
                  )}
                >
                  <BotAvatar bot={bot} size="sm" />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-13 font-medium" title={bot.name}>
                      {bot.name}
                    </span>
                    <BotConnectionStatus
                      inline
                      online={bot.online}
                      connectionKnown={bot.connectionKnown}
                      deviceName={deviceName}
                      quiet={isCloudCompanionRemote(cloud, bot)}
                      className={selected ? 'opacity-70' : 'text-[var(--sidebar-list-muted)]'}
                    />
                  </span>
                </button>
                <Tip text={t('bots.list.unhideNamed', { name: bot.name })}>
                  <button
                    type="button"
                    onClick={() => setRemoteBotHidden(bot, false)}
                    className="mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label={t('bots.list.unhideNamed', { name: bot.name })}
                  >
                    <Eye size={14} aria-hidden />
                  </button>
                </Tip>
              </div>
            );
          })}
        </>
      ) : null}
    </div>
  );

  const folderRequest = folderDialog?.request;
  const resolvedFolderRequest = folderRequest?.kind === 'move-buddy'
    ? { ...folderRequest, key: resolveBuddyKey(folderRequest.key) }
    : folderRequest;

  const stripEntries = showIconStrip ? iconChats.map((entry) => {
    const key = entry.kind === 'group' ? `group:${entry.group.id}`
      : entry.kind === 'cindy' ? 'cindy-devices'
        : 'deviceId' in entry.bot ? remoteBotKey(entry.bot) : entry.bot.id;
    const nestedKey = entry.kind === 'group' ? null
      : entry.kind === 'cindy' ? 'cindy-devices'
        : 'deviceId' in entry.bot ? remoteBotKey(entry.bot) : `local:${entry.bot.id}`;
    const nestedSummary = entry.kind === 'group'
      ? nestedTasksByGroup.get(entry.group.id)
      : nestedKey ? nestedTasksByPartner.get(nestedKey) : undefined;
    const name = entry.kind === 'group' ? entry.group.name
      : entry.kind === 'cindy' ? currentCindy?.bot.name ?? '' : entry.bot.name;
    const selected = entry.kind === 'group' ? entry.group.id === selectedGroupId
      : entry.kind === 'cindy' ? Boolean(routeCindy)
        : 'deviceId' in entry.bot ? entry.bot.id === botId && entry.bot.deviceId === deviceId
          : !deviceId && entry.bot.id === botId;
    const unread = entry.kind === 'group' ? isBotGroupUnread(entry.group)
      : entry.kind === 'cindy' ? cindyOptions.some(option => option.unread)
        : 'deviceId' in entry.bot ? remoteBotUnread(entry.bot).unread : (unreadByBotId[entry.bot.id] ?? 0) > 0;
    const notificationMode = entry.kind === 'group' ? (entry.group.notificationMode ?? 'all') : 'all';
    const rawMentioned = entry.kind === 'group' && unread && entry.group.serverUnread?.mentioned === true;
    const baseStatus = entry.kind === 'group' ? groupTeammateStatus(entry.group, bots, islandActivity, unread)
      : entry.kind === 'cindy' ? cindyStatus : statusForBot(entry.bot);
    const mergedStatus = mergeTeammateTaskStatus(
      baseStatus,
      nestedSummary,
      entry.kind === 'group' ? 'group' : 'bot',
      entry.kind === 'group'
        ? undefined
        : { taskDoneAck: taskDoneAckForBot(entry.kind === 'cindy' ? currentCindy?.bot : entry.bot) },
    );
    const catStatus = entry.kind === 'group'
      ? mergedStatus
      : companionCatTaskStatus(
        baseStatus,
        nestedSummary,
        { taskDoneAck: taskDoneAckForBot(entry.kind === 'cindy' ? currentCindy?.bot : entry.bot) },
      );

    const activeGroupUnread = entry.kind === 'group' && !entry.group.archived && unread;
    const rawGroupUnreadCount = activeGroupUnread ? Math.max(1, botGroupUnreadCount(entry.group)) : 0;

    let status = mergedStatus;
    let mentioned = rawMentioned;
    let groupUnreadCount = 0;
    let mutedUnread = false;
    if (entry.kind === 'group') {
      const urgent = mergedStatus === 'awaiting' || mergedStatus === 'error';
      if (notificationMode === 'none') {
        status = 'idle';
        mentioned = false;
      } else if (notificationMode === 'mentions') {
        if (activeGroupUnread && rawMentioned) {
          status = urgent ? mergedStatus : 'unread';
          mentioned = true;
          groupUnreadCount = rawGroupUnreadCount;
        } else {
          status = urgent ? mergedStatus : 'idle';
          mentioned = false;
          mutedUnread = activeGroupUnread;
        }
      } else {
        groupUnreadCount = rawGroupUnreadCount;
      }
    }

    const ordinaryWatchedGroupUnread = entry.kind === 'group'
      && notificationMode === 'all' && unread && !mentioned && status === 'unread';
    const ordinaryUnreadCount = ordinaryWatchedGroupUnread ? groupUnreadCount : 0;

    const taskHints: string[] = [];
    const activeTaskCount = nestedSummary?.sidebarTasks.length ?? 0;
    const awaitingCount = nestedSummary?.awaitingCount ?? 0;
    if (nestedSummary && nestedSummary.workingCount > 0) {
      taskHints.push(t('bots.workspace.summaryInProgress', { count: nestedSummary.workingCount }));
    } else if (activeTaskCount > 0 && awaitingCount !== activeTaskCount) {
      taskHints.push(t('bots.workspace.nestedCount', { count: activeTaskCount }));
    }
    if (awaitingCount > 0) taskHints.push(t('bots.workspace.needsResponse', { count: awaitingCount }));
    else if (status === 'awaiting') taskHints.push(t('bots.avatarStatus.awaiting'));
    if (status === 'error' || (nestedSummary?.errorCount ?? 0) > 0) taskHints.push(t('bots.avatarStatus.error'));
    const label = [
      name,
      ...(taskHints.length > 0 ? taskHints : status === 'idle' ? [] : [t(`bots.avatarStatus.${status}`)]),
      ...(groupUnreadCount > 0 ? [t('sidebar.teammateUnreadMessageCount', { count: groupUnreadCount })] : []),
      ...(mentioned ? [t('bots.groupChat.server.thread.hintMentioned')] : []),
      ...(mutedUnread ? [t('bots.groupChat.server.settings.notifications.mentions')] : []),
    ].join(' · ');
    return {
      entry,
      key,
      name,
      selected,
      status,
      catStatus,
      mentioned,
      groupUnreadCount,
      mutedUnread,
      ordinaryWatchedGroupUnread,
      ordinaryUnreadCount,
      label,
    };
  }) : [];

  const { shown, hidden } = (() => {
    const entries = stripEntries;
    const overflow = (!collapsed || collapsedAvatars) && entries.length > avatarCapacity;
    let shown = overflow ? entries.slice(0, Math.max(0, avatarCapacity - 1)) : entries;
    const selectedEntry = entries.find((item) => item.selected);
    const lastShown = shown.at(-1);
    if (overflow && selectedEntry && !shown.includes(selectedEntry) && lastShown && !pinnedRanks.has(organizationKey(lastShown.entry))) {
      shown = [...shown.slice(0, -1), selectedEntry];
    }
    const hidden = entries.filter((item) => !shown.includes(item));
    return { shown, hidden };
  })();
  const ordinaryGroupUnreads = hidden.filter(item => item.ordinaryWatchedGroupUnread);
  const ordinaryGroupUnreadTotal = ordinaryGroupUnreads.reduce((sum, item) => sum + item.ordinaryUnreadCount, 0);
  const ordinaryGroupUnreadLabel = ordinaryGroupUnreadTotal > 0
    ? [
        ...ordinaryGroupUnreads.slice(0, 3).map(item => `${item.name} (${item.ordinaryUnreadCount})`),
        ...(ordinaryGroupUnreads.length > 3 ? [`+${ordinaryGroupUnreads.length - 3}`] : []),
        t('bots.list.sectionExpand'),
      ].join(' · ')
    : '';

  const rosterLoading = !profilesLoaded && profileLoadState === 'pending' ? (
    <div role="status" className="flex items-center gap-2 px-3 py-3 text-12 text-[var(--text-secondary)]">
      <Spinner size={14} />
      {t('ccAgent.common.loading')}
    </div>
  ) : null;

  const renderChatRow = (entry: (typeof visibleChats)[number]) => {
    if (entry.kind === 'group') return renderGroupRow(entry.group);
    if (entry.kind === 'cindy') {
      if (!currentCindy) return null;
      const bot = currentCindy.bot;
      const local = 'deviceId' in bot ? null : bot;
      const selected = Boolean(routeCindy);
      const activity = local ? botRunningActivity(local) : undefined;
      const remoteRunning = 'deviceId' in bot && bot.online
        && (bot.generation || bot.teammateActivity?.phase === 'running');
      const otherRunning = cindyStatus === 'running' && !activity
        && !remoteRunning
        ? cindyOptions.find(option => option.key !== currentCindy.key && statusForBot(option.bot) === 'running')
        : undefined;
      const otherBot = otherRunning?.bot;
      const otherActivity = otherBot && !('deviceId' in otherBot) ? botRunningActivity(otherBot) : undefined;
      const otherGeneration = otherBot && 'deviceId' in otherBot ? otherBot.generation : undefined;
      const cindyNestedSummary = nestedTasksByPartner.get('cindy-devices');
      const cindyTimestampNode = (
        <BotRelativeTimestamp
          timestampAt={local ? withLatestTopicMessage(local).lastMessageAt : 'deviceId' in bot ? withLatestRemoteTopic(bot).activityAt : 0}
          working={Boolean(local && activity)}
        />
      );
      const subtitleText = cindyStatus === 'awaiting' ? t('bots.avatarStatus.awaiting') : activity ? <BotGenerationLabel sessionId={activity.sessionId} phase={activity.workingPhase} startedAt={activity.startedAtMs} />
        : 'deviceId' in bot && remoteRunning ? <BotGenerationLabel sessionId={bot.sessionId ?? undefined} {...(bot.generation ?? { phase: 'processing', startedAt: null })} remote={{ deviceId: bot.deviceId, botId: bot.id }} />
        : otherRunning && otherBot ? <>{otherRunning.label}{' · '}<BotGenerationLabel
            sessionId={otherActivity?.sessionId ?? ('deviceId' in otherBot ? otherBot.sessionId ?? undefined : undefined)}
            phase={otherActivity?.workingPhase ?? otherGeneration?.phase}
            startedAt={otherActivity?.startedAtMs ?? otherGeneration?.startedAt}
            remote={'deviceId' in otherBot ? { deviceId: otherBot.deviceId, botId: otherBot.id } : undefined}
          /></>
        : botListSubtitleText('deviceId' in bot ? withLatestRemoteTopic(bot) : withLatestTopicMessage(bot), t('bots.list.startChat'));
      const cindyOwnStatus = cindyStatus === 'done' || cindyStatus === 'unread' ? statusForBot(bot) : cindyStatus;
      const taskStatusOptions = { taskDoneAck: taskDoneAckForBot(bot) };
      const cindyRowStatus = mergeTeammateTaskStatus(cindyOwnStatus, cindyNestedSummary, 'bot', taskStatusOptions);
      const cindySessionId = local ? canonicalBotSessionId(local) : ('deviceId' in bot ? bot.sessionId : null);
      const cindyCatState = resolveCompanionCatState({
        status: companionCatTaskStatus(cindyOwnStatus, cindyNestedSummary, taskStatusOptions),
        hasPendingChoice: bot.hasPendingChoice,
        activity: activity ?? otherActivity ?? ('deviceId' in bot ? bot.teammateActivity : undefined),
        workingPhase:
          activity?.workingPhase ??
          otherActivity?.workingPhase ??
          ('deviceId' in bot ? bot.generation?.phase : undefined) ??
          otherGeneration?.phase,
        online: !('deviceId' in bot) || bot.online,
        voiceActive: isCompanionVoiceActive(voiceActiveIds, cindySessionId, bot.id),
        typingActive: isCompanionTypingActive(typingActiveIds, cindySessionId),
      });
      const cindyRowActive = selected && !hasActiveNestedTask('cindy-devices', selected);
      const cindyIdentity = {
        id: bot.id,
        name: bot.name,
        templateId: bot.templateId,
        deviceId: 'deviceId' in bot ? bot.deviceId : undefined,
        deviceName: 'deviceId' in bot ? bot.deviceName : undefined,
        sessionId: 'deviceId' in bot ? bot.sessionId : canonicalBotSessionId(bot) ?? null,
        avatar: bot.avatar,
        avatarColor: bot.avatarColor,
      };
      const cindyDirect = local ? botOpenRoute(local) : { to: currentCindy.route };
      return (
        <div key="cindy-devices" className="min-w-0">
          <CindyDeviceRow compact={compact} current={currentCindy} options={cindyOptions} pinned={pinnedRanks.has(organizationKey(entry))}
            status={cindyRowStatus}
            catState={cindyCatState}
            selected={cindyRowActive} typing={Boolean(activity || remoteRunning || otherRunning)} subtitle={subtitleText}
            timestamp={renderNestedWorkingBadge('cindy-devices', cindyTimestampNode)}
            trailingAction={renderNestedToggle('cindy-devices')}
            onIntent={() => {
              if (local) preloadLocalBotIntent(local, selected);
              else preloadRemoteBotIntent(selected);
            }}
            onPointerDown={(event) => {
              if (local) prefetchLocalBotOnPointerDown(event, local, selected);
              else if ('deviceId' in bot) prefetchRemoteBotOnPointerDown(event, bot, selected);
            }}
            onOpen={(event) => {
              if (event && isSidebarNewWindowActivation(event)) {
                openPartnerInNewWindow(currentCindy.route, bot, 'cindy-devices');
                return;
              }
              if (local) {
                openLocalBot(local);
              } else {
                resetPartnerGlanceToOverview(cindyIdentity.sessionId);
                navigate(acknowledgedPartnerRoute(currentCindy.route, bot, 'cindy-devices'));
              }
            }}
            onSelect={(option) => {
              if ('deviceId' in option.bot) {
                resetPartnerGlanceToOverview(option.bot.sessionId ?? null);
                navigate(acknowledgedPartnerRoute(option.route, option.bot, 'cindy-devices'));
              } else {
                openLocalBot(option.bot);
              }
            }}
            onContextMenu={local ? event => {
              event.preventDefault(); event.stopPropagation();
              openContextMenu('bot', local.id, event.currentTarget, event.clientX, event.clientY);
            } : 'deviceId' in bot ? remoteBotMenuProps(bot).onContextMenu : undefined}
            onKeyDown={local ? event => {
              if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
              event.preventDefault();
              const rect = event.currentTarget.getBoundingClientRect();
              openContextMenu('bot', local.id, event.currentTarget, rect.left + 10, rect.bottom);
            } : 'deviceId' in bot ? remoteBotMenuProps(bot).onKeyDown : undefined}
          />
          {renderNestedTasks(
            'cindy-devices',
            cindyIdentity,
            cindyDirect.to,
            selected,
            'state' in cindyDirect ? cindyDirect.state : undefined,
          )}
        </div>
      );
    }
    const bot = entry.bot;
    const taskStatusOptions = { taskDoneAck: taskDoneAckForBot(bot) };
    if ('deviceId' in bot) {
      const selected = bot.id === botId && bot.deviceId === deviceId;
      const deviceName = botDeviceLabel({ deviceId: bot.deviceId, name: bot.deviceName }, rosterDevices);
      const { unread: remoteUnread, count: remoteUnreadCount } = remoteBotUnread(bot);
      const remoteLatest = withLatestRemoteTopic(bot);
      const status = statusForBot(bot);
      const showRunning = status !== 'awaiting' && bot.online
        && Boolean(bot.generation || bot.teammateActivity?.phase === 'running');
      const remoteKey = remoteBotKey(bot);
      const remoteNestedSummary = nestedTasksByPartner.get(remoteKey);
      const remoteRowStatus = mergeTeammateTaskStatus(status, remoteNestedSummary, 'bot', taskStatusOptions);
      const remoteRowActive = selected && !hasActiveNestedTask(remoteKey, selected);
      const remoteMutedClass = remoteRowActive ? 'opacity-70' : 'text-[var(--sidebar-list-muted)]';
      const remoteTimestampNode = <BotRelativeTimestamp timestampAt={remoteLatest.activityAt} />;
      const remoteSubtitleText = status === 'awaiting'
        ? t('bots.avatarStatus.awaiting')
        : showRunning
          ? <TeammateRunningPreview><BotGenerationLabel sessionId={bot.sessionId ?? undefined} {...(bot.generation ?? { phase: 'processing', startedAt: null })} remote={{ deviceId: bot.deviceId, botId: bot.id }} /></TeammateRunningPreview>
          : botListSubtitleText(remoteLatest, t('bots.list.startChat'));
      const remoteIdentity = {
        id: bot.id,
        name: bot.name,
        templateId: bot.templateId,
        deviceId: bot.deviceId,
        deviceName: bot.deviceName,
        sessionId: bot.sessionId ?? null,
        avatar: bot.avatar,
        avatarColor: bot.avatarColor,
      };
      const remoteHasNested = Boolean(remoteNestedSummary && remoteNestedSummary.sidebarTasks.length > 0);
      return (
        <div key={remoteKey} className="min-w-0">
          <div className={cn('group relative flex w-full min-w-0 items-center rounded-lg transition-colors', remoteRowActive ? SIDEBAR_LIST_ROW_ACTIVE_CLASS : 'text-[var(--sidebar-nav-text)] hover:bg-sidebar-item-hover')}>
            <button type="button" aria-current={remoteRowActive ? 'page' : undefined}
              {...companionDragProps(chatRoute(entry), bot.name)}
              {...remoteBotMenuProps(bot)}
              onMouseEnter={() => preloadRemoteBotIntent(selected)}
              onFocus={() => preloadRemoteBotIntent(selected)}
              onPointerDown={(event) => prefetchRemoteBotOnPointerDown(event, bot, selected)}
              onMouseDown={preventMiddleClickAutoscroll}
              onClick={(event) => {
                const route = chatRoute(entry);
                if (!route) return;
                if (isSidebarNewWindowActivation(event)) {
                  event.preventDefault();
                  openPartnerInNewWindow(route, bot, remoteKey);
                  return;
                }
                resetPartnerGlanceToOverview(remoteIdentity.sessionId);
                navigate(acknowledgedPartnerRoute(route, bot, remoteKey));
              }}
              onAuxClick={(event) => {
                if (event.button !== 1) return;
                event.preventDefault();
                event.stopPropagation();
                const route = chatRoute(entry);
                if (route) openPartnerInNewWindow(route, bot, remoteKey);
              }}
              className={cn(
                'flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                compact ? COMPACT_TEAMMATE_ROW_CLASS : SIDEBAR_LIST_ROW_HEIGHT_CLASS,
              )}>
              <span className="relative flex shrink-0">
                <TeammateAvatar
                  {...avatarPropsForBot(bot, {
                    livePriority: selected ? 'high' : 'normal',
                    sidebarPresenceKey: companionPresenceKey(bot.id, bot.deviceId),
                    liveState: resolveCompanionCatState({
                      status: companionCatTaskStatus(status, remoteNestedSummary, taskStatusOptions),
                      hasPendingChoice: bot.hasPendingChoice,
                      activity: bot.teammateActivity,
                      workingPhase: bot.generation?.phase,
                      online: bot.online,
                      voiceActive: isCompanionVoiceActive(voiceActiveIds, bot.sessionId, bot.id),
                      typingActive: isCompanionTypingActive(typingActiveIds, bot.sessionId),
                    }),
                    interactive: true,
                  })}
                  size={compact ? 'strip' : 'row'}
                />
              </span>
              <span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5">
                <span className="flex min-w-0 items-baseline gap-2">
                  {pinnedRanks.has(organizationKey(entry)) && <Pin size={11} aria-label={t('bots.list.pinned')} className="shrink-0 text-[var(--sidebar-list-muted)]" />}
                  <span className={cn('min-w-0 truncate text-14 leading-5', remoteUnread && 'font-medium')} title={bot.name}>{bot.name}</span>
                  <BotConnectionStatus inline online={bot.online} connectionKnown={bot.connectionKnown} deviceName={deviceName} quiet={isCloudCompanionRemote(cloud, bot)} className={cn('max-w-[45%] shrink-0', remoteMutedClass)} />
                </span>
                <span data-teammate-timestamp className={cn('min-h-4 justify-self-end whitespace-nowrap text-right text-11 tabular-nums', remoteMutedClass)}>{renderNestedWorkingBadge(remoteKey, remoteTimestampNode)}</span>
                <span
                  className={cn('min-w-0 truncate text-12 leading-4', !showRunning && remoteMutedClass)}
                  title={typeof remoteSubtitleText === 'string' ? remoteSubtitleText : undefined}
                >
                  {remoteSubtitleText}
                </span>
                <span className={cn('flex min-h-4 items-center justify-end gap-1', remoteHasNested && 'pr-5')}>
                  <TeammateRowStatus status={remoteRowStatus} unreadCount={remoteUnreadCount} inline />
                </span>
              </span>
            </button>
            {remoteHasNested ? (
              <span className={cn('absolute right-2 z-10 flex items-center', compact ? 'bottom-1' : 'bottom-2')}>{renderNestedToggle(remoteKey)}</span>
            ) : null}
          </div>
          {renderNestedTasks(
            remoteKey,
            remoteIdentity,
            chatRoute(entry),
            selected,
          )}
        </div>
      );
    }
    const selected = !deviceId && bot.id === botId;
    const unread = unreadByBotId[bot.id] ?? 0;
    const latestChat = withLatestTopicMessage(bot);
    const activity = botRunningActivity(bot);
    const typing = Boolean(activity);
    const status = statusForBot(bot);
    const showRunning = typing && status !== 'awaiting';
    const localRowKey = `local:${bot.id}`;
    const localNestedSummary = nestedTasksByPartner.get(localRowKey);
    const localRowStatus = mergeTeammateTaskStatus(status, localNestedSummary, 'bot', taskStatusOptions);
    const localRowActive = selected && !hasActiveNestedTask(localRowKey, selected);
    const subtitleText = status === 'awaiting' ? t('bots.avatarStatus.awaiting') : typing
      ? <BotGenerationLabel sessionId={activity?.sessionId} phase={activity?.workingPhase} startedAt={activity?.startedAtMs} />
      : botListSubtitleText(latestChat, t('bots.list.startChat'));
    const timestamp = (
      <BotRelativeTimestamp timestampAt={latestChat.lastMessageAt} working={typing} />
    );
    const mutedClass = localRowActive ? 'opacity-70' : 'text-[var(--sidebar-list-muted)]';
    const localName = botRosterLabel(bot, bots);
    const localIdentity = {
      id: bot.id,
      name: localName,
      templateId: bot.templateId,
      sessionId: canonicalBotSessionId(bot) ?? null,
      avatar: bot.avatar,
      avatarColor: bot.avatarColor,
    };
    const localDirect = botOpenRoute(bot);
    const deviceLabel = visibleRemoteBots.some(remote => remote.name === bot.name)
      ? self?.name || t('bots.devicePicker.local') : undefined;
    const localHasNested = Boolean(localNestedSummary && localNestedSummary.sidebarTasks.length > 0);
    return (
      <div key={bot.id} className="min-w-0">
      <div
        className={cn(
          'group relative flex w-full min-w-0 items-center rounded-lg transition-colors',
          localRowActive
            ? SIDEBAR_LIST_ROW_ACTIVE_CLASS
            : 'text-[var(--sidebar-nav-text)] hover:bg-sidebar-item-hover',
        )}
      >
        <button
          type="button"
          {...companionDragProps(`/bots/${encodeURIComponent(bot.id)}`, bot.name)}
          onMouseEnter={() => preloadLocalBotIntent(bot, selected)}
          onFocus={() => preloadLocalBotIntent(bot, selected)}
          onPointerDown={(event) => prefetchLocalBotOnPointerDown(event, bot, selected)}
          onMouseDown={preventMiddleClickAutoscroll}
          onClick={(event) => {
            if (isSidebarNewWindowActivation(event)) {
              event.preventDefault();
              openPartnerInNewWindow(`/bots/${encodeURIComponent(bot.id)}`, bot);
              return;
            }
            openLocalBot(bot);
          }}
          onAuxClick={(event) => {
            if (event.button !== 1) return;
            event.preventDefault();
            event.stopPropagation();
            openPartnerInNewWindow(`/bots/${encodeURIComponent(bot.id)}`, bot);
          }}
          aria-current={localRowActive ? 'page' : undefined}
          {...botMenuProps(bot.id)}
          className={cn('flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring', compact ? COMPACT_TEAMMATE_ROW_CLASS : SIDEBAR_LIST_ROW_HEIGHT_CLASS)}
        >
          <span className="relative flex shrink-0">
            <TeammateAvatar
              {...avatarPropsForBot(bot, {
                livePriority: selected ? 'high' : 'normal',
                sidebarPresenceKey: companionPresenceKey(bot.id),
                liveState: resolveCompanionCatState({
                  status: companionCatTaskStatus(status, localNestedSummary, taskStatusOptions),
                  hasPendingChoice: bot.hasPendingChoice,
                  activity,
                  voiceActive: isCompanionVoiceActive(voiceActiveIds, canonicalBotSessionId(bot), bot.id),
                  typingActive: isCompanionTypingActive(typingActiveIds, canonicalBotSessionId(bot)),
                }),
                interactive: true,
              })}
              size={compact ? 'strip' : 'row'}
            />
          </span>
          <span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5">
            <span className="flex min-w-0 items-baseline gap-2">
             {pinnedRanks.has(organizationKey(entry)) ? (
               <Pin
                 size={11}
                 aria-label={t('bots.list.pinned')}
                 className="shrink-0 text-[var(--sidebar-list-muted)]"
               />
             ) : null}
             <span
               className={cn(
                 'min-w-0 flex-1 truncate text-14 leading-5',
                 deviceLabel && 'flex-initial',
                 unread > 0 ? 'font-medium' : 'font-normal',
               )}
               title={localName}
             >
               {localName}
             </span>
             {deviceLabel && <BotConnectionStatus inline deviceName={deviceLabel} className={cn('max-w-[45%] shrink-0', mutedClass)} />}
             {!deviceLabel && !typing && <BotConnectionStatus inline className={mutedClass} />}
            </span>
            <span data-teammate-timestamp className={cn('min-h-4 justify-self-end whitespace-nowrap text-right text-11 tabular-nums', mutedClass)}>{renderNestedWorkingBadge(localRowKey, timestamp)}</span>
            <span
              className={cn(
                'min-w-0 truncate text-12 leading-4',
                !showRunning && mutedClass,
              )}
              title={typeof subtitleText === 'string' ? subtitleText : undefined}
            >
              {showRunning ? <TeammateRunningPreview>{subtitleText}</TeammateRunningPreview> : subtitleText}
            </span>
            <span className={cn('flex min-h-4 items-center justify-end gap-1', localHasNested && 'pr-5')}>
              {duplicatingBotId === bot.id ? (
                <Spinner size={12} role="status" aria-label={t('bots.list.duplicating')} className={mutedClass} />
              ) : null}
              <TeammateRowStatus status={localRowStatus} unreadCount={unread} inline />
            </span>
          </span>
        </button>
        {localHasNested ? (
          <span className={cn('absolute right-2 z-10 flex items-center', compact ? 'bottom-1' : 'bottom-2')}>{renderNestedToggle(localRowKey)}</span>
        ) : null}
      </div>
      {renderNestedTasks(
        localRowKey,
        localIdentity,
        localDirect.to,
        selected,
        localDirect.state,
      )}
    </div>
    );
  };

  return (
    <div ref={sidebarRef} className="flex w-full flex-col gap-0.5" data-sidebar-section="teammates">
      <SidebarScrollAnchorProbe tracker={scrollAnchor} />
      {folderDialog && resolvedFolderRequest && isDataOwnerGenerationCurrent(folderDialog.owner) && (
        <TeammateFolderDialog request={resolvedFolderRequest} organization={organization}
          close={() => setFolderDialog(null)}
          submit={action => {
            if (action.type === 'move-buddy' && action.mergedCindyMembers?.some(key => !observedLegacyCindyKeys.includes(key))) return false;
            return updateOrganization(action, folderDialog.owner, observedLegacyCindyKeys);
          }}
          restoreFocus={move => {
            if (!isDataOwnerGenerationCurrent(folderDialog.owner)) return;
            if (folderDialog.origin?.isConnected && !folderDialog.origin.closest(HIDDEN_ORGANIZATION_TARGET)) {
              folderDialog.origin.focus();
            } else if (move?.type === 'move-buddy') {
              focusOrganization(move.mergedCindyMembers ? LEGACY_CINDY_ORGANIZATION_KEY : resolveBuddyKey(move.key), move.folderId ?? undefined);
            } else if (move?.type === 'move-folder') {
              focusOrganization(undefined, move.parentId ?? undefined, move.id);
            } else {
              focusOrganization(resolvedFolderRequest.kind === 'move-buddy' ? resolvedFolderRequest.key : undefined);
            }
          }} />
      )}
      {menuLocalBot && renderBotContextMenu(menuLocalBot, !deviceId && menuLocalBot.id === botId)}
      {renderContextMenu('remote', menuRemoteBot ? remoteBotKey(menuRemoteBot) : '', menuRemoteBot && (() => {
        const route = `/bots/remote/${encodeURIComponent(menuRemoteBot.deviceId)}/${encodeURIComponent(menuRemoteBot.id)}`;
        const selected = menuRemoteBot.id === botId && menuRemoteBot.deviceId === deviceId;
        const canCloudDelete = isCloudCompanionRemote(cloud, menuRemoteBot)
          && typeof companionCloudApi()?.deleteCompanion === 'function';
        const cloudSyncedRemote = isCloudCompanionRemote(cloud, menuRemoteBot);
        const canSyncRemoteConfig = menuRemoteBot.templateId !== 'cindy'
          && menuRemoteBot.id !== 'cindy-default'
          && (menuRemoteBot.online || cloudSyncedRemote);
        return (
          <>
            {organizationMenuItems(rowOrganizationKey(menuRemoteBot), menuRemoteBot.name)}
            <DropdownMenuItem onSelect={() => openPartnerInNewWindow(route, menuRemoteBot)}>
              <AppWindow size={14} className="mr-2" />
              {t('ccAgent.sidebar.sessionMenu.openInNewWindow')}
              <DropdownMenuShortcut aria-hidden>{newWindowShortcut}</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setRemoteBotHidden(menuRemoteBot, true, selected)}>
              <EyeOff size={14} className="mr-2" />
              {t('bots.list.hide')}
            </DropdownMenuItem>
            {canSyncRemoteConfig ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onSelect={() => setConfigSyncSource({
                    kind: 'remote',
                    bot: menuRemoteBot,
                    cloudSynced: cloudSyncedRemote,
                  })}
                >
                  <Copy size={14} className="mr-2" />
                  {t('bots.configSync.copyToThisComputer')}
                </DropdownMenuItem>
              </>
            ) : null}
            {canCloudDelete ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="danger" onSelect={() => setRemoteDeleteTarget(menuRemoteBot)}>
                  <Trash2 size={14} className="mr-2" />
                  {t('bots.lifecycle.delete')}
                </DropdownMenuItem>
              </>
            ) : null}
          </>
        );
      })())}
      {renderContextMenu('group', menuGroup?.id ?? '', menuGroup && <>
        {!menuGroup.archived && (
          <DropdownMenuItem onSelect={() => {
            const owner = menuOwnerRef.current;
            if (!owner || owner.dataOwnerId !== dataOwnerId || !isDataOwnerGenerationCurrent(owner)) return;
            if (setGroupPinned(menuGroup.id, !pinnedGroups[menuGroup.id])) {
              restoreOrganizationMenuFocus(groupOrganizationKey(menuGroup.id));
            }
          }}>
            <Pin size={14} className="mr-2" />
            {t(pinnedGroups[menuGroup.id] ? 'bots.list.unpin' : 'bots.list.pin')}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => {
          void window.electronAPI.maker.openSessionInNewWindow('/bots/groups/' + encodeURIComponent(menuGroup.id))
            .catch(() => toast.error(t('ccAgent.common.openFailed')));
        }}>
          <AppWindow size={14} className="mr-2" />
          {t('rightSidebar.tabs.contextMenu.openInWindow')}
          <DropdownMenuShortcut aria-hidden>{newWindowShortcut}</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => navigate('/bots/groups/' + encodeURIComponent(menuGroup.id) + '?' + BOT_GROUP_SETTINGS_PARAM + '=1')}>
          <Settings size={14} className="mr-2" />{t('bots.groupChat.settings.title')}
        </DropdownMenuItem>
        {menuGroup.serverBacked && !menuGroup.dissolvedAt && menuGroup.members.some(member => member.isOwned && (member.role === 'owner' || member.role === 'admin')) && <>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={archiveBusy} onSelect={() => void changeGroupArchive(menuGroup)}>
            {menuGroup.archived ? <ArchiveRestore size={14} className="mr-2" /> : <Archive size={14} className="mr-2" />}
            {t('bots.groupChat.server.settings.' + (menuGroup.archived ? 'unarchive' : 'archive'))}
          </DropdownMenuItem>
        </>}
        {menuGroup.serverBacked && menuGroup.supportsListRemoval === true && (
          <DropdownMenuItem disabled={archiveBusy} onSelect={() => void hideCloudGroup(menuGroup)}>
            <EyeOff size={14} className="mr-2" />
            {t('bots.groupChat.lifecycle.hide')}
          </DropdownMenuItem>
        )}
      </>)}
      <div className="group/sidebar-header flex h-6 items-center justify-between pr-3 pl-6">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-expanded={!collapsed}
            className="text-sm leading-5 font-medium text-[var(--sidebar-list-muted)] transition-colors hover:text-[var(--sidebar-nav-text)]"
          >
            {t('bots.title')}
          </button>
          {showIconStrip && ordinaryGroupUnreadTotal > 0 ? (
            <Tip text={ordinaryGroupUnreadLabel} side="bottom">
              <button
                type="button"
                data-teammate-header-unread
                onClick={() => openFullList('overflow')}
                aria-label={ordinaryGroupUnreadLabel}
                className="inline-flex shrink-0 items-center rounded-full outline-none transition-opacity hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
              >
                <CountBadge count={ordinaryGroupUnreadTotal} tone="neutral" />
              </button>
            </Tip>
          ) : null}
          <div className={HEADER_HOVER_ACTION_CLASS}>
            <Tip text={toggleLabel} side="bottom">
              <button type="button" onClick={toggleCollapsed} aria-label={toggleLabel} aria-expanded={!collapsed} className={HEADER_ICON_BUTTON_CLASS}>
                <ToggleIcon size={13} strokeWidth={2} />
              </button>
            </Tip>
          </div>
        </div>
        <div className={cn('flex items-center gap-0.5', HEADER_HOVER_ACTION_CLASS)}>
          {showHiddenSection && !collapsed ? (
            <span className="flex">
              <button
                type="button"
                onClick={() => setShowHidden((value) => !value)}
                className={HEADER_ICON_BUTTON_CLASS}
                aria-label={t(showHidden ? 'bots.list.hideHidden' : 'bots.list.showHidden')}
              >
                {showHidden ? <EyeOff size={13} strokeWidth={2} /> : <Eye size={13} strokeWidth={2} />}
              </button>
            </span>
          ) : null}
          <BotCreateMenu variant="header" onCreateFolder={dataOwnerId ? origin => {
            openFolderDialog({ kind: 'create', parentId: null }, origin);
          } : undefined} />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Tip text={t('ccAgent.sidebar.viewStyle')} side="bottom">
                <button ref={viewStyleRef} type="button" aria-label={t('ccAgent.sidebar.viewStyle')} className={HEADER_ICON_BUTTON_CLASS}>
                  <ViewIcon size={13} />
                </button>
              </Tip>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {TEAMMATE_VIEWS.map(({ mode, label, Icon }) => (
                <DropdownMenuItem key={mode} onSelect={() => changeViewMode(mode)}>
                  <Icon size={15} />
                  <span>{t(label)}</span>
                  {viewMode === mode && <Check size={15} className="ml-auto" />}
                </DropdownMenuItem>
              ))}
              {viewMode === 'icons' && hasFolders && !showTemporaryList ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => openFullList('folders')}>
                    <Folder size={15} />{t('bots.folders.show')}
                  </DropdownMenuItem>
                </>
              ) : null}
              {viewMode !== 'icons' ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuCheckboxItem checked={showCollapsedAvatars} onCheckedChange={changeCollapsedAvatars}>
                    {t('bots.list.showCollapsedTeammateAvatars')}
                  </DropdownMenuCheckboxItem>
                </>
              ) : null}
              {canRecoverGroups && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => setHiddenGroupsOwner(dataOwnerId ?? undefined)}>
                    <Eye size={15} />
                    {t('bots.groupChat.lifecycle.hiddenGroups')}
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          {canRecoverGroups && hiddenGroupsOwner === dataOwnerId && (
            <HiddenChatGroupsDialog key={dataOwnerId} onClose={() => setHiddenGroupsOwner(undefined)} />
          )}
        </div>
      </div>

      {showIconStrip && iconChats.length > 0 ? (
        <div ref={setAvatarRowElement} className={cn('flex items-center gap-1 py-1 pr-0 pl-[22px]', collapsed && !collapsedAvatars ? 'flex-wrap' : 'flex-nowrap overflow-hidden')}>
          {(() => {
            const hiddenMentioned = hidden.some(item => item.mentioned);
            const hiddenGroupUnreadTotal = hidden.reduce((sum, item) => sum + item.groupUnreadCount, 0);
            const hiddenDirectUnread = hidden.some(item => item.entry.kind !== 'group' && item.status === 'unread');
            const hiddenStatus = aggregateTeammateStatus(hidden.map(item => item.status));
            const hiddenGroupAttention = hiddenMentioned || (hiddenStatus === 'unread' && hiddenGroupUnreadTotal > 0 && !hiddenDirectUnread);
            const moreLabel = [
              t('bots.list.sectionExpand') + ' · +' + hidden.length,
              ...(hiddenGroupUnreadTotal > 0 ? [t('sidebar.teammateUnreadMessageCount', { count: hiddenGroupUnreadTotal })] : []),
              ...(hiddenMentioned ? [t('bots.groupChat.server.thread.hintMentioned')] : []),
            ].join(' · ');
            return (
              <>
                {shown.map(({ entry, key, selected, status, catStatus, mentioned, groupUnreadCount, mutedUnread, label }) => (
                  <Tip key={key} text={label} side="bottom">
                    <button
                      type="button"
                      data-teammate-organization-key={organizationKey(entry)}
                      {...companionDragProps(chatRoute(entry), label)}
                      {...(entry.kind === 'group'
                        ? groupMenuProps(entry.group.id)
                        : (() => {
                          const bot = entry.kind === 'cindy' ? currentCindy?.bot : entry.bot;
                          return bot ? ('deviceId' in bot ? remoteBotMenuProps(bot) : botMenuProps(bot.id)) : {};
                        })())}
                      data-bot-group-id={entry.kind === 'group' ? entry.group.id : undefined}
                      onMouseEnter={() => preloadEntryIntent(entry, selected)}
                      onFocus={() => preloadEntryIntent(entry, selected)}
                      onPointerDown={(event) => prefetchEntryOnPointerDown(event, entry, selected)}
                      onMouseDown={preventMiddleClickAutoscroll}
                      onClick={(event) => {
                        const route = chatRoute(entry);
                        if (!route) return;
                        if (isSidebarNewWindowActivation(event)) {
                          event.preventDefault();
                          openPartnerInNewWindow(route, entry.kind === 'group' ? undefined : entry.kind === 'cindy' ? currentCindy?.bot : entry.bot);
                          return;
                        }
                        if (entry.kind === 'cindy' && currentCindy && !('deviceId' in currentCindy.bot)) {
                          openLocalBot(currentCindy.bot);
                          return;
                        }
                        if (entry.kind === 'bot' && !('deviceId' in entry.bot)) {
                          openLocalBot(entry.bot);
                          return;
                        }
                        let target = route;
                        if (entry.kind !== 'group') {
                          const targetBot = entry.kind === 'cindy' ? currentCindy?.bot : entry.bot;
                          if (targetBot && 'deviceId' in targetBot) {
                            target = acknowledgedPartnerRoute(
                              route,
                              targetBot,
                              entry.kind === 'cindy' ? 'cindy-devices' : remoteBotKey(targetBot),
                            );
                            resetPartnerGlanceToOverview(targetBot.sessionId ?? null);
                          }
                        }
                        navigate(target);
                      }}
                      onAuxClick={(event) => {
                        if (event.button !== 1) return;
                        event.preventDefault();
                        event.stopPropagation();
                        const route = chatRoute(entry);
                        if (route) openPartnerInNewWindow(route, entry.kind === 'group' ? undefined : entry.kind === 'cindy' ? currentCindy?.bot : entry.bot);
                      }}
                      aria-label={label}
                      aria-current={selected ? 'page' : undefined}
                      className="relative isolate flex h-10 w-10 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span data-teammate-selected={selected || undefined} className={cn('relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full', selected && 'ring-1 ring-[var(--text-tertiary)] ring-offset-2 ring-offset-sidebar')}>
                        {entry.kind === 'group' ? (
                          <BotGroupSidebarAvatar members={entry.group.members} group={entry.group} compact />
                        ) : (() => {
                          const stripBot = entry.kind === 'cindy' ? currentCindy?.bot : entry.bot;
                          if (!stripBot) return null;
                          const stripActivity = !('deviceId' in stripBot) ? botRunningActivity(stripBot) : stripBot.teammateActivity;
                          const stripWorking = !('deviceId' in stripBot)
                            ? botRunningActivity(stripBot)?.workingPhase
                            : stripBot.generation?.phase;
                          const stripSessionId = !('deviceId' in stripBot) ? canonicalBotSessionId(stripBot) : stripBot.sessionId;
                          const stripOnline = 'deviceId' in stripBot ? stripBot.online : true;
                          return (
                            <TeammateAvatar
                              {...avatarPropsForBot(stripBot, {
                                livePriority: selected ? 'high' : 'normal',
                                sidebarPresenceKey: companionPresenceKey(stripBot.id, 'deviceId' in stripBot ? stripBot.deviceId : undefined),
                                liveState: resolveCompanionCatState({
                                  status: catStatus,
                                  hasPendingChoice: stripBot.hasPendingChoice,
                                  activity: stripActivity,
                                  workingPhase: stripWorking,
                                  online: stripOnline,
                                  voiceActive: isCompanionVoiceActive(voiceActiveIds, stripSessionId, stripBot.id),
                                  typingActive: isCompanionTypingActive(typingActiveIds, stripSessionId),
                                }),
                              })}
                              size="strip"
                            />
                          );
                        })()}
                        <TeammateStatusDot status={status} mentioned={mentioned} group={entry.kind === 'group'} unreadCount={groupUnreadCount || undefined} mutedUnread={mutedUnread} />
                      </span>
                    </button>
                  </Tip>
                ))}
                {hidden.length > 0 ? (
                  <Tip text={moreLabel} side="bottom">
                    <button
                      ref={avatarOverflowRef}
                      type="button"
                      onClick={() => {
                        openFullList('overflow');
                        requestAnimationFrame(() => {
                          if (viewMode === 'icons') returnToAvatarsRef.current?.focus({ preventScroll: true });
                          else focusOrganization();
                        });
                      }}
                      aria-label={moreLabel}
                      className="group/overflow flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-11 font-medium tabular-nums text-[var(--sidebar-nav-text)] outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className="relative flex h-9 w-9 items-center justify-center rounded-full bg-[var(--surface-chip)] px-1.5 group-hover/overflow:bg-sidebar-item-hover">
                        +{hidden.length}
                        <TeammateStatusDot status={hiddenStatus} mentioned={hiddenMentioned} group={hiddenGroupAttention} />
                      </span>
                    </button>
                  </Tip>
                ) : null}
              </>
            );
          })()}
        </div>
      ) : null}
      {showIconStrip && !collapsed ? (
        <BotIconStripActiveTasks
          onCompleteTask={onCompleteTask}
          entries={iconStripTaskEntries}
          expanded={iconTasksExpanded}
          activeTaskId={activeGlanceTaskId ?? activeMainTaskId}
          onTaskAction={onTaskAction}
          onToggleExpand={toggleIconTasksExpanded}
        />
      ) : null}

      {showIconStrip && !collapsed && showHiddenSection && (showHiddenRows || iconChats.length === 0) ? (
        <div className="pr-0 pl-3">{renderHiddenSection()}</div>
      ) : null}

      {!profilesLoaded && profileLoadState === 'pending' ? (
        <div role="status" className="flex items-center gap-2 px-3 py-3 text-12 text-[var(--text-secondary)]">
          <Spinner size={14} />
          {t('ccAgent.common.loading')}
        </div>
      ) : null}

      {profileLoadState === 'error' ? (
        <div className="pt-1 pr-0 pl-3"><BotRosterLoadError /></div>
      ) : null}

      {archiveError && <p role="alert" className="mb-2 pt-1 pr-2.5 pl-[22px] text-12 text-[var(--error-fg)]">{archiveError}</p>}

      <SectionCollapse collapsed={showIconStrip || (collapsed && displayedChats.length === 0)}>
      <div className="flex flex-col pt-1 pr-0 pl-3">
        {showTemporaryList ? (
          <button ref={returnToAvatarsRef} type="button"
            onClick={() => {
              setTemporaryListSource(null);
              requestAnimationFrame(() => {
                const overflow = temporaryListSource === 'overflow' ? avatarOverflowRef.current : null;
                (overflow ?? viewStyleRef.current)?.focus({ preventScroll: true });
              });
            }}
            className="flex h-6 items-center justify-center gap-1 rounded-full px-2 text-xs text-[var(--cmd-palette-item-meta)] hover:bg-sidebar-item-hover hover:text-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]">
            <CircleUserRound size={13} aria-hidden />
            {t('bots.list.viewIcons')}
          </button>
        ) : null}

      <div>
        {roster.visible.length === 0 && roster.hidden.length === 0 && archivedBots.length === 0 && remoteBots.length === 0 && visibleGroups.length === 0 && !hasFolders ? (
          profilesLoaded && profileLoadState === 'ready' ? (
            <div className="px-3 py-3">
              <BotCreateMenu label={t('bots.add')} />
            </div>
          ) : null
        ) : (
          <div className="flex flex-col gap-0.5">
            {(() => {
              const renderEntry = (entry: (typeof visibleChats)[number]) => (
                <div key={organizationKey(entry)} data-teammate-organization-key={organizationKey(entry)}>{renderChatRow(entry)}</div>
              );
              const entries = (collapsed ? [] : displayedChats).map(entry => {
                const key = organizationKey(entry);
                return { key, node: renderEntry(entry), folderId: organization.membership[key], pinned: pinnedRanks.has(key) };
              });
              return <>
                {pinnedChats.length > 0 && <section aria-label={t('bots.folders.pinned')} className="flex flex-col gap-0.5">
                  <h3 className="flex items-center gap-2 px-2.5 py-1 text-12 font-medium text-[var(--sidebar-list-muted)]">
                    <Pin size={13} aria-hidden />{t('bots.folders.pinned')}
                  </h3>
                  {pinnedChats.map(renderEntry)}
                </section>}
                {collapsed ? attentionChats.map(renderEntry) : <TeammateFolderList folders={organization.folders} entries={entries}
                  toggle={folder => applyOrganization({ type: 'toggle', id: folder.id })}
                  edit={openFolderDialog} />}
              </>;
            })()}
            {!collapsed && !showTemporaryList && !hasFolders && visibleChats.length > CHAT_PREVIEW_LIMIT && unpinnedChats.length > previewChats.length ? (
              <button
                type="button"
                aria-expanded={showAllChats}
                onClick={() => setShowAllChats(value => !value)}
                className={cn(
                  'flex h-6 w-full items-center justify-center rounded-full px-2 text-xs font-normal',
                  'text-[var(--cmd-palette-item-meta)] transition-colors hover:bg-sidebar-item-hover hover:text-foreground',
                  'focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]',
                )}
              >
                {showAllChats ? t('bots.list.showLess') : t('ccAgent.sidebar.showAllSessions', { count: visibleChats.length })}
              </button>
            ) : null}
            {!collapsed && !showIconStrip && showHiddenSection ? renderHiddenSection() : null}
            {!collapsed && archivedBots.length > 0 ? (
              <div className="mt-3 border-t border-[var(--border-default)] pt-3">
                <div className="mb-1 flex items-center gap-2 px-2.5 text-10 font-medium text-[var(--sidebar-list-muted)]">
                  <AlertTriangle size={12} />
                  <span>{t('bots.lifecycle.stoppedBots')}</span>
                </div>
                {archivedBots.map((bot) => {
                  const selected = bot.id === botId;
                  return (
                    <div
                      key={bot.id}
                      className={cn(
                        'group flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors',
                        selected
                          ? SIDEBAR_LIST_ROW_ACTIVE_CLASS
                          : 'text-[var(--sidebar-list-muted)] hover:bg-sidebar-item-hover',
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => navigate(`/bots/${bot.id}?settings=1`)}
                        className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                      >
                        <BotAvatar bot={bot} size="sm" className="opacity-70" />
                        <span
                          className="min-w-0 flex-1 truncate text-13 font-medium"
                          title={botRosterLabel(bot, bots)}
                        >
                          {botRosterLabel(bot, bots)}
                        </span>
                      </button>
                      <Tip text={t('bots.lifecycle.deleteTitle')}>
                        <Button
                          variant="secondary"
                          tone="danger"
                          size="sm"
                          onClick={() => setDeleteTarget(bot)}
                          className="w-7 px-0 opacity-0 group-hover:opacity-100 focus:opacity-100"
                          aria-label={t('bots.lifecycle.deleteTitle')}
                        >
                          <Trash2 size={14} aria-hidden />
                        </Button>
                      </Tip>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        )}

      </div>
      </div>
      </SectionCollapse>
      {railCollapsed && railAnchor ? (
        <RailPanelShell anchorRight={railAnchor.right} anchorTop={railAnchor.top} level={1}
          onEnter={() => railPanelStore.cancelClose()} onLeave={() => railPanelStore.scheduleClose()}>
          <RailPanelHead title={t('bots.title')} count={organizedChats.length} />
          <RailPanelBody>
            {rosterLoading}
            {profileLoadState === 'error' ? <BotRosterLoadError /> : null}
            {organizedChats.map(entry => (
              <div key={organizationKey(entry)} data-teammate-organization-key={organizationKey(entry)}>{renderChatRow(entry)}</div>
            ))}
            {organizedChats.length === 0 && profilesLoaded && profileLoadState === 'ready' ? (
              <div className="px-2.5 py-2"><BotCreateMenu label={t('bots.add')} /></div>
            ) : null}
          </RailPanelBody>
        </RailPanelShell>
      ) : null}
      <BotConfigSyncDialog
        source={configSyncSource}
        open={configSyncSource !== null}
        onOpenChange={(open) => {
          if (!open) setConfigSyncSource(null);
        }}
      />
      {deleteTarget ? (
        <BotDeleteDialog
          bot={deleteTarget}
          onOpenChange={(open) => {
            if (!open) setDeleteTarget(null);
          }}
          onDeleted={(deletedBotId) => {
            if (botId !== deletedBotId) return;
            const fallback = bots.find(
              (candidate) => candidate.id !== deletedBotId && candidate.status !== 'archived',
            );
            navigate(fallback ? `/bots/${fallback.id}` : '/bots', { replace: true });
          }}
        />
      ) : null}
      {remoteDeleteTarget ? (
        <BotDeleteDialog
          bot={{ id: remoteDeleteTarget.id, name: remoteDeleteTarget.name }}
          offline={!remoteDeleteTarget.online}
          deleteAction={async ({ keepLocalProject }) => {
            const api = companionCloudApi();
            if (!api || typeof api.deleteCompanion !== 'function') throw new Error('NOT_ENABLED');
            const cleanWallpaper = prepareRemoteCompanionWallpaperCleanup(remoteDeleteTarget.deviceId, remoteDeleteTarget.id);
            const result = await api.deleteCompanion(remoteDeleteTarget.id, { keepLocalProject });
            if (!result.ok) throw new Error(result.code);
            await cleanWallpaper();
            refreshCompanionCloud();
          }}
          onOpenChange={(open) => {
            if (!open) setRemoteDeleteTarget(null);
          }}
          onDeleted={(deletedBotId) => {
            const deletedDeviceId = remoteDeleteTarget.deviceId;
            setRemoteDeleteTarget(null);
            toast.success(t('bots.lifecycle.deleted'));
            if (botId !== deletedBotId || (deletedDeviceId && deviceId !== deletedDeviceId)) return;
            const fallback = bots.find(
              (candidate) => candidate.id !== deletedBotId && candidate.status !== 'archived',
            );
            navigate(fallback ? `/bots/${fallback.id}` : '/bots', { replace: true });
          }}
        />
      ) : null}
    </div>
  );
}
