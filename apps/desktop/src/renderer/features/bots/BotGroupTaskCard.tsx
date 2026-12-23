import { useSyncExternalStore } from 'react';
import { ArrowUpRight, ChevronRight, CornerDownRight, ListTodo } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { useRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { useSessionAttentionKind } from '@/lib/sessionAttentionStore';
import { sessionsStore } from '@/lib/sessionsStore';
import { cn } from '@/lib/utils';
import { useAgentIslandActivity } from '@/state/agentIslandActivity';
import type {
  BotGroupLiveTaskItem,
  BotGroupLiveTaskState,
  BotGroupMessageView,
  BotGroupProcessRef,
  BotGroupStartedTaskRef,
  BotGroupTaskCardView,
} from '../../../shared/botGroupChat';
import { BotTaskCard } from './BotCollaborationCard';
import { useBotProfiles } from './botStore';
import { companionRunsHere } from './companionCloudPresentation';
import { useCompanionCloud } from './companionCloudStore';

type PrivateTaskStatus = 'running' | 'needs-action' | 'error' | 'idle';

const PRIVATE_STATUS_LABEL: Record<PrivateTaskStatus, string> = {
  running: 'chat.botStartedTasks.status.running',
  'needs-action': 'chat.botStartedTasks.status.needsAction',
  error: 'chat.botStartedTasks.status.error',
  idle: 'chat.botStartedTasks.status.idle',
};

const NOOP_SUBSCRIBE = () => () => {};

function liveTaskStateToPrivateStatus(state: BotGroupLiveTaskState): PrivateTaskStatus {
  if (state === 'waiting') return 'needs-action';
  if (state === 'failed') return 'error';
  return state;
}

function resolvePrivateTaskStatus(
  phase: string | undefined,
  attention: string | null | undefined,
  knownActive: boolean,
): PrivateTaskStatus | null {
  if (phase === 'needs-interaction' || attention === 'awaiting') return 'needs-action';
  if (phase === 'running') return 'running';
  if (phase === 'error' || attention === 'error') return 'error';
  if (phase === 'completed' || knownActive) return 'idle';
  return null;
}

const INSET_CARD_SURFACE = 'rounded-lg bg-[var(--surface)]';
const ELEVATED_CARD_SURFACE = 'rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]';

export function BotGroupTaskCard({
  task,
  owned,
  botId,
  inset = true,
}: {
  task: BotGroupTaskCardView;
  owned: boolean;
  botId: string | null;
  inset?: boolean;
}) {
  const { t } = useTranslation();
  const profiles = useBotProfiles();
  const cloud = useCompanionCloud();
  if (owned && botId !== null && companionRunsHere(cloud, profiles.map((bot) => bot.id), botId)) {
    return (
      <div data-testid="bot-group-task" data-state={task.state} className="min-w-0 max-w-full">
        <BotTaskCard card={task.meta} sessionId={task.meta.parentSessionId ?? undefined} surface={inset ? 'inset' : 'elevated'} />
      </div>
    );
  }
  const state = t(`bots.groupChat.task.state.${task.state}`);
  return (
    <div
      data-testid="bot-group-task"
      data-state={task.state}
      className={cn(
        'flex w-fit min-w-0 max-w-full items-start gap-2.5 px-3 py-2',
        inset ? INSET_CARD_SURFACE : ELEVATED_CARD_SURFACE,
      )}
    >
      <ListTodo size={14} aria-hidden className="mt-1 shrink-0 text-[var(--text-tertiary)]" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span title={task.title} className="truncate text-13 font-medium leading-6 text-[var(--text-primary)]">{task.title}</span>
        <span className="min-w-0 break-words text-12 leading-5 text-[var(--text-tertiary)]">
          {task.state === 'waiting' && task.summary ? `${state} · ${task.summary}` : state}
        </span>
      </div>
    </div>
  );
}

function BotGroupCompactLiveTaskCard({
  task,
  inset = true,
}: {
  task: NonNullable<BotGroupMessageView['liveTask']>;
  inset?: boolean;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const cloud = useCompanionCloud();
  const selfDeviceId = cloud?.selfDeviceId ?? null;
  const deviceId = task.deviceId ?? null;
  const here = task.here ?? (!deviceId || (Boolean(selfDeviceId) && deviceId === selfDeviceId));
  const liveOverlay = Boolean(task.openable && (task.state === 'running' || task.state === 'waiting'));
  const localTitle = useSyncExternalStore(
    liveOverlay && here ? (onChange => sessionsStore.subscribe(onChange)) : NOOP_SUBSCRIBE,
    () => (liveOverlay && here ? sessionsStore.getTitleById(task.taskId) : null),
  );
  const localRecordStatus = useSyncExternalStore(
    liveOverlay && here ? (onChange => sessionsStore.subscribe(onChange)) : NOOP_SUBSCRIBE,
    () => (liveOverlay && here ? sessionsStore.findById(task.taskId)?.status : undefined),
  );
  const remoteSub = liveOverlay && !here && typeof remoteProjectsStore.subscribe === 'function'
    ? remoteProjectsStore.subscribe
    : NOOP_SUBSCRIBE;
  const remoteTitle = useSyncExternalStore(
    remoteSub,
    () => (liveOverlay && !here && typeof remoteProjectsStore.getSessionTitle === 'function'
      ? remoteProjectsStore.getSessionTitle(task.taskId)
      : null),
  );
  const localLive = useAgentIslandActivity(liveOverlay && here ? task.taskId : '');
  const remoteLive = useRemoteSessionActivity(liveOverlay && !here ? task.taskId : '', liveOverlay && !here ? deviceId ?? undefined : undefined);
  const attention = useSessionAttentionKind(liveOverlay && here ? task.taskId : '');
  const fallbackStatus = liveTaskStateToPrivateStatus(task.state);
  const liveStatus = !liveOverlay
    ? null
    : localRecordStatus === 'archived' || localRecordStatus === 'deleted'
      ? 'idle'
      : resolvePrivateTaskStatus(here ? localLive?.phase : remoteLive?.phase, here ? attention : undefined, localRecordStatus === 'active');
  const status = liveStatus ?? fallbackStatus;
  const title = (liveOverlay ? (here ? localTitle : remoteTitle) : null) || task.title || t('bots.groupChat.task.untitled');
  const dot = status === 'needs-action' ? 'awaiting' : status === 'error' ? 'error' : null;
  const open = () => {
    if (!here && deviceId) remoteProjectsStore.pinSessionOrigin(deviceId, task.taskId);
    void resolveSessionRoute(task.taskId, undefined, here ? undefined : { remote: true }).then(route => navigate(route));
  };
  const inner = (
    <>
      <CornerDownRight size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
      <span title={title} className="min-w-0 truncate text-13 font-medium leading-[1.846] text-[var(--text-primary)]">{title}</span>
      <span className="inline-flex shrink-0 items-center gap-1 text-12 leading-[1.667] text-[var(--text-tertiary)]">
        <span aria-hidden>·</span>
        {dot ? <AttentionDot tone={dot} /> : null}
        <span>{t(PRIVATE_STATUS_LABEL[status])}</span>
      </span>
      {task.openable ? <ChevronRight size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" /> : null}
    </>
  );
  return (
    <div
      data-testid="bot-group-live-task"
      data-presentation="compact"
      data-state={task.state}
      className={cn(
        'flex w-fit min-w-0 max-w-full items-center',
        inset ? INSET_CARD_SURFACE : ELEVATED_CARD_SURFACE,
      )}
    >
      {task.openable ? (
        <button
          type="button"
          onClick={open}
          aria-label={t('bots.groupChat.task.open', { title })}
          className={cn(
            'flex min-h-8 min-w-0 flex-1 items-center gap-2 px-3 py-1.5 text-left outline-none hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            inset ? 'rounded-lg' : 'rounded-xl',
          )}
        >
          {inner}
        </button>
      ) : (
        <div className="flex min-h-8 min-w-0 flex-1 items-center gap-2 px-3 py-1.5 text-left">
          {inner}
        </div>
      )}
    </div>
  );
}

export function BotGroupLiveTaskCard({
  task,
  inset = true,
}: {
  task: NonNullable<BotGroupMessageView['liveTask']>;
  inset?: boolean;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  if (task.presentation === 'compact') {
    return <BotGroupCompactLiveTaskCard task={task} inset={inset} />;
  }
  const state = t(`bots.groupChat.task.live.${task.state}`);
  const asked = task.requesterName ? t('bots.groupChat.task.askedBy', { requester: task.requesterName }) : '';
  const status = [asked, state, task.summary].filter(Boolean).join(' · ');
  const open = () => {
    if (!task.here && task.deviceId) remoteProjectsStore.pinSessionOrigin(task.deviceId, task.taskId);
    void resolveSessionRoute(task.taskId, undefined, task.here ? undefined : { remote: true }).then(route => navigate(route));
  };
  const title = task.title || t('bots.groupChat.task.untitled');
  const body = <>
    <ListTodo size={14} aria-hidden className="mt-1 shrink-0 text-[var(--text-tertiary)]" />
    <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
      <span title={title} className="truncate text-13 font-medium leading-[1.846] text-[var(--text-primary)]">{title}</span>
      <span title={status} className="min-w-0 truncate text-12 leading-[1.667] text-[var(--text-tertiary)]">{status}</span>
    </span>
  </>;
  const pr = task.prUrl ? <button type="button" onClick={() => void window.electronAPI.openExternal(task.prUrl!)}
    className="mt-0.5 flex h-6 shrink-0 items-center gap-0.5 rounded-lg px-1.5 text-12 font-medium text-[var(--text-secondary)] outline-none hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
    {t('bots.groupChat.task.pr', { number: task.prUrl.split('/').pop() })}<ArrowUpRight size={12} aria-hidden />
  </button> : null;
  return (
    <div
      data-testid="bot-group-live-task"
      data-state={task.state}
      className={cn(
        'flex w-fit min-w-0 max-w-full items-start gap-1',
        inset ? INSET_CARD_SURFACE : ELEVATED_CARD_SURFACE,
      )}
    >
      {task.openable ? (
        <button
          type="button"
          onClick={open}
          aria-label={t('bots.groupChat.task.open', { title: task.title })}
          className={cn(
            'flex min-w-0 flex-1 items-start gap-2.5 px-3 py-2 outline-none hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            inset ? 'rounded-lg' : 'rounded-xl',
          )}
        >
          {body}
        </button>
      ) : <div className="flex min-w-0 flex-1 items-start gap-2.5 px-3 py-2">{body}</div>}
      {pr && <span className="py-1.5 pr-1.5">{pr}</span>}
    </div>
  );
}

function BotGroupPrivateTaskEntry({
  taskRef,
  fallbackDeviceId,
  inset = true,
}: {
  taskRef: BotGroupStartedTaskRef;
  fallbackDeviceId?: string;
  inset?: boolean;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const cloud = useCompanionCloud();
  const selfDeviceId = cloud?.selfDeviceId ?? null;
  const deviceId = taskRef.deviceId ?? fallbackDeviceId ?? null;
  const here = !deviceId || (Boolean(selfDeviceId) && deviceId === selfDeviceId);
  const localTitle = useSyncExternalStore(
    here ? (onChange => sessionsStore.subscribe(onChange)) : NOOP_SUBSCRIBE,
    () => (here ? sessionsStore.getTitleById(taskRef.taskId) : null),
  );
  const localRecordStatus = useSyncExternalStore(
    here ? (onChange => sessionsStore.subscribe(onChange)) : NOOP_SUBSCRIBE,
    () => (here ? sessionsStore.findById(taskRef.taskId)?.status : undefined),
  );
  const remoteSub = !here && typeof remoteProjectsStore.subscribe === 'function'
    ? remoteProjectsStore.subscribe
    : NOOP_SUBSCRIBE;
  const remoteTitle = useSyncExternalStore(
    remoteSub,
    () => (!here && typeof remoteProjectsStore.getSessionTitle === 'function'
      ? remoteProjectsStore.getSessionTitle(taskRef.taskId)
      : null),
  );
  const localLive = useAgentIslandActivity(here ? taskRef.taskId : '');
  const remoteLive = useRemoteSessionActivity(here ? '' : taskRef.taskId, here ? undefined : deviceId ?? undefined);
  const attention = useSessionAttentionKind(here ? taskRef.taskId : '');
  const title = (here ? localTitle : remoteTitle) || t('bots.groupChat.task.untitled');
  const status = localRecordStatus === 'archived' || localRecordStatus === 'deleted'
    ? null
    : resolvePrivateTaskStatus(here ? localLive?.phase : remoteLive?.phase, here ? attention : undefined, localRecordStatus === 'active');
  const dot = status === 'needs-action' ? 'awaiting' : status === 'error' ? 'error' : null;
  const open = () => {
    if (!here && deviceId) remoteProjectsStore.pinSessionOrigin(deviceId, taskRef.taskId);
    void resolveSessionRoute(taskRef.taskId, undefined, here ? undefined : { remote: true }).then(route => navigate(route));
  };
  return (
    <div
      data-testid="bot-group-private-task"
      data-state={status ?? 'unknown'}
      className={cn(
        'flex w-fit min-w-0 max-w-full items-center',
        inset ? INSET_CARD_SURFACE : ELEVATED_CARD_SURFACE,
      )}
    >
      <button
        type="button"
        onClick={open}
        aria-label={t('bots.groupChat.task.open', { title })}
        className={cn(
          'flex min-h-8 min-w-0 flex-1 items-center gap-2 px-3 py-1.5 text-left outline-none hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          inset ? 'rounded-lg' : 'rounded-xl',
        )}
      >
        <CornerDownRight size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
        <span title={title} className="min-w-0 truncate text-13 font-medium leading-[1.846] text-[var(--text-primary)]">{title}</span>
        {status ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-12 leading-[1.667] text-[var(--text-tertiary)]">
            <span aria-hidden>·</span>
            {dot ? <AttentionDot tone={dot} /> : null}
            <span>{t(PRIVATE_STATUS_LABEL[status])}</span>
          </span>
        ) : null}
        <ChevronRight size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
      </button>
    </div>
  );
}

export function BotGroupMessageTasks({
  liveTasks,
  process,
  groupId,
  inset = true,
}: {
  liveTasks?: readonly BotGroupLiveTaskItem[];
  process?: BotGroupProcessRef;
  groupId?: string;
  inset?: boolean;
}) {
  const publicTasks = liveTasks ?? [];
  const publicIds = new Set(publicTasks.map(task => task.taskId));
  const privateTasks = (!groupId || !process || process.groupId === groupId)
    ? (process?.startedTasks ?? []).filter(ref => !publicIds.has(ref.taskId))
    : [];
  if (!publicTasks.length && !privateTasks.length) return null;
  return (
    <div data-testid="bot-group-task-entries" className="flex min-w-0 max-w-full flex-col gap-1.5">
      {publicTasks.map(task => <BotGroupLiveTaskCard key={task.taskId} task={task} inset={inset} />)}
      {privateTasks.map(taskRef => (
        <BotGroupPrivateTaskEntry key={taskRef.taskId} taskRef={taskRef} fallbackDeviceId={process?.deviceId} inset={inset} />
      ))}
    </div>
  );
}
