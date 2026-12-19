import { useEffect, useMemo, useState, useSyncExternalStore, type PointerEvent } from 'react';
import { ChevronRight, Pin } from 'lucide-react';
import { matchPath, useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { mergeTeammateTaskStatus, type TeammateStatus } from '@cindy/maker-shared/teammate-status';

import { cn } from '@/lib/utils';
import { useAuth } from '@/contexts/AuthContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { CountBadge } from '@/components/ui/badge';
import { Spinner } from '@/components/ui/spinner';
import { useAgentIslandActivityMap } from '@/state/agentIslandActivity';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { makerChatStore } from '@/lib/makerChatStore';
import {
  isSidebarNewWindowActivation,
  openTargetInNewWindow,
  preventMiddleClickAutoscroll,
} from '@/lib/sidebarNewWindowActivation';
import { BotAvatar } from '@/features/bots/BotAvatar';
import { BotConnectionStatus } from '@/features/bots/BotConnectionStatus';
import { BotGroupSidebarAvatar } from '@/features/bots/BotGroupAvatars';
import { BotGroupExternalBadge } from '@/features/bots/BotGroupExternalBadge';
import { BotRosterLoadError } from '@/features/bots/BotRosterLoadError';
import { TeammateRowStatus, TeammateStatusDot } from '@/features/bots/TeammateStatusDot';
import { preloadBotGroupDetail } from '@/features/bots/botGroupDetailCache';
import { useBotGroupList } from '@/features/bots/botGroupStore';
import { botOpenRoute } from '@/features/bots/botNavigation';
import {
  botGroupUnreadCount,
  getBotLastReadAtMap,
  isBotGroupUnread,
  subscribeBotReadState,
} from '@/features/bots/botReadState';
import {
  botDeviceLabel,
  buildVisibleTeammateChats,
  partitionBotRoster,
  partitionRemoteBotRoster,
} from '@/features/bots/botRosterDisplay';
import { preloadBotChatRoute } from '@/features/bots/botRoutePreload';
import {
  canonicalBotSessionId,
  hasLoadedBotProfiles,
  useBotProfiles,
  useBotProfilesLoadState,
  useBotUnreadCounts,
  type BotProfile,
} from '@/features/bots/botStore';
import { cindyDeviceOptions, taskCreatorFilterKey } from '@/features/bots/cindyDeviceRoster';
import {
  acknowledgePartnerTaskDone,
  usePartnerTaskDoneAckMap,
} from '@/features/bots/partnerTaskDoneAckStore';
import { partnerTaskDoneVisitRoute } from '@/features/bots/PartnerTaskDoneVisit';
import {
  cloudRemoteBots,
  isCloudCompanionRemote,
  withoutCloudCompanions,
  withoutShadowedBots,
} from '@/features/bots/companionCloudPresentation';
import { useCompanionCloud } from '@/features/bots/companionCloudStore';
import { isRemoteBotUnread, remoteBotKey, type RemoteBot } from '@/features/bots/remoteBotRoster';
import {
  groupTeammateStatus,
  localTeammateStatus,
  remoteTeammateStatus,
} from '@/features/bots/teammateRosterStatus';
import {
  useBotNestedTasksMap,
  useGroupNestedTasksMap,
  type SidebarPartnerDescriptor,
} from '@/features/bots/useBotWorkspaceData';
import {
  isHiddenRemoteBotsStorageEvent,
  isPinnedBotGroupsStorageEvent,
  readHiddenRemoteBotKeys,
  readPinnedBotGroups,
} from '@/features/bots/teammatesSectionPrefs';
import { useRemoteBots, useRemoteCindyIds } from '@/features/bots/useRemoteBots';
import { resetBotGlanceToOverview } from '@/features/right-sidebar/lib/openBotGlanceTab';
import { botRosterLabel } from '../../../../shared/botCreation';
import type { BotGroupSummary, ChatGroupNotificationMode } from '../../../../shared/botGroupChat';
import { SIDEBAR_LIST_ROW_ACTIVE_CLASS } from './listRowStyle';

const readRevision = () => JSON.stringify(getBotLastReadAtMap());
const RESERVED_BOT_SEGMENTS = new Set(['list', 'roster', 'market', 'groups', 'remote']);

type RailBotRow =
  | {
      kind: 'local';
      key: string;
      bot: BotProfile;
      name: string;
      deviceLabel?: string;
      pinned: boolean;
      selected: boolean;
      status: TeammateStatus;
      unreadCount: number;
    }
  | {
      kind: 'remote';
      key: string;
      bot: RemoteBot;
      name: string;
      deviceLabel: string;
      quietOffline: boolean;
      pinned: boolean;
      selected: boolean;
      status: TeammateStatus;
    }
  | {
      kind: 'group';
      key: string;
      group: BotGroupSummary;
      name: string;
      pinned: boolean;
      selected: boolean;
      status: TeammateStatus;
      unreadCount: number;
      mentioned: boolean;
      notificationMode?: ChatGroupNotificationMode;
      isExternal: boolean;
    };

function RailBotStatusIndicator({
  status,
  unreadCount = 0,
  mentioned = false,
  group = false,
  notificationMode,
}: {
  status: TeammateStatus;
  unreadCount?: number;
  mentioned?: boolean;
  group?: boolean;
  notificationMode?: ChatGroupNotificationMode;
}) {
  const { t } = useTranslation();
  if (group) {
    return (
      <TeammateRowStatus
        status={status}
        groupUnread={unreadCount}
        mentioned={mentioned}
        notificationMode={notificationMode}
        inline
      />
    );
  }
  const hasUrgentOrRunning = status === 'running' || status === 'awaiting' || status === 'error';
  const badgeLabel = [
    t('sidebar.teammateUnreadCount', { count: unreadCount }),
    ...(mentioned ? [t('bots.groupChat.server.thread.hintMentioned')] : []),
  ].join(' · ');

  if (hasUrgentOrRunning) {
    return (
      <span className="flex shrink-0 items-center gap-1">
        <TeammateStatusDot status={status} group={group} mentioned={mentioned} inline />
        {unreadCount > 0 ? (
          <CountBadge count={unreadCount} label={badgeLabel} tone={mentioned ? 'unread' : 'neutral'} />
        ) : null}
      </span>
    );
  }

  if (unreadCount > 0) {
    return (
      <CountBadge count={unreadCount} label={badgeLabel} tone={mentioned ? 'unread' : 'neutral'} />
    );
  }

  if (status === 'done' || status === 'unread') {
    return <TeammateStatusDot status={status} group={group} mentioned={mentioned} inline />;
  }

  return null;
}

export function RailBotsPanel({
  onClose,
  inboxNow,
}: {
  onClose: () => void;
  inboxNow?: number;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { dataOwnerId } = useAuth();

  const remoteRoute = [
    '/bots/remote/:deviceId/:botId',
    '/bots/remote/:deviceId/:botId/session/:sessionId',
    '/bots/remote/:deviceId/:botId/history/:sessionId',
  ]
    .map((pattern) => matchPath(pattern, pathname))
    .find(Boolean);
  const matchedLocalRoute = [
    '/bots/:botId',
    '/bots/:botId/session/:sessionId',
    '/bots/:botId/history/:sessionId',
    '/bots/:botId/direct/:threadId',
  ]
    .map((pattern) => matchPath(pattern, pathname))
    .find(Boolean);
  const localRoute =
    matchedLocalRoute && !RESERVED_BOT_SEGMENTS.has(matchedLocalRoute.params.botId ?? '')
      ? matchedLocalRoute
      : undefined;
  const botId = remoteRoute?.params.botId ?? localRoute?.params.botId;
  const deviceId = remoteRoute?.params.deviceId;
  const selectedGroupId = matchPath('/bots/groups/:groupId', pathname)?.params.groupId;

  const [hiddenRemoteState, setHiddenRemoteState] = useState<{
    ownerId: string | null;
    keys: string[];
  }>(() => ({
    ownerId: dataOwnerId,
    keys: readHiddenRemoteBotKeys(dataOwnerId),
  }));
  const hiddenRemoteKeys =
    hiddenRemoteState.ownerId === dataOwnerId
      ? hiddenRemoteState.keys
      : readHiddenRemoteBotKeys(dataOwnerId);

  const [pinnedGroupsState, setPinnedGroupsState] = useState<{
    ownerId: string | null;
    map: Record<string, number>;
  }>(() => ({
    ownerId: dataOwnerId,
    map: readPinnedBotGroups(dataOwnerId),
  }));
  const pinnedGroups =
    pinnedGroupsState.ownerId === dataOwnerId
      ? pinnedGroupsState.map
      : readPinnedBotGroups(dataOwnerId);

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

  const cloud = useCompanionCloud();
  const rosterRemoteBots = useRemoteBots();
  const cindyIds = useRemoteCindyIds();
  const taskDoneAckByKey = usePartnerTaskDoneAckMap(dataOwnerId);
  const ackKeyForBot = (bot: { id: string; deviceId?: string; templateId?: string }) => {
    const normalized = cindyIds.has(bot.id) ? { ...bot, templateId: 'cindy' } : bot;
    return taskCreatorFilterKey(normalized, cloud);
  };
  const taskDoneAckForBot = (bot: { id: string; deviceId?: string; templateId?: string }) => {
    const key = ackKeyForBot(bot);
    return key ? { partnerKey: key, acknowledgements: taskDoneAckByKey } : undefined;
  };
  const remoteBots = useMemo(
    () => cloudRemoteBots(cloud, rosterRemoteBots),
    [rosterRemoteBots, cloud],
  );
  const devices = useDeviceLinkDeviceList();
  const self = devices?.find((device) => device.isSelf);
  const rosterDevices = useMemo(
    () => [
      ...(self ? [self] : []),
      ...remoteBots.map((bot) => ({ deviceId: bot.deviceId, name: bot.deviceName })),
    ],
    [self, remoteBots],
  );

  const allBots = useBotProfiles();
  const profileLoadState = useBotProfilesLoadState();
  const profilesLoaded = hasLoadedBotProfiles();
  const bots = useMemo(() => withoutShadowedBots(allBots, cloud), [allBots, cloud]);
  const { groups } = useBotGroupList();
  const botReadRevision = useSyncExternalStore(subscribeBotReadState, readRevision, readRevision);
  const unreadByBotId = useBotUnreadCounts();
  const islandActivity = useAgentIslandActivityMap();

  const rosterBots = useMemo(() => bots.filter((bot) => bot.status !== 'archived'), [bots]);
  const roster = useMemo(
    () => partitionBotRoster(rosterBots, { query: '', showHidden: false }),
    [rosterBots],
  );
  const hiddenRemoteKeySet = useMemo(() => new Set(hiddenRemoteKeys), [hiddenRemoteKeys]);
  const visibleRemoteBots = useMemo(
    () => partitionRemoteBotRoster(remoteBots, hiddenRemoteKeySet).visible,
    [remoteBots, hiddenRemoteKeySet],
  );
  const cindyOptions = useMemo(() => {
    void botReadRevision;
    return cindyDeviceOptions(
      withoutCloudCompanions(bots, cloud),
      withoutCloudCompanions(visibleRemoteBots, cloud),
      devices ?? [],
      unreadByBotId,
      t('bots.devicePicker.local'),
    );
  }, [bots, cloud, visibleRemoteBots, devices, unreadByBotId, t, botReadRevision]);
  const hasMultipleCindys = cindyOptions.length > 1;
  const visibleBots = useMemo(
    () => [
      ...roster.visible.filter(
        (bot) => !hasMultipleCindys || !cindyOptions.some((option) => option.bot === bot),
      ),
      ...visibleRemoteBots.filter(
        (bot) => !hasMultipleCindys || !cindyOptions.some((option) => option.bot === bot),
      ),
    ],
    [roster.visible, visibleRemoteBots, hasMultipleCindys, cindyOptions],
  );
  const visibleGroups = useMemo(() => groups.filter((group) => !group.archived), [groups]);

  const visibleChats = useMemo(
    () =>
      buildVisibleTeammateChats({
        visibleBots,
        visibleGroups,
        pinnedGroups,
        cindyOptions,
        showCindy: hasMultipleCindys,
      }),
    [visibleBots, visibleGroups, pinnedGroups, cindyOptions, hasMultipleCindys],
  );

  const visibleActiveGroups = useMemo(
    () =>
      visibleChats
        .filter(
          (entry): entry is Extract<(typeof visibleChats)[number], { kind: 'group' }> =>
            entry.kind === 'group' && !entry.group.archived && !entry.group.dissolvedAt,
        )
        .map((entry) => entry.group),
    [visibleChats],
  );
  const nestedTasksByGroup = useGroupNestedTasksMap(visibleActiveGroups, inboxNow);
  const groupOwnedSessionKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const summary of nestedTasksByGroup.values()) {
      for (const { session } of summary.allTasks) {
        keys.add(`${session.deviceLinkDeviceId ?? ''}:${session.id}`);
      }
    }
    return keys;
  }, [nestedTasksByGroup]);

  const nestedPartners = useMemo<SidebarPartnerDescriptor[]>(() => {
    const list: SidebarPartnerDescriptor[] = [];
    const pushPartner = (bot: BotProfile | RemoteBot) => {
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
    };
    for (const entry of visibleChats) {
      if (entry.kind === 'group') continue;
      if (entry.kind === 'cindy') {
        for (const option of cindyOptions) pushPartner(option.bot);
        continue;
      }
      pushPartner(entry.bot);
    }
    return list;
  }, [visibleChats, cindyOptions]);
  const nestedTasksByPartner = useBotNestedTasksMap(nestedPartners, groupOwnedSessionKeys);

  const rows = useMemo<RailBotRow[]>(() => {
    void botReadRevision;
    const result: RailBotRow[] = [];

    const pushBotRow = (bot: BotProfile | RemoteBot, deviceLabelOverride?: string) => {
      if ('deviceId' in bot) {
        const key = remoteBotKey(bot);
        const quietOffline = isCloudCompanionRemote(cloud, bot);
        result.push({
          kind: 'remote',
          key,
          bot,
          name: bot.name,
          deviceLabel:
            deviceLabelOverride ??
            botDeviceLabel({ deviceId: bot.deviceId, name: bot.deviceName }, rosterDevices),
          quietOffline,
          pinned: bot.pinned === true,
          selected: bot.id === botId && bot.deviceId === deviceId,
          status: mergeTeammateTaskStatus(
            remoteTeammateStatus(bot, isRemoteBotUnread(bot), quietOffline),
            nestedTasksByPartner.get(key),
            'bot',
            { taskDoneAck: taskDoneAckForBot(bot) },
          ),
        });
        return;
      }
      const key = `local:${bot.id}`;
      const unreadCount = unreadByBotId[bot.id] ?? 0;
      result.push({
        kind: 'local',
        key,
        bot,
        name: botRosterLabel(bot, bots),
        deviceLabel: deviceLabelOverride,
        pinned: Boolean(bot.pinnedAt),
        selected: !deviceId && bot.id === botId,
        status: mergeTeammateTaskStatus(
          localTeammateStatus(bot, islandActivity, unreadCount > 0),
          nestedTasksByPartner.get(key),
          'bot',
          { taskDoneAck: taskDoneAckForBot(bot) },
        ),
        unreadCount,
      });
    };

    for (const entry of visibleChats) {
      if (entry.kind === 'group') {
        const unread = isBotGroupUnread(entry.group);
        const unreadCount = botGroupUnreadCount(entry.group);
        const notificationMode = entry.group.notificationMode ?? 'all';
        const rawMentioned = unread && entry.group.serverUnread?.mentioned === true;
        const mergedStatus = mergeTeammateTaskStatus(
          groupTeammateStatus(entry.group, bots, islandActivity, unread),
          nestedTasksByGroup.get(entry.group.id),
          'group',
        );
        const status: TeammateStatus =
          notificationMode === 'none'
            ? 'idle'
            : notificationMode === 'mentions'
              ? unread && rawMentioned
                ? 'unread'
                : 'idle'
              : mergedStatus;
        const mentioned = notificationMode === 'none' ? false : rawMentioned;
        result.push({
          kind: 'group',
          key: `group:${entry.group.id}`,
          group: entry.group,
          name: entry.group.name,
          pinned: Boolean(pinnedGroups[entry.group.id]),
          selected: entry.group.id === selectedGroupId,
          status,
          unreadCount,
          mentioned,
          notificationMode: entry.group.notificationMode,
          isExternal: entry.group.conversationKind !== 'direct' && entry.group.external === true,
        });
        continue;
      }
      if (entry.kind === 'cindy') {
        for (const option of cindyOptions) {
          pushBotRow(option.bot, option.label);
        }
        continue;
      }
      pushBotRow(entry.bot);
    }

    return result;
  }, [
    visibleChats,
    pinnedGroups,
    cindyOptions,
    cloud,
    rosterDevices,
    botId,
    deviceId,
    selectedGroupId,
    unreadByBotId,
    bots,
    islandActivity,
    botReadRevision,
    nestedTasksByPartner,
    nestedTasksByGroup,
    cindyIds,
    taskDoneAckByKey,
  ]);

  const isPlainPrimaryPointerDown = (event: PointerEvent) =>
    event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

  const preloadRowIntent = (row: RailBotRow) => {
    if (row.selected) return;
    if (row.kind === 'group') {
      preloadBotChatRoute('group');
      return;
    }
    if (row.kind === 'remote') {
      preloadBotChatRoute('remote');
      return;
    }
    preloadBotChatRoute(botOpenRoute(row.bot).state ? 'local' : 'home');
  };

  const prefetchRowOnPointerDown = (event: PointerEvent, row: RailBotRow) => {
    if (row.selected || !isPlainPrimaryPointerDown(event)) return;
    if (row.kind === 'group') {
      preloadBotChatRoute('group');
      if (row.group.serverBacked) {
        void preloadBotGroupDetail(row.group.id, row.group.conversationKind === 'direct');
      }
      return;
    }
    if (row.kind === 'remote') {
      preloadBotChatRoute('remote');
      if (
        row.bot.online &&
        row.bot.sessionId &&
        remoteProjectsStore.getSessionDeviceId(row.bot.sessionId) === row.bot.deviceId
      ) {
        makerChatStore.ensureInitialMessages(row.bot.sessionId);
      }
      return;
    }
    const open = botOpenRoute(row.bot);
    preloadBotChatRoute(open.state ? 'local' : 'home');
    const canonicalId = open.state ? canonicalBotSessionId(row.bot) : undefined;
    if (canonicalId) makerChatStore.ensureInitialMessages(canonicalId);
  };

  const routeForNewWindow = (row: RailBotRow): string => {
    if (row.kind === 'group') return `/bots/groups/${encodeURIComponent(row.group.id)}`;
    if (row.kind === 'remote') {
      return `/bots/remote/${encodeURIComponent(row.bot.deviceId)}/${encodeURIComponent(row.bot.id)}`;
    }
    return `/bots/${encodeURIComponent(row.bot.id)}`;
  };

  const acknowledgeRowTaskDone = (row: Extract<RailBotRow, { kind: 'local' | 'remote' }>) => {
    const summary = nestedTasksByPartner.get(row.key);
    if (!summary) return false;
    const ackKey = ackKeyForBot(row.bot);
    if (!ackKey) return false;
    acknowledgePartnerTaskDone(dataOwnerId, ackKey, summary.unreadDoneKeys);
    return summary.initialSnapshotReady === true;
  };

  const handleRowOpen = (row: RailBotRow, openInNewWindow: boolean) => {
    onClose();
    if (openInNewWindow) {
      const route = routeForNewWindow(row);
      if (row.kind === 'group') {
        void openTargetInNewWindow(route);
        return;
      }
      const owner = getDataOwnerGeneration();
      const ackKey = ackKeyForBot(row.bot);
      const summary = nestedTasksByPartner.get(row.key);
      const completions = summary?.unreadDoneKeys;
      const target =
        summary?.initialSnapshotReady === true ? partnerTaskDoneVisitRoute(route, dataOwnerId) : route;
      void openTargetInNewWindow(target)?.then(() => {
        if (ackKey && completions && isDataOwnerGenerationCurrent(owner)) {
          acknowledgePartnerTaskDone(dataOwnerId, ackKey, completions);
        }
      });
      return;
    }
    if (row.kind === 'group') {
      navigate(`/bots/groups/${encodeURIComponent(row.group.id)}`);
      return;
    }
    if (row.kind === 'remote') {
      const remoteSessionId = row.bot.sessionId ?? null;
      if (remoteSessionId) void resetBotGlanceToOverview(remoteSessionId);
      const route = `/bots/remote/${encodeURIComponent(row.bot.deviceId)}/${encodeURIComponent(row.bot.id)}`;
      navigate(acknowledgeRowTaskDone(row) ? partnerTaskDoneVisitRoute(route, dataOwnerId) : route);
      return;
    }
    const localSessionId = canonicalBotSessionId(row.bot) ?? null;
    if (localSessionId) void resetBotGlanceToOverview(localSessionId);
    const { to, state } = botOpenRoute(row.bot);
    const target = acknowledgeRowTaskDone(row) ? partnerTaskDoneVisitRoute(to, dataOwnerId) : to;
    if (state) navigate(target, { state });
    else navigate(target);
  };

  const handleOpenBotsHome = () => {
    onClose();
    navigate('/bots');
  };

  const isLoading = !profilesLoaded && profileLoadState === 'pending';
  const isError = profileLoadState === 'error';

  return (
    <div data-rail-bots-panel="true">
      <div className="flex items-baseline gap-1.5 px-2.5 pb-1 pt-1.5">
        <span className="min-w-0 flex-1 truncate text-12 font-semibold text-foreground">
          {t('bots.title')}
        </span>
        <span className="shrink-0 text-10 tabular-nums text-[var(--text-tertiary)]">
          {rows.length}
        </span>
      </div>

      <div className="max-h-[420px] overflow-y-auto [scrollbar-width:thin]">
        {isLoading ? (
          <div
            role="status"
            className="flex items-center gap-2 px-2.5 py-3 text-12 text-[var(--text-secondary)]"
          >
            <Spinner size={14} />
            <span>{t('ccAgent.common.loading')}</span>
          </div>
        ) : null}
        {isError ? (
          <div className="px-1 py-1">
            <BotRosterLoadError />
          </div>
        ) : null}
        {rows.length > 0 ? (
          <div className="flex flex-col gap-0.5">
            {rows.map((row) => {
              const mutedClass = row.selected
                ? 'text-sidebar-item-active-foreground'
                : 'text-[var(--sidebar-list-muted)]';
              return (
                <button
                  key={row.key}
                  type="button"
                  role="menuitem"
                  aria-current={row.selected ? 'page' : undefined}
                  onMouseEnter={() => preloadRowIntent(row)}
                  onFocus={() => preloadRowIntent(row)}
                  onPointerDown={(event) => prefetchRowOnPointerDown(event, row)}
                  onMouseDown={preventMiddleClickAutoscroll}
                  onClick={(event) => {
                    const newWindow = isSidebarNewWindowActivation(event);
                    if (newWindow) event.preventDefault();
                    handleRowOpen(row, newWindow);
                  }}
                  onAuxClick={(event) => {
                    if (event.button !== 1) return;
                    event.preventDefault();
                    event.stopPropagation();
                    handleRowOpen(row, true);
                  }}
                  className={cn(
                    'flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors',
                    'outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
                    row.selected
                      ? SIDEBAR_LIST_ROW_ACTIVE_CLASS
                      : 'text-[var(--sidebar-nav-text)] hover:bg-sidebar-item-hover',
                  )}
                >
                  <span className="relative flex shrink-0">
                    {row.kind === 'group' ? (
                      <BotGroupSidebarAvatar
                        members={row.group.members}
                        group={row.group}
                        compact
                      />
                    ) : (
                      <BotAvatar bot={row.bot} size="strip" />
                    )}
                  </span>

                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex min-w-0 items-center gap-1.5">
                      {row.pinned ? (
                        <Pin
                          size={11}
                          aria-label={t('bots.list.pinned')}
                          className={cn('shrink-0', mutedClass)}
                        />
                      ) : null}
                      <span
                        title={row.name}
                        className={cn(
                          'min-w-0 truncate text-sm',
                          row.selected ||
                            (row.kind !== 'remote' && row.unreadCount > 0) ||
                            row.status === 'unread'
                            ? 'font-medium'
                            : 'font-normal',
                        )}
                      >
                        {row.name}
                      </span>
                      {row.kind === 'group' && row.isExternal ? <BotGroupExternalBadge /> : null}
                    </span>

                    {row.kind === 'remote' ? (
                      <BotConnectionStatus
                        inline
                        online={row.bot.online}
                        connectionKnown={row.bot.connectionKnown}
                        deviceName={row.deviceLabel}
                        quiet={row.quietOffline}
                        className={mutedClass}
                      />
                    ) : row.kind === 'local' && row.deviceLabel ? (
                      <span className={cn('min-w-0 truncate text-11 leading-normal', mutedClass)}>
                        {row.deviceLabel}
                      </span>
                    ) : null}
                  </span>

                  <RailBotStatusIndicator
                    status={row.status}
                    unreadCount={row.kind === 'remote' ? 0 : row.unreadCount}
                    mentioned={row.kind === 'group' ? row.mentioned : false}
                    group={row.kind === 'group'}
                    notificationMode={row.kind === 'group' ? row.notificationMode : undefined}
                  />
                </button>
              );
            })}
          </div>
        ) : !isLoading && !isError ? (
          <div className="px-2.5 py-4 text-center text-12 text-[var(--text-tertiary)]">
            {t('ccAgent.sidebar.railNav.noBots')}
          </div>
        ) : null}
      </div>

      <div className="mt-1 border-t border-sidebar-border pt-1">
        <button
          type="button"
          role="menuitem"
          onMouseEnter={() => preloadBotChatRoute('home')}
          onFocus={() => preloadBotChatRoute('home')}
          onClick={handleOpenBotsHome}
          className={cn(
            'flex h-8 w-full items-center justify-between gap-2 rounded-lg px-2.5 text-left text-12 font-medium',
            'text-[var(--text-secondary)] transition-colors hover:bg-sidebar-item-hover hover:text-foreground',
            'outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
          )}
        >
          <span className="truncate">{t('ccAgent.sidebar.railNav.allBots')}</span>
          <ChevronRight
            size={12}
            strokeWidth={2}
            className="shrink-0 text-[var(--text-tertiary)]"
            aria-hidden
          />
        </button>
      </div>
    </div>
  );
}
