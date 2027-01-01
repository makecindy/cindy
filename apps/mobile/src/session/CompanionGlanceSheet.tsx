import { isTaskListSession } from '@cindy/maker-shared/session-identity';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, Linking, View } from 'react-native';
import { Check, ChevronDown, ChevronRight, ChevronUp, Monitor, ScanSearch, X } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import type { BotDelegationListResult } from '@cindy/maker-shared/botDelegation';
import { BOT_GROUP_REMOTE_COLLECTION_ID } from '@cindy/maker-shared/botGroupChat';
import { prNumberLabel, prStatusKey, sessionPrUrl } from '@cindy/maker-shared';
import { isAccessRevokedRemoteError } from '@cindy/maker-shared/device-link-contract';
import { taskInboxWakeAt } from '@cindy/maker-shared/live-task-priority';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import { inboxAutoRuns } from '@cindy/maker-shared/session-list';
import { teammateFolderName, teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';
import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import type { RemoteResource } from '@cindy/device-link';
import { useAuth } from '@/auth/AuthContext';
import { Text } from '@/components/AppText';
import { FileTypeIcon } from '@/components/FileTypeIcon';
import { RemoteCompanionAvatar } from '@/components/RemoteCompanionAvatar';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import { readRemoteCollectionCache, remoteResourceConnectionState } from '@/device-link/remoteResourceAvailability';
import { NativePullDownMenu } from '@/platform/chrome/NativePullDownMenu';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { CompanionSheet } from './CompanionSheet';
import { companionGlanceOutputs } from './companionProfileData';
import {
  useCompanionGlanceSectionCollapsed,
  type CompanionGlanceSectionId,
} from './companionGlanceSectionPrefs';
import { useRemoteCompanionQuery } from './useRemoteCompanionQuery';

import { useCloudCompanionHome } from '@/chat/useCloudCompanion';
import { remoteSessionStore, useRemoteHomeSessions } from './remoteSessionStore';
import { taskTeammateKey, isTeammateTask } from './teammateTaskSource';
import type { RemoteSession } from './types';
import type { RemoteSessionScheduleInfo } from './sessionList';
import { useRemoteProjectAliases } from './remoteProjectAliases';
import { loadDeviceSessionScheduleIndex } from './scheduleIndex';
import { useRemoteScheduleEventSnapshot } from '@/scheduler/remoteScheduleEvents';
import { useHomeSessionPr } from './HomeSessionInfoMeta';
import type { HomeSessionPrInfo } from './homeSessionPrStore';
import { prStatusVisual } from './prStatusVisual';
import { readTeammateTasks } from './readTeammateTasks';
import { MobileTaskStatusGlyph, mobileTaskStatusLabelKey } from './HomeTeammateTasks';
import {
  classifyMobileTeammateTasks,
  collectMobileGroupAssistantSessions,
  collectMobileOrcaLeadFollowingKeys,
  createMobileTeammateKeyResolver,
  mobileSessionIdentityKey,
  type MobileTeammateTaskItem,
} from './teammateWorkspaceTasks';

const TASK_PREVIEW = 5;
const OUTPUT_PREVIEW = 3;
const CINDY_BOT_ID = 'cindy-default';
const HEADER_AVATAR = 56;
const ICON_COLUMN = 26;
const ICON_GLYPH = 22;
const ROW_GAP = spacing.md + 2;
const PRESENCE_DOT = 8;



export function CompanionGlanceSheet({
  visible, onClose, name, avatar, botId, deviceId, deviceName, sessionId, online, cloudHome,
  onOpenTask, onOpenCindy, onSwitchHome,
}: {
  visible: boolean;
  onClose(): void;
  name: string;
  avatar: RemoteResource['display']['avatar'];
  botId: string;
  deviceId: string;
  deviceName: string;
  sessionId: string;
  online: boolean;
  cloudHome: boolean;
  onOpenTask(sessionId: string, deviceId?: string): void;
  onOpenCindy(hosted: HostedRemoteCollectionItem): void;
  onSwitchHome(): void;
}) {
  const styles = useThemedStyles(makeStyles);
  const { accountGeneration } = useAuth();
  const [closedVersion, setClosedVersion] = useState(0);
  const pending = useRef<(() => void) | null>(null);
  const afterClose = (action: () => void) => { pending.current = action; onClose(); };
  return <CompanionSheet visible={visible} onClose={onClose} title="" contentScrolls testID="companion.glance"
    onClosed={() => { setClosedVersion(value => value + 1); const action = pending.current; pending.current = null; action?.(); }}>
    <ScrollView contentContainerStyle={styles.content}>
      <View style={styles.header}>
        <RemoteCompanionAvatar avatar={avatar} name={name} deviceId={deviceId} online={online} size={HEADER_AVATAR} framed />
        <Text numberOfLines={1} style={styles.headerName}>{name}</Text>
      </View>
      <Computers key={`${deviceId}:${closedVersion}`} botId={botId} deviceId={deviceId} deviceName={deviceName} online={online} cloudHome={cloudHome}
        onOpenCindy={hosted => afterClose(() => onOpenCindy(hosted))} onSwitchHome={() => afterClose(onSwitchHome)} />
      {visible ? <Activity key={`${accountGeneration}:${deviceId}:${botId}`} botId={botId} deviceId={deviceId} deviceName={deviceName} sessionId={sessionId} online={online}
        onOpenTask={(taskId, taskDeviceId) => afterClose(() => onOpenTask(taskId, taskDeviceId))} /> : null}
    </ScrollView>
  </CompanionSheet>;
}

function Section({ label, children, action }: { label: string; children: ReactNode; action?: ReactNode }) {
  const styles = useThemedStyles(makeStyles);
  return <View style={styles.section}>
    <View style={styles.sectionHeading}><Text style={styles.sectionLabel}>{label}</Text>{action}</View>
    <View style={styles.card}>{children}</View>
  </View>;
}

function CollapsibleSection({
  sectionId,
  label,
  count,
  hint,
  children,
}: {
  sectionId: CompanionGlanceSectionId;
  label: string;
  count: number;
  hint?: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { collapsed, toggle } = useCompanionGlanceSectionCollapsed(sectionId);
  const Chevron = collapsed ? ChevronRight : ChevronDown;
  return (
    <View style={collapsed ? styles.sectionCollapsed : styles.section} testID={`companion.glance.section.${sectionId}`}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: !collapsed }}
        accessibilityLabel={t(collapsed ? 'devices.list.a11y.expand' : 'devices.list.a11y.collapse', { title: label })}
        onPress={toggle}
        style={({ pressed }) => [styles.collapsibleHeading, pressed && styles.collapsibleHeadingPressed]}
        testID={`companion.glance.section.${sectionId}.toggle`}
      >
        <View style={styles.collapsibleHeadingLeft}>
          <Text style={styles.collapsibleSectionLabel} numberOfLines={1}>{label}</Text>
          <Chevron size={iconSize.sm} strokeWidth={iconStroke.medium} color={colors.textTertiary} />
        </View>
        <Text style={styles.sectionCount} numberOfLines={1}>{count}</Text>
      </Pressable>
      {collapsed ? null : (
        <View style={styles.card}>
          {hint ? (
            <>
              <Text style={styles.sectionHint} testID={`companion.glance.section.${sectionId}.hint`}>{hint}</Text>
              <View style={styles.divider} />
            </>
          ) : null}
          {children}
        </View>
      )}
    </View>
  );
}

function joinRows(rows: ReactNode[], inset: boolean, styles: ReturnType<typeof makeStyles>): ReactNode[] {
  return rows.flatMap((row, index) => index === 0 ? [row]
    : [<View key={`divider-${index}`} style={[styles.divider, inset && styles.dividerInset]} />, row]);
}

function Row({ icon, title, meta, inlineMeta = false, trailing, muted = false, onPress, testID, accessibilityLabel }: {
  icon?: ReactNode; title: string; meta?: string; inlineMeta?: boolean; trailing?: ReactNode; muted?: boolean; onPress?(): void; testID?: string; accessibilityLabel?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const body = <>
    {icon ? <View style={styles.icon}>{icon}</View> : null}
    <View style={[styles.rowText, inlineMeta && styles.inlineText]}>
      <Text numberOfLines={1} style={[styles.rowTitle, inlineMeta && styles.inlineTitle, muted && styles.rowTitleMuted]}>{title}</Text>
      {meta ? <Text numberOfLines={1} style={[styles.rowMeta, inlineMeta && styles.inlineMeta]}>{meta}</Text> : null}
    </View>
    {trailing ? <View style={styles.trailing}>{trailing}</View> : null}
  </>;
  if (!onPress) return <View style={[styles.row, inlineMeta && styles.compactRow]} testID={testID}>{body}</View>;
  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? (meta ? `${title}, ${meta}` : title)} onPress={onPress}
    style={({ pressed }) => [styles.row, inlineMeta && styles.compactRow, pressed && styles.rowPressed]} testID={testID}>{body}</Pressable>;
}

function FoldRow({ label, open, inset, onPress, testID }: { label: string; open: boolean; inset: boolean; onPress(): void; testID?: string }) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const Icon = open ? ChevronUp : ChevronDown;
  return <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={onPress}
    style={({ pressed }) => [styles.row, inset && styles.foldInset, pressed && styles.rowPressed]} testID={testID}>
    <Text style={styles.foldLabel}>{label}</Text>
    <Icon size={iconSize.lg} strokeWidth={iconStroke.regular} color={colors.textTertiary} />
  </Pressable>;
}

function Computers({ botId, deviceId, deviceName, online, cloudHome, onOpenCindy, onSwitchHome }: {
  botId: string; deviceId: string; deviceName: string; online: boolean; cloudHome: boolean;
  onOpenCindy(hosted: HostedRemoteCollectionItem): void; onSwitchHome(): void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { user, accountGeneration } = useAuth();
  const { status, getPresenceAvailability, presenceVersion } = useDeviceLink();
  const [showOthers, setShowOthers] = useState(false);
  const copies = useMemo(() => {
    if (cloudHome || botId !== CINDY_BOT_ID) return [];
    return readRemoteCollectionCache(`${user?.id ?? ''}:${accountGeneration}`, 'teammates')
      .filter(row => row.item.ref.kind === 'bot' && row.item.ref.id === CINDY_BOT_ID && row.host.deviceId !== deviceId)
      .map(row => ({ row, online: remoteResourceConnectionState(status, getPresenceAvailability(row.host.deviceId)) === true }));
  }, [accountGeneration, botId, cloudHome, deviceId, getPresenceAvailability, presenceVersion, status, user?.id]);
  const onlineCopies = copies.filter(copy => copy.online);
  const offlineCopies = copies.filter(copy => !copy.online);
  const monitor = (state: 'here' | 'online' | 'offline') => <View>
    <Monitor size={ICON_GLYPH} strokeWidth={iconStroke.regular} color={state === 'offline' ? colors.textTertiary : colors.textSecondary} />
    {state === 'here' && online ? <View style={styles.presence} /> : null}
  </View>;
  const rows: ReactNode[] = [
    <Row key="current" icon={monitor('here')} title={deviceName} meta={online ? t('devices.glance.runningHere') : t('devices.glance.offline')} inlineMeta
      trailing={<Check size={iconSize.lg} strokeWidth={iconStroke.medium} color={colors.textPrimary} />} testID="companion.glance.computer.current" />,
  ];
  if (showOthers) rows.push(
    ...onlineCopies.map(copy => <Row key={copy.row.key} icon={monitor('online')} title={copy.row.host.deviceName} meta={t('devices.glance.online')} inlineMeta
      onPress={() => onOpenCindy(copy.row)} testID={`companion.glance.computer.${copy.row.host.deviceId}`} />),
    ...offlineCopies.map(copy => <Row key={copy.row.key} icon={monitor('offline')} title={copy.row.host.deviceName}
      meta={t('devices.glance.offline')} inlineMeta muted />),
  );
  if (copies.length > 0) rows.push(<FoldRow key="more" inset
    label={showOthers ? t('devices.glance.showLess') : `${t('devices.glance.showMore')} (${copies.length})`}
    open={showOthers} onPress={() => setShowOthers(value => !value)} testID="companion.glance.computer.more" />);
  if (cloudHome && online) rows.push(<FoldRow key="switch" inset label={t('devices.cloudCompanion.switchAction')} open={false}
    onPress={onSwitchHome} testID="companion.glance.computer.switch" />);
  return <Section label={t('devices.glance.computers')}>{joinRows(rows, true, styles)}</Section>;
}

function Outputs({ botId, deviceId, sessionId, online, onOpenTask, prs }: {
  botId: string; deviceId: string; sessionId: string; online: boolean; onOpenTask(sessionId: string): void; prs: HomeSessionPrInfo[];
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [showAll, setShowAll] = useState(false);
  const { value } = useRemoteCompanionQuery<BotDelegationListResult>(deviceId, 'maker:bot-delegations:list', [sessionId], { enabled: online && !!sessionId });
  const files = useMemo(() => companionGlanceOutputs(value, botId), [botId, value]);
  const outputs = [
    ...files.map(file => ({ kind: 'file' as const, key: `file:${file.key}`, at: file.at, file })),
    ...prs.map(pr => ({ kind: 'pr' as const, key: `pr:${prStatusKey(pr.ref)}`, at: pr.ref.lastSeenAt, pr })),
  ].sort((a, b) => b.at - a.at || a.key.localeCompare(b.key));
  if (outputs.length === 0) return null;
  const rows: ReactNode[] = (showAll ? outputs : outputs.slice(0, OUTPUT_PREVIEW)).map(output => output.kind === 'pr'
    ? <PrOutput key={output.key} pr={output.pr} /> : <Row key={output.key}
      icon={<FileTypeIcon name={output.file.name} size={ICON_GLYPH} color={colors.textSecondary} />} title={output.file.name} inlineMeta
      onPress={() => onOpenTask(output.file.childSessionId)} testID="companion.glance.output" />);
  if (outputs.length > OUTPUT_PREVIEW) rows.push(<FoldRow key="more" inset label={showAll ? t('devices.glance.showLess') : t('devices.glance.showMore')}
    open={showAll} onPress={() => setShowAll(value => !value)} testID="companion.glance.output.more" />);
  return <CollapsibleSection sectionId="outputs" label={t('devices.glance.outputs')} count={outputs.length}>{joinRows(rows, true, styles)}</CollapsibleSection>;
}

function Activity({ botId, deviceId, deviceName, sessionId, online, onOpenTask }: {
  botId: string; deviceId: string; deviceName: string; sessionId: string; online: boolean;
  onOpenTask(id: string, deviceId?: string): void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const cached = useRemoteHomeSessions();
  const { user, accountGeneration } = useAuth();
  const cloud = useCloudCompanionHome(false);
  const hosts = new Map([[deviceId, deviceName]]);
  const cloudIds = new Set(cloud.actors.filter(actor => actor.kind === 'bot').map(actor => actor.externalId));
  const cindyIds = new Set(cloud.cindyIds);
  const target = taskTeammateKey(botId, deviceId, cloudIds, cindyIds);
  const cacheScope = `${user?.id ?? ''}:${accountGeneration}`;
  const roster = readRemoteCollectionCache(cacheScope, 'teammates');
  const groups = readRemoteCollectionCache(cacheScope, BOT_GROUP_REMOTE_COLLECTION_ID);
  const projectAliases = useRemoteProjectAliases();
  const { status, getPresenceAvailability, presenceVersion } = useDeviceLink();
  for (const row of roster) {
    if (row.item.ref.kind === 'bot' && taskTeammateKey(row.item.ref.id, row.host.deviceId, cloudIds, cindyIds) === target)
      hosts.set(row.host.deviceId, row.host.deviceName);
  }
  const [snapshots, setSnapshots] = useState<Record<string, RemoteSession[]>>({});
  const receiveTasks = useCallback((host: string, rows: RemoteSession[]) =>
    setSnapshots(previous => ({ ...previous, [host]: rows })), []);
  const hostIdsKey = JSON.stringify([...hosts.keys()]);
  const sessions = useMemo(() => {
    const visibleHosts = new Set(JSON.parse(hostIdsKey) as string[]);
    return [...cached.filter(row => !snapshots[row.deviceLinkDeviceId ?? '']),
      ...Object.entries(snapshots).filter(([host]) => visibleHosts.has(host)).flatMap(([, rows]) => rows)];
  }, [cached, snapshots, hostIdsKey]);
  const tasks = useMemo(() => {
    const cloudIds = new Set(cloud.actors.filter(actor => actor.kind === 'bot').map(actor => actor.externalId));
    const cindyIds = new Set(cloud.cindyIds);
    const target = taskTeammateKey(botId, deviceId, cloudIds, cindyIds);
    const expectedFolder = teammateFolderName(botId);
    const { isExplicitPartnerSession } = createMobileTeammateKeyResolver({ teammates: roster, cloudIds, cindyIds });
    const eligible = sessions.filter(task =>
      isTaskListSession(task) && task.id !== sessionId &&
      (task.status === 'active' || task.status === 'archived'),
    );
    const { claimedByGroup } = collectMobileGroupAssistantSessions(eligible, groups, isExplicitPartnerSession);
    return eligible.filter(task => {
      if (claimedByGroup.has(mobileSessionIdentityKey(task))) return false;
      const taskDeviceId = task.deviceLinkDeviceId ?? '';
      if (isTeammateTask(task) && task.companion?.id) {
        if (taskTeammateKey(task.companion.id, taskDeviceId, cloudIds, cindyIds) === target) return true;
      }
      const folder = teammateFolderOfProjectPath(sessionProjectDirectory(task));
      if (folder !== null && folder === expectedFolder) {
        if (taskTeammateKey(botId, taskDeviceId, cloudIds, cindyIds) === target) return true;
      }
      const creator = task.taskTeammate?.id ?? task.createdBySession?.botId;
      if (!creator) return false;
      const ownerDeviceId = task.createdBySession?.deviceId ?? taskDeviceId;
      return taskTeammateKey(creator, ownerDeviceId, cloudIds, cindyIds) === target
        || taskTeammateKey(creator, taskDeviceId, cloudIds, cindyIds) === target;
    }).sort((a, b) => Date.parse(getSessionListActivityAt(b) ?? '') - Date.parse(getSessionListActivityAt(a) ?? ''));
  }, [sessions, cloud.actors, cloud.cindyIds, botId, deviceId, sessionId, roster, groups]);
  const prTasks = useMemo(() => tasks.slice(0, 30), [tasks]);
  const [schedules, setSchedules] = useState<ReadonlyMap<string, ReadonlyMap<string, RemoteSessionScheduleInfo>>>(() => new Map());
  const receiveSchedules = useCallback((id: string, index: ReadonlyMap<string, RemoteSessionScheduleInfo>) => {
    setSchedules(previous => previous.get(id) === index ? previous : new Map(previous).set(id, index));
  }, []);
  const scheduleHosts = new Set(tasks.flatMap(task => task.deviceLinkDeviceId ? [task.deviceLinkDeviceId] : []));
  if (tasks.some(task => task.orcaRole === 'lead')) {
    for (const row of cached) {
      if (row.orcaRole === 'worker' && row.deviceLinkDeviceId) scheduleHosts.add(row.deviceLinkDeviceId);
    }
  }
  const isDeviceOnline = useCallback((id: string) => {
    void presenceVersion;
    return id === deviceId ? online :
      remoteResourceConnectionState(status, getPresenceAvailability(id)) !== false;
  }, [deviceId, online, status, getPresenceAvailability, presenceVersion]);
  const [allActive, setAllActive] = useState(false);
  const [allChannels, setAllChannels] = useState(false);
  const [allSnoozed, setAllSnoozed] = useState(false);
  const [allArchived, setAllArchived] = useState(false);
  const statusVersion = useSyncExternalStore(
    remoteSessionStore.subscribeHomeStatus,
    () => (remoteSessionStore as { getHomeStatusVersion?: () => number }).getHomeStatusVersion?.() ?? 0,
  );
  const getAutoRuns = useCallback((task: RemoteSession) =>
    inboxAutoRuns(schedules.get(task.deviceLinkDeviceId ?? '')?.get(task.id)), [schedules]);
  const [wakeRevision, setWakeRevision] = useState(0);
  useEffect(() => {
    const now = Date.now();
    const next = Math.min(...tasks.map(task => taskInboxWakeAt(task, getAutoRuns(task), now)));
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => setWakeRevision(revision => revision + 1), Math.min(2_147_483_647, Math.max(1, next - now)));
    return () => clearTimeout(timer);
  }, [tasks, getAutoRuns, wakeRevision]);
  const taskSummary = useMemo(
    () => {
      void statusVersion;
      void wakeRevision;
      const runningIds = new Set<string>();
      const hasActiveFollowUp = (id: string, host?: string | null) => !!host && schedules.get(host)?.get(id)?.hasActiveFollowUp === true;
      const orcaLeadFollowingKeys = collectMobileOrcaLeadFollowingKeys([...cached, ...tasks], hasActiveFollowUp);
      const storeWithRunning = remoteSessionStore as {
        isSessionRunning?: (id: string, devId?: string) => boolean;
        isSessionStarting?: (id: string) => boolean;
        getPendingInteractions?: (id: string, devId?: string) => unknown[];
      };
      for (const task of tasks) {
        if (storeWithRunning.isSessionStarting?.(task.id) ||
            storeWithRunning.isSessionRunning?.(task.id, task.deviceLinkDeviceId ?? undefined) ||
            schedules.get(task.deviceLinkDeviceId ?? '')?.get(task.id)?.running) {
          runningIds.add(task.id);
        }
      }
      return classifyMobileTeammateTasks(
        tasks,
        {
          runningSessionIds: runningIds,
          getLiveActivity: (id, devId) => storeWithRunning.isSessionStarting?.(id)
            ? null : remoteSessionStore.getSessionLiveActivity(id, devId) ?? null,
          hasPendingInteraction: (id) =>
            (storeWithRunning.getPendingInteractions?.(id)?.length ?? 0) > 0,
          isDeviceOnline,
          isFollowing: (task) => hasActiveFollowUp(task.id, task.deviceLinkDeviceId),
          getAutoRuns,
          inboxContext: { projectAliases, orcaLeadFollowingKeys },
        },
        Date.now(),
        { historyLimit: 30 },
      );
    },
    [tasks, cached, statusVersion, schedules, getAutoRuns, wakeRevision, projectAliases, isDeviceOnline],
  );
  const [results, setResults] = useState<Record<string, HomeSessionPrInfo | null>>({});
  const receive = useCallback((id: string, value: HomeSessionPrInfo | null) =>
    setResults(previous => previous[id] === value ? previous : { ...previous, [id]: value }), []);
  const prs = useMemo(() => {
    const unique = new Map<string, HomeSessionPrInfo>();
    const values = prTasks.flatMap(task => { const value = results[taskKey(task)]; return value ? [value, ...(value.additional ?? [])] : []; }).filter((value): value is HomeSessionPrInfo => !!value)
      .sort((a, b) => b.ref.lastSeenAt - a.ref.lastSeenAt);
    for (const value of values) if (!unique.has(prStatusKey(value.ref))) unique.set(prStatusKey(value.ref), value);
    return [...unique.values()];
  }, [results, prTasks]);
  const renderTaskRow = (item: MobileTeammateTaskItem) => (
    <RecentTask
      key={taskKey(item.session)}
      item={item}
      onOpen={() => onOpenTask(item.session.id, item.session.deviceLinkDeviceId)}
    />
  );
  const activeVisible = allActive ? taskSummary.sidebarTasks : taskSummary.sidebarTasks.slice(0, TASK_PREVIEW);
  const activeRows = activeVisible.map(renderTaskRow);
  const idleChannelTasks = useMemo(
    () => taskSummary.channelTasks.filter(item => item.bucket === null),
    [taskSummary.channelTasks],
  );
  const channelsVisible = allChannels ? idleChannelTasks : idleChannelTasks.slice(0, TASK_PREVIEW);
  const channelRows = channelsVisible.map(renderTaskRow);
  const snoozedVisible = allSnoozed ? taskSummary.snoozed : taskSummary.snoozed.slice(0, TASK_PREVIEW);
  const snoozedRows = snoozedVisible.map(renderTaskRow);
  const archivedVisible = allArchived ? taskSummary.archived : taskSummary.archived.slice(0, TASK_PREVIEW);
  const archivedRows = archivedVisible.map(renderTaskRow);
  return <>
    {[...hosts].map(([id, name]) => <TaskReader key={id} deviceId={id} deviceName={name} receive={receiveTasks} />)}
    {[...scheduleHosts].filter(isDeviceOnline).map(id => <TaskScheduleReader key={id} deviceId={id} receive={receiveSchedules} />)}
    {prTasks.map(task => <PrReader key={taskKey(task)} task={task} receive={receive} />)}
    {activeRows.length ? (
      <CollapsibleSection sectionId="active" label={t('devices.glance.recentTasks')} count={taskSummary.sidebarTasks.length} hint={t('devices.glance.activeTasksHint')}>
        {joinRows(activeRows, true, styles)}
        {taskSummary.sidebarTasks.length > TASK_PREVIEW ? (
          <FoldRow
            inset
            label={t(allActive ? 'devices.glance.showLess' : 'devices.glance.showMore')}
            open={allActive}
            onPress={() => setAllActive(value => !value)}
            testID="companion.glance.active.more"
          />
        ) : null}
      </CollapsibleSection>
    ) : null}
    {snoozedRows.length ? (
      <CollapsibleSection sectionId="snoozed" label={t('devices.list.menu.inbox.snoozed')} count={taskSummary.snoozed.length}>
        {joinRows(snoozedRows, true, styles)}
        {taskSummary.snoozed.length > TASK_PREVIEW ? (
          <FoldRow
            inset
            label={t(allSnoozed ? 'devices.glance.showLess' : 'devices.glance.showMore')}
            open={allSnoozed}
            onPress={() => setAllSnoozed(value => !value)}
            testID="companion.glance.snoozed.more"
          />
        ) : null}
      </CollapsibleSection>
    ) : null}
    {archivedRows.length ? (
      <CollapsibleSection sectionId="archived" label={t('devices.list.menu.status.archived')} count={taskSummary.archived.length}>
        {joinRows(archivedRows, true, styles)}
        {taskSummary.archived.length > TASK_PREVIEW ? (
          <FoldRow
            inset
            label={t(allArchived ? 'devices.glance.showLess' : 'devices.glance.showMore')}
            open={allArchived}
            onPress={() => setAllArchived(value => !value)}
            testID="companion.glance.tasks.more"
          />
        ) : null}
      </CollapsibleSection>
    ) : null}
    {channelRows.length ? (
      <CollapsibleSection sectionId="channels" label={t('devices.glance.channelSessions')} count={idleChannelTasks.length}>
        {joinRows(channelRows, true, styles)}
        {idleChannelTasks.length > TASK_PREVIEW ? (
          <FoldRow
            inset
            label={t(allChannels ? 'devices.glance.showLess' : 'devices.glance.showMore')}
            open={allChannels}
            onPress={() => setAllChannels(value => !value)}
            testID="companion.glance.channels.more"
          />
        ) : null}
      </CollapsibleSection>
    ) : null}
    <Outputs botId={botId} deviceId={deviceId} sessionId={sessionId} online={online} onOpenTask={id => onOpenTask(id, deviceId)} prs={prs} />
  </>;
}

const taskKey = (task: RemoteSession) => JSON.stringify([task.deviceLinkDeviceId, task.id]);

function TaskReader({ deviceId, deviceName, receive }: {
  deviceId: string; deviceName: string; receive(host: string, rows: RemoteSession[]): void;
}) {
  const { invoke, connectionEpoch } = useDeviceLink();
  const { accountGeneration } = useAuth();
  const { value, cause } = useRemoteCompanionQuery<RemoteSession[]>(deviceId, 'local-db:sessions:list', [200, 'all', { fresh: true }], {
    refreshIntervalMs: 30_000,
  });
  useEffect(() => {
    if (isAccessRevokedRemoteError(cause)) { receive(deviceId, []); return; }
    if (!Array.isArray(value)) return;
    let disposed = false;
    void readTeammateTasks({ invoke, deviceId, deviceName, sessions: value, previous: remoteSessionStore.getHomeSessions(),
      scope: JSON.stringify([accountGeneration, connectionEpoch, deviceId]), status: 'all', limit: 200, current: () => !disposed,
    }).then(rows => {
      if (!disposed) receive(deviceId, rows.map(row => ({ ...row, deviceLinkDeviceId: deviceId, deviceLinkDeviceName: deviceName })));
    }).catch(error => {
      if (!disposed && isAccessRevokedRemoteError(error)) receive(deviceId, []);
    });
    return () => { disposed = true; };
  }, [value, cause, invoke, accountGeneration, connectionEpoch, deviceId, deviceName, receive]);
  return null;
}

function TaskScheduleReader({ deviceId, receive }: {
  deviceId: string;
  receive(id: string, index: ReadonlyMap<string, RemoteSessionScheduleInfo>): void;
}) {
  const { invoke, connectionEpoch } = useDeviceLink();
  const { version } = useRemoteScheduleEventSnapshot(deviceId);
  useEffect(() => {
    let active = true;
    void loadDeviceSessionScheduleIndex(deviceId, invoke, () => active).then(index => {
      if (active) receive(deviceId, index);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [deviceId, invoke, connectionEpoch, version, receive]);
  return null;
}

function PrReader({ task, receive }: { task: RemoteSession; receive(id: string, value: HomeSessionPrInfo | null): void }) {
  const value = useHomeSessionPr(task.deviceLinkDeviceId, task.id, true, task.updatedAt, true, true);
  const key = taskKey(task);
  useEffect(() => receive(key, value), [receive, key, value]);
  return null;
}

function RecentTask({ item, onOpen }: { item: MobileTeammateTaskItem; onOpen(): void }) {
  const { t } = useTranslation();
  const title = item.session.title?.trim() || t('devices.list.unnamedTitle');
  const statusLabelKey = mobileTaskStatusLabelKey(item.status, item.unreadDone);
  const statusLabel = statusLabelKey ? t(statusLabelKey) : null;
  return (
    <Row
      icon={<MobileTaskStatusGlyph status={item.status} unread={item.unreadDone} size={iconSize.md} />}
      title={title}
      accessibilityLabel={[title, statusLabel].filter(Boolean).join(', ')}
      inlineMeta
      onPress={onOpen}
      testID="companion.glance.task"
    />
  );
}

function PrOutput({ pr }: { pr: HomeSessionPrInfo }) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const [failed, setFailed] = useState(false);
  const visual = prStatusVisual(
    pr.status?.ok ? pr.status.status : null,
    colors,
    pr.status?.ok ? pr.status.conflicts : null,
  );
  return (
    <>
      <Row
        icon={
          <visual.Icon size={ICON_GLYPH} color={visual.color} strokeWidth={iconStroke.regular} />
        }
        title={
          (pr.status?.ok ? pr.status.title?.trim() : undefined) ||
          `${pr.ref.owner}/${pr.ref.repo} ${prNumberLabel(pr.ref)}`
        }
        inlineMeta
        onPress={() => {
          setFailed(false);
          void Linking.openURL(sessionPrUrl(pr.ref)).catch(() => setFailed(true));
        }}
        testID="companion.glance.pr"
      />
      {failed ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {t('devices.glance.openFailed')}
        </Text>
      ) : null}
    </>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  sectionHeading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  unreadDot: { width: 6, height: 6, borderRadius: radius.pill, backgroundColor: colors.statusDone },
  content: { paddingBottom: spacing.xxl },
  header: { flexDirection: 'row', alignItems: 'center', gap: ROW_GAP, paddingTop: spacing.sm, paddingBottom: spacing.lg, paddingHorizontal: spacing.xs },
  headerName: { flex: 1, color: colors.textPrimary, fontSize: typeScale.title, lineHeight: lineHeight.title, fontWeight: fontWeight.semibold },
  section: { marginBottom: spacing.lg },
  sectionCollapsed: { marginBottom: spacing.sm },
  collapsibleHeading: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    borderRadius: radius.pill,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  collapsibleHeadingPressed: { backgroundColor: colors.surfaceChip },
  collapsibleHeadingLeft: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  collapsibleSectionLabel: {
    color: colors.textTertiary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.semibold,
  },
  sectionCount: {
    color: colors.textTertiary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
    fontVariant: ['tabular-nums'],
  },
  sectionLabel: {
    color: colors.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.semibold,
    paddingHorizontal: spacing.lg, paddingBottom: spacing.sm - 1,
  },
  sectionHint: {
    color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular,
    paddingHorizontal: spacing.lg, paddingVertical: spacing.sm,
  },
  card: { backgroundColor: colors.sheetActionSurface, borderRadius: 26, overflow: 'hidden' },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginLeft: spacing.lg },
  dividerInset: { marginLeft: spacing.lg + ICON_COLUMN + ROW_GAP },
  row: { flexDirection: 'row', alignItems: 'center', gap: ROW_GAP, minHeight: 44, paddingVertical: spacing.md - 1, paddingHorizontal: spacing.lg },
  rowPressed: { backgroundColor: colors.surfaceChip },
  icon: { width: ICON_COLUMN, alignItems: 'center' },
  presence: {
    position: 'absolute', right: -2, bottom: -1, width: PRESENCE_DOT, height: PRESENCE_DOT, borderRadius: radius.pill,
    backgroundColor: colors.statusReady, borderWidth: 2, borderColor: colors.sheetActionSurface,
  },
  rowText: { flex: 1, minWidth: 0 },
  compactRow: { paddingVertical: spacing.sm },
  inlineText: { flexDirection: 'row', alignItems: 'baseline', gap: spacing.sm },
  inlineTitle: { flex: 1, minWidth: 0 },
  inlineMeta: { maxWidth: '40%', flexShrink: 0 },
  rowTitle: { color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.medium },
  rowTitleMuted: { color: colors.textSecondary, fontWeight: fontWeight.regular },
  rowMeta: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
  trailing: { flexShrink: 0, alignItems: 'flex-end' },
  foldInset: { paddingLeft: spacing.lg + ICON_COLUMN + ROW_GAP },
  foldLabel: { flex: 1, color: colors.textSecondary, fontSize: typeScale.body, lineHeight: lineHeight.body },
  error: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, paddingHorizontal: spacing.lg, marginTop: -spacing.md },
});
