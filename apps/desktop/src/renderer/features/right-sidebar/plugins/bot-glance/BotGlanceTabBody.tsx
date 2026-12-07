/**
 * Right-sidebar「近况」partner workspace tab body.
 *
 * Strictly aligned with Cindy's native Inbox model and terminology:
 * - Top 3-tab strip: 近况 (badge) | 消息平台 | 记忆
 * - Level 1 (近况): Partner header + borderless 电脑 switcher ->
 *   待处理 / 进行中 / 输出内容 (5-item fold/expand) / 稍后处理 (5-item fold/expand) / 已处理 (5-item fold/expand) / 自动化
 * - Level 2: Clicking any task drills in-place into `BotTaskDetailPane` without leaving
 *   the partner's main chat.
 */
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { Spinner } from '@/components/ui/spinner';
import type { BotSettingsTarget } from '@/features/bots/botSettingsTarget';
import { createRemoteBotSettingsTarget } from '@/features/bots/remoteBotSettingsTarget';
import { hostDeclaresBotSettings, readBotSettingsCaps } from '@/features/bots/remoteBotSettingsClient';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  ArrowUpRight,
  BookOpen,
  ChevronDown,
  GitPullRequest,
  Home,
  Monitor,
  Radio,
  Settings2,
} from 'lucide-react';
import { MemoryRouter, useInRouterContext, useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { prNumberLabel, prStatusKey, sessionPrUrl, type SessionPrRef } from '@cindy/maker-shared';

import { FileTypeIcon } from '@/components/ui/file-type-icon';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tip } from '@/components/ui/tooltip';
import { usePrStatuses } from '@/contexts/PrRefsContext';
import { BotAvatar } from '@/features/bots/BotAvatar';
import { BotGlanceComputers } from '@/features/bots/BotGlancePopover';
import { HomeSwitchConfirm, useCompanionHomeSwitch } from '@/features/bots/BotHomeComputerSetting';
import { formatBotListTimestamp } from '@/features/bots/botListDisplay';
import type { BotChatIdentity } from '@/features/bots/BotSessionContentHeader';
import { useBotProfiles } from '@/features/bots/botStore';
import { BotTaskStatusIcon } from '@/features/bots/BotTaskStatusIcon';
import { useCompanionCloud } from '@/features/bots/companionCloudStore';
import {
  useBotWorkspaceData,
  type BotWorkspaceOutputFile,
  type BotWorkspaceTaskItem,
} from '@/features/bots/useBotWorkspaceData';
import { useRemoteBots } from '@/features/bots/useRemoteBots';
import { PR_STATUS_ICON, prStatusColor } from '@/features/cc-agent/gitContextPrVisuals';
import { SectionCollapse } from '@/features/cc-agent/sidebar/SectionCollapse';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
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
import {
  BotPanelAutomationsSection,
  BotPanelChannelsTab,
  BotPanelMemoryTab,
} from './BotGlanceSubTabs';
import { BotTaskDetailPane } from './BotTaskDetailPane';

const PREVIEW_LIMIT = 5;

function ActivitySection({
  label,
  count,
  sectionId,
  defaultOpen = true,
  action,
  children,
}: {
  label: string;
  count?: number;
  sectionId: string;
  defaultOpen?: boolean;
  action?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="flex flex-col gap-0.5" data-testid={`bot-glance-section-${sectionId}`}>
      <div className="flex items-center justify-between gap-1">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="flex h-6 min-w-0 flex-1 items-center gap-1.5 rounded-lg px-1.5 text-left text-11 font-medium leading-[1.333] text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
        >
          <ChevronDown
            size={11}
            className={cn('shrink-0 transition-transform', !open && '-rotate-90')}
            aria-hidden
          />
          <span className="min-w-0 truncate">{label}</span>
          {typeof count === 'number' ? (
            <span className="ml-0.5 text-11 font-normal tabular-nums text-[var(--text-tertiary)]">
              {count}
            </span>
          ) : null}
        </button>
        {action}
      </div>
      <SectionCollapse collapsed={!open} innerClassName="flex flex-col gap-0.5 pt-0.5">
        {children}
      </SectionCollapse>
    </section>
  );
}

function TaskRow({
  item,
  now,
  onDrillIn,
  onOpenInMain,
}: {
  item: BotWorkspaceTaskItem;
  now: number;
  onDrillIn: () => void;
  onOpenInMain: () => void;
}) {
  const { t } = useTranslation();
  const age = formatBotListTimestamp(item.activityAt, now, t);
  const title = item.session.title?.trim() || t('bots.collab.backgroundTask');
  const isClosed = item.bucket === 'archived';

  return (
    <div
      data-testid="bot-glance-panel-task"
      data-task-bucket={item.bucket}
      data-task-status={item.status}
      className="group relative flex min-w-0 items-center rounded-lg transition-colors hover:bg-[var(--surface-hover)]"
    >
      <button
        type="button"
        onClick={onDrillIn}
        className="flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
      >
        <BotTaskStatusIcon status={item.status} unread={item.unreadDone} size={13} />
        <span
          title={title}
          className={cn(
            'min-w-0 flex-1 truncate text-13 leading-[1.46]',
            isClosed ? 'text-[var(--text-secondary)]' : 'text-[var(--text-primary)]',
          )}
        >
          {title}
        </span>
        <span className="flex shrink-0 items-center gap-1.5 pl-1">
          {age ? (
            <span className="text-11 tabular-nums text-[var(--text-tertiary)] transition-opacity group-hover:opacity-0 group-focus-within:opacity-0">
              {age}
            </span>
          ) : null}
        </span>
      </button>

      {!isSidebarWindow() ? (
        <Tip text={t('bots.workspace.openInMain')}>
          <button
            type="button"
            aria-label={t('bots.workspace.openInMain')}
            onClick={(event) => {
              event.stopPropagation();
              onOpenInMain();
            }}
            className="pointer-events-none absolute right-1.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] opacity-0 transition-opacity hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)] focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] group-hover:pointer-events-auto group-hover:opacity-100"
          >
            <ArrowUpRight size={13} aria-hidden />
          </button>
        </Tip>
      ) : null}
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

/** Remote tabs read only through the partner's own computer, including during capability discovery. */
function BotGlanceScopedSettings({ bot, online, page, onOpenSettings }: {
  bot: BotChatIdentity & { deviceId: string };
  online: boolean;
  page: 'channels' | 'memory';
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
        // A failed remote read must never fall back to local data.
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
  const Settings = page === 'memory' ? BotPanelMemoryTab : BotPanelChannelsTab;
  return <Settings target={result} botId={botId} botName={bot.name} onOpenSettings={onOpenSettings} />;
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
  const [showAllOutputs, setShowAllOutputs] = useState(false);
  const [showAllSnoozed, setShowAllSnoozed] = useState(false);
  const [showAllArchived, setShowAllArchived] = useState(false);
  const [now, setNow] = useState(() => Date.now());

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

  useEffect(() => {
    if (!viewVisible) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [viewVisible]);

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

  const outputTotal = combinedOutputs.length;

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
      badge: data.inboxCount > 0 ? data.inboxCount : undefined,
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

  // Level-2: in-panel live task detail view.
  if (activeSubTab === 'overview' && state.selectedTaskId) {
    const selectedItem =
      data.allTasks.find((item) => item.session.id === state.selectedTaskId &&
        (item.session.deviceLinkDeviceId ?? null) === (state.selectedTaskDeviceId ?? null)) ?? null;
    const delegation = data.delegationsByChildId.get(state.selectedTaskId) ?? null;
    return (
      <div className="flex h-full min-h-0 w-full flex-col bg-[var(--surface)]">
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
      <div className="flex h-full min-h-0 w-full flex-col bg-[var(--surface)]">
        {topTabStrip}
        {viewVisible ? liveBot.deviceId ? (
          <BotGlanceScopedSettings
            key={`${liveBot.deviceId}:${liveBot.id}:channels`}
            bot={{ ...liveBot, deviceId: liveBot.deviceId }}
            online={remoteBots.some((bot) => bot.deviceId === liveBot.deviceId && bot.id === liveBot.id && bot.online)}
            page="channels"
            onOpenSettings={() => openSettingsPage('channels')}
          />
        ) : (
          <BotPanelChannelsTab
            key={liveBot.id}
            botId={liveBot.id}
            botName={liveBot.name}
            onOpenSettings={() => openSettingsPage('channels')}
          />
        ) : null}
      </div>
    );
  }

  if (activeSubTab === 'memory') {
    return (
      <div className="flex h-full min-h-0 w-full flex-col bg-[var(--surface)]">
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

  // Level-1: partner「近况」overview.
  const selfName = devices?.find((device) => device.isSelf)?.name?.trim();
  const currentComputerName = cloudHome
    ? homeSwitch.homeName
    : liveBot.deviceId
      ? liveBot.deviceName?.trim() || t('bots.cloud.unknownDevice')
      : selfName || t('bots.cloud.thisComputer');

  const summaryParts: string[] = [];
  if (data.inboxCount > 0) {
    summaryParts.push(`${t('ccAgent.sidebar.inbox.inbox')} ${data.inboxCount}`);
  }
  if (data.workingCount > 0) {
    summaryParts.push(`${t('ccAgent.sidebar.inbox.working')} ${data.workingCount}`);
  }
  const summaryLine =
    summaryParts.length > 0
      ? summaryParts.join(' · ')
      : data.snoozedCount > 0
        ? `${t('ccAgent.sidebar.inbox.snoozed')} ${data.snoozedCount}`
        : data.archivedCount > 0
          ? `${t('ccAgent.sidebar.inbox.archived')} ${data.archivedCount}`
          : t('bots.workspace.summaryIdle');

  const visibleOutputs = showAllOutputs ? combinedOutputs : combinedOutputs.slice(0, PREVIEW_LIMIT);
  const visibleSnoozed = showAllSnoozed ? data.snoozed : data.snoozed.slice(0, PREVIEW_LIMIT);
  const visibleArchived = showAllArchived ? data.archived : data.archived.slice(0, PREVIEW_LIMIT);

  return (
    <div
      data-testid="bot-glance-panel"
      className="flex h-full min-h-0 w-full flex-col bg-[var(--surface)]"
    >
      {topTabStrip}

      {/* Scrollable Level-1 body (matching design.html right-scroll spacing & calm rhythm) */}
      <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-3 py-3.5">
        {/* Partner Header (Orca BotPanelHeader + borderless Cindy device trigger) */}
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

        {/* 1. 待处理 (Inbox pending: awaiting / error / unread / unhandled project results) */}
        {data.inbox.length > 0 ? (
          <ActivitySection
            sectionId="inbox"
            label={t('ccAgent.sidebar.inbox.inbox')}
            count={data.inbox.length}
            defaultOpen
          >
            {data.inbox.map((item) => (
              <TaskRow
                key={`inbox:${item.session.deviceLinkDeviceId ?? ''}:${item.session.id}`}
                item={item}
                now={now}
                onDrillIn={() =>
                  selectTask(item.session.id, item.session.deviceLinkDeviceId ?? null)
                }
                onOpenInMain={() => void openTaskInMain(item)}
              />
            ))}
          </ActivitySection>
        ) : null}

        {/* 2. 进行中 (Inbox working: live across Claude Code / Codex / Pi / ACP) */}
        {data.working.length > 0 ? (
          <ActivitySection
            sectionId="working"
            label={t('ccAgent.sidebar.inbox.working')}
            count={data.working.length}
            defaultOpen
          >
            {data.working.map((item) => (
              <TaskRow
                key={`working:${item.session.deviceLinkDeviceId ?? ''}:${item.session.id}`}
                item={item}
                now={now}
                onDrillIn={() =>
                  selectTask(item.session.id, item.session.deviceLinkDeviceId ?? null)
                }
                onOpenInMain={() => void openTaskInMain(item)}
              />
            ))}
          </ActivitySection>
        ) : null}

        {/* 3. 输出内容 (PRs + generated files, unified 5-item fold/expand inside overview) */}
        {visibleOutputs.length > 0 ? (
          <ActivitySection
            sectionId="outputs"
            label={t('bots.glance.outputs')}
            count={outputTotal}
            defaultOpen
          >
            {visibleOutputs.map((output) =>
              output.kind === 'pr' ? (
                <PrOutputRow key={output.key} pr={output.pr} />
              ) : (
                <FileOutputRow
                  key={output.key}
                  file={output.file}
                  onOpen={() => void openOutputFile(output.file)}
                />
              ),
            )}
            {combinedOutputs.length > PREVIEW_LIMIT ? (
              <button
                type="button"
                aria-expanded={showAllOutputs}
                onClick={() => setShowAllOutputs((value) => !value)}
                className="flex min-h-7 w-full items-center gap-1 rounded-lg px-2 pl-8 text-left text-11 text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)]"
              >
                <span>
                  {showAllOutputs
                    ? t('bots.glance.showLess')
                    : t('bots.workspace.showMoreCount', {
                        count: combinedOutputs.length - PREVIEW_LIMIT,
                      })}
                </span>
              </button>
            ) : null}
          </ActivitySection>
        ) : null}

        {/* 4. 稍后处理 (Inbox snoozed, unified 5-item fold/expand) */}
        {data.snoozed.length > 0 ? (
          <ActivitySection
            sectionId="snoozed"
            label={t('ccAgent.sidebar.inbox.snoozed')}
            count={data.snoozed.length}
            defaultOpen
          >
            {visibleSnoozed.map((item) => (
              <TaskRow
                key={`snoozed:${item.session.deviceLinkDeviceId ?? ''}:${item.session.id}`}
                item={item}
                now={now}
                onDrillIn={() =>
                  selectTask(item.session.id, item.session.deviceLinkDeviceId ?? null)
                }
                onOpenInMain={() => void openTaskInMain(item)}
              />
            ))}
            {data.snoozed.length > PREVIEW_LIMIT ? (
              <button
                type="button"
                aria-expanded={showAllSnoozed}
                onClick={() => setShowAllSnoozed((value) => !value)}
                className="flex min-h-7 w-full items-center gap-1 rounded-lg px-2 pl-8 text-left text-11 text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)]"
              >
                <span>
                  {showAllSnoozed
                    ? t('bots.glance.showLess')
                    : t('bots.workspace.showMoreCount', {
                        count: data.snoozed.length - PREVIEW_LIMIT,
                      })}
                </span>
              </button>
            ) : null}
          </ActivitySection>
        ) : null}

        {/* 5. 已处理 (Inbox archived / settled, unified 5-item fold/expand) */}
        {data.archived.length > 0 ? (
          <ActivitySection
            sectionId="archived"
            label={t('ccAgent.sidebar.inbox.archived')}
            count={data.archived.length}
            defaultOpen
          >
            {visibleArchived.map((item) => (
              <TaskRow
                key={`archived:${item.session.deviceLinkDeviceId ?? ''}:${item.session.id}`}
                item={item}
                now={now}
                onDrillIn={() =>
                  selectTask(item.session.id, item.session.deviceLinkDeviceId ?? null)
                }
                onOpenInMain={() => void openTaskInMain(item)}
              />
            ))}
            {data.archived.length > PREVIEW_LIMIT ? (
              <button
                type="button"
                aria-expanded={showAllArchived}
                onClick={() => setShowAllArchived((value) => !value)}
                className="flex min-h-7 w-full items-center gap-1 rounded-lg px-2 pl-8 text-left text-11 text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)]"
              >
                <span>
                  {showAllArchived
                    ? t('bots.glance.showLess')
                    : t('bots.workspace.showMoreCount', {
                        count: data.archived.length - PREVIEW_LIMIT,
                      })}
                </span>
              </button>
            ) : null}
          </ActivitySection>
        ) : data.inbox.length === 0 &&
          data.working.length === 0 &&
          data.snoozed.length === 0 ? (
          <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-5 text-center">
            <p className="text-13 font-medium text-[var(--text-secondary)]">
              {t('bots.workspace.emptyTitle')}
            </p>
            <p className="mt-1 text-12 leading-[1.55] text-[var(--text-tertiary)]">
              {t('bots.workspace.emptyHint')}
            </p>
          </div>
        ) : null}

        {/* 6. 自动化 (real project schedules with live toggle) */}
        {!liveBot.deviceId ? (
          <BotPanelAutomationsSection
            botId={liveBot.id}
            homeDir={matchedLocalProfile?.homeDir}
          />
        ) : null}
      </div>

      {cloudHome ? (
        <HomeSwitchConfirm bot={{ id: liveBot.id, name: liveBot.name }} state={homeSwitch} />
      ) : null}
    </div>
  );
}

/**
 * Detached pop-out sidebar windows (`#/sidebar-window`) do not mount a React Router.
 * Supply an isolated MemoryRouter when rendered outside a Router so `useNavigate` / `useLocation`
 * in overview, sub-tabs, and Level-2 task detail never crash on pop-out.
 */
export function BotGlanceTabBody(props: TabKindBodyProps<BotGlanceTabState>) {
  const inRouter = useInRouterContext();
  if (!inRouter) {
    return (
      <MemoryRouter initialEntries={['/bots']}>
        <BotGlanceTabBodyInner {...props} />
      </MemoryRouter>
    );
  }
  return <BotGlanceTabBodyInner {...props} />;
}
