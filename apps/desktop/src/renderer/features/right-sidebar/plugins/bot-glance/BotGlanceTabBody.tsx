import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { Spinner } from '@/components/ui/spinner';
import type { BotSettingsTarget } from '@/features/bots/botSettingsTarget';
import { createRemoteBotSettingsTarget } from '@/features/bots/remoteBotSettingsTarget';
import { hostDeclaresBotSettings, readBotSettingsCaps } from '@/features/bots/remoteBotSettingsClient';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Archive,
  ArrowUpRight,
  BookOpen,
  GitPullRequest,
  Home,
  Info,
  Monitor,
  Radio,
  Settings2,
} from 'lucide-react';
import { MemoryRouter, useInRouterContext, useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import { prNumberLabel, prStatusKey, sessionPrUrl, type SessionPrRef } from '@cindy/maker-shared';

import { FileTypeIcon } from '@/components/ui/file-type-icon';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tip } from '@/components/ui/tooltip';
import { usePrStatuses } from '@/contexts/PrRefsContext';
import { UnavailableWorktreeProvider } from '@/contexts/WorktreeContext';
import { BotAvatar } from '@/features/bots/BotAvatar';
import { BotGlanceComputers } from '@/features/bots/BotGlancePopover';
import { HomeSwitchConfirm, useCompanionHomeSwitch } from '@/features/bots/BotHomeComputerSetting';
import type { BotChatIdentity } from '@/features/bots/BotSessionContentHeader';
import { useBotProfiles } from '@/features/bots/botStore';
import { useCompanionCloud } from '@/features/bots/companionCloudStore';
import {
  useBotWorkspaceData,
  type BotWorkspaceOutputFile,
  type BotWorkspaceTaskItem,
} from '@/features/bots/useBotWorkspaceData';
import { useRemoteBots } from '@/features/bots/useRemoteBots';
import { PR_STATUS_ICON, prStatusColor } from '@/features/cc-agent/gitContextPrVisuals';
import {
  usePartnerInboxTaskAction,
  type PartnerInboxTaskActionKind,
} from '@/features/cc-agent/hooks/usePartnerInboxTaskAction';
import { useAllProjectInfo } from '@/features/cc-agent/hooks/useProjectInfo';
import { groupSessions } from '@/features/cc-agent/lib/projectGrouping';
import { buildSessionSourceLabelMap } from '@/features/cc-agent/lib/sessionSourceLabel';
import { SessionAction, SessionItem, type SessionItemProps } from '@/features/cc-agent/sidebar/SessionItem';
import { SessionCard } from '@/features/cc-agent/sidebar/SessionCard';
import { sessionRowKey } from '@/features/cc-agent/sidebar/sessionRowKey';
import {
  TaskInboxRowDetails,
  taskInboxSectionsClassName,
  useTaskInboxSectionExpansion,
} from '@/features/cc-agent/sidebar/TaskInboxSectionList';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { useSidebarMainViewMode, type SidebarMainViewMode } from '@/hooks/useSidebarCardMode';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { shouldShowOpenPathError } from '../../../../../shared/openPathResult';
import {
  hydrateBotGlanceTabState,
  type BotGlanceSubTab,
  type BotGlanceTabState,
} from '../../lib/openBotGlanceTab';
import type { TabKindBodyProps } from '../../types';
import { BotGlanceSectionList } from './BotGlanceSectionList';
import {
  BotPanelAutomationsSection,
  BotPanelChannelsTab,
  BotPanelMemoryTab,
} from './BotGlanceSubTabs';
import { BotTaskDetailPane } from './BotTaskDetailPane';
import { canToggleTaskArchive, useBotInboxArchive } from './useBotInboxArchive';

const PREVIEW_LIMIT = 5;
const ROOT_CLASS_NAME = 'app-wallpaper-surface flex h-full min-h-0 w-full flex-col bg-[var(--surface)]';

const taskRowKey = (item: BotWorkspaceTaskItem) => sessionRowKey(item.session);
const ignoreTaskMutation = () => {};

function TaskRow({
  item,
  variant,
  sourceLabel,
  onDrillIn,
  onOpenInMain,
  onArchive,
  onTaskAction,
}: {
  item: BotWorkspaceTaskItem;
  variant: SidebarMainViewMode;
  sourceLabel?: string;
  onDrillIn: () => void;
  onOpenInMain: () => void;
  onArchive: () => void;
  onTaskAction: (session: BotWorkspaceTaskItem['session'], action: PartnerInboxTaskActionKind) => void;
}) {
  const { t } = useTranslation();
  const rowProps = {
    session: item.session,
    inboxMode: true,
    hideInboxActions: item.bucket === 'working',
    allowInboxActions: !isSharedTaskPeer(item.session.deviceLinkDeviceId ?? ''),
    taskInfoMode: 'inbox',
    sourceLabel,
    navigationOnly: true,
    isActive: false,
    isRunning: item.isRunning,
    inboxAttention: item.attention ?? undefined,
    hasAttentionNotification: item.attention != null,
    onClick: onDrillIn,
    onAction: (_id: string, action: Parameters<SessionItemProps['onAction']>[1]) => {
      if (action === 'complete' || action === 'unarchive') {
        onTaskAction(item.session, action);
      }
    },
    onRename: ignoreTaskMutation,
    onTogglePin: ignoreTaskMutation,
    registerPrInfo: false,
    navigationActions: [
      ...(item.session.status === 'active' && canToggleTaskArchive(item.session) ? [
        <SessionAction key="archive" label={t('ccAgent.sidebar.sessionMenu.archived')} onClick={onArchive} isActive={false}>
          <Archive size={13} aria-hidden />
        </SessionAction>,
      ] : []),
      ...(!isSidebarWindow() ? [
        <SessionAction key="open" label={t('bots.workspace.openInMain')} onClick={onOpenInMain} isActive={false}>
          <ArrowUpRight size={13} aria-hidden />
        </SessionAction>,
      ] : []),
    ],
  } satisfies SessionItemProps;
  return (
    <div data-testid="bot-glance-panel-task">
      {variant === 'list' ? <SessionCard {...rowProps} variant="list" /> : <SessionItem {...rowProps} />}
      {(item.bucket === 'snoozed' || item.bucket === 'archived') &&
        <TaskInboxRowDetails session={item.session} section={item.bucket} />}
    </div>
  );
}

function PrOutputRow({ pr }: { pr: SessionPrRef }) {
  const { statuses, successfulStatuses } = usePrStatuses(pr.sessionId);
  const result = statuses.get(prStatusKey(pr));
  const status = result?.ok ? result : successfulStatuses.get(prStatusKey(pr));
  const kind = status?.ok ? status.status : null;
  const Icon = kind ? PR_STATUS_ICON[kind] : GitPullRequest;
  const title = (status?.ok ? status.title?.trim() : undefined) || `${pr.owner}/${pr.repo}`;
  const prNum = prNumberLabel(pr);
  return (
    <button
      type="button"
      data-testid="bot-glance-panel-pr"
      data-pr-status={kind ?? 'unknown'}
      onClick={() => void window.electronAPI.openExternal(sessionPrUrl(pr))}
      className="flex min-h-8 w-full items-center gap-2 rounded-lg px-2 py-1 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
    >
      <span className="flex h-4 w-4 shrink-0 items-center justify-center">
        <Icon
          size={13}
          aria-hidden
          style={{ color: prStatusColor(kind, status?.ok ? status.conflicts : null) }}
        />
      </span>
      <span
        title={title}
        className="min-w-0 flex-1 truncate text-12 leading-[1.5] text-[var(--text-primary)]"
      >
        {title}
      </span>
      {prNum ? (
        <span className="shrink-0 font-mono text-11 text-[var(--text-tertiary)]">{prNum}</span>
      ) : null}
    </button>
  );
}

function FileOutputRow({
  file,
  onOpen,
}: {
  file: BotWorkspaceOutputFile;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      data-testid="bot-glance-panel-file"
      onClick={onOpen}
      className="flex min-h-8 w-full items-center gap-2 rounded-lg px-2 py-1 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
    >
      <span className="flex h-4 w-4 shrink-0 items-center justify-center">
        <FileTypeIcon name={file.name} />
      </span>
      <span
        title={file.name}
        className="min-w-0 flex-1 truncate text-12 leading-[1.5] text-[var(--text-primary)]"
      >
        {file.name}
      </span>
    </button>
  );
}

function BotGlanceScopedSettings({ bot, online, page, channelTasks, onSelectTask, onOpenSettings }: {
  bot: BotChatIdentity & { deviceId: string };
  online: boolean;
  page: 'channels' | 'memory';
  channelTasks?: readonly BotWorkspaceTaskItem[];
  onSelectTask?: (taskId: string, deviceId: string | null) => void;
  onOpenSettings: () => void;
}) {
  const { t } = useTranslation();
  const [result, setResult] = useState<BotSettingsTarget | 'unavailable' | null>(null);
  const { deviceId, deviceName, id: botId } = bot;
  useEffect(() => {
    if (!online) return;
    let current = true;
    const owner = getDataOwnerGeneration();
    const isCurrent = () => current && isDataOwnerGenerationCurrent(owner);
    setResult(null);
    void (async () => {
      try {
        if (await hostDeclaresBotSettings(deviceId) && isCurrent()) {
          const { ops } = await readBotSettingsCaps(deviceId);
          const supported = page === 'memory'
            ? ops.includes('memory.list') && ops.includes('memory.read')
            : ops.includes('channels.im.list');
          if (isCurrent() && supported) {
            setResult(createRemoteBotSettingsTarget({
              deviceId, deviceName: deviceName ?? '', botId, ops: new Set(ops), online: isCurrent,
            }).target);
            return;
          }
        }
      } catch {
      }
      if (isCurrent()) setResult('unavailable');
    })();
    return () => { current = false; };
  }, [botId, deviceId, deviceName, online, page]);

  if (!online || result === 'unavailable') {
    return <p role="status" className="px-3.5 py-3 text-12 text-[var(--text-secondary)]">
      {!online ? t('bots.remote.offlineDescription', { name: bot.name, device: deviceName ?? t('bots.cloud.unknownDevice') })
        : t('bots.remoteSettings.loadFailed')}
    </p>;
  }
  if (!result) return <Spinner size={18} aria-label={t('ccAgent.common.loading')} />;
  if (page === 'memory') {
    return <BotPanelMemoryTab target={result} botId={botId} botName={bot.name} onOpenSettings={onOpenSettings} />;
  }
  return (
    <BotPanelChannelsTab
      target={result}
      botId={botId}
      botName={bot.name}
      channelTasks={channelTasks}
      onSelectTask={onSelectTask}
      onOpenSettings={onOpenSettings}
    />
  );
}

function BotGlanceTabBodyInner({
  state: rawState,
  ctx,
  active = true,
  shellVisible = true,
}: TabKindBodyProps<BotGlanceTabState>) {
  const state = hydrateBotGlanceTabState(rawState);
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const localProfiles = useBotProfiles();
  const remoteBots = useRemoteBots();
  const cloud = useCompanionCloud();
  const devices = useDeviceLinkDeviceList();

  const [computersOpen, setComputersOpen] = useState(false);
  const expansion = useTaskInboxSectionExpansion();
  const { mode: sessionVariant } = useSidebarMainViewMode('inbox');
  const handlePartnerTaskAction = usePartnerInboxTaskAction();
  const toggleArchive = useBotInboxArchive();

  const matchedLocalProfile = useMemo(
    () => (!state.deviceId ? localProfiles.find((b) => b.id === state.botId) : undefined),
    [localProfiles, state.botId, state.deviceId],
  );

  const liveBot = useMemo<BotChatIdentity>(() => {
    const matchedRemote = state.deviceId
      ? remoteBots.find((b) => b.id === state.botId && b.deviceId === state.deviceId)
      : undefined;
    if (matchedRemote) {
      return {
        id: matchedRemote.id,
        templateId: matchedRemote.templateId,
        deviceId: matchedRemote.deviceId,
        deviceName: matchedRemote.deviceName,
        sessionId: ctx.sessionId,
        name: matchedRemote.name,
        avatar: matchedRemote.avatar,
        avatarColor: matchedRemote.avatarColor,
      };
    }
    if (matchedLocalProfile) {
      return {
        id: matchedLocalProfile.id,
        templateId: matchedLocalProfile.templateId,
        sessionId: ctx.sessionId,
        name: matchedLocalProfile.name,
        avatar: matchedLocalProfile.avatar,
        avatarColor: matchedLocalProfile.avatarColor,
      };
    }
    return {
      id: state.botId,
      templateId: state.templateId,
      deviceId: state.deviceId,
      deviceName: state.deviceName,
      sessionId: ctx.sessionId,
      name: state.botName || state.botId,
      avatar: state.avatar,
      avatarColor: state.avatarColor,
    };
  }, [
    ctx.sessionId,
    matchedLocalProfile,
    remoteBots,
    state.avatar,
    state.avatarColor,
    state.botId,
    state.botName,
    state.deviceId,
    state.deviceName,
    state.templateId,
  ]);

  const cloudHome = useMemo(
    () =>
      Boolean(
        state.cloudHome ??
          (cloud.enabled &&
            cloud.actors.some((actor) => actor.externalId === liveBot.id && Boolean(actor.homeDeviceId))),
      ),
    [cloud.actors, cloud.enabled, liveBot.id, state.cloudHome],
  );

  const homeSwitch = useCompanionHomeSwitch({ id: liveBot.id, name: liveBot.name }, 'toast');
  const viewVisible = Boolean(active && shellVisible);

  const data = useBotWorkspaceData(liveBot, {
    refreshRemote: viewVisible,
    subscribePrs: viewVisible,
  });
  const { local: localProjectInfo, remote: remoteProjectInfo } = useAllProjectInfo();
  const sourceLabels = useMemo(() => {
    const sessions = data.allTasks.map(item => item.session);
    const { projects } = groupSessions(sessions, {
      projectAliases: new Map(localProjectInfo?.aliases.map(({ projectKey, alias }) => [projectKey, alias])),
      remoteProjectAliases: remoteProjectInfo,
      includePinnedInProjects: true,
      localPlatform: window.electronAPI?.platform,
    });
    return buildSessionSourceLabelMap(sessions, projects, t('ccAgent.sidebar.dialogues'), t('settings.cindyMake.title'), sessionRowKey);
  }, [data.allTasks, localProjectInfo, remoteProjectInfo, t]);

  const activeSubTab: BotGlanceSubTab = state.activeSubTab ?? 'overview';

  const switchSubTab = useCallback(
    (next: BotGlanceSubTab) => {
      ctx.patchState({
        ...state,
        activeSubTab: next,
        selectedTaskId: next === 'overview' ? null : state.selectedTaskId,
        selectedTaskDeviceId: next === 'overview' ? null : state.selectedTaskDeviceId,
      });
    },
    [ctx, state],
  );

  const selectTask = useCallback(
    (taskId: string | null, deviceId: string | null = null) => {
      ctx.patchState({
        ...state,
        activeSubTab: 'overview',
        selectedTaskId: taskId,
        selectedTaskDeviceId: taskId ? deviceId : null,
      });
    },
    [ctx, state],
  );

  const openTaskInMain = useCallback(
    async (taskItem: BotWorkspaceTaskItem) => {
      const task = taskItem.session;
      if (task.deviceLinkDeviceId) {
        const origin = remoteProjectsStore.getSessionDeviceId(task.id);
        if (origin && origin !== task.deviceLinkDeviceId) return;
        remoteProjectsStore.pinSessionOrigin(task.deviceLinkDeviceId, task.id);
      }
      navigate(await resolveSessionRoute(task.id, task));
    },
    [navigate],
  );

  const openOutputFile = useCallback(
    async (file: BotWorkspaceOutputFile) => {
      const deviceId = remoteProjectsStore.getSessionDeviceId(ctx.sessionId);
      if (file.absolutePath && !deviceId) {
        const result = await window.electronAPI.openPath(file.absolutePath);
        if (shouldShowOpenPathError(result)) toast.error(t('bots.glance.openFailed'));
        return;
      }
      if (file.childSessionId) {
        selectTask(file.childSessionId, deviceId ?? null);
      }
    },
    [ctx.sessionId, selectTask, t],
  );

  const openSettingsPage = useCallback(
    (page?: 'channels' | 'memory' | 'automations') => {
      if (isSidebarWindow()) return;
      const search = new URLSearchParams(location.search);
      search.set('settings', '1');
      if (page) search.set('settingsPage', page);
      else search.delete('settingsPage');
      navigate(`${location.pathname}?${search.toString()}`);
    },
    [location.pathname, location.search, navigate],
  );

  const combinedOutputs = useMemo(
    () =>
      [
        ...data.prs.map((pr) => ({ kind: 'pr' as const, key: `pr:${prStatusKey(pr)}`, at: pr.lastSeenAt, pr })),
        ...data.files.map((file) => ({ kind: 'file' as const, key: `file:${file.key}`, at: file.at, file })),
      ].sort((a, b) => b.at - a.at || a.key.localeCompare(b.key)),
    [data.files, data.prs],
  );

  const subTabs: Array<{
    id: BotGlanceSubTab;
    label: string;
    icon: ReactNode;
    badge?: number;
    badgeAccent?: boolean;
  }> = [
    {
      id: 'overview',
      label: t('bots.glance.tabTitle'),
      icon: <Home size={13} aria-hidden />,
      badge: data.awaitingCount > 0 ? data.awaitingCount : undefined,
      badgeAccent: true,
    },
    {
      id: 'channels',
      label: t('bots.channels.title'),
      icon: <Radio size={13} aria-hidden />,
    },
    {
      id: 'memory',
      label: t('bots.memory.title'),
      icon: <BookOpen size={13} aria-hidden />,
    },
  ];

  const topTabStrip = (
    <div
      data-testid="bot-glance-subtabs"
      role="tablist"
      aria-label={t('bots.glance.tabTitle')}
      className="flex h-9 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-[var(--border-default)] px-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {subTabs.map((tab, index) => {
        const isCurrent = activeSubTab === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            tabIndex={isCurrent ? 0 : -1}
            aria-selected={isCurrent}
            data-testid={`bot-glance-subtab-${tab.id}`}
            onClick={() => switchSubTab(tab.id)}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
              event.preventDefault();
              const delta = event.key === 'ArrowRight' ? 1 : -1;
              const nextIndex = (index + delta + subTabs.length) % subTabs.length;
              const nextTab = subTabs[nextIndex];
              if (!nextTab) return;
              switchSubTab(nextTab.id);
              const listEl = event.currentTarget.parentElement;
              listEl?.querySelector<HTMLButtonElement>(`[data-testid="bot-glance-subtab-${nextTab.id}"]`)?.focus();
            }}
            className={cn(
              'inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-12 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
              isCurrent
                ? 'bg-[var(--surface-elevated)] text-[var(--text-primary)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
            )}
          >
            <span className="shrink-0">{tab.icon}</span>
            <span className="truncate">{tab.label}</span>
            {tab.badge !== undefined ? (
              <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--surface-chip)] px-1 text-10 font-medium tabular-nums text-[var(--text-primary)]">
                {tab.badge}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );

  if (activeSubTab === 'overview' && state.selectedTaskId) {
    const selectedItem =
      data.allTasks.find((item) => item.session.id === state.selectedTaskId &&
        (item.session.deviceLinkDeviceId ?? null) === (state.selectedTaskDeviceId ?? null)) ?? null;
    const delegation = data.delegationsByChildId.get(state.selectedTaskId) ?? null;
    return (
      <div className={ROOT_CLASS_NAME}>
        {topTabStrip}
        <div className="min-h-0 flex-1">
          <BotTaskDetailPane
            rootSessionId={ctx.sessionId}
            bot={liveBot}
            selectedTaskId={state.selectedTaskId}
            selectedTaskDeviceId={state.selectedTaskDeviceId ?? null}
            taskItem={selectedItem}
            delegation={delegation}
            allTasks={data.allTasks}
            viewVisible={viewVisible}
            onBack={() => selectTask(null, null)}
            onSelectTask={(taskId, deviceId) => selectTask(taskId, deviceId)}
          />
        </div>
        {cloudHome ? (
          <HomeSwitchConfirm bot={{ id: liveBot.id, name: liveBot.name }} state={homeSwitch} />
        ) : null}
      </div>
    );
  }

  if (activeSubTab === 'channels') {
    return (
      <div className={ROOT_CLASS_NAME}>
        {topTabStrip}
        {viewVisible ? liveBot.deviceId ? (
          <BotGlanceScopedSettings
            key={`${liveBot.deviceId}:${liveBot.id}:channels`}
            bot={{ ...liveBot, deviceId: liveBot.deviceId }}
            online={remoteBots.some((bot) => bot.deviceId === liveBot.deviceId && bot.id === liveBot.id && bot.online)}
            page="channels"
            channelTasks={data.channelTasks}
            onSelectTask={selectTask}
            onOpenSettings={() => openSettingsPage('channels')}
          />
        ) : (
          <BotPanelChannelsTab
            key={liveBot.id}
            botId={liveBot.id}
            botName={liveBot.name}
            canonicalSessionId={matchedLocalProfile?.canonicalSessionId ?? null}
            channelTasks={data.channelTasks}
            onSelectTask={selectTask}
            onOpenSettings={() => openSettingsPage('channels')}
          />
        ) : null}
      </div>
    );
  }

  if (activeSubTab === 'memory') {
    return (
      <div className={ROOT_CLASS_NAME}>
        {topTabStrip}
        {viewVisible ? liveBot.deviceId ? (
          <BotGlanceScopedSettings
            key={`${liveBot.deviceId}:${liveBot.id}:memory`}
            bot={{ ...liveBot, deviceId: liveBot.deviceId }}
            online={remoteBots.some((bot) => bot.deviceId === liveBot.deviceId && bot.id === liveBot.id && bot.online)}
            page="memory"
            onOpenSettings={() => openSettingsPage('memory')}
          />
        ) : (
          <BotPanelMemoryTab
            key={liveBot.id}
            botId={liveBot.id}
            botName={liveBot.name}
            onOpenSettings={() => openSettingsPage('memory')}
          />
        ) : null}
      </div>
    );
  }

  const selfName = devices?.find((device) => device.isSelf)?.name?.trim();
  const currentComputerName = cloudHome
    ? homeSwitch.homeName
    : liveBot.deviceId
      ? liveBot.deviceName?.trim() || t('bots.cloud.unknownDevice')
      : selfName || t('bots.cloud.thisComputer');

  const activeTasks = data.sidebarTasks;
  const activeCount = activeTasks.length;
  const summaryParts: string[] = [];
  if (activeCount > 0) {
    if (data.workingCount > 0 && data.workingCount < activeCount) {
      summaryParts.push(t('bots.workspace.nestedCount', { count: activeCount }));
      summaryParts.push(t('bots.workspace.summaryInProgress', { count: data.workingCount }));
    } else if (data.workingCount > 0) {
      summaryParts.push(t('bots.workspace.summaryInProgress', { count: data.workingCount }));
    } else {
      summaryParts.push(t('bots.workspace.nestedCount', { count: activeCount }));
    }
  }
  const summaryLine =
    summaryParts.length > 0
      ? summaryParts.join(' · ')
      : data.snoozedCount > 0
        ? `${t('ccAgent.sidebar.inbox.snoozed')} ${data.snoozedCount}`
        : data.archivedCount > 0
          ? t('bots.glance.doneCount', { count: data.archivedCount })
          : t('bots.workspace.summaryIdle');

  const idleChannelTasks = data.channelTasks.filter((item) => item.bucket === null);

  const glanceTaskSections: Array<{
    id: string;
    label: string;
    hint?: string;
    items: readonly BotWorkspaceTaskItem[];
  }> = [
    ...(activeTasks.length > 0
      ? [{ id: 'active', label: t('bots.glance.recentTasks'), hint: t('bots.glance.activeTasksHint'), items: activeTasks }]
      : []),
    ...(data.silentTasks.length > 0
      ? [{ id: 'silent', label: t('bots.glance.silentTasks'), items: data.silentTasks }]
      : []),
    ...(idleChannelTasks.length > 0
      ? [{ id: 'channels', label: t('bots.glance.channelSessions'), items: idleChannelTasks }]
      : []),
    ...(data.snoozed.length > 0
      ? [{ id: 'snoozed', label: t('ccAgent.sidebar.inbox.snoozed'), items: data.snoozed }]
      : []),
    ...(data.archived.length > 0
      ? [{ id: 'archived', label: t('bots.workspace.done'), items: data.archived }]
      : []),
  ];

  const preview = {
    previewLimit: PREVIEW_LIMIT,
    expansion,
    moreLabel: (count: number) => t('bots.workspace.showMoreCount', { count }),
    lessLabel: t('bots.glance.showLess'),
  };

  return (
    <div
      data-testid="bot-glance-panel"
      className={ROOT_CLASS_NAME}
    >
      {topTabStrip}

      <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-3 py-3.5">
        <div className="flex items-center justify-between gap-2 px-1">
          <div className="flex min-w-0 items-center gap-2.5">
            <BotAvatar bot={liveBot} size="sm" />
            <div className="min-w-0">
              <div className="truncate text-14 font-semibold leading-[1.3] text-[var(--text-primary)]">
                {liveBot.name}
              </div>
              <div className="mt-0.5 truncate text-11 leading-[1.35] tabular-nums text-[var(--text-secondary)]">
                {summaryLine}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <Popover open={computersOpen} onOpenChange={setComputersOpen}>
              <Tip text={t('bots.glance.computers')}>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    data-testid="bot-glance-computers-trigger"
                    className="inline-flex h-6 max-w-[116px] items-center gap-1 rounded-full px-1.5 text-11 text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                  >
                    <Monitor size={12} className="shrink-0" aria-hidden />
                    <span className="min-w-0 truncate">{currentComputerName}</span>
                  </button>
                </PopoverTrigger>
              </Tip>
              <PopoverContent align="end" sideOffset={6} className="w-[300px] p-2">
                <div className="px-2 pb-1 pt-0.5 text-12 text-[var(--text-tertiary)]">
                  {t('bots.glance.computers')}
                </div>
                <BotGlanceComputers
                  bot={liveBot}
                  open={computersOpen}
                  cloudHome={cloudHome}
                  homeSwitch={homeSwitch}
                  onClose={() => setComputersOpen(false)}
                />
              </PopoverContent>
            </Popover>

            {!isSidebarWindow() ? (
              <Tip text={t('bots.settings')}>
                <button
                  type="button"
                  aria-label={t('bots.settings')}
                  onClick={() => openSettingsPage()}
                  className="flex h-6 w-6 items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  <Settings2 size={13} aria-hidden />
                </button>
              </Tip>
            ) : null}
          </div>
        </div>

        <div className={taskInboxSectionsClassName}>
          {glanceTaskSections.map(section => (
            <BotGlanceSectionList
              key={section.id}
              id={section.id}
              testId={`bot-glance-section-${section.id}`}
              label={section.label}
              headerAction={section.hint ? (
                <Tip text={section.hint} side="left">
                  <button
                    type="button"
                    data-testid="bot-glance-active-hint"
                    aria-label={section.hint}
                    className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                  >
                    <Info size={12} aria-hidden />
                  </button>
                </Tip>
              ) : undefined}
              items={section.items}
              itemKey={taskRowKey}
              sessionVariant={sessionVariant}
              renderItem={item => (
                <TaskRow
                  item={item}
                  variant={sessionVariant}
                  sourceLabel={sourceLabels.get(taskRowKey(item))}
                  onDrillIn={() => selectTask(item.session.id, item.session.deviceLinkDeviceId ?? null)}
                  onOpenInMain={() => void openTaskInMain(item)}
                  onArchive={() => void toggleArchive(item.session)}
                  onTaskAction={(session, action) => {
                    if (action === 'unarchive') void toggleArchive(session);
                    else void handlePartnerTaskAction(session, action);
                  }}
                />
              )}
              {...preview}
            />
          ))}

          {glanceTaskSections.length === 0 ? (
            <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-5 text-center">
              <p className="text-13 font-medium text-[var(--text-secondary)]">
                {t('bots.workspace.emptyTitle')}
              </p>
              <p className="mt-1 text-12 leading-[1.55] text-[var(--text-tertiary)]">
                {t('bots.workspace.emptyHint')}
              </p>
            </div>
          ) : null}

          {!liveBot.deviceId ? (
            <BotPanelAutomationsSection
              botId={liveBot.id}
              homeDir={matchedLocalProfile?.homeDir}
              preview={preview}
            />
          ) : null}

          {combinedOutputs.length > 0 ? (
            <BotGlanceSectionList
              id="outputs"
              testId="bot-glance-section-outputs"
              label={t('bots.glance.outputs')}
              items={combinedOutputs}
              itemKey={output => output.key}
              renderItem={output => output.kind === 'pr' ? (
                <PrOutputRow pr={output.pr} />
              ) : (
                <FileOutputRow
                  file={output.file}
                  onOpen={() => void openOutputFile(output.file)}
                />
              )}
              {...preview}
            />
          ) : null}
        </div>
      </div>

      {cloudHome ? (
        <HomeSwitchConfirm bot={{ id: liveBot.id, name: liveBot.name }} state={homeSwitch} />
      ) : null}
    </div>
  );
}

export function BotGlanceTabBody(props: TabKindBodyProps<BotGlanceTabState>) {
  const inRouter = useInRouterContext();
  if (!inRouter) {
    return (
      <MemoryRouter initialEntries={['/bots']}>
        <UnavailableWorktreeProvider>
          <BotGlanceTabBodyInner {...props} />
        </UnavailableWorktreeProvider>
      </MemoryRouter>
    );
  }
  return <BotGlanceTabBodyInner {...props} />;
}
