import { companionDragProps } from './companionDragProps';
import { BotRosterLoadError } from './BotRosterLoadError';
import { TeammateStatusDot, TeammateRowStatus, TeammateRunningPreview } from './TeammateStatusDot';
import { aggregateTeammateStatus } from '@cindy/maker-shared/teammate-status';
import { localTeammateStatus, remoteTeammateStatus, groupTeammateStatus } from './teammateRosterStatus';
import { BotGenerationLabel } from './BotGenerationLabel';
import { botRosterLabel } from '../../../shared/botCreation';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  Folder,
  CircleUserRound,
  LayoutList,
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
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { SectionCollapse } from '@/features/cc-agent/sidebar/SectionCollapse';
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
} from '@/lib/sidebarNewWindowActivation';
import { useAgentIslandActivityMap } from '@/state/agentIslandActivity';
import { useRemoteBots } from './useRemoteBots';
import { useCompanionCloud } from './companionCloudStore';
import { cloudRemoteBots, isCloudCompanionRemote, withoutShadowedBots } from './companionCloudPresentation';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { makerChatStore } from '@/lib/makerChatStore';
import { remoteBotKey, isRemoteBotUnread, type RemoteBot } from './remoteBotRoster';
import { BotConnectionStatus } from './BotConnectionStatus';
import { CindyDeviceRow } from './CindyDeviceRow';
import { cindyDeviceKey, legacyCindyDeviceOptions } from './cindyDeviceRoster';
import { BotAvatar } from './BotAvatar';
import { BotCreateMenu } from './BotCreateMenu';
import { BotDeleteDialog } from './BotDeleteDialog';
import { BotGroupSidebarRow } from './BotGroupSidebarRow';
import { BotGroupSidebarAvatar } from './BotGroupAvatars';
import { refreshBotGroups, useBotGroupList } from './botGroupStore';
import { preloadBotGroupDetail } from './botGroupDetailCache';
import { BOT_GROUP_SETTINGS_PARAM, botGroupActivityAt } from './botGroupPresentation';
import { preloadBotChatRoute } from './botRoutePreload';
import { chatErrorKey } from './chatError';
import { subscribeBotReadState, getBotLastReadAtMap, isBotGroupUnread } from './botReadState';
import { withoutBotHiddenLanes } from './botGroupLane';
import {
  botListSubtitleText,
  botListTimestampAt,
  formatBotListTimestamp,
} from './botListDisplay';
import {
  botDeviceLabel,
  partitionBotRoster,
  partitionRemoteBotRoster,
  pruneHiddenRemoteBotKeys,
} from './botRosterDisplay';
import { botOpenRoute } from './botNavigation';
import {
  isHiddenRemoteBotsStorageEvent,
  isPinnedBotGroupsStorageEvent,
  readCollapsedTeammateAvatars,
  readHiddenRemoteBotKeys,
  readPinnedBotGroups,
  readTeammatesSectionCollapsed,
  readTeammatesViewMode,
  type TeammatesViewMode,
  unpinBotGroup,
  writeCollapsedTeammateAvatars,
  writeHiddenRemoteBotKeys,
  writePinnedBotGroups,
  writeTeammatesSectionCollapsed,
  writeTeammatesViewMode,
} from './teammatesSectionPrefs';
import { toast } from '@/lib/toast';
import { TeammateFolderDialog, TeammateFolderList, type TeammateFolderDialogRequest } from './TeammateFolders';
import { mergedCindyOrganizationKey, singletonCindyKey, teammateFolderPath, teammatePinnedKeys, type TeammateOrganizationAction } from './teammateOrganization';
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

const readRevision = () => JSON.stringify(getBotLastReadAtMap());

/** 段头悬停动作:与置顶 / 项目段头同款,鼠标离开后只保留键盘焦点或打开中的菜单。 */
const HEADER_HOVER_ACTION_CLASS = cn(
  'pointer-events-none opacity-0 transition-opacity duration-150',
  'group-hover/sidebar-header:pointer-events-auto group-hover/sidebar-header:opacity-100',
  'has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100',
  'has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100',
);
const HEADER_ICON_BUTTON_CLASS =
  'flex h-5 w-5 shrink-0 items-center justify-center rounded-lg text-[var(--sidebar-list-muted)] transition-colors hover:text-[var(--sidebar-nav-text)]';

/** Icon mode is compact: unchanged 36px portrait, 40px target, 4px gap. */
const AVATAR_SLOT_PX = 44;
const CHAT_PREVIEW_LIMIT = 5;
const groupOrganizationKey = (id: string) => JSON.stringify(['chat-group', id]);
const HIDDEN_ORGANIZATION_TARGET = '[hidden], [inert], [data-sidebar-section-collapsed]';

/**
 * 展开时的图标模式只占一行:按宽度计算头像容量(含末尾「+N」)。
 * 尚未测量(宽度 0,如首帧或测试环境)时不截断。
 */
function useAvatarRowCapacity(element: HTMLDivElement | null): number {
  const [width, setWidth] = useState(0);
  // 跟随实际 DOM 挂载；空提醒、列表模式或空 roster 都会卸载头像行。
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

/**
 * 侧栏第一层的「伙伴」段(2026-10-13 定稿):固定在置顶段上方,与置顶、全部任务并存。
 * 点伙伴只切换主区域,左栏不再整栏切换。显示方式与收起状态独立，按账号记住。
 * 收起默认仅保留未读或等待处理的聊天，列表模式下可选择收起时显示所有头像。通知由任务侧栏负责。
 */
export function TeammatesSection() {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { dataOwnerId } = useAuth();
  const [folderDialog, setFolderDialog] = useState<{
    request: TeammateFolderDialogRequest;
    owner: ReturnType<typeof getDataOwnerGeneration>;
    origin: HTMLElement | null;
  } | null>(null);
  // The sidebar lives in the shell, outside the child route's params context.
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
  const [hiddenRemoteState, setHiddenRemoteState] = useState<{ ownerId: string | null; keys: string[] }>(() => ({
    ownerId: dataOwnerId,
    keys: readHiddenRemoteBotKeys(dataOwnerId),
  }));
  const hiddenRemoteKeys = hiddenRemoteState.ownerId === dataOwnerId
    ? hiddenRemoteState.keys
    : readHiddenRemoteBotKeys(dataOwnerId);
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
    setCollapsed(readTeammatesSectionCollapsed(dataOwnerId));
    setViewMode(readTeammatesViewMode(dataOwnerId));
    setTemporaryListSource(null);
    setShowCollapsedAvatars(readCollapsedTeammateAvatars(dataOwnerId));
    setHiddenRemoteState({ ownerId: dataOwnerId, keys: readHiddenRemoteBotKeys(dataOwnerId) });
    setPinnedGroupsState({ ownerId: dataOwnerId, map: readPinnedBotGroups(dataOwnerId) });
    setShowHidden(false);
    setShowAllChats(false);
  }, [dataOwnerId, setShowAllChats]);
  useEffect(() => {
    if (!dataOwnerId || typeof window === 'undefined') return undefined;
    const onStorage = (event: StorageEvent) => {
      if (isHiddenRemoteBotsStorageEvent(event, dataOwnerId)) {
        setHiddenRemoteState({ ownerId: dataOwnerId, keys: readHiddenRemoteBotKeys(dataOwnerId) });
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
      // An explicit collapse overrides the temporary protection of a read chat.
      setKeepSelectedChat(Boolean(selectedChat && needsAttention(selectedChat)));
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
  // One row per companion, on its main computer (offline rows for computers never listed here).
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
  const { organization, update: updateOrganization, buddyOrganizationKey, resolveBuddyKey } = useTeammateOrganization(
    dataOwnerId, profilesLoaded ? singletonCindyKey(allBots, [...rosterRemoteBots, ...remoteBots]) : undefined,
  );
  // A demoted local copy runs on its main computer now; it is listed there, not here.
  const bots = useMemo(() => withoutShadowedBots(allBots, cloud), [allBots, cloud]);
  const { groups } = useBotGroupList();
  useSyncExternalStore(subscribeBotReadState, readRevision, readRevision);
  const unreadByBotId = useBotUnreadCounts();
  const rosterBots = bots.filter((bot) => bot.status !== 'archived');
  const archivedBots = bots.filter((bot) => bot.status === 'archived');
  const [showHidden, setShowHidden] = useState(false);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const archiveBusyRef = useRef(false);
  const [archiveError, setArchiveError] = useState('');
  const [duplicatingBotId, setDuplicatingBotId] = useState<string | null>(null);
  const duplicatingRef = useRef(false);
  const [now, setNow] = useState(() => Date.now());
  const [contextMenu, setContextMenu] = useState<{
    kind: 'bot' | 'remote' | 'group';
    id: string;
    x: number;
    y: number;
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<BotProfile | null>(null);
  const menuOriginRef = useRef<HTMLButtonElement | null>(null);
  const menuOriginKeyRef = useRef<string | undefined>(undefined);
  const menuOwnerRef = useRef<ReturnType<typeof getDataOwnerGeneration> | null>(null);
  const menuPointerDownRef = useRef(false);
  const menuRestoreFocusRef = useRef(true);
  const sidebarRef = useRef<HTMLDivElement | null>(null);
  const avatarOverflowRef = useRef<HTMLButtonElement>(null);
  const previousSelectedGroupRef = useRef(groups.find(group => group.id === selectedGroupId));
  const pendingArchiveFocusRef = useRef<{ groupId: string; archived: boolean; origin: HTMLElement | null } | null>(null);

  const openContextMenu = (kind: 'bot' | 'remote' | 'group', id: string, origin: HTMLButtonElement, x: number, y: number) => {
    menuOriginRef.current = origin;
    menuOriginKeyRef.current = origin.closest<HTMLElement>('[data-teammate-organization-key]')?.dataset.teammateOrganizationKey;
    menuOwnerRef.current = getDataOwnerGeneration();
    menuPointerDownRef.current = false;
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
    try {
      const accepted = await confirm({ title: t(actionKey),
        description: t(actionKey + 'Hint'), confirmText: t(actionKey),
        cancelText: t('bots.cancel'), confirmVariant: 'destructive' });
      if (!accepted || !isDataOwnerGenerationCurrent(owner)) return;
      const result = await window.electronAPI.maker.chatServer.manage({ groupId: group.id,
        action: { type: 'archive', archived: !group.archived, expectedRevision: group.revision! } });
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (!result.ok) setArchiveError(t(chatErrorKey(result.errorCode)));
      else {
        focusArchived = !group.archived;
        if (!group.archived) setGroupPinned(group.id, false);
        refreshBotGroups();
      }
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) setArchiveError(t(chatErrorKey('REQUEST_FAILED')));
    } finally {
      // Cancelled and failed confirmations also lose their menu-item opener.
      // Recover to the unchanged row after the dialog releases focus.
      if (isDataOwnerGenerationCurrent(owner)) {
        pendingArchiveFocusRef.current = { groupId: group.id, archived: focusArchived, origin };
      }
      archiveBusyRef.current = false;
      setArchiveBusy(false);
    }
  };

  // Roster writes are not optimistic: a failure leaves the row unchanged, so say so.
  // The cause is unknown here, so the message names the action without advising a retry.
  const rosterAction = (action: Promise<unknown>, failedKey: 'bots.list.hideFailed') => {
    const owner = getDataOwnerGeneration();
    action.catch(() => {
      if (isDataOwnerGenerationCurrent(owner)) toast.error(t(failedKey));
    });
  };

  // Duplicating reads the avatar and waits for the new profile; one at a time keeps names unique.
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

  // 「正在输入…」读灵动岛活动镜像(全量推送,与任务列表同源),不新增 IPC。
  const islandActivity = useAgentIslandActivityMap();
  const botRunningActivity = (bot: BotProfile) => {
    // 委派干活发生在子任务,不在主任务。只看 canonical 的话,目标伙伴侧栏会一直是
    // 静默的,发起方却在等 —— 这正是「目标侧执行过程黑洞」在列表上的样子。
    const canonicalSessionId = canonicalBotSessionId(bot);
    const canonicalActivity = canonicalSessionId ? islandActivity.get(canonicalSessionId) : undefined;
    if (canonicalActivity?.phase === 'running') return canonicalActivity;
    // 群专线在群聊行上显示运行中,不让这位伙伴自己的行也跟着「正在输入…」;
    // IM 专线在 IM 里回复,同样不点亮这一行。
    return withoutBotHiddenLanes(bot.sessions).map((session) => islandActivity.get(session.id))
      .find((activity) => activity?.phase === 'running');
  };
  // 伙伴搜索并入侧栏总搜索(TeammateSearchResults),段内不再单独筛选。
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
    if (hiddenRemoteState.ownerId !== dataOwnerId || hiddenRemoteState.keys.length === 0) return;
    const pruned = pruneHiddenRemoteBotKeys(hiddenRemoteState.keys, {
      remoteBots,
      localBots: bots,
      cloud,
    });
    if (pruned.length === hiddenRemoteState.keys.length) return;
    setHiddenRemoteState({ ownerId: dataOwnerId, keys: pruned });
    writeHiddenRemoteBotKeys(dataOwnerId, pruned);
  }, [hiddenRemoteState, remoteBots, bots, cloud, dataOwnerId]);
  // A cloud companion is one row wherever it runs; only per-computer Cindys still merge into one entry.
  const cindyOptions = legacyCindyDeviceOptions(cloud, bots, visibleRemoteBots,
    devices ?? [], unreadByBotId, t('bots.devicePicker.local'));
  const statusForBot = (bot: BotProfile | (typeof remoteBots)[number]) => 'deviceId' in bot
    ? remoteTeammateStatus(bot, isRemoteBotUnread(bot), isCloudCompanionRemote(cloud, bot))
    : localTeammateStatus(bot, islandActivity, (unreadByBotId[bot.id] ?? 0) > 0);
  const cindyStatus = aggregateTeammateStatus(cindyOptions.map(option => statusForBot(option.bot)));
  const hasMultipleCindys = cindyOptions.length > 1;
  const routeCindy = cindyOptions.find(option => option.key === cindyDeviceKey({ id: botId ?? '', deviceId }));
  // Follow the open Cindy chat; otherwise the local-first roster is the default.
  const currentCindy = routeCindy ?? cindyOptions[0];
  const showCindy = hasMultipleCindys && Boolean(currentCindy);
  const mergedCindyKey = mergedCindyOrganizationKey(organization, cindyOptions.map(option => buddyOrganizationKey(option.bot)));
  const rowOrganizationKey = (bot: (typeof bots)[number] | (typeof remoteBots)[number]) =>
    showCindy && cindyOptions.some(option => option.bot === bot) ? mergedCindyKey : buddyOrganizationKey(bot);
  const visibleBots = [
    ...roster.visible.filter(bot => !hasMultipleCindys || !cindyOptions.some(option => option.bot === bot)),
    ...visibleRemoteBots.filter(bot => !hasMultipleCindys || !cindyOptions.some(option => option.bot === bot)),
  ];
  // 已归档的群不在段内列出,经侧栏总搜索找回(TeammateSearchResults)。
  const visibleGroups = groups.filter(group => !group.archived);

  useEffect(() => {
    const previous = previousSelectedGroupRef.current;
    previousSelectedGroupRef.current = groups.find(group => group.id === selectedGroupId);
    // Settings can archive the selected group without going through the row
    // menu. Reuse its recovery after the drawer and confirmation release focus.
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
      // The confirmation dialog keeps its AlertDialog mounted for its closing
      // animation. Wait until Radix has released focus before moving it to the
      // row that replaced the original trigger.
      if (document.querySelector('[role="alertdialog"]')) {
        timer = window.setTimeout(restoreFocus, 50);
        return;
      }

      // Focus recovery is only for the original keyboard path. If the user
      // has already moved focus to another row, the search field, or any
      // other control while the refresh was in flight, leave that choice
      // untouched. A body focus means the original row was unmounted.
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

      // Archived groups disappear from the section and stay findable through the
      // sidebar search. Keep focus inside the section when the row is removed.
      if (pending.archived) {
        pendingArchiveFocusRef.current = null;
        const target = sidebarRef.current?.querySelector<HTMLButtonElement>('button');
        target?.focus();
        return;
      }

      // The user may have changed the search while the request was in flight.
      // Do not keep a stale request that could steal focus later when the filter
      // is cleared.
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
      legacyPinnedAt: 'deviceId' in bot ? 0 : bot.pinnedAt ?? 0,
      activityAt: 'activityAt' in bot ? bot.activityAt : bot.lastMessageAt ?? bot.createdAt })),
    ...visibleGroups.map(group => ({ kind: 'group' as const, group,
      legacyPinnedAt: pinnedGroups[group.id] ?? 0, activityAt: botGroupActivityAt(group) })),
    ...(showCindy && currentCindy ? [{ kind: 'cindy' as const, legacyPinnedAt: cindyPinnedAt,
      activityAt: Math.max(...cindyOptions.map(option => 'activityAt' in option.bot ? option.bot.activityAt : option.bot.lastMessageAt ?? option.bot.createdAt)) }] : []),
  ];

  const organizationKeys = new Map(visibleChats.map(entry => [entry, entry.kind === 'group'
    ? groupOrganizationKey(entry.group.id)
    : entry.kind === 'cindy' ? mergedCindyKey : buddyOrganizationKey(entry.bot)]));
  const organizationKey = (entry: (typeof visibleChats)[number]) => organizationKeys.get(entry)!;
  const legacyPinnedChats = visibleChats.filter(entry => entry.legacyPinnedAt > 0)
    .sort((a, b) => b.legacyPinnedAt - a.legacyPinnedAt || organizationKey(a).localeCompare(organizationKey(b)));
  const legacyPins = legacyPinnedChats.filter(entry => entry.kind !== 'group').map(organizationKey);
  const buddyPinOrder = teammatePinnedKeys(organization, legacyPins);
  const pinnedAtByKey = new Map(legacyPinnedChats.map(entry => [organizationKey(entry), entry.legacyPinnedAt]));
  const pinnedOrder = [...buddyPinOrder];
  // Insert timestamp-ordered group pins without reordering the user's buddy pins.
  // Earlier versions may have saved group keys in the buddy order. The group store owns those pins.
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
  const previewChats = unpinnedChats.slice(0, Math.max(0, CHAT_PREVIEW_LIMIT - pinnedChats.length));
  if (selectedChat && unpinnedChats.includes(selectedChat) && !previewChats.includes(selectedChat)) {
    previewChats[Math.max(0, previewChats.length - 1)] = selectedChat;
  }
  const needsAttention = (entry: (typeof visibleChats)[number]) => {
    const unread = entry.kind === 'group' ? isBotGroupUnread(entry.group)
      : entry.kind === 'cindy' ? cindyOptions.some(option => option.unread)
        : 'deviceId' in entry.bot ? isRemoteBotUnread(entry.bot) : (unreadByBotId[entry.bot.id] ?? 0) > 0;
    const status = entry.kind === 'group' ? groupTeammateStatus(entry.group, bots, islandActivity, unread)
      : entry.kind === 'cindy' ? cindyStatus : statusForBot(entry.bot);
    return unread || status === 'awaiting' || status === 'error';
  };
  const selectedChatKey = selectedChat?.kind === 'group' ? `group:${selectedChat.group.id}`
    : selectedChat?.kind === 'cindy' ? 'cindy-devices'
      : selectedChat ? ('deviceId' in selectedChat.bot ? remoteBotKey(selectedChat.bot) : `local:${selectedChat.bot.id}`) : null;
  const selectedNeedsAttention = Boolean(selectedChat && needsAttention(selectedChat));
  // Switching chats or receiving new attention starts a new retention period.
  // Manual collapse can end it without changing the currently open conversation.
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
  const collapsedAvatars = viewMode === 'list' && collapsed && showCollapsedAvatars;
  const showIconStrip = (viewMode === 'icons' && !showTemporaryList) || collapsedAvatars;
  const iconChats = collapsed && !collapsedAvatars ? displayedChats : organizedChats;

  useEffect(() => {
    if (roster.visible.length + visibleRemoteBots.length + groups.length === 0) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [roster.visible.length, visibleRemoteBots.length, groups.length]);

  // 曾经这里还按 bot 逐个拉 `getBotHealth` 只为在行尾画一个状态图标。图标下线之后
  // 这一轮 N 次 IPC 也一起下线——列表不再为一个不显示的东西查询。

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
        onPointerDownCapture={(event) => {
          menuPointerDownRef.current = event.button === 0 && !event.ctrlKey;
        }}
        onPointerUpCapture={(event) => {
          // Radix synthesizes a click on release when the press happened
          // outside an item. Opening a context menu must never select it.
          if (!menuPointerDownRef.current || event.button !== 0 || event.ctrlKey) {
            event.preventDefault();
          }
          menuPointerDownRef.current = false;
        }}
        onClickCapture={(event) => {
          if (event.button !== 0 || event.ctrlKey) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const openFolderDialog = (request: TeammateFolderDialogRequest, origin: HTMLElement | null) => {
    menuRestoreFocusRef.current = false;
    setFolderDialog({ request, origin, owner: getDataOwnerGeneration() });
  };
  const focusOrganization = (key?: string, folderId?: string) => {
    const rows = [...(sidebarRef.current?.querySelectorAll<HTMLElement>('[data-teammate-organization-key]') ?? [])];
    const row = rows.find(element => element.dataset.teammateOrganizationKey === key && !element.closest(HIDDEN_ORGANIZATION_TARGET));
    const toggles = [...(sidebarRef.current?.querySelectorAll<HTMLElement>('[data-teammate-folder-toggle]') ?? [])];
    const path = teammateFolderPath(organization.folders, folderId).reverse();
    const header = path.map(folder => toggles.find(button => button.dataset.teammateFolderToggle === folder.id && !button.closest(HIDDEN_ORGANIZATION_TARGET))).find(Boolean);
    const rowButton = row instanceof HTMLButtonElement ? row : row?.querySelector<HTMLElement>('button');
    (rowButton ?? header ?? avatarOverflowRef.current ?? sidebarRef.current?.querySelector<HTMLElement>('button'))?.focus();
  };
  const restoreOrganizationMenuFocus = (key?: string, folderId?: string) => {
    const owner = menuOwnerRef.current;
    menuRestoreFocusRef.current = false;
    requestAnimationFrame(() => {
      if (owner && isDataOwnerGenerationCurrent(owner)) focusOrganization(key, folderId);
    });
  };
  const applyOrganization = (action: TeammateOrganizationAction, key?: string, folderId?: string) => {
    if (!updateOrganization(action)) { toast.error(t('bots.folders.saveFailed')); return; }
    if (folderId || key) restoreOrganizationMenuFocus(key, folderId);
  };
  const organizationMenuItems = (key: string, name: string) => {
    const folderId = organization.membership[key];
    const shownPins = pinnedChats.filter(entry => entry.kind !== 'group').map(organizationKey);
    const position = shownPins.indexOf(key);
    return (
      <>
        <DropdownMenuItem onSelect={() => applyOrganization({ type: 'pin', key, pinned: position < 0, legacy: legacyPins }, key, folderId)}>
          <Pin size={14} className="mr-2" />{t(position < 0 ? 'bots.list.pin' : 'bots.list.unpin')}
        </DropdownMenuItem>
        {hasFolders && <DropdownMenuItem onSelect={() => openFolderDialog({ kind: 'move-buddy', key, name }, menuOriginRef.current)}>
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
            onSelect={() => applyOrganization({ type: 'reorder', key, adjacent: shownPins[position + offset]!,
              legacy: legacyPins, visiblePins: shownPins }, key, folderId)}>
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
        <DropdownMenuItem onSelect={() => void openTargetInNewWindow(`/bots/${encodeURIComponent(bot.id)}`)}>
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
    setHiddenRemoteState({ ownerId: dataOwnerId, keys: nextKeys });
    writeHiddenRemoteBotKeys(dataOwnerId, nextKeys);
    if (!hidden || !selected) return;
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
  const renderGroupRow = (group: BotGroupSummary) => (
    <BotGroupSidebarRow key={'group:' + group.id} group={group} bots={bots}
      islandActivity={islandActivity} now={now} selected={group.id === selectedGroupId}
      pinned={Boolean(pinnedGroups[group.id])}
      onOpenGroup={(id, event) => {
        const route = '/bots/groups/' + encodeURIComponent(id);
        if (event && isSidebarNewWindowActivation(event)) {
          void openTargetInNewWindow(route);
          return;
        }
        navigate(route);
      }}
      {...groupMenuProps(group.id)} />
  );

  const ToggleIcon = collapsed ? ChevronRight : ChevronDown;
  const toggleLabel = collapsed ? t('bots.list.sectionExpand') : t('bots.list.sectionCollapse');
  const chatRoute = (entry: (typeof visibleChats)[number]) => {
    if (entry.kind === 'group') return `/bots/groups/${encodeURIComponent(entry.group.id)}`;
    if (entry.kind === 'cindy') return currentCindy?.route;
    const bot = entry.bot;
    return 'deviceId' in bot ? `/bots/remote/${encodeURIComponent(bot.deviceId)}/${encodeURIComponent(bot.id)}` : `/bots/${encodeURIComponent(bot.id)}`;
  };
  const openLocalBot = (bot: BotProfile) => {
    const { to, state } = botOpenRoute(bot);
    if (state) navigate(to, { state });
    else navigate(to);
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
                    void openTargetInNewWindow(route);
                    return;
                  }
                  openLocalBot(bot);
                }}
                onAuxClick={(event) => {
                  if (event.button !== 1) return;
                  event.preventDefault();
                  event.stopPropagation();
                  void openTargetInNewWindow(`/bots/${encodeURIComponent(bot.id)}`);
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
                      void openTargetInNewWindow(route);
                      return;
                    }
                    navigate(route);
                  }}
                  onAuxClick={(event) => {
                    if (event.button !== 1) return;
                    event.preventDefault();
                    event.stopPropagation();
                    void openTargetInNewWindow(route);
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

  return (
    <div ref={sidebarRef} className="flex w-full flex-col gap-0.5" data-sidebar-section="teammates">
      {folderDialog && resolvedFolderRequest && isDataOwnerGenerationCurrent(folderDialog.owner) && (
        <TeammateFolderDialog request={resolvedFolderRequest} organization={organization}
          close={() => setFolderDialog(null)}
          submit={action => updateOrganization(action, folderDialog.owner)}
          restoreFocus={() => {
            if (!isDataOwnerGenerationCurrent(folderDialog.owner)) return;
            if (folderDialog.origin?.isConnected && !folderDialog.origin.closest('[inert]')) folderDialog.origin.focus();
            else focusOrganization(resolvedFolderRequest.kind === 'move-buddy' ? resolvedFolderRequest.key : undefined);
          }} />
      )}
      {menuLocalBot && renderBotContextMenu(menuLocalBot, !deviceId && menuLocalBot.id === botId)}
      {renderContextMenu('remote', menuRemoteBot ? remoteBotKey(menuRemoteBot) : '', menuRemoteBot && (() => {
        const route = `/bots/remote/${encodeURIComponent(menuRemoteBot.deviceId)}/${encodeURIComponent(menuRemoteBot.id)}`;
        const selected = menuRemoteBot.id === botId && menuRemoteBot.deviceId === deviceId;
        return (
          <>
            {organizationMenuItems(rowOrganizationKey(menuRemoteBot), menuRemoteBot.name)}
            <DropdownMenuItem onSelect={() => void openTargetInNewWindow(route)}>
              <AppWindow size={14} className="mr-2" />
              {t('ccAgent.sidebar.sessionMenu.openInNewWindow')}
              <DropdownMenuShortcut aria-hidden>{newWindowShortcut}</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setRemoteBotHidden(menuRemoteBot, true, selected)}>
              <EyeOff size={14} className="mr-2" />
              {t('bots.list.hide')}
            </DropdownMenuItem>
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
      </>)}
      {/* 段头与置顶 / 全部任务段头同款:高 24,左 24 / 右 12;动作悬停浮现。 */}
      <div className="group/sidebar-header flex h-6 items-center justify-between pr-3 pl-6">
        <div className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-expanded={!collapsed}
            className="text-sm leading-5 font-medium text-[var(--sidebar-list-muted)] transition-colors hover:text-[var(--sidebar-nav-text)]"
          >
            {t('bots.title')}
          </button>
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
                  {viewMode === 'icons' ? <CircleUserRound size={13} /> : <LayoutList size={13} />}
                </button>
              </Tip>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {(['icons', 'list'] as const).map(mode => (
                <DropdownMenuItem key={mode} onSelect={() => changeViewMode(mode)}>
                  {mode === 'icons' ? <CircleUserRound size={15} /> : <LayoutList size={15} />}
                  <span>{t(mode === 'icons' ? 'bots.list.viewIcons' : 'ccAgent.sidebar.viewStyleListWide')}</span>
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
              {viewMode === 'list' ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuCheckboxItem checked={showCollapsedAvatars} onCheckedChange={changeCollapsedAvatars}>
                    {t('bots.list.showCollapsedTeammateAvatars')}
                  </DropdownMenuCheckboxItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {showIconStrip && iconChats.length > 0 ? (
        // 默认收起时待处理头像全部可见；主动显示所有头像时沿用单行 +N。
        // pl-[22px] = 列表容器 pl-3 + 行 px-2.5，与列表模式头像对齐（DESIGN.md §5 悬挂缩进）。
        <div ref={setAvatarRowElement} className={cn('flex items-center gap-1 py-1 pr-0 pl-[22px]', collapsed && !collapsedAvatars ? 'flex-wrap' : 'flex-nowrap overflow-hidden')}>
          {(() => {
            const entries = iconChats.map((entry) => {
              const key = entry.kind === 'group' ? `group:${entry.group.id}`
                : entry.kind === 'cindy' ? 'cindy-devices'
                  : 'deviceId' in entry.bot ? remoteBotKey(entry.bot) : entry.bot.id;
              const name = entry.kind === 'group' ? entry.group.name
                : entry.kind === 'cindy' ? currentCindy?.bot.name ?? '' : entry.bot.name;
              const selected = entry.kind === 'group' ? entry.group.id === selectedGroupId
                : entry.kind === 'cindy' ? Boolean(routeCindy)
                  : 'deviceId' in entry.bot ? entry.bot.id === botId && entry.bot.deviceId === deviceId
                    : !deviceId && entry.bot.id === botId;
              const unread = entry.kind === 'group' ? isBotGroupUnread(entry.group)
                : entry.kind === 'cindy' ? cindyOptions.some(option => option.unread)
                  : 'deviceId' in entry.bot ? isRemoteBotUnread(entry.bot) : (unreadByBotId[entry.bot.id] ?? 0) > 0;
              const status = entry.kind === 'group' ? groupTeammateStatus(entry.group, bots, islandActivity, unread)
                : entry.kind === 'cindy' ? cindyStatus : statusForBot(entry.bot);
              // 与展开行的「@」同口径:群(含话题)里有未读且 @ 了本人。
              const mentioned = entry.kind === 'group' && unread && entry.group.serverUnread?.mentioned === true;
              const label = [name, ...(status === 'idle' ? [] : [t(`bots.avatarStatus.${status}`)]),
                ...(mentioned ? [t('bots.groupChat.server.thread.hintMentioned')] : [])].join(' · ');
              return { entry, key, selected, status, mentioned, label };
            });
            const overflow = (!collapsed || collapsedAvatars) && entries.length > avatarCapacity;
            let shown = overflow ? entries.slice(0, Math.max(0, avatarCapacity - 1)) : entries;
            // 保留当前聊天时只借用普通伙伴的最后一个位置。
            const selectedEntry = entries.find((item) => item.selected);
            const lastShown = shown.at(-1);
            if (overflow && selectedEntry && !shown.includes(selectedEntry) && lastShown && !pinnedRanks.has(organizationKey(lastShown.entry))) {
              shown = [...shown.slice(0, -1), selectedEntry];
            }
            const hidden = entries.filter((item) => !shown.includes(item));
            const hiddenMentioned = hidden.some(item => item.mentioned);
            const hiddenStatus = aggregateTeammateStatus(hidden.map(item => item.status));
            const hiddenGroupAttention = hidden.some(item => item.entry.kind === 'group'
              && ((item.mentioned && (item.status === 'done' || item.status === 'unread'))
                || (hiddenStatus === 'unread' && item.status === 'unread')));

            // +N 的悬停提示与读屏名称共用一份文本,收进去的 @ 对鼠标用户同样可读。
            const moreLabel = [`${t('bots.list.sectionExpand')} · +${hidden.length}`,
              ...(hiddenMentioned ? [t('bots.groupChat.server.thread.hintMentioned')] : [])].join(' · ');
            return (
              <>
                {shown.map(({ entry, key, selected, status, mentioned, label }) => (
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
                          void openTargetInNewWindow(route);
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
                        navigate(route);
                      }}
                      onAuxClick={(event) => {
                        if (event.button !== 1) return;
                        event.preventDefault();
                        event.stopPropagation();
                        const route = chatRoute(entry);
                        if (route) void openTargetInNewWindow(route);
                      }}
                      aria-label={label}
                      aria-current={selected ? 'page' : undefined}
                      className="relative isolate flex h-10 w-10 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span data-teammate-selected={selected || undefined} className={cn('relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full', selected && 'ring-1 ring-[var(--text-tertiary)] ring-offset-2 ring-offset-sidebar')}>
                        {entry.kind === 'group' ? (
                          <BotGroupSidebarAvatar members={entry.group.members} compact />
                        ) : (entry.kind === 'cindy' ? currentCindy?.bot : entry.bot) ? (
                          <BotAvatar bot={(entry.kind === 'cindy' ? currentCindy?.bot : entry.bot)!} size="strip" />
                        ) : null}
                        <TeammateStatusDot status={status} mentioned={mentioned} group={entry.kind === 'group'} />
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
              const renderChat = (entry: (typeof visibleChats)[number]) => {
              if (entry.kind === 'group') return renderGroupRow(entry.group);
              if (entry.kind === 'cindy') {
                if (!currentCindy) return null;
                const bot = currentCindy.bot;
                const local = 'deviceId' in bot ? null : bot;
                const selected = Boolean(routeCindy);
                const activity = local ? botRunningActivity(local) : undefined;
                const remoteRunning = 'deviceId' in bot && bot.online
                  && (bot.generation || bot.teammateActivity?.phase === 'running');
                // Show other computers’ work without switching the selected device.
                const otherRunning = cindyStatus === 'running' && !activity
                  && !remoteRunning
                  ? cindyOptions.find(option => option.key !== currentCindy.key && statusForBot(option.bot) === 'running')
                  : undefined;
                const otherBot = otherRunning?.bot;
                const otherActivity = otherBot && !('deviceId' in otherBot) ? botRunningActivity(otherBot) : undefined;
                const otherGeneration = otherBot && 'deviceId' in otherBot ? otherBot.generation : undefined;
                const subtitleText = cindyStatus === 'awaiting' ? t('bots.avatarStatus.awaiting') : activity ? <BotGenerationLabel sessionId={activity.sessionId} phase={activity.workingPhase} startedAt={activity.startedAtMs} />
                  : 'deviceId' in bot && remoteRunning ? <BotGenerationLabel sessionId={bot.sessionId ?? undefined} {...(bot.generation ?? { phase: 'processing', startedAt: null })} remote={{ deviceId: bot.deviceId, botId: bot.id }} />
                  : otherRunning && otherBot ? <>{otherRunning.label}{' · '}<BotGenerationLabel
                      sessionId={otherActivity?.sessionId ?? ('deviceId' in otherBot ? otherBot.sessionId ?? undefined : undefined)}
                      phase={otherActivity?.workingPhase ?? otherGeneration?.phase}
                      startedAt={otherActivity?.startedAtMs ?? otherGeneration?.startedAt}
                      remote={'deviceId' in otherBot ? { deviceId: otherBot.deviceId, botId: otherBot.id } : undefined}
                    /></>
                  : botListSubtitleText(bot, t('bots.list.startChat'));
                return <CindyDeviceRow key="cindy-devices" current={currentCindy} options={cindyOptions} pinned={pinnedRanks.has(organizationKey(entry))}
                  status={cindyStatus === 'done' || cindyStatus === 'unread' ? statusForBot(bot) : cindyStatus} selected={selected} typing={Boolean(activity || remoteRunning || otherRunning)} subtitle={subtitleText}
                  timestamp={formatBotListTimestamp(local
                    ? botListTimestampAt({ lastMessageAt: local.lastMessageAt, working: Boolean(activity) }, now)
                    : 'activityAt' in bot ? bot.activityAt : 0, now, t)}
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
                      void openTargetInNewWindow(currentCindy.route);
                      return;
                    }
                    if (local) openLocalBot(local);
                    else navigate(currentCindy.route);
                  }}
                  onSelect={(option) => {
                    if ('deviceId' in option.bot) navigate(option.route);
                    else openLocalBot(option.bot);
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
                  } : 'deviceId' in bot ? remoteBotMenuProps(bot).onKeyDown : undefined}>
                </CindyDeviceRow>;
              }
              const bot = entry.bot;
              if ('deviceId' in bot) {
                const selected = bot.id === botId && bot.deviceId === deviceId;
                const deviceName = botDeviceLabel({ deviceId: bot.deviceId, name: bot.deviceName }, rosterDevices);
                const status = statusForBot(bot);
                const showRunning = status !== 'awaiting' && bot.online
                  && Boolean(bot.generation || bot.teammateActivity?.phase === 'running');
                return (
                  <button key={remoteBotKey(bot)} type="button" aria-current={selected ? 'page' : undefined}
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
                        void openTargetInNewWindow(route);
                        return;
                      }
                      navigate(route);
                    }}
                    onAuxClick={(event) => {
                      if (event.button !== 1) return;
                      event.preventDefault();
                      event.stopPropagation();
                      const route = chatRoute(entry);
                      if (route) void openTargetInNewWindow(route);
                    }}
                    className={cn('relative flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring', SIDEBAR_LIST_ROW_HEIGHT_CLASS, selected ? SIDEBAR_LIST_ROW_ACTIVE_CLASS : 'text-[var(--sidebar-nav-text)] hover:bg-sidebar-item-hover')}>
                    <span className="relative flex shrink-0"><BotAvatar bot={bot} size="row" /></span>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex min-w-0 items-baseline gap-2">
                        {pinnedRanks.has(organizationKey(entry)) && <Pin size={11} aria-label={t('bots.list.pinned')} className="shrink-0" />}
                        <span className="min-w-0 truncate text-14 leading-5" title={bot.name}>{bot.name}</span>
                        <BotConnectionStatus inline online={bot.online} connectionKnown={bot.connectionKnown} deviceName={deviceName} quiet={isCloudCompanionRemote(cloud, bot)} className={cn('max-w-[45%] shrink-0', selected ? 'opacity-70' : 'text-[var(--sidebar-list-muted)]')} />
                      </span>
                      <span className="flex min-w-0 items-center">
                        <span className={cn('min-w-0 truncate text-12 leading-4', !showRunning && (selected ? 'opacity-70' : 'text-[var(--sidebar-list-muted)]'))}>{status === 'awaiting' ? t('bots.avatarStatus.awaiting') : showRunning ? <TeammateRunningPreview><BotGenerationLabel sessionId={bot.sessionId ?? undefined} {...(bot.generation ?? { phase: 'processing', startedAt: null })} remote={{ deviceId: bot.deviceId, botId: bot.id }} /></TeammateRunningPreview> : botListSubtitleText(bot, t('bots.list.startChat'))}</span>
                        <TeammateRowStatus status={status} />
                      </span>
                    </span>
                    <span data-teammate-timestamp className={cn('min-w-10 shrink-0 self-start whitespace-nowrap pt-0.5 text-right text-11 tabular-nums', selected ? 'opacity-70' : 'text-[var(--sidebar-list-muted)]')}>{formatBotListTimestamp(bot.activityAt, now, t)}</span>
                  </button>
                );
              }
              const selected = !deviceId && bot.id === botId;
              const unread = unreadByBotId[bot.id] ?? 0;
              // Running progress temporarily replaces the last message preview.
              const activity = botRunningActivity(bot);
              const typing = Boolean(activity);
              const status = statusForBot(bot);
              const showRunning = typing && status !== 'awaiting';
              const subtitleText = status === 'awaiting' ? t('bots.avatarStatus.awaiting') : typing
                ? <BotGenerationLabel sessionId={activity?.sessionId} phase={activity?.workingPhase} startedAt={activity?.startedAtMs} />
                : botListSubtitleText(bot, t('bots.list.startChat'));
              // 正在干活时取此刻 —— 委派/定时任务跑着不产生消息,只看
              // lastMessageAt 会让一个正忙的伙伴显示成「20 分钟前」,
              // 和第二行的「正在输入…」自相矛盾。见 botListTimestampAt。
              const timestamp = formatBotListTimestamp(
                botListTimestampAt({ lastMessageAt: bot.lastMessageAt, working: typing }, now),
                now,
                t,
              );
              // The selected pill is a light/dark gray fill, not an inverse one,
              // so muted text on it would sit at a far lower contrast than on
              // the sidebar background. Dim by opacity there, use the sidebar's
              // tertiary token everywhere else.
              const mutedClass = selected ? 'opacity-70' : 'text-[var(--sidebar-list-muted)]';
              const deviceLabel = visibleRemoteBots.some(remote => remote.name === bot.name)
                ? self?.name || t('bots.devicePicker.local') : undefined;
              return (
                <div
                  key={bot.id}
                  className={cn(
                    'group relative flex w-full items-center rounded-lg transition-colors',
                    selected
                      ? SIDEBAR_LIST_ROW_ACTIVE_CLASS
                      : 'text-[var(--sidebar-nav-text)] hover:bg-sidebar-item-hover',
                  )}
                >
                  {/* 定稿原型 `.row-open{padding:8px 10px;gap:10px}`:整行只有这一个
                      可点区域,左右内边距对称。行尾曾经还挂过一列齿轮/状态图标,
                      它下线后 `pr-2` 的占位残留了下来 —— 右边比左边窄一截,
                      单看不出问题,和左侧头像一比就是歪的。这里的行内边距与下方按钮样式
                      保持同一套几何基线。行高与任务列表模式的一条任务相同(SIDEBAR_LIST_ROW_HEIGHT_CLASS,
                      随界面字号缩放),头像与文字垂直居中;py-2 保留,时间列 self-start 靠它
                      落在名称同一行。头像外层必须是 flex,行内盒会落在
                      文字基线上把整行撑高。 */}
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
                        void openTargetInNewWindow(`/bots/${encodeURIComponent(bot.id)}`);
                        return;
                      }
                      openLocalBot(bot);
                    }}
                    onAuxClick={(event) => {
                      if (event.button !== 1) return;
                      event.preventDefault();
                      event.stopPropagation();
                      void openTargetInNewWindow(`/bots/${encodeURIComponent(bot.id)}`);
                    }}
                    aria-current={selected ? 'page' : undefined}
                    {...botMenuProps(bot.id)}
                    className={cn('flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring', SIDEBAR_LIST_ROW_HEIGHT_CLASS)}
                  >
                    <span className="relative flex shrink-0"><BotAvatar bot={bot} size="row" /></span>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex items-baseline gap-2">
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
                          title={botRosterLabel(bot, bots)}
                        >
                          {botRosterLabel(bot, bots)}
                        </span>
                        {deviceLabel && <BotConnectionStatus inline deviceName={deviceLabel} className={cn('max-w-[45%] shrink-0', mutedClass)} />}
                      </span>
                      <span className="flex min-w-0 items-center gap-2">
                        <span
                          className={cn(
                            'min-w-0 flex-1 truncate text-12 leading-4',
                            !showRunning && mutedClass,
                          )}
                          title={typeof subtitleText === 'string' ? subtitleText : undefined}
                        >
                          {showRunning ? <TeammateRunningPreview>{subtitleText}</TeammateRunningPreview> : subtitleText}
                        </span>
                        <TeammateRowStatus status={status} />
                      </span>
                    </span>
                    {/* Reserve the timestamp column so status changes do not shift the preview. */}
                    <span className="flex min-w-10 shrink-0 self-stretch flex-col items-end justify-between whitespace-nowrap py-0.5">
                      <span data-teammate-timestamp className={cn('min-h-4 text-11 tabular-nums', mutedClass)}>{timestamp}</span>
                      <span className="flex min-h-4 items-center justify-end">
                        {duplicatingBotId === bot.id ? (
                          <Spinner size={12} role="status" aria-label={t('bots.list.duplicating')} className={mutedClass} />
                        ) : null}
                      </span>
                    </span>
                  </button>
                </div>
              );
              };
              const renderEntry = (entry: (typeof visibleChats)[number]) => (
                <div key={organizationKey(entry)} data-teammate-organization-key={organizationKey(entry)}>{renderChat(entry)}</div>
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
    </div>
  );
}
