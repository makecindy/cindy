/**
 * Tasks a teammate started or handed work to in one reply, shown under that reply in the teammate
 * chat: one light chip per task that opens it (2026-11-10). The teammate's tool steps stay folded, so
 * without this the owner had only the reply text to find the task. Read from the `send_to_session`
 * receipts of the turn, not from what the reply says.
 */
import { useId, useSyncExternalStore } from 'react';
import { ChevronDown, ChevronRight, CircleAlert, CornerDownLeft, CornerDownRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { ChatMessage } from '@/hooks/useCCAgentChat';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { useRemoteSessionTitle } from '@/features/device-link/remoteProjectsStore';
import { useRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { makerChatStore } from '@/lib/makerChatStore';
import type { SessionStatusInfo } from '@/lib/makerChatStore';
import { useSessionAttentionKind } from '@/lib/sessionAttentionStore';
import { usePluginEngineIdentity } from '@/hooks/usePluginEngines';
import { formatModelShortLabel } from '@/lib/modelShortLabel';
import type { BotStartedTask, BotStartedTaskLink, CompanionTaskModelSource, CompanionTaskRouteFailure } from '../../../shared/companionTaskDispatch';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '../../../shared/pluginEngines';
import type { AttentionKind } from '@/lib/sessionAttentionStore';
import { sessionsStore } from '@/lib/sessionsStore';
import { useAgentIslandActivity } from '@/state/agentIslandActivity';
import type { AgentIslandSessionPhase } from '../../../shared/agentIsland';
import { cn } from '@/lib/utils';
import { isSharedTaskPeer } from '@cindy/device-link';
import { buildSessionDeepLink, buildSessionMessageDeepLink, parseSessionDeepLinkHref } from '@/lib/deepLink';
import { toast } from '@/lib/toast';
import { useSessionLinkTarget } from './SessionLinkChip';
import { parseSourceSessionTarget } from '@cindy/maker-shared/message-source';
import { canonicalBotSessionId, useBotProfiles } from '@/features/bots/botStore';

import { CHAT_COLOR_TRANSITION_CLASS, CHAT_FOCUS_CLASS } from './chatChrome';
import type { RenderItem } from './messageWorkGroups';

function isSendToSession(message: ChatMessage): boolean {
  const name = message.toolName ?? '';
  if (/send_to_session$/.test(name)) return true;
  if (!/call_tool$/.test(name)) return false;
  let input = message.toolInput as { name?: unknown } | string | null | undefined;
  if (typeof input === 'string') { try { input = JSON.parse(input) as { name?: unknown }; } catch { return false; } }
  return typeof input === 'object' && input?.name === 'send_to_session';
}

function receiptOf(content: unknown): Record<string, unknown> | null {
  const read = (value: unknown): Record<string, unknown> | null => {
    if (typeof value === 'string') {
      try { return read(JSON.parse(value)); } catch { return null; }
    }
    if (Array.isArray(value)) {
      for (const part of value) {
        const found = read((part as { text?: unknown } | null)?.text ?? part);
        if (found) return found;
      }
      return null;
    }
    return value && typeof value === 'object' ? value as Record<string, unknown> : null;
  };
  return read(content);
}

const MODEL_ROUTE_SOURCE_LABEL = {
  'task-request': 'chat.botStartedTasks.route.request',
  'local-task-default': 'chat.botStartedTasks.route.localDefault',
  'companion-chat': 'chat.botStartedTasks.route.companionChat',
  'existing-task': 'chat.botStartedTasks.route.existingTask',
} as const satisfies Record<CompanionTaskModelSource, string>;

function parseLinkedSessionTarget(sessionId: string | undefined): { sessionId: string; deviceId?: string } | null {
  if (!sessionId) return null;
  const link = parseSessionDeepLinkHref(sessionId);
  if (link) return { sessionId: link.sessionId, ...(link.deviceId ? { deviceId: link.deviceId } : {}) };
  return parseSourceSessionTarget(sessionId);
}

/** The tasks one turn started or sent work to, in order, once each. */
export function collectBotStartedTasks(turn: readonly ChatMessage[]): BotStartedTask[] {
  const sends = new Set(turn.filter((message) => message.role === 'tool_use' && isSendToSession(message))
    .map((message) => message.toolUseId).filter((id): id is string => typeof id === 'string'));
  const tasks = new Map<string, BotStartedTask>();
  for (const message of turn) {
    if (message.role !== 'tool_result' || !message.toolUseId || !sends.has(message.toolUseId)) continue;
    const receipt = receiptOf(message.content);
    if (!receipt) continue;
    if (receipt.ok === false) {
      const { data } = receipt;
      const source = data && typeof data === 'object' && 'model_route_source' in data ? data.model_route_source : null;
      if (source === 'task-request' || source === 'local-task-default') {
        tasks.set(`failure:${message.toolUseId}`, { failure: source, toolUseId: message.toolUseId });
      }
      continue;
    }
    if (receipt.ok !== true || typeof receipt.target_session_id !== 'string') continue;
    const taskLink = typeof receipt.task_link === 'string' && parseSessionDeepLinkHref(receipt.task_link.trim())
      ? receipt.task_link.trim()
      : null;
    const sessionId = taskLink ?? receipt.target_session_id;
    const previous = tasks.get(sessionId);
    const previousLink = previous && !('failure' in previous) ? previous : undefined;
    const source = receipt.model_route_source;
    const startedHere = receipt.wake_kind === 'created' || receipt.wake_kind === 'provisioning';
    let route = previousLink?.route;
    if ((!route || startedHere) && typeof source === 'string' && Object.hasOwn(MODEL_ROUTE_SOURCE_LABEL, source)
      && typeof receipt.agent_kind === 'string' && typeof receipt.model === 'string' && receipt.model) {
      route = { source: source as CompanionTaskModelSource, agentKind: receipt.agent_kind, model: receipt.model,
        effort: typeof receipt.effort === 'string' ? receipt.effort : undefined,
        providerId: typeof receipt.provider_id === 'string' ? receipt.provider_id : undefined };
    }
    tasks.set(sessionId, {
      sessionId,
      title: typeof receipt.target_title === 'string' && receipt.target_title.trim()
        ? receipt.target_title.trim() : previousLink?.title ?? null,
      created: previousLink?.created === true || startedHere,
      ...(route ? { route } : {}),
    });
  }
  return [...tasks.values()];
}

/**
 * The buddy behind this session, when that session lives on this computer. A remote
 * session can carry the same bare id as a local buddy's canonical chat, so the
 * device has to agree before a local name may replace the remote title.
 */
export function currentBuddyName(
  sessionId: string | undefined,
  onThisComputer: boolean,
  bots: ReturnType<typeof useBotProfiles>,
): string | null {
  if (!sessionId || !onThisComputer) return null;
  const bare = sessionId.includes('::') ? sessionId.slice(sessionId.lastIndexOf('::') + 2) : sessionId;
  const name = bots.find((bot) => {
    const canonical = canonicalBotSessionId(bot);
    return canonical === sessionId || canonical === bare;
  })?.name.trim();
  return name || null;
}

/** The live title of a task this chat refers to; reads the target computer's store, never mixing local and remote IDs. */
export function useLinkedTaskTitle(sessionId: string | undefined, hostSessionId: string | undefined, fallback: string | null): string | null {
  const selfDeviceId = useOptionalAuthDeviceId();
  const target = parseLinkedSessionTarget(sessionId);
  const resolvedId = target?.sessionId ?? sessionId;
  const hostDeviceId = getStickySessionDeviceId(hostSessionId);
  // An explicit receipt device wins over the computer hosting the chat.
  // Only a session owned by this computer may read a local buddy's name or local task title.
  const deviceId = target?.deviceId ?? hostDeviceId ?? getStickySessionDeviceId(resolvedId);
  const onThisComputer = !deviceId || deviceId === selfDeviceId || deviceId === 'local';
  const buddyName = currentBuddyName(resolvedId, onThisComputer, useBotProfiles());
  const localTitle = useSyncExternalStore(
    (onChange) => sessionsStore.subscribe(onChange),
    () => (onThisComputer && resolvedId ? sessionsStore.getTitleById(resolvedId) : null),
  );
  const remoteTitle = useRemoteSessionTitle(onThisComputer ? undefined : resolvedId, deviceId ?? undefined);
  return buddyName || (onThisComputer ? localTitle : remoteTitle) || fallback;
}

/** Opens a task this chat refers to, or null where the chat cannot navigate there. */
export function useOpenLinkedTask(
  sessionId: string | undefined,
  hostSessionId: string | undefined,
  messageClientId?: string,
): (() => void) | null {
  const { t } = useTranslation();
  const target = parseLinkedSessionTarget(sessionId);
  // An explicit receipt device wins over the computer hosting the teammate chat.
  const deviceId = target?.deviceId ?? getStickySessionDeviceId(hostSessionId);
  const { openTarget, navigationMode } = useSessionLinkTarget(
    target
      ? messageClientId
        ? buildSessionMessageDeepLink(target.sessionId, messageClientId, { deviceId })
        : buildSessionDeepLink(target.sessionId, { deviceId })
      : '',
  );
  if (!target || navigationMode === 'sidebar-embedded') return null;
  return () => {
    void openTarget(false).catch(() => toast.error(t('chat.markdownRenderer.openLinkFailed')));
  };
}

export type LinkedTaskStatus = 'running' | 'needs-action' | 'error' | 'idle';

/**
 * The state of a started task right now, from the stores the task list already keeps (2026-11-21):
 * the renderer's run state, the host's live activity feed and the attention dot. A local task this
 * computer knows reads as idle once none of them says otherwise; a remote task only shows what that
 * computer's live feed reports, and nothing when the feed is silent. Null means "don't say".
 */
export function resolveLinkedTaskStatus({ run, livePhase, attention, known }: {
  run: SessionStatusInfo | undefined;
  livePhase: AgentIslandSessionPhase | undefined;
  attention: AttentionKind | undefined;
  known: boolean;
}): LinkedTaskStatus | null {
  const pending = run !== undefined && (run.hasPendingPermission || run.hasPendingAskUser || run.hasPendingPlanReview
    || run.hasPendingPluginSetup || run.hasActionableInputHandoff === true);
  if (pending || livePhase === 'needs-interaction' || attention === 'awaiting') return 'needs-action';
  if (run?.isRunning || livePhase === 'running') return 'running';
  if (run?.hasError || livePhase === 'error' || attention === 'error') return 'error';
  return known || livePhase === 'completed' ? 'idle' : null;
}

export function useLinkedTaskStatus(sessionId: string, hostSessionId: string | undefined): LinkedTaskStatus | null {
  const selfDeviceId = useOptionalAuthDeviceId();
  const target = parseLinkedSessionTarget(sessionId);
  const id = target?.sessionId ?? sessionId;
  // Same choice as useOpenLinkedTask: the receipt's device wins over the computer hosting the chat;
  // only then is this computer's own id read as local.
  const targetDevice = target?.deviceId ?? getStickySessionDeviceId(hostSessionId);
  const deviceId = targetDevice && targetDevice !== selfDeviceId ? targetDevice : undefined;
  const run = useSyncExternalStore(makerChatStore.subscribeAll,
    () => (deviceId ? undefined : makerChatStore.getRunningSnapshot().get(id)));
  const localLive = useAgentIslandActivity(deviceId ? '' : id);
  const remoteLive = useRemoteSessionActivity(deviceId ? id : '', deviceId);
  const attention = useSessionAttentionKind(deviceId ? '' : id);
  const record = useSyncExternalStore(
    (onChange) => sessionsStore.subscribe(onChange),
    () => (deviceId ? undefined : sessionsStore.findById(id)?.status),
  );
  // Archived or deleted tasks keep only the link, even with an error dot still on them: archiving
  // keeps the attention (only deletion clears it), and an unloaded archive list must not read Idle.
  if (record === 'archived' || record === 'deleted') return null;
  return resolveLinkedTaskStatus({
    run,
    livePhase: deviceId ? remoteLive?.phase : localLive?.phase,
    attention: deviceId ? undefined : attention,
    known: record === 'active',
  });
}

const STATUS_DOT: Partial<Record<LinkedTaskStatus, 'awaiting' | 'error'>> = { 'needs-action': 'awaiting', error: 'error' };
const STATUS_LABEL = {
  running: 'chat.botStartedTasks.status.running',
  'needs-action': 'chat.botStartedTasks.status.needsAction',
  error: 'chat.botStartedTasks.status.error',
  idle: 'chat.botStartedTasks.status.idle',
} as const satisfies Record<LinkedTaskStatus, string>;

/**
 * "· Running" after a started task's title, in the secondary ink of the "Started" label beside it: it is
 * read, not de-emphasized metadata. Colour (a static AttentionDot) only where the owner may need to act.
 */
function LinkedTaskStatusLabel({ sessionId, hostSessionId }: { sessionId: string; hostSessionId?: string }) {
  return <LinkedTaskStatusText status={useLinkedTaskStatus(sessionId, hostSessionId)} />;
}

function LinkedTaskStatusText({ status, id }: { status: LinkedTaskStatus | null; id?: string }) {
  const { t } = useTranslation();
  if (!status) return null;
  const dot = STATUS_DOT[status];
  return (
    <span id={id} className="inline-flex shrink-0 items-center gap-1 text-[var(--text-secondary)]" data-testid="bot-started-task-status" data-status={status}>
      <span aria-hidden>·</span>
      {dot ? <AttentionDot tone={dot} /> : null}
      <span>{t(STATUS_LABEL[status])}</span>
    </span>
  );
}

/** The pill every task reference in a teammate chat uses: a started task, a letter from a task. */
export const BOT_TASK_PILL_CLASS = 'inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-full bg-[var(--msg-md-inline-code-bg)] px-2.5 text-13 text-[var(--msg-assistant-text)]';

function TaskRoute({ route, hostSessionId }: { route: NonNullable<BotStartedTaskLink['route']>; hostSessionId?: string }) {
  const { t } = useTranslation();
  const deviceId = getStickySessionDeviceId(hostSessionId);
  const selfDeviceId = useOptionalAuthDeviceId();
  const plugin = route.agentKind === 'acp';
  const identity = usePluginEngineIdentity(plugin ? route.providerId : undefined,
    deviceId && deviceId !== 'local' && deviceId !== selfDeviceId ? deviceId : undefined, { readRemote: false });
  const engine = plugin ? identity.name : route.agentKind === 'claude-code' || route.agentKind === 'cc'
    ? 'Claude Code' : route.agentKind === 'codex' ? 'Codex' : route.agentKind === 'pi' ? 'Pi' : route.agentKind;
  const model = plugin && route.model === PLUGIN_ENGINE_DEFAULT_MODEL ? t('newChat.pluginEngines.defaultModel')
    : formatModelShortLabel(route.model) || route.model;
  const details = [engine, model, route.effort && t(`effortLevels.${route.effort}`, { defaultValue: route.effort }),
    t(MODEL_ROUTE_SOURCE_LABEL[route.source])].filter(Boolean).join(' · ');
  const title = route.model === model || (plugin && route.model === PLUGIN_ENGINE_DEFAULT_MODEL) ? details : `${details} (${route.model})`;
  return <span className="min-w-0 break-words pl-5 text-12 text-[var(--text-secondary)]" title={title}>{details}</span>;
}

function TaskRouteFailure({ source }: { source: CompanionTaskRouteFailure }) {
  const { t } = useTranslation();
  return (
    <div role="status" className="flex min-w-0 basis-full items-start gap-1.5 text-12 text-[var(--error-fg)]">
      <CircleAlert size={14} aria-hidden className="mt-0.5 shrink-0" />
      <span>{t(source === 'local-task-default' ? 'chat.botStartedTasks.route.defaultUnavailable' : 'chat.botStartedTasks.route.requestUnavailable')}</span>
    </div>
  );
}

function TaskChip({ task, hostSessionId }: { task: BotStartedTaskLink; hostSessionId?: string }) {
  const { t } = useTranslation();
  const title = useLinkedTaskTitle(task.sessionId, hostSessionId, task.title) || t('chat.botStartedTasks.untitled');
  const open = useOpenLinkedTask(task.sessionId, hostSessionId);
  const status = useLinkedTaskStatus(task.sessionId, hostSessionId);
  const statusId = useId();
  const content = (
    <>
      <CornerDownRight size={14} strokeWidth={1.75} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
      <span className="min-w-0 truncate font-medium">{title}</span>
      <LinkedTaskStatusText status={status} id={statusId} />
      {open ? <ChevronRight size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" /> : null}
    </>
  );
  if (!open) return <span className={cn(BOT_TASK_PILL_CLASS, 'max-w-[320px]')} title={title}>{content}</span>;
  return (
    <button
      type="button"
      data-split-pane-route-action=""
      title={t('chat.botStartedTasks.open', { title })}
      aria-label={t('chat.botStartedTasks.open', { title })}
      // The label names the action; the state inside would be hidden behind it, so it describes the button.
      aria-describedby={status ? statusId : undefined}
      onClick={open}
      className={cn(BOT_TASK_PILL_CLASS, 'max-w-[320px]', CHAT_FOCUS_CLASS, CHAT_COLOR_TRANSITION_CLASS, 'hover:bg-[var(--cmd-palette-item-hover)]')}
    >
      {content}
    </button>
  );
}

function TaskLink({ task, hostSessionId }: { task: BotStartedTaskLink; hostSessionId?: string }) {
  const { t } = useTranslation();
  const title = useLinkedTaskTitle(task.sessionId, hostSessionId, task.title) || t('chat.botStartedTasks.untitled');
  const open = useOpenLinkedTask(task.sessionId, hostSessionId);
  const label = t(task.created ? 'chat.botStartedTasks.startedOne' : 'chat.botStartedTasks.handedToOne');
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-13 leading-5 text-[var(--text-secondary)]">
      <CornerDownRight size={14} strokeWidth={1.75} aria-hidden className="shrink-0" />
      <span className="shrink-0">{label}</span>
      {open ? (
        <button type="button" data-split-pane-route-action="" onClick={open} title={t('chat.botStartedTasks.open', { title })}
          className={cn('inline-flex min-w-0 items-center gap-0.5 rounded-[4px] font-medium text-[var(--msg-assistant-text)] hover:underline', CHAT_FOCUS_CLASS)}>
          <span className="min-w-0 truncate">{title}</span>
          <ChevronRight size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
        </button>
      ) : <span className="min-w-0 truncate font-medium text-[var(--msg-assistant-text)]">{title}</span>}
      <LinkedTaskStatusLabel sessionId={task.sessionId} hostSessionId={hostSessionId} />
    </div>
  );
}

/**
 * Foot of the reply bubble that started the tasks: one line per task, "↳ Started <task> ›", read as
 * the reply's last sentence rather than a separate card (owner's pick, 2026-11-10).
 */
export function BotStartedTasksFooter({ tasks, hostSessionId }: { tasks: readonly BotStartedTask[]; hostSessionId?: string }) {
  if (tasks.length === 0 || isSharedTaskPeer(getStickySessionDeviceId(hostSessionId) ?? '')) return null;
  return (
    <div className="mt-2 flex flex-col gap-1" data-testid="bot-started-tasks">
      {tasks.map((task) => 'failure' in task
        ? <TaskRouteFailure key={task.toolUseId} source={task.failure} />
        : <div key={task.sessionId} className="flex min-w-0 flex-col">
            <TaskLink task={task} hostSessionId={hostSessionId} />
            {task.route && <TaskRoute route={task.route} hostSessionId={hostSessionId} />}
          </div>)}
    </div>
  );
}

/**
 * Moves each turn's started tasks into the reply that announced them; a turn without a reply
 * (still working, or only tool steps) keeps the standalone row.
 */
export function attachBotStartedTasks(items: RenderItem[]): RenderItem[] {
  const result: RenderItem[] = [];
  for (const item of items) {
    if (item.type !== 'bot_started_tasks') { result.push(item); continue; }
    let reply = -1;
    for (let index = result.length - 1; index >= 0; index -= 1) {
      const candidate = result[index]!;
      if (candidate.type === 'message' && candidate.message.role === 'user') break;
      if (candidate.type === 'message' && candidate.message.role === 'assistant' && candidate.message.content.trim()) { reply = index; break; }
    }
    if (reply < 0) { result.push(item); continue; }
    const target = result[reply] as Extract<RenderItem, { type: 'message' }>;
    result[reply] = { ...target, message: { ...target.message, botStartedTasks: item.tasks } };
  }
  return result;
}

/** Standalone row for a turn whose tasks have no reply to sit in. */
export function BotStartedTasks({ tasks, hostSessionId }: { tasks: readonly BotStartedTask[]; hostSessionId?: string }) {
  const { t } = useTranslation();
  if (tasks.length === 0 || isSharedTaskPeer(getStickySessionDeviceId(hostSessionId) ?? '')) return null;
  return (
    <div className="my-1 flex max-w-[680px] flex-col gap-2" data-testid="bot-started-tasks">
      {tasks.some((task) => !('failure' in task)) && (
        <span className="text-12 font-medium text-[var(--text-secondary)]">
          {t(tasks.some((task) => task.created) ? 'chat.botStartedTasks.started' : 'chat.botStartedTasks.handedTo')}
        </span>
      )}
      <div className="flex flex-wrap gap-2">
        {tasks.map((task) => 'failure' in task
          ? <TaskRouteFailure key={task.toolUseId} source={task.failure} />
          : <div key={task.sessionId} className="flex min-w-0 flex-col items-start">
              <TaskChip task={task} hostSessionId={hostSessionId} />
              {task.route && <TaskRoute route={task.route} hostSessionId={hostSessionId} />}
            </div>)}
      </div>
    </div>
  );
}

/**
 * A message another task sent into the teammate chat, folded to one pill in the same shape as the
 * task chips: which task wrote, and its first line. Opens to the full text (UserMessage owns that).
 */
export function BotTaskLetterPill({ senderSessionId, senderTitle, hostSessionId, preview, expanded, onToggle }: {
  senderSessionId?: string;
  senderTitle: string | null;
  hostSessionId?: string;
  preview: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const title = useLinkedTaskTitle(senderSessionId, hostSessionId, senderTitle) || t('chat.botStartedTasks.untitled');
  return (
    <button
      type="button"
      aria-expanded={expanded}
      title={t('chat.botTaskLetter.toggle', { title })}
      onClick={onToggle}
      className={cn(BOT_TASK_PILL_CLASS, CHAT_FOCUS_CLASS, CHAT_COLOR_TRANSITION_CLASS, 'hover:bg-[var(--cmd-palette-item-hover)]')}
    >
      <CornerDownLeft size={14} strokeWidth={1.75} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
      <span className="min-w-0 max-w-[45%] shrink-0 truncate font-medium">{title}</span>
      <span className="shrink-0 text-[var(--text-secondary)]">{t('chat.botTaskLetter.replied')}</span>
      {!expanded && preview ? <span className="min-w-0 truncate text-[var(--text-secondary)]">{preview}</span> : null}
      {expanded
        ? <ChevronDown size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
        : <ChevronRight size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />}
    </button>
  );
}

/** Opens the task a letter came from, under the expanded text. */
export function BotTaskLetterOpen({
  senderSessionId,
  senderMessageClientId,
  hostSessionId,
}: {
  senderSessionId?: string;
  senderMessageClientId?: string;
  hostSessionId?: string;
}) {
  const { t } = useTranslation();
  const open = useOpenLinkedTask(senderSessionId, hostSessionId, senderMessageClientId);
  if (!open) return null;
  return (
    <button type="button" data-split-pane-route-action="" onClick={open}
      className={cn('inline-flex items-center gap-0.5 rounded-[4px] text-13 text-[var(--text-secondary)] hover:text-[var(--msg-assistant-text)]', CHAT_FOCUS_CLASS, CHAT_COLOR_TRANSITION_CLASS)}>
      {t('chat.botTaskLetter.openTask')}
      <ChevronRight size={14} aria-hidden className="shrink-0" />
    </button>
  );
}
