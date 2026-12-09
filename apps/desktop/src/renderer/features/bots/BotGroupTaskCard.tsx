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
import { useAgentIslandActivity } from '@/state/agentIslandActivity';
import type {
  BotGroupLiveTaskItem,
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

export function BotGroupTaskCard({ task, owned, botId }: { task: BotGroupTaskCardView; owned: boolean; botId: string | null }) {
  const { t } = useTranslation();
  const profiles = useBotProfiles();
  const cloud = useCompanionCloud();
  if (owned && botId !== null && companionRunsHere(cloud, profiles.map((bot) => bot.id), botId)) {
    return (
      <div data-testid="bot-group-task" data-state={task.state} className="min-w-0 max-w-full">
        <BotTaskCard card={task.meta} sessionId={task.meta.parentSessionId ?? undefined} inset />
      </div>
    );
  }
  const state = t(`bots.groupChat.task.state.${task.state}`);
  return (
    <div
      data-testid="bot-group-task"
      data-state={task.state}
      className="flex w-fit min-w-0 max-w-full items-start gap-2.5 rounded-lg bg-[var(--surface)] px-3 py-2"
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

export function BotGroupLiveTaskCard({ task }: { task: NonNullable<BotGroupMessageView['liveTask']> }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const state = t(`bots.groupChat.task.live.${task.state}`);
  const asked = task.requesterName ? t('bots.groupChat.task.askedBy', { requester: task.requesterName }) : '';
  const status = [asked, state, task.summary].filter(Boolean).join(' · ');
  const open = () => {
    if (!task.here && task.deviceId) remoteProjectsStore.pinSessionOrigin(task.deviceId, task.taskId);
    void resolveSessionRoute(task.taskId, undefined, task.here ? undefined : { remote: true }).then(route => navigate(route));
  };
  const body = <>
    <ListTodo size={14} aria-hidden className="mt-1 shrink-0 text-[var(--text-tertiary)]" />
    <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
      <span className="truncate text-13 font-medium leading-[1.846] text-[var(--text-primary)]">{task.title || t('bots.groupChat.task.untitled')}</span>
      <span title={status} className="min-w-0 truncate text-12 leading-[1.667] text-[var(--text-tertiary)]">{status}</span>
    </span>
  </>;
  const pr = task.prUrl ? <button type="button" onClick={() => void window.electronAPI.openExternal(task.prUrl!)}
    className="mt-0.5 flex h-6 shrink-0 items-center gap-0.5 rounded-lg px-1.5 text-12 font-medium text-[var(--text-secondary)] outline-none hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
    {t('bots.groupChat.task.pr', { number: task.prUrl.split('/').pop() })}<ArrowUpRight size={12} aria-hidden />
  </button> : null;
  return (
    <div data-testid="bot-group-live-task" data-state={task.state}
      className="flex w-fit min-w-0 max-w-full items-start gap-1 rounded-lg bg-[var(--surface)]">
      {task.openable ? (
        <button type="button" onClick={open} aria-label={t('bots.groupChat.task.open', { title: task.title })}
          className="flex min-w-0 flex-1 items-start gap-2.5 rounded-lg px-3 py-2 outline-none hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
          {body}
        </button>
      ) : <div className="flex min-w-0 flex-1 items-start gap-2.5 px-3 py-2">{body}</div>}
      {pr && <span className="py-1.5 pr-1.5">{pr}</span>}
    </div>
  );
}

function BotGroupPrivateTaskEntry({ taskRef, fallbackDeviceId }: { taskRef: BotGroupStartedTaskRef; fallbackDeviceId?: string }) {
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
    <div data-testid="bot-group-private-task" data-state={status ?? 'unknown'}
      className="flex w-fit min-w-0 max-w-full items-center rounded-lg bg-[var(--surface)]">
      <button
        type="button"
        onClick={open}
        aria-label={t('bots.groupChat.task.open', { title })}
        className="flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-3 py-1.5 text-left outline-none hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      >
        <CornerDownRight size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
        <span className="min-w-0 truncate text-13 font-medium leading-[1.846] text-[var(--text-primary)]">{title}</span>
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
}: {
  liveTasks?: readonly BotGroupLiveTaskItem[];
  process?: BotGroupProcessRef;
  groupId?: string;
}) {
  const publicTasks = liveTasks ?? [];
  const publicIds = new Set(publicTasks.map(task => task.taskId));
  const privateTasks = (!groupId || !process || process.groupId === groupId)
    ? (process?.startedTasks ?? []).filter(ref => !publicIds.has(ref.taskId))
    : [];
  if (!publicTasks.length && !privateTasks.length) return null;
  return (
    <div data-testid="bot-group-task-entries" className="flex min-w-0 max-w-full flex-col gap-1.5">
      {publicTasks.map(task => <BotGroupLiveTaskCard key={task.taskId} task={task} />)}
      {privateTasks.map(taskRef => (
        <BotGroupPrivateTaskEntry key={taskRef.taskId} taskRef={taskRef} fallbackDeviceId={process?.deviceId} />
      ))}
    </div>
  );
}
