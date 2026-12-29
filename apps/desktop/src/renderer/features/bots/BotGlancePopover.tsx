import { isTaskListSession } from '@cindy/maker-shared/session-identity';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { Check, ChevronDown, LayoutGrid, Monitor, MessageCircle, GitPullRequest } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { isCloudDeviceId } from '@cindy/device-link';
import {
  useRightSidebarCollapsed,
  useRightSidebarDetached,
  useRightSidebarHost,
  useRightSidebarVisibleTabId,
  type RightSidebarHostBridge,
} from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { ensureBotGlanceOverviewTab, toggleBotGlanceTab } from '@/features/right-sidebar/lib/openBotGlanceTab';
import { getBucket as getSidebarTabBucket, subscribe as subscribeSidebarTabs } from '@/features/right-sidebar/store';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { FileTypeIcon } from '@/components/ui/file-type-icon';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tip } from '@/components/ui/tooltip';
import '@/components/ui/button.css';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { useSessionAttentionKind } from '@/lib/sessionAttentionStore';
import { useCCSessions } from '@/hooks/useCCSessions';
import { usePrActions, usePrRefsForSessions, usePrStatuses } from '@/contexts/PrRefsContext';
import { prStatusKey, sessionPrUrl, type SessionPrRef } from '@cindy/maker-shared';
import { PR_STATUS_ICON, prStatusColor } from '@/features/cc-agent/gitContextPrVisuals';
import { sessionActivityMs } from '@/features/cc-agent/lib/dateSessionGrouping';
import { AutomationTimerIcon } from '@/features/cc-agent/sidebar/AutomationTimerIcon';
import { matchesTaskCreators, useTaskCreatorIndex } from './botFollowScopes';
import type { Session } from '@/lib/ccAgent.types';
import { remoteProjectsStore, useRemoteProjectSessions } from '@/features/device-link/remoteProjectsStore';
import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { shouldShowOpenPathError } from '../../../shared/openPathResult';
import { isLiveBlackCatAvatar } from './botAvatarIdentity';
import { BotAvatar } from './BotAvatar';
import { LiveCompanionAvatar } from './LiveCompanionAvatar';
import { isBotKnownOffline } from './BotConnectionStatus';
import { HomeSwitchConfirm, useCompanionHomeSwitch, type HomeSwitch } from './BotHomeComputerSetting';
import type { BotChatIdentity } from './BotSessionContentHeader';
import { useBotDelegationRecords } from './botDelegationHistory';
import { isBotPrimaryGeneratedFile } from './botGeneratedArtifacts';
import { useBotProfiles, useBotUnreadCounts } from './botStore';
import { withTopicUnreadCounts } from './botTopicUnread';
import { cloudRemoteBots, withoutCloudCompanions, withoutShadowedBots } from './companionCloudPresentation';
import { useCompanionCloud } from './companionCloudStore';
import { cindyDeviceKey, cindyDeviceOptions, isCindyDeviceBot, taskCreatorFilterKey } from './cindyDeviceRoster';
import { useRemoteBots, useRemoteCindyIds } from './useRemoteBots';
import { settleBackgroundSidebarOpen, settleUserSidebarOpen } from '@/features/right-sidebar/lib/sidebarTabLimit';

const TASK_PREVIEW = 5;
const OUTPUT_PREVIEW = 3;
const OUTPUT_LIMIT = 30;

function useToggle(): [boolean, () => void] {
  const [open, setOpen] = useState(false);
  return [open, () => setOpen((value) => !value)];
}

function Section({ label, children, divided = true, action }: { label: string; children: ReactNode; divided?: boolean; action?: ReactNode }) {
  return (
    <section className={cn('px-2 py-1.5', divided && 'border-t border-[var(--border-default)]')}>
      <div className="flex items-center justify-between px-2 pb-1 pt-0.5"><h3 className="text-12 font-normal text-[var(--text-tertiary)]">{label}</h3>{action}</div>
      <div className="flex flex-col">{children}</div>
    </section>
  );
}

function Row({
  icon,
  title,
  meta,
  inlineMeta = false,
  trailing,
  muted = false,
  onClick,
  onContextMenu,
  onKeyDown,
  testId,
}: {
  icon?: ReactNode;
  title: string;
  meta?: string;
  inlineMeta?: boolean;
  trailing?: ReactNode;
  muted?: boolean;
  onClick?: () => void;
  onContextMenu?: (event: MouseEvent<HTMLButtonElement>) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void;
  testId?: string;
}) {
  const body = (
    <>
      {icon ? (
        <span className="flex w-5 shrink-0 justify-center text-[var(--text-secondary)]">{icon}</span>
      ) : null}
      <span className={cn('min-w-0 flex-1', inlineMeta && 'flex items-baseline gap-2')}>
        <span
          title={title}
          className={cn(
            'block min-w-0 truncate text-13 leading-5',
            inlineMeta && 'flex-1',
            muted ? 'text-[var(--text-secondary)]' : 'text-[var(--text-primary)]',
          )}
        >
          {title}
        </span>
        {meta ? <span title={meta} className={cn('block truncate text-12 leading-4 text-[var(--text-tertiary)]', inlineMeta && 'max-w-[40%] shrink-0')}>{meta}</span> : null}
      </span>
      {trailing ? <span className="flex shrink-0 items-center gap-1.5 pl-2 text-12 text-[var(--text-secondary)]">{trailing}</span> : null}
    </>
  );
  const className = 'flex min-h-8 w-full items-center gap-3 rounded-lg px-2 py-1 text-left';
  if (!onClick)
    return (
      <div data-testid={testId} className={className}>
        {body}
      </div>
    );
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      onContextMenu={onContextMenu}
      onKeyDown={onKeyDown}
      aria-haspopup={onContextMenu ? 'menu' : undefined}
      className={cn(className, 'select-none outline-none hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]')}
    >
      {body}
    </button>
  );
}

function FoldRow({ label, open, onClick, indent }: { label: string; open: boolean; onClick: () => void; indent: boolean }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onClick}
      className={cn(
        'flex min-h-8 w-full items-center gap-1.5 rounded-lg px-2 text-left text-12 text-[var(--text-tertiary)] outline-none',
        'hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
        indent && 'pl-10',
      )}
    >
      <span>{label}</span>
      <ChevronDown size={12} className={cn('shrink-0 transition-transform duration-150', open && 'rotate-180')} />
    </button>
  );
}

interface ComputerRowModel {
  key: string;
  name: string;
  current: boolean;
  online: boolean;
  unread?: boolean;
  outdated?: boolean;
  onSelect?: () => void;
}

function ComputerRows({ rows }: { rows: ComputerRowModel[] }) {
  const { t } = useTranslation();
  const [showOffline, toggleOffline] = useToggle();
  const current = rows.filter((row) => row.current);
  const online = rows.filter((row) => !row.current && row.online);
  const offline = rows.filter((row) => !row.current && !row.online);
  const render = (row: ComputerRowModel) => (
    <Row
      key={row.key}
      testId="bot-glance-computer"
      icon={<Monitor size={16} />}
      title={row.name}
      muted={!row.current && !row.online}
      meta={row.current ? t('bots.glance.runningHere')
        : row.outdated ? t(isCloudDeviceId(row.key) ? 'bots.cloud.projectUnavailableMeta' : 'bots.cloud.targetOutdatedMeta')
        : row.online ? t('bots.glance.online') : t('bots.glance.offline')}
      inlineMeta={!row.outdated}
      trailing={
        row.current ? (
          <Check size={14} className="text-[var(--text-primary)]" aria-label={t('bots.glance.current')} />
        ) : row.unread ? (
          <span aria-label={t('bots.devicePicker.unread')} className="size-1.5 rounded-full bg-[var(--bot-unread-bg)]" />
        ) : null
      }
      onClick={!row.current && row.online ? row.onSelect : undefined}
    />
  );
  return (
    <>
      {current.map(render)}
      {online.map(render)}
      {offline.length > 0 ? (
        <FoldRow
          indent
          open={showOffline}
          onClick={toggleOffline}
          label={t('bots.glance.offlineCount', { count: offline.length })}
        />
      ) : null}
      {showOffline ? offline.map(render) : null}
    </>
  );
}

function CloudComputers({
  bot,
  open,
  state,
  onClose,
}: {
  bot: BotChatIdentity;
  open: boolean;
  state: HomeSwitch;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const loaded = useRef(false);
  useEffect(() => {
    if (open && !loaded.current) {
      loaded.current = true;
      state.load();
    }
    if (!open) loaded.current = false;
  }, [open]);
  const targets = state.choices && state.choices.mode !== 'unavailable' ? state.choices.targets : [];
  const rows: ComputerRowModel[] = [
    { key: `home:${state.home ?? ''}`, name: state.homeName, current: true, online: true },
    ...targets
      .filter((target) => target.deviceId !== state.home)
      .map((target) => ({
        key: target.deviceId,
        name: state.targetName(target),
        current: false,
        online: target.online,
        ...(target.outdated ? { outdated: true } : {}),
        onSelect: () => {
          onClose();
          state.setError(null);
          state.setPending(target);
        },
      })),
  ];
  return (
    <>
      <ComputerRows rows={rows} />
      {state.choicesFailed ? (
        <p className="px-2 pb-1 text-12 text-[var(--text-tertiary)]">{t('bots.cloud.devicesFailed')}</p>
      ) : !state.movable ? (
        <p className="px-2 pb-1 text-12 text-[var(--text-tertiary)]">{t('bots.cloud.resumeToMove', { name: bot.name })}</p>
      ) : null}
    </>
  );
}

function useCindyComputerRows(bot: BotChatIdentity, enabled: boolean): ComputerRowModel[] | null {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const cloud = useCompanionCloud();
  const bots = withoutCloudCompanions(withoutShadowedBots(useBotProfiles(), cloud), cloud);
  const remoteBots = withoutCloudCompanions(cloudRemoteBots(cloud, useRemoteBots()), cloud);
  const devices = useDeviceLinkDeviceList();
  const unread = useBotUnreadCounts();
  if (!enabled) return null;
  const options = cindyDeviceOptions(bots, remoteBots, devices ?? [], withTopicUnreadCounts(bots, unread), t('bots.cloud.thisComputer'));
  const currentKey = cindyDeviceKey(bot);
  if (options.length < 2 || !options.some((option) => option.key === currentKey)) return null;
  return options.map((option) => ({
    key: option.key,
    name: option.deviceName || option.label,
    current: option.key === currentKey,
    online: !isBotKnownOffline(option.online, 'deviceId' in option.bot ? option.bot.connectionKnown : undefined),
    unread: option.unread,
    onSelect: () => navigate(option.route),
  }));
}

export function BotGlanceComputers({
  bot,
  open,
  cloudHome,
  homeSwitch,
  onClose,
}: {
  bot: BotChatIdentity;
  open: boolean;
  cloudHome: boolean;
  homeSwitch: HomeSwitch;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const devices = useDeviceLinkDeviceList();
  const cindyRows = useCindyComputerRows(bot, !cloudHome && isCindyDeviceBot(bot));
  if (cloudHome) return <CloudComputers bot={bot} open={open} state={homeSwitch} onClose={onClose} />;
  if (cindyRows) return <ComputerRows rows={cindyRows} />;
  const selfName = devices?.find((device) => device.isSelf)?.name?.trim();
  const name = bot.deviceId
    ? bot.deviceName?.trim() || t('bots.cloud.unknownDevice')
    : selfName || t('bots.cloud.thisComputer');
  return <ComputerRows rows={[{ key: bot.deviceId ?? 'local', name, current: true, online: true }]} />;
}

const Computers = BotGlanceComputers;

interface OutputFile {
  key: string;
  name: string;
  absolutePath?: string;
  childSessionId: string | null;
  taskTitle: string;
  at: number;
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function useOutputs(sessionId: string, botId: string): OutputFile[] {
  const delegations = useBotDelegationRecords(sessionId);
  return useMemo(() => {
    const files: OutputFile[] = [];
    for (const delegation of delegations) {
      if (delegation.requestingBotId !== botId || delegation.status !== 'completed') continue;
      for (const artifact of delegation.artifacts) {
        if (artifact.status === 'deleted') continue;
        const name = basename(artifact.path);
        if (!isBotPrimaryGeneratedFile({ path: artifact.absolutePath ?? artifact.path, name, source: 'tool' })) continue;
        files.push({
          key: `${delegation.id}:${artifact.path}`,
          name,
          absolutePath: artifact.absolutePath,
          childSessionId: delegation.childSessionId,
          taskTitle: delegation.title,
          at: delegation.completedAt ?? delegation.updatedAt,
        });
      }
    }
    return files.sort((a, b) => b.at - a.at).slice(0, OUTPUT_LIMIT);
  }, [botId, delegations]);
}


function Outputs({ sessionId, botId, onClose, prs }: { sessionId: string; botId: string; onClose: () => void; prs: SessionPrRef[] }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [showAll, toggleAll] = useToggle();
  const files = useOutputs(sessionId, botId);
  const outputs = [
    ...files.map(file => ({ kind: 'file' as const, key: `file:${file.key}`, at: file.at, file })),
    ...prs.map(pr => ({ kind: 'pr' as const, key: `pr:${prStatusKey(pr)}`, at: pr.lastSeenAt, pr })),
  ].sort((a, b) => b.at - a.at || a.key.localeCompare(b.key));
  if (outputs.length === 0) return null;
  const open = async (file: OutputFile) => {
    const deviceId = remoteProjectsStore.getSessionDeviceId(sessionId);
    if (file.absolutePath && !deviceId) {
      const result = await window.electronAPI.openPath(file.absolutePath);
      if (shouldShowOpenPathError(result)) toast.error(t('bots.glance.openFailed'));
      return;
    }
    const childId = file.childSessionId;
    if (!childId) return;
    if (deviceId) {
      const origin = remoteProjectsStore.getSessionDeviceId(childId);
      if (origin && origin !== deviceId) return;
      remoteProjectsStore.pinSessionOrigin(deviceId, childId);
    }
    onClose();
    navigate(await resolveSessionRoute(childId));
  };
  const visible = showAll ? outputs : outputs.slice(0, OUTPUT_PREVIEW);
  return (
    <Section label={t('bots.glance.outputs')}>
      {visible.map(output => output.kind === 'pr' ? <PrOutput key={output.key} pr={output.pr} /> : (
        <Row
          key={output.key}
          testId="bot-glance-output"
          icon={<FileTypeIcon name={output.file.name} />}
          title={output.file.name}
          onClick={() => void open(output.file)}
        />
      ))}
      {outputs.length > OUTPUT_PREVIEW ? (
        <FoldRow indent={false} open={showAll} onClick={toggleAll} label={showAll ? t('bots.glance.showLess') : t('bots.glance.showMore')} />
      ) : null}
    </Section>
  );
}

function Activity({ bot, onClose }: { bot: BotChatIdentity; onClose(): void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { sessions: local } = useCCSessions({ includeArchived: 'all' });
  const remote = useRemoteProjectSessions();
  const creators = useTaskCreatorIndex();
  const cloud = useCompanionCloud();
  const cindyIds = useRemoteCindyIds();
  const key = taskCreatorFilterKey(cindyIds.has(bot.id) ? { ...bot, templateId: 'cindy' } : bot, cloud);
  const remoteBots = useRemoteBots();
  const hostsKey = JSON.stringify([...new Map(remoteBots.filter(row => row.online &&
    taskCreatorFilterKey(cindyIds.has(row.id) ? { ...row, templateId: 'cindy' } : row, cloud) === key)
    .map(row => [row.deviceId, row.deviceName])).entries()]);
  useEffect(() => {
    for (const [id, name] of JSON.parse(hostsKey) as Array<[string, string]>) {
      for (const status of ['active', 'archived'] as const)
        void refreshRemoteDeviceSessions(id, name, { status, coalescingMode: 'weak' });
    }
  }, [hostsKey]);
  const tasks = useMemo(() => [...local, ...remote]
    .filter(task => task.id !== bot.sessionId && isTaskListSession(task)
      && (task.status === 'active' || task.status === 'archived')
      && matchesTaskCreators(task, [key], creators))
    .sort((a, b) => sessionActivityMs(b) - sessionActivityMs(a)), [local, remote, creators, key, bot.sessionId]);
  const recentTasks = useMemo(() => tasks.slice(0, OUTPUT_LIMIT), [tasks]);
  const ids = useMemo(() => recentTasks.map(task => task.id), [recentTasks]);
  const { registerPrConsumer } = usePrActions();
  useEffect(() => {
    const stops = recentTasks.map(task => registerPrConsumer(task.id, task.deviceLinkDeviceId));
    return () => stops.forEach(stop => stop());
  }, [recentTasks, registerPrConsumer]);
  const refs = usePrRefsForSessions(ids);
  const prs = useMemo(() => {
    const unique = new Map<string, SessionPrRef>();
    for (const ref of [...refs].sort((a, b) => b.lastSeenAt - a.lastSeenAt)) {
      if (!unique.has(prStatusKey(ref))) unique.set(prStatusKey(ref), ref);
    }
    return [...unique.values()];
  }, [refs]);
  const [allTasks, toggleTasks] = useToggle();
  const openTask = async (task: Session) => {
    if (task.deviceLinkDeviceId) remoteProjectsStore.pinSessionOrigin(task.deviceLinkDeviceId, task.id);
    onClose();
    navigate(await resolveSessionRoute(task.id));
  };
  return <>
    {recentTasks.length > 0 ? <Section label={t('bots.glance.recentTasks')}>
      {(allTasks ? recentTasks : recentTasks.slice(0, TASK_PREVIEW)).map(task =>
        <RecentTask key={`task:${task.deviceLinkDeviceId ?? ''}:${task.id}`} task={task} onOpen={() => void openTask(task)} />)}
      {recentTasks.length > TASK_PREVIEW ? <FoldRow indent open={allTasks} onClick={toggleTasks} label={t(allTasks ? 'bots.glance.showLess' : 'bots.glance.showMore')} /> : null}
    </Section> : null}
    <Outputs sessionId={bot.sessionId ?? ''} botId={bot.id} onClose={onClose} prs={prs} />
  </>;
}

function RecentTask({ task, onOpen }: { task: Session; onOpen(): void }) {
  const attention = useSessionAttentionKind(task.id);
  const { t } = useTranslation();
  const automatic = task.companion?.role === 'routine' || task.source === 'scheduler';
  return <Row testId="bot-glance-task" icon={automatic
    ? <span role="img" aria-label={t('scheduler.page.title')}>
        <AutomationTimerIcon size={16} className="size-5" />
      </span>
    : <MessageCircle size={16} />} title={task.title}
    onClick={onOpen}
    trailing={attention === 'done'
      ? <span className="flex items-center" role="img" aria-label={t('bots.glance.unread')}><AttentionDot tone="done" /></span>
      : undefined} />;
}

function PrOutput({ pr }: { pr: SessionPrRef }) {
  const { statuses, successfulStatuses } = usePrStatuses(pr.sessionId);
  const result = statuses.get(prStatusKey(pr));
  const status = result?.ok ? result : successfulStatuses.get(prStatusKey(pr));
  const kind = status?.ok ? status.status : null;
  const Icon = kind ? PR_STATUS_ICON[kind] : GitPullRequest;
  return (
    <Row
      testId="bot-glance-pr"
      title={(status?.ok ? status.title?.trim() : undefined) || `${pr.owner}/${pr.repo}`}
      icon={
        <Icon
          size={16}
          style={{ color: prStatusColor(kind, status?.ok ? status.conflicts : null) }}
        />
      }
      onClick={() => void window.electronAPI.openExternal(sessionPrUrl(pr))}
    />
  );
}

export function BotGlanceButton({
  bot,
  cloudHome,
  rightSidebarHost: hostProp,
}: {
  bot: BotChatIdentity;
  cloudHome: boolean;
  rightSidebarHost?: RightSidebarHostBridge | null;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const homeSwitch = useCompanionHomeSwitch({ id: bot.id, name: bot.name }, 'toast');
  const contextHost = useRightSidebarHost();
  const rightSidebarHost = hostProp ?? contextHost;
  const rightSidebarCollapsed = useRightSidebarCollapsed(rightSidebarHost);
  const rightSidebarDetached = useRightSidebarDetached(rightSidebarHost);
  const sessionId = bot.sessionId ?? '';
  const visibleTabId = useRightSidebarVisibleTabId(rightSidebarHost, sessionId);
  const sidebarBucket = useSyncExternalStore(
    (listener) =>
      rightSidebarHost && sessionId
        ? subscribeSidebarTabs((changedId) => {
            if (changedId === sessionId) listener();
          })
        : () => {},
    () => (rightSidebarHost && sessionId ? getSidebarTabBucket(sessionId) : null),
    () => null,
  );
  const ensuredSessionRef = useRef<string | null>(null);
  const botIdentityRef = useRef(bot);
  botIdentityRef.current = bot;
  useEffect(() => {
    if (!rightSidebarHost || rightSidebarDetached || rightSidebarCollapsed || !sessionId) {
      if (rightSidebarCollapsed || rightSidebarDetached) ensuredSessionRef.current = null;
      return;
    }
    if (ensuredSessionRef.current === sessionId) return;
    ensuredSessionRef.current = sessionId;
    const currentBot = botIdentityRef.current;
    const availabilityInput = rightSidebarHost.getTabAvailabilityInput?.(sessionId) ?? undefined;
    void settleBackgroundSidebarOpen(ensureBotGlanceOverviewTab({
      sessionId,
      bot: currentBot,
      ...(availabilityInput ? { availabilityInput } : {}),
    }));
  }, [rightSidebarCollapsed, rightSidebarDetached, rightSidebarHost, sessionId]);
  if (!sessionId) return null;

  const label = t('bots.glance.open', { name: bot.name });

  if (rightSidebarHost && !rightSidebarDetached) {
    const activeTabId = visibleTabId === undefined ? sidebarBucket?.activeTabId : visibleTabId;
    const activeTab = sidebarBucket?.tabs.find((tab) => tab.id === activeTabId);
    const panelActive = !rightSidebarCollapsed && activeTab?.kind === 'bot-glance';
    return (
      <Tip text={label}>
        <button
          type="button"
          data-testid="bot-glance-button"
          aria-label={label}
          aria-pressed={panelActive}
          onClick={() => {
            void settleUserSidebarOpen(toggleBotGlanceTab({
              sessionId,
              bot,
              cloudHome,
              rightSidebarCollapsed,
              visibleTabId,
            }));
          }}
          className={cn(
            'cindy-button-frame relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:var(--surface-hover)] enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:var(--surface-hover)] enabled:hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            panelActive && '[--button-face-bg:var(--surface-hover)] text-[var(--text-primary)]',
          )}
          style={WINDOW_NO_DRAG_STYLE}
        >
          <LayoutGrid size={15} aria-hidden />
        </button>
      </Tip>
    );
  }

  return (
    <>
    <Popover open={open} onOpenChange={setOpen}>
      <Tip text={label}><PopoverTrigger asChild>
        <button
          type="button"
          data-testid="bot-glance-button"
          aria-label={label}
          className={cn(
            'cindy-button-frame relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:var(--surface-hover)] enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:var(--surface-hover)] enabled:hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            open && '[--button-face-bg:var(--surface-hover)] text-[var(--text-primary)]',
          )}
          style={WINDOW_NO_DRAG_STYLE}
        >
          <LayoutGrid size={15} aria-hidden />
        </button>
      </PopoverTrigger></Tip>
      <PopoverContent
        align="end"
        sideOffset={6}
        collisionPadding={12}
        data-testid="bot-glance-popover"
        aria-label={label}
        className="w-[360px] max-w-[calc(100vw-24px)] overflow-y-auto p-0"
        style={{ maxHeight: 'var(--radix-popover-content-available-height, calc(100dvh - 24px))', ...WINDOW_NO_DRAG_STYLE }}
      >
        <div className="flex items-center gap-3 px-4 pb-1 pt-3">
          {isLiveBlackCatAvatar(bot.avatar)
            ? <LiveCompanionAvatar bot={bot} size="lg" />
            : <BotAvatar bot={bot} size="md" />}
          <span className="min-w-0 truncate text-15 font-medium text-[var(--text-primary)]">{bot.name}</span>
        </div>
        <Section label={t('bots.glance.computers')} divided={false}>
          <Computers
            bot={bot}
            open={open}
            cloudHome={cloudHome}
            homeSwitch={homeSwitch}
            onClose={() => setOpen(false)}
          />
        </Section>
        <Activity bot={bot} onClose={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
    {cloudHome ? <HomeSwitchConfirm bot={{ id: bot.id, name: bot.name }} state={homeSwitch} /> : null}
    </>
  );
}
