import {
  mergeTeammateTaskStatus,
  resolveTeammateStatus,
  type TeammateStatus,
} from '@cindy/maker-shared/teammate-status';
import { useMobilePartnerTaskDoneAckMap } from './partnerTaskDoneAckStore';
import { deviceDisplayName } from '@/device-link/deviceName';
import { readWorkingPhase, type BotDmThreadSummary } from '@cindy/maker-shared';
import { Fragment, memo, useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { Pressable, View } from 'react-native';
import { ChevronDown, ChevronRight } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { resolveRemoteText } from '@cindy/device-link';
import { resolveChatRowPreview } from '@/chat/chatServerClient';
import { CLOUD_ROW_REVISION } from '@/chat/cloudCompanion';
import { RemoteCompanionAvatar } from '@/components/RemoteCompanionAvatar';
import { useAuth } from '@/auth/AuthContext';
import { isRemoteResourceUnread } from '@/device-link/remoteResourceCache';
import type { HostedRemoteCollectionItem, RemoteResourceHostTarget } from '@/device-link/remoteResources';
import { iconSize, iconStroke, spacing, useTheme } from '@/theme';
import { useReadingMultiplier } from '@/theme/ReadingScaleContext';
import { useWallpaper } from '@/theme/wallpaper';
import { BotGroupListRow, OFFLINE_AVATAR_OPACITY } from './BotGroupList';
import { resolveMobileBotGroupOuterState } from './botGroupOuterStatus';
import { orderedBotGroups } from './botGroupRemote';
import { CompanionListRow, COMPANION_ROW_AVATAR_SIZE, COMPANION_TRAILING_ACTION_STYLE } from './CompanionListRow';
import {
  isBotGroupRowActive,
  isTeammateRowActive,
  resolveSidebarActiveFill,
  teammateConversationSessionId,
  useHighlightedHomeSelection,
} from './HomeActiveSelectionContext';
import { HomeTeammateNestedTasks } from './HomeTeammateTasks';
import { HomeCompanionThreads } from './HomeCompanionThreads';
import { CompanionPinContextMenu } from './CompanionPinContextMenu';
import { SwipeableCompanionRow } from './SwipeableCompanionRow';
import type { SwipeRowRegistry } from './swipeRowRegistry';
import { TeammateStatusDot } from './TeammateStatusDot';
import { useRosterActivities, teammateAttention } from './useTeammateStatus';
import { isTopicLatest, teammateLatestAt, teammateUnread } from './teammateUnread';
import { comparePinnedTeammateRows, hostTeammatePinState, orderedTeammates, type TeammatePinState } from './teammateNavigation';
import { parseMobileMarkdownInlines } from './messageMarkdown';
import { TeammateGenerationLabel } from './TeammateGenerationLabel';
import type { MobileTeammateTasksSummary } from './teammateWorkspaceTasks';
import { useShownSelection } from './pendingOpen';
import type { RemoteSession } from './types';

interface TeammateListGroups {
  items: readonly HostedRemoteCollectionItem[];
  isOnline(host: RemoteResourceHostTarget): boolean;
  onSelect(item: HostedRemoteCollectionItem): void;
}

interface TeammateRowOptions {
  items: readonly HostedRemoteCollectionItem[];
  isOnline(host: RemoteResourceHostTarget): boolean;
  connectionState?(host: RemoteResourceHostTarget): boolean | null;
  quietPresence?(row: HostedRemoteCollectionItem): boolean;
  onSelect(item: HostedRemoteCollectionItem): void;
  groups?: TeammateListGroups;
  activities?: ReadonlyMap<string, string>;
  taskSummaries?: ReadonlyMap<string, MobileTeammateTasksSummary>;
  groupTaskSummaries?: ReadonlyMap<string, MobileTeammateTasksSummary>;
  teammateKeyForRow?(row: HostedRemoteCollectionItem): string;
  expandedTasksByKey?: Readonly<Record<string, boolean>>;
  onToggleTeammateTasks?(teammateKey: string, currentExpanded: boolean): void;
  onOpenTask?(session: RemoteSession): void;
  threads?: {
    active: boolean;
    refreshKey: number;
    onOpen(row: HostedRemoteCollectionItem, session: RemoteSession, thread: BotDmThreadSummary): void;
  };
  swipeRegistry?: SwipeRowRegistry;
  isPinned?(entry: TeammateListEntry): boolean;
  canPin?(entry: TeammateListEntry): boolean;
  onTogglePin?(entry: TeammateListEntry): void;
}

const NO_ROWS: readonly HostedRemoteCollectionItem[] = [];

export function conversationSessionId(row: HostedRemoteCollectionItem): string | null {
  const target = row.item.links.find(({ rel, target: link }) => rel === 'conversation' && link.kind === 'session')?.target;
  return target?.kind === 'session' ? target.sessionId : null;
}

export type TeammateListEntry = { kind: 'bot' | 'group'; row: HostedRemoteCollectionItem };

export function teammateRowState(row: HostedRemoteCollectionItem, input: {
  online: boolean; connected: boolean | null; quiet: boolean;
  activities: ReadonlyMap<string, string>; userId: string; language: string;
}) {
  const display = row.item.display;
  const generating = input.online && !!display.generation
    && display.teammateActivity?.phase !== 'needs-interaction' && input.activities.get(row.key) !== 'needs-interaction';
  const { attention, waiting } = teammateAttention(row, input.online, input.activities, input.language);
  const { unread, count: unreadCount } = teammateUnread(input.userId, row.host.deviceId, row.item.ref.id, display);
  const status = resolveTeammateStatus({ online: input.connected, quietOffline: input.quiet,
    unread: unread && unreadCount === undefined, waiting,
    failed: !!attention, working: generating, activities: [display.teammateActivity, { phase: input.activities.get(row.key) ?? '' }] });
  return { generating, attention, waiting, unread, unreadCount, status };
}

const UNPINNED: TeammatePinState = { pinned: false, pinnedAt: 0 };

export function useTeammateEntries(
  items: readonly HostedRemoteCollectionItem[],
  groups: readonly HostedRemoteCollectionItem[] | undefined,
  query = '',
  pinOf?: (entry: TeammateListEntry) => TeammatePinState,
) {
  const { i18n } = useTranslation();
  return useMemo<TeammateListEntry[]>(() => {
    const bots = orderedTeammates(items, query, i18n.language).map((row) => ({ kind: 'bot' as const, row }));
    const chats = groups ? orderedBotGroups(groups, query, i18n.language).map((row) => ({ kind: 'group' as const, row })) : [];
    const resolvePin = pinOf ?? ((entry: TeammateListEntry) => (entry.kind === 'bot' ? hostTeammatePinState(entry.row) : UNPINNED));
    return [...bots, ...chats].sort((a, b) => comparePinnedTeammateRows(a, b, resolvePin));
  }, [groups, items, pinOf, query, i18n.language]);
}

export function useTeammateRowRenderer({
  items, isOnline, connectionState, quietPresence, onSelect, groups, activities: provided,
  taskSummaries, groupTaskSummaries, teammateKeyForRow, expandedTasksByKey, onToggleTeammateTasks, onOpenTask, threads,
  swipeRegistry, isPinned, canPin, onTogglePin,
}: TeammateRowOptions) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const { user } = useAuth();
  const taskDoneAckByKey = useMobilePartnerTaskDoneAckMap(user?.id ?? '');
  const nestedToggleLabel = (expanded: boolean, awaitingCount: number) =>
    expanded
      ? t('devices.companions.collapseNested')
      : awaitingCount > 0
        ? t('devices.companions.needsResponse', { count: awaitingCount })
        : t('devices.companions.expandNested');
  const activeSelection = useHighlightedHomeSelection();
  const subscribed = useRosterActivities(provided ? NO_ROWS : items);
  const activities = provided ?? subscribed;
  const selection = useRef({ items, onSelect, onTogglePin });
  useLayoutEffect(() => { selection.current = { items, onSelect, onTogglePin }; }, [items, onSelect, onTogglePin]);
  const findBotRow = (key: string) => {
    const current = selection.current;
    for (let index = current.items.length - 1; index >= 0; index--) {
      const row = current.items[index];
      if (row.key === key) return row;
    }
    return null;
  };
  const select = useCallback((key: string) => {
    const row = findBotRow(key);
    if (row) selection.current.onSelect(row);
  }, []);
  const toggleBotPin = useCallback((key: string) => {
    const row = findBotRow(key);
    if (row) selection.current.onTogglePin?.({ kind: 'bot', row });
  }, []);
  const closeOpenSwipeRow = useCallback(() => {
    swipeRegistry?.closeOpenRow();
  }, [swipeRegistry]);
  const duplicateNames = useMemo(() => {
    const names = new Map<string, number>();
    for (const row of items) {
      const name = resolveRemoteText(row.item.display.title, i18n.language).normalize('NFKC').toLocaleLowerCase(i18n.language);
      names.set(name, (names.get(name) ?? 0) + 1);
    }
    return names;
  }, [items, i18n.language]);
  const deviceNameSources = useMemo(() => items.map(row => ({
    deviceId: row.host.deviceId, name: row.host.deviceName,
  })), [items]);
  const renderBot = (row: HostedRemoteCollectionItem, last: boolean) => {
    const display = row.item.display;
    const title = resolveRemoteText(display.title, i18n.language);
    const online = isOnline(row.host);
    const connected = connectionState ? connectionState(row.host) : online;
    const { generating, attention, waiting, unread, unreadCount, status: baseStatus } = teammateRowState(row, {
      online, connected, quiet: !!quietPresence?.(row), activities, userId: user?.id ?? '', language: i18n.language });
    const tmKey = teammateKeyForRow ? teammateKeyForRow(row) : undefined;
    const summary = tmKey && taskSummaries ? taskSummaries.get(tmKey) : undefined;
    const hasNestedTasks = Boolean(summary && summary.sidebarTasks.length > 0 && onOpenTask);
    const rootSessionId = threads && online && row.item.revision !== CLOUD_ROW_REVISION ? conversationSessionId(row) : null;
    const expandable = Boolean(tmKey && onToggleTeammateTasks && (hasNestedTasks || rootSessionId));
    const tasksExpanded = tmKey ? (expandedTasksByKey?.[tmKey] ?? false) : false;
    const ackKey = tmKey ?? JSON.stringify([row.host.deviceId, row.item.ref.id]);
    const taskDoneAck = { partnerKey: ackKey, acknowledgements: taskDoneAckByKey };
    const status = mergeTeammateTaskStatus(baseStatus, summary, 'bot', { taskDoneAck });
    const ownRunning = online && baseStatus === 'running';
    const ambiguous = (duplicateNames.get(title.normalize('NFKC').toLocaleLowerCase(i18n.language)) ?? 0) > 1;
    const timestamp = teammateLatestAt(display);
    const topicPreview = isTopicLatest(display) && display.topicPreview
      ? resolveRemoteText(display.topicPreview, i18n.language) : '';
    const nestedAwaitingCount = hasNestedTasks && summary ? summary.awaitingCount : 0;
    const rowActive = activeSelection.highlightSidebarSelection ? isTeammateRowActive(activeSelection, {
      botId: row.item.ref.id,
      deviceId: row.host.deviceId,
      conversationSessionId: teammateConversationSessionId(row),
    }) : undefined;
    const entry: TeammateListEntry = { kind: 'bot', row };
    const pinned = isPinned ? isPinned(entry) : hostTeammatePinState(row).pinned;
    const pinnable = Boolean(onTogglePin) && (canPin ? canPin(entry) : true);
    const rowEl = <TeammateRow rowKey={row.key} deviceId={row.host.deviceId} botId={row.item.ref.id}
      active={rowActive}
      title={title} device={ambiguous ? deviceDisplayName(row.host.deviceId, row.host.deviceName, deviceNameSources) : undefined}
      rawPreview={ownRunning ? '' : topicPreview
        || (display.preview || row.chatPreview ? resolveChatRowPreview(row, i18n.language) : '')}
      subtitle={display.subtitle ? resolveRemoteText(display.subtitle, i18n.language) : ''}
      avatarKind={display.avatar?.kind} avatarValue={display.avatar?.value}
      avatarFallback={display.avatar?.fallbackText} avatarColor={display.avatar?.color}
      running={ownRunning} phase={generating ? display.generation!.phase : ''}
      startedAt={generating ? display.generation!.startedAt : null}
      status={status}
      connected={connected} quiet={!!quietPresence?.(row)} attention={attention} waiting={waiting}
      unread={unread} unreadCount={unreadCount} timestamp={timestamp} last={last || (expandable && tasksExpanded)}
      pinned={pinned} swipeRegistry={swipeRegistry}
      nestedTasksKey={expandable ? tmKey : undefined}
      nestedToggleLabel={hasNestedTasks
        ? nestedToggleLabel(tasksExpanded, nestedAwaitingCount)
        : t(tasksExpanded ? 'devices.glance.showLess' : 'devices.glance.showMore')}
      nestedTasksExpanded={tasksExpanded}
      onToggleNestedTasks={expandable ? onToggleTeammateTasks : undefined}
      onSelect={select}
      onTogglePin={pinnable ? toggleBotPin : undefined} />;
    return (
      <Fragment key={`bot:${row.key}`}>
        {rowEl}
        {expandable && tmKey ? (
          <HomeTeammateNestedTasks
            teammateKey={tmKey}
            summary={summary}
            expanded={tasksExpanded}
            lastPartner={last}
            onOpenTask={onOpenTask}
          >
            {threads && rootSessionId ? (
              <HomeCompanionThreads
                key={rootSessionId}
                deviceId={row.host.deviceId}
                botId={row.item.ref.id}
                rootSessionId={rootSessionId}
                hasTasks={hasNestedTasks}
                active={threads.active}
                refreshKey={threads.refreshKey}
                onOpen={(session, thread) => threads.onOpen(row, session, thread)}
              />
            ) : null}
          </HomeTeammateNestedTasks>
        ) : null}
      </Fragment>
    );
  };
  return (entry: TeammateListEntry, last: boolean) => {
    if (entry.kind === 'bot' || !groups) return renderBot(entry.row, last);
    const groupId = entry.row.item.ref.id;
    const groupTaskKey = `group:${groupId}`;
    const groupSummary = groupTaskSummaries?.get(groupId);
    const hasGroupTasks = Boolean(groupSummary && groupSummary.sidebarTasks.length > 0 && onOpenTask);
    const groupTasksExpanded = expandedTasksByKey?.[groupTaskKey] ?? false;
    const groupAwaitingCount = hasGroupTasks && groupSummary ? groupSummary.awaitingCount : 0;
    const groupTitle = resolveRemoteText(entry.row.item.display.title, i18n.language);
    const groupOnline = groups.isOnline(entry.row.host);
    const groupStatus = mergeTeammateTaskStatus(
      resolveMobileBotGroupOuterState(entry.row, user?.id ?? '', groupOnline).status,
      groupSummary,
      'group',
    );
    const groupActive = activeSelection.highlightSidebarSelection ? isBotGroupRowActive(activeSelection, {
      groupId,
      deviceId: entry.row.host.deviceId,
    }) : undefined;
    const pinned = isPinned ? isPinned(entry) : false;
    const pinnable = Boolean(onTogglePin) && (canPin ? canPin(entry) : true);
    const toggleGroupPin = pinnable ? () => onTogglePin?.(entry) : undefined;
    return (
      <Fragment key={`group:${entry.row.key}`}>
        <SwipeableCompanionRow
          rowKey={`group:${entry.row.key}`}
          pinned={pinned}
          registry={swipeRegistry}
          onTogglePin={toggleGroupPin}
          enabled={Boolean(toggleGroupPin)}
          testID={`botGroups.swipe.${entry.row.host.deviceId}.${groupId}`}
          actionTestID={`botGroups.pin.${entry.row.host.deviceId}.${groupId}`}
        >
          <CompanionPinContextMenu
            pinned={pinned}
            enabled={Boolean(toggleGroupPin) && groupOnline}
            onTogglePin={toggleGroupPin}
            onBeforeOpen={closeOpenSwipeRow}
            testID={`botGroups.menu.${entry.row.host.deviceId}.${groupId}`}
          >
            {({ onLongPress }) => (
              <BotGroupListRow
                row={entry.row}
                online={groupOnline}
                active={groupActive}
                last={last || (hasGroupTasks && groupTasksExpanded)}
                pinned={pinned}
                statusOverride={groupStatus}
                trailingAction={
                  hasGroupTasks && onToggleTeammateTasks ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ expanded: groupTasksExpanded }}
                      accessibilityLabel={`${groupTitle}, ${nestedToggleLabel(groupTasksExpanded, groupAwaitingCount)}`}
                      onPress={() => onToggleTeammateTasks(groupTaskKey, groupTasksExpanded)}
                      style={COMPANION_TRAILING_ACTION_STYLE}
                      testID={`botGroups.tasksToggle.${entry.row.host.deviceId}.${groupId}`}
                    >
                      {groupTasksExpanded
                        ? <ChevronDown size={iconSize.sm} color={colors.textTertiary} strokeWidth={iconStroke.medium} />
                        : <ChevronRight size={iconSize.sm} color={colors.textTertiary} strokeWidth={iconStroke.medium} />}
                    </Pressable>
                  ) : undefined
                }
                onPress={() => groups.onSelect(entry.row)}
                onTogglePin={toggleGroupPin}
                onLongPress={onLongPress}
              />
            )}
          </CompanionPinContextMenu>
        </SwipeableCompanionRow>
        {hasGroupTasks && groupSummary && onOpenTask ? (
          <HomeTeammateNestedTasks
            teammateKey={groupTaskKey}
            summary={groupSummary}
            expanded={groupTasksExpanded}
            lastPartner={last}
            onOpenTask={onOpenTask}
          />
        ) : null}
      </Fragment>
    );
  };
}

interface TeammateRowProps {
  status: TeammateStatus;
  active?: boolean;
  rowKey: string; deviceId: string; botId: string; title: string; device?: string;
  rawPreview: string; subtitle: string;
  avatarKind?: string; avatarValue?: string; avatarFallback?: string; avatarColor?: string;
  running: boolean; phase: string; startedAt: number | null;
  connected: boolean | null; quiet: boolean; attention: string; waiting: boolean;
  unread: boolean; unreadCount?: number; timestamp?: number; last: boolean; pinned: boolean;
  swipeRegistry?: SwipeRowRegistry;
  nestedTasksKey?: string;
  nestedToggleLabel: string;
  nestedTasksExpanded?: boolean;
  onToggleNestedTasks?(teammateKey: string, currentExpanded: boolean): void;
  onSelect(key: string): void;
  onTogglePin?(key: string): void;
}

const TeammateAvatar = memo(RemoteCompanionAvatar);
const TeammateRow = memo(function TeammateRow({ rowKey, deviceId, botId, title, device, rawPreview, subtitle,
  avatarKind, avatarValue, avatarFallback, avatarColor, running, phase, startedAt,
  connected, quiet, attention, waiting, unread, unreadCount, timestamp, last, pinned, swipeRegistry,
  nestedTasksKey, nestedToggleLabel, nestedTasksExpanded = true, onToggleNestedTasks,
  onSelect, onTogglePin, status, active: selected }: TeammateRowProps) {
  const { t } = useTranslation();
  const { colors, mode } = useTheme();
  const readingMultiplier = useReadingMultiplier();
  const rowAvatarSize = readingMultiplier < 1
    ? Math.round(COMPANION_ROW_AVATAR_SIZE * readingMultiplier * 2) / 2
    : COMPANION_ROW_AVATAR_SIZE;
  const wallpaper = useWallpaper();
  const opens = { kind: 'companion', id: botId, deviceId } as const;
  const active = useShownSelection(selected, opens);
  const activeFill = active ? resolveSidebarActiveFill(colors, mode, wallpaper) : undefined;
  const preview = useMemo(() => rawPreview ? parseMobileMarkdownInlines(rawPreview)
    .map(inline => inline.type === 'image' ? inline.alt : inline.text).join('').replace(/\s+/g, ' ').trim() : '', [rawPreview]);
  const avatar = useMemo(() => avatarKind === undefined ? undefined : {
    kind: avatarKind, value: avatarValue ?? '', fallbackText: avatarFallback ?? '', color: avatarColor,
  }, [avatarKind, avatarValue, avatarFallback, avatarColor]);
  const press = useCallback(() => onSelect(rowKey), [onSelect, rowKey]);
  const toggleNested = useCallback(() => {
    if (nestedTasksKey && onToggleNestedTasks) {
      onToggleNestedTasks(nestedTasksKey, nestedTasksExpanded);
    }
  }, [nestedTasksExpanded, nestedTasksKey, onToggleNestedTasks]);
  const togglePin = useCallback(() => onTogglePin?.(rowKey), [onTogglePin, rowKey]);
  const closeOpenSwipeRow = useCallback(() => {
    swipeRegistry?.closeOpenRow();
  }, [swipeRegistry]);
  const summary = preview || subtitle.replace(/\s+/g, ' ').trim() || t('devices.companions.startChat');
  const workingCopy = running ? t(`devices.companions.working.${readWorkingPhase(phase) ?? 'processing'}`) : '';
  const connection = quiet ? '' : connected === false ? t('devices.resources.hostOffline')
    : connected === null ? t('devices.resources.connectionUnknown') : '';
  const prefix = waiting ? t('devices.companions.awaiting') : attention;
  const unreadLabel = unreadCount === undefined ? t('devices.companions.unread') : t('devices.detail.badge.unread', { count: unreadCount });
  const pinActionLabel = t(pinned ? 'devices.companions.unpin' : 'devices.companions.pin');
  return <SwipeableCompanionRow
    rowKey={`bot:${rowKey}`}
    pinned={pinned}
    registry={swipeRegistry}
    onTogglePin={onTogglePin ? togglePin : undefined}
    enabled={Boolean(onTogglePin)}
    testID={`teammates.swipe.${deviceId}.${botId}`}
    actionTestID={`teammates.pin.${deviceId}.${botId}`}
  >
    <CompanionPinContextMenu
      pinned={pinned}
      enabled={Boolean(onTogglePin)}
      onTogglePin={onTogglePin ? togglePin : undefined}
      onBeforeOpen={closeOpenSwipeRow}
      testID={`teammates.menu.${deviceId}.${botId}`}
    >
      {({ onLongPress }) => (
        <CompanionListRow testID={`teammates.item.${deviceId}.${botId}`}
          accessibilityLabel={[title, device, pinned ? t('devices.companions.pinned') : '', connection, prefix,
            status !== 'idle' && (status !== 'awaiting' || !waiting) ? t(`devices.companions.avatarStatus.${status}`) : '',
            running ? workingCopy : summary,
            unread ? unreadLabel : ''].filter(Boolean).join(', ')}
          accessibilityActions={onTogglePin ? [{ name: 'togglePin', label: pinActionLabel }] : undefined}
          onAccessibilityAction={onTogglePin ? (event) => {
            if (event.nativeEvent.actionName === 'togglePin') togglePin();
          } : undefined}
          avatar={<>
            <View style={connected === false && !quiet ? { opacity: OFFLINE_AVATAR_OPACITY } : undefined}>
              <TeammateAvatar avatar={avatar} deviceId={deviceId} name={title} online={connected === true} size={rowAvatarSize} framed />
            </View>
            <TeammateStatusDot status={status} cutoutColor={activeFill} />
          </>}
          title={title} pinned={pinned} device={device}
          trailing={{ kind: 'time', timestamp }}
          trailingAction={nestedTasksKey && onToggleNestedTasks ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: nestedTasksExpanded }}
              accessibilityLabel={`${title}, ${nestedToggleLabel}`}
              onPress={toggleNested}
              style={COMPANION_TRAILING_ACTION_STYLE}
              testID={`teammates.tasksToggle.${deviceId}.${botId}`}
            >
              {nestedTasksExpanded
                ? <ChevronDown size={iconSize.sm} color={colors.textTertiary} strokeWidth={iconStroke.medium} />
                : <ChevronRight size={iconSize.sm} color={colors.textTertiary} strokeWidth={iconStroke.medium} />}
            </Pressable>
          ) : undefined}
          preview={running ? <TeammateGenerationLabel deviceId={deviceId} botId={botId} generation={{ phase, startedAt }} />
            : connection ? `${connection} · ${summary}` : summary}
          previewTone={connection ? 'tertiary' : 'secondary'}
          previewPrefix={connection ? undefined : prefix || undefined}
          previewPrefixTestID={attention ? 'teammate.attention' : undefined}
          unread={unread && unreadCount !== undefined} unreadCount={unreadCount} unreadLabel={unreadLabel}
          active={active} selected={selected} opens={opens}
          last={last} onPress={press} onLongPress={onLongPress} />
      )}
    </CompanionPinContextMenu>
  </SwipeableCompanionRow>;
});
