import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronDown, ChevronRight, CornerDownLeft, CornerDownRight, GitPullRequest, Info } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import type { ChatMessage } from '@/hooks/useCCAgentChat';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { usePrActions, usePrRefsForSession, usePrStatuses } from '@/contexts/PrRefsContext';
import { prStatusColor } from '@/features/cc-agent/gitContextPrVisuals';
import { prStatusKey } from '@/lib/prStatus';
import type { PrStatusResult, SessionPrRef } from '@/lib/gitContext.types';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { useRemoteDevices, useRemoteSessionTitle } from '@/features/device-link/remoteProjectsStore';
import { useRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { makerChatStore } from '@/lib/makerChatStore';
import type { SessionStatusInfo } from '@/lib/makerChatStore';
import { useSessionAttentionKind } from '@/lib/sessionAttentionStore';
import type { AttentionKind } from '@/lib/sessionAttentionStore';
import { sessionsStore } from '@/lib/sessionsStore';
import { useAgentIslandActivity } from '@/state/agentIslandActivity';
import type { AgentIslandSessionPhase } from '../../../shared/agentIsland';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { getSingleIndexReplacementRoot } from '@/lib/streamingArrayLineage';
import { isSharedTaskPeer } from '@cindy/device-link';
import { collectOrcaDispatchEvidence, projectOrcaDispatchReceipt, resolveOrcaDispatchTargets, orcaDispatchToolFromCall, ORCA_DISPATCH_NAME_LIMIT, truncateOrcaDispatchName } from '@cindy/maker-shared/orca-team';
import { buildSessionDeepLink, buildSessionMessageDeepLink, parseSessionDeepLinkHref } from '@/lib/deepLink';
import { toast } from '@/lib/toast';
import { useSessionLinkTarget } from './SessionLinkChip';
import { parseSourceSessionTarget } from '@cindy/maker-shared/message-source';
import { canonicalBotSessionId, getBotProfiles, useBotProfiles } from '@/features/bots/botStore';
import { pickRemoteBotForSession } from '@/features/bots/botSessionOwners';
import { cloudRemoteBots } from '@/features/bots/companionCloudPresentation';
import { getCompanionCloudSnapshot } from '@/features/bots/companionCloudStore';
import { readRemoteBots } from '@/features/bots/useRemoteBots';
import {
  openBotGlanceTab,
  useActiveBotGlanceTaskId,
} from '@/features/right-sidebar/lib/openBotGlanceTab';
import { useRightSidebarHost } from '@/features/right-sidebar/lib/rightSidebarHostContext';

import { CHAT_COLOR_TRANSITION_CLASS, CHAT_FOCUS_CLASS } from './chatChrome';
import { standardSessionRoute } from '@/lib/orcaSessionIdentity';
import { useExpandedBlockMemory } from '@/hooks/useExpandedBlockMemory';
import { useSessionNavigationMode } from '@/features/cc-agent/embeddedSessionNavigation';
import { revalidateWorkersProjection, useWorkerProjection } from '@/features/cc-agent/hooks/workerProjectionStore';
import { switchOrcaWorkerFocus } from '@/features/cc-agent/lib/workerSelectionActions';
import type { RenderItem } from './messageWorkGroups';
import { settleUserSidebarOpen } from '@/features/right-sidebar/lib/sidebarTabLimit';

export interface BotStartedTask {
  sessionId: string;
  title: string | null;
  created: boolean;
  orcaDispatch?: true;
  orcaWorkerRef?: true;
  orcaWorkerId?: string;
}

function isSendToSession(message: ChatMessage): boolean {
  const name = message.toolName ?? '';
  if (/send_to_session$/.test(name)) return true;
  if (!/call_tool$/.test(name)) return false;
  let input = message.toolInput as { name?: unknown } | string | null | undefined;
  if (typeof input === 'string') { try { input = JSON.parse(input) as { name?: unknown }; } catch { return false; } }
  return typeof input === 'object' && input?.name === 'send_to_session';
}

function readToolResult(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try { return readToolResult(JSON.parse(value)); } catch { return null; }
  }
  if (Array.isArray(value)) {
    for (const part of value) {
      const found = readToolResult((part as { text?: unknown } | null)?.text ?? part);
      if (found) return found;
    }
    return null;
  }
  return value && typeof value === 'object' ? value as Record<string, unknown> : null;
}

function receiptOf(content: unknown): Record<string, unknown> | null {
  const receipt = readToolResult(content);
  return receipt?.ok === true && typeof receipt.target_session_id === 'string' ? receipt : null;
}

export interface ReplyAccessPrompt {
  block: 'remote-control' | 'controller-revoked';
  deviceId: string | null;
  delivered: boolean;
}

function replyAccessPromptOf(content: unknown): ReplyAccessPrompt | null {
  const result = readToolResult(content);
  if (!result) return null;
  const delivered = result.ok === true;
  const fields = delivered ? result : result.data;
  if (!fields || typeof fields !== 'object') return null;
  const { reply_access: access, reply_access_prompt: prompt, target_device_id: deviceId } = fields as Record<string, unknown>;
  if (prompt !== true) return null;
  const block = access === 'remote_control_off' ? 'remote-control' : access === 'controller_revoked' ? 'controller-revoked' : null;
  const device = typeof deviceId === 'string' && deviceId ? deviceId : null;
  if (!block || (block === 'controller-revoked' && !device)) return null;
  return { block, deviceId: device, delivered };
}

export function collectReplyAccessPrompts(turn: readonly ChatMessage[]): ReplyAccessPrompt[] {
  const sends = new Set<string>();
  for (const message of turn) {
    if (message.role === 'tool_use' && message.toolUseId && isSendToSession(message)) sends.add(message.toolUseId);
  }
  const found = new Map<string | null, ReplyAccessPrompt>();
  for (const message of turn) {
    if (message.role !== 'tool_result' || !message.toolUseId || !sends.has(message.toolUseId)) continue;
    const prompt = replyAccessPromptOf(message.content);
    if (prompt && (found.get(prompt.deviceId)?.delivered !== false)) found.set(prompt.deviceId, prompt);
  }
  return [...found.values()];
}

function parseLinkedSessionTarget(sessionId: string | undefined): { sessionId: string; deviceId?: string } | null {
  if (!sessionId) return null;
  const link = parseSessionDeepLinkHref(sessionId);
  if (link) return { sessionId: link.sessionId, ...(link.deviceId ? { deviceId: link.deviceId } : {}) };
  return parseSourceSessionTarget(sessionId);
}

export function collectBotStartedTasks(turn: readonly ChatMessage[]): BotStartedTask[] {
  const sends = new Set<string>();
  const orcaCalls = new Map<string, NonNullable<ReturnType<typeof orcaDispatchToolFromCall>>>();
  for (const message of turn) {
    if (message.role !== 'tool_use' || !message.toolUseId) continue;
    const tool = orcaDispatchToolFromCall(message.mcpToolName ?? message.toolName ?? '', message.toolInput);
    if (tool) orcaCalls.set(message.toolUseId, tool);
    else if (isSendToSession(message)) sends.add(message.toolUseId);
  }
  const tasks = new Map<string, BotStartedTask>();
  const workers = new Map<string, BotStartedTask>();
  const orcaResults = new Map<string, unknown>();
  for (const message of turn) {
    if (message.role !== 'tool_result' || !message.toolUseId) continue;
    if (orcaCalls.has(message.toolUseId)) {
      orcaResults.set(message.toolUseId, message.content);
      continue;
    }
    if (!sends.has(message.toolUseId)) continue;
    const receipt = receiptOf(message.content);
    if (!receipt) continue;
    const taskLink = typeof receipt.task_link === 'string' && parseSessionDeepLinkHref(receipt.task_link.trim())
      ? receipt.task_link.trim()
      : null;
    const sessionId = taskLink ?? (receipt.target_session_id as string);
    const previous = tasks.get(sessionId);
    tasks.set(sessionId, {
      sessionId,
      title: typeof receipt.target_title === 'string' && receipt.target_title.trim()
        ? receipt.target_title.trim() : previous?.title ?? null,
      created: previous?.created === true || receipt.wake_kind === 'created' || receipt.wake_kind === 'provisioning',
    });
  }
  const pendingBatches = new Set<string>();
  for (const [id, call] of orcaCalls) {
    for (const task of collectOrcaDispatchEvidence(projectOrcaDispatchReceipt(call, orcaResults.get(id)), pendingBatches)) {
      const key = task.orcaWorkerRef ? `ref:${task.sessionId}` : task.sessionId;
      workers.set(key, { ...task, title: task.title ?? workers.get(key)?.title ?? null });
    }
  }
  return [...tasks.values(), ...workers.values()];
}

export function currentBuddyName(
  sessionId: string | undefined,
  onThisComputer: boolean,
  bots: ReturnType<typeof getBotProfiles>,
): string | null {
  if (!sessionId || !onThisComputer) return null;
  const bare = sessionId.includes('::') ? sessionId.slice(sessionId.lastIndexOf('::') + 2) : sessionId;
  const name = bots.find((bot) => {
    const canonical = canonicalBotSessionId(bot);
    return canonical === sessionId || canonical === bare;
  })?.name.trim();
  return name || null;
}

export function useLinkedTaskTitle(sessionId: string | undefined, hostSessionId: string | undefined, fallback: string | null): string | null {
  const selfDeviceId = useOptionalAuthDeviceId();
  const target = parseLinkedSessionTarget(sessionId);
  const resolvedId = target?.sessionId ?? sessionId;
  const hostDeviceId = getStickySessionDeviceId(hostSessionId);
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

export function useOpenLinkedTask(
  sessionId: string | undefined,
  hostSessionId: string | undefined,
  messageClientId?: string,
): (() => void) | null {
  const { t } = useTranslation();
  const selfDeviceId = useOptionalAuthDeviceId();
  const rightSidebarHost = useRightSidebarHost();
  const target = parseLinkedSessionTarget(sessionId);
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
    const canPeekInAttachedPanel =
      navigationMode === 'route-owner' &&
      Boolean(rightSidebarHost) &&
      !rightSidebarHost?.isDetached?.() &&
      Boolean(hostSessionId) &&
      !messageClientId;
    const hostPartner = canPeekInAttachedPanel && hostSessionId
      ? (() => {
          const localMatch = getBotProfiles().find((b) => canonicalBotSessionId(b) === hostSessionId);
          if (localMatch) {
            return {
              id: localMatch.id,
              name: localMatch.name,
              templateId: localMatch.templateId,
              avatar: localMatch.avatar,
              avatarColor: localMatch.avatarColor,
            };
          }
          const remoteMatch = pickRemoteBotForSession(
            cloudRemoteBots(getCompanionCloudSnapshot(), readRemoteBots()),
            hostSessionId,
            getStickySessionDeviceId(hostSessionId),
          );
          if (remoteMatch) {
            return {
              id: remoteMatch.id,
              name: remoteMatch.name,
              templateId: remoteMatch.templateId,
              deviceId: remoteMatch.deviceId,
              deviceName: remoteMatch.deviceName,
              avatar: remoteMatch.avatar,
              avatarColor: remoteMatch.avatarColor,
            };
          }
          return null;
        })()
      : null;

    if (canPeekInAttachedPanel && hostSessionId && hostPartner) {
      const targetDeviceId =
        deviceId && deviceId !== 'local' && deviceId !== selfDeviceId ? deviceId : null;
      void settleUserSidebarOpen(openBotGlanceTab({
        sessionId: hostSessionId,
        bot: hostPartner,
        selectedTaskId: target.sessionId,
        selectedTaskDeviceId: targetDeviceId,
        userInitiated: true,
      }));
      return;
    }
    void openTarget(false).catch(() => toast.error(t('chat.markdownRenderer.openLinkFailed')));
  };
}

export type LinkedTaskStatus = 'running' | 'needs-action' | 'error' | 'idle';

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

export const BOT_TASK_PILL_CLASS = 'inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-full bg-[var(--msg-md-inline-code-bg)] px-2.5 text-13 text-[var(--msg-assistant-text)]';

function TaskChip({ task, hostSessionId }: { task: BotStartedTask; hostSessionId?: string }) {
  const { t } = useTranslation();
  const title = useLinkedTaskTitle(task.sessionId, hostSessionId, task.title) || t('chat.botStartedTasks.untitled');
  const open = useOpenLinkedTask(task.sessionId, hostSessionId);
  const status = useLinkedTaskStatus(task.sessionId, hostSessionId);
  const peekingTaskId = useActiveBotGlanceTaskId(hostSessionId);
  const resolvedId = parseLinkedSessionTarget(task.sessionId)?.sessionId ?? task.sessionId;
  const isPeeking = Boolean(peekingTaskId && peekingTaskId === resolvedId);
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
      aria-describedby={status ? statusId : undefined}
      onClick={open}
      className={cn(
        BOT_TASK_PILL_CLASS,
        'max-w-[320px] border transition-colors',
        isPeeking
          ? 'border-[var(--text-tertiary)] bg-[var(--surface-chip)]'
          : 'border-transparent hover:bg-[var(--cmd-palette-item-hover)]',
        CHAT_FOCUS_CLASS,
        CHAT_COLOR_TRANSITION_CLASS,
      )}
    >
      {content}
    </button>
  );
}

function TaskLink({ task, hostSessionId }: { task: BotStartedTask; hostSessionId?: string }) {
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

function OrcaDispatchLine({ tasks, hostSessionId, messageClientId }: {
  tasks: readonly BotStartedTask[]; hostSessionId?: string; messageClientId?: string;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const navigationMode = useSessionNavigationMode();
  const { workers } = useWorkerProjection(hostSessionId);
  const deviceId = getStickySessionDeviceId(hostSessionId);
  const clickVersion = useRef(0);
  useEffect(() => () => { clickVersion.current += 1; }, [hostSessionId, deviceId]);
  const id = useId();
  const { expanded, setExpanded } = useExpandedBlockMemory(
    `orca-dispatch:${JSON.stringify([deviceId, hostSessionId, messageClientId ?? id])}`,
  );
  const targets = resolveOrcaDispatchTargets(tasks, workers);
  const named = targets.flatMap(target => target.title ? [{ ...target, title: target.title }] : []);
  const unnamed = targets.length - named.length;
  const canExpand = named.length > ORCA_DISPATCH_NAME_LIMIT;
  const visible = expanded ? named : named.slice(0, ORCA_DISPATCH_NAME_LIMIT);
  const showUnnamed = unnamed > 0 && (!canExpand || expanded);
  const buttonLabel = expanded ? t('chat.botStartedTasks.orcaCollapse') : t('chat.botStartedTasks.orcaMore', { count: targets.length });
  return (
    <div className="flex min-w-0 items-baseline gap-1.5 text-13 leading-[1.54] text-[var(--text-secondary)]" data-testid="orca-dispatch-line">
      <CornerDownRight size={14} strokeWidth={1.75} aria-hidden className="relative top-0.5 shrink-0 self-start" />
      <span className="min-w-0 break-words">
        {t('chat.botStartedTasks.orcaHandedTo')}{' '}
        <span id={id}>
          {visible.map(({ key, title, sessionId }, index) => {
            const worker = workers.find(item => item.sessionId === sessionId);
            const canOpen = hostSessionId && worker && navigationMode !== 'sidebar-embedded';
            const open = () => {
              if (!hostSessionId || !worker) return;
              const version = ++clickVersion.current;
              const owner = getDataOwnerGeneration();
              const isCurrent = () => clickVersion.current === version && isDataOwnerGenerationCurrent(owner);
              void switchOrcaWorkerFocus(hostSessionId, worker.workerId, {
                isCurrent,
                isDone: worker.status === 'done',
                refresh: async () => {
                  const result = await revalidateWorkersProjection(hostSessionId);
                  if (result.status !== 'applied' || !result.workers.some(item => item.workerId === worker.workerId && item.focused)) {
                    throw new Error(t('chat.markdownRenderer.openLinkFailed'));
                  }
                },
              }).then((result) => {
                if (result === 'applied' && isCurrent()) {
                  navigate(standardSessionRoute(hostSessionId, deviceId), {
                    state: { orcaWorkersReveal: { leadSessionId: hostSessionId, focusWorkerSessionId: null } },
                  });
                }
              }).catch((err: unknown) => {
                if (isCurrent()) toast.error(err instanceof Error ? err.message : String(err));
              });
            };
            return <span key={key} className="inline-block whitespace-nowrap">
              {canOpen ? <button type="button" data-split-pane-route-action=""
                className={cn('font-medium text-[var(--text-primary)] hover:underline', CHAT_FOCUS_CLASS)}
                title={title} aria-label={t('chat.botStartedTasks.open', { title })}
                onClick={open}>
                {truncateOrcaDispatchName(title)}
              </button> : <span title={title} className="font-medium text-[var(--text-primary)]">
                {truncateOrcaDispatchName(title)}
              </span>}
              {index < visible.length - 1 && t('chat.botStartedTasks.orcaSeparator')}
            </span>;
          })}
          {showUnnamed && <>{visible.length > 0 && t('chat.botStartedTasks.orcaAnd')}{t('chat.botStartedTasks.orcaUnnamed', { count: unnamed })}</>}
        </span>
        {canExpand && <> <button type="button" aria-expanded={expanded} aria-controls={id} aria-label={buttonLabel}
          onClick={() => setExpanded(value => !value)}
          className={cn('inline-flex items-center gap-0.5 hover:underline', CHAT_FOCUS_CLASS)}>
          {buttonLabel}
          {!expanded && <ChevronRight size={14} aria-hidden />}
        </button></>}
      </span>
    </div>
  );
}

type InboundAccess = { enabled: boolean; revoked: readonly string[] };

function useInboundAccess(active: boolean): InboundAccess | null {
  const [access, setAccess] = useState<InboundAccess | null>(null);
  useEffect(() => {
    const api = window.electronAPI?.deviceLink;
    if (!active || !api) return;
    const owner = getDataOwnerGeneration();
    let disposed = false;
    let hasSnapshot = false;
    let enabledFromEvent: boolean | undefined;
    const off = api.onControlEnabledChanged?.(({ remoteControlEnabled, revokedControllers }) => {
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      enabledFromEvent = remoteControlEnabled;
      if (revokedControllers) {
        hasSnapshot = true;
        setAccess({ enabled: remoteControlEnabled, revoked: revokedControllers });
      } else {
        setAccess(previous => previous ? { ...previous, enabled: remoteControlEnabled } : previous);
      }
    });
    void api.getState().then(state => {
      if (!disposed && !hasSnapshot && isDataOwnerGenerationCurrent(owner)) {
        setAccess({ enabled: enabledFromEvent ?? state.remoteControlEnabled, revoked: state.revokedControllers });
      }
    }).catch(() => undefined);
    return () => { disposed = true; off?.(); };
  }, [active]);
  return access;
}

const REPLY_ACCESS_MESSAGE = {
  'remote-control': { sent: 'chat.botStartedTasks.replyAccess.offSent', notSent: 'chat.botStartedTasks.replyAccess.offNotSent' },
  'controller-revoked': { sent: 'chat.botStartedTasks.replyAccess.revokedSent', notSent: 'chat.botStartedTasks.replyAccess.revokedNotSent' },
} as const;

function ReplyAccessNotice({ prompt, access, deviceName }: { prompt: ReplyAccessPrompt; access: InboundAccess; deviceName?: string }) {
  const { t } = useTranslation();
  const [granted, setGranted] = useState(false);
  const [pending, setPending] = useState(false);
  const block = !access.enabled ? 'remote-control'
    : prompt.deviceId && access.revoked.includes(prompt.deviceId) ? 'controller-revoked' : null;
  if (!block && !granted) return null;
  const grant = async () => {
    const api = window.electronAPI.deviceLink;
    setPending(true);
    try {
      if (block === 'remote-control') await api.setEnabled(true);
      else if (prompt.deviceId) await api.restore(prompt.deviceId);
      setGranted(true);
    } catch {
      toast.error(t('chat.botStartedTasks.replyAccess.failed'));
    } finally {
      setPending(false);
    }
  };
  const message = block
    ? t(REPLY_ACCESS_MESSAGE[block][prompt.delivered ? 'sent' : 'notSent'])
    : t(prompt.delivered ? 'chat.botStartedTasks.replyAccess.grantedSent' : 'chat.botStartedTasks.replyAccess.grantedNotSent');
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-13 leading-[1.54] text-[var(--text-secondary)]"
      data-testid="reply-access-notice" data-block={block ?? 'granted'}>
      <span className="flex min-w-0 items-start gap-1.5">
        <Info size={14} strokeWidth={1.75} aria-hidden className="relative top-[3px] shrink-0" />
        <span role="status" className="min-w-0">{deviceName ? <strong>{deviceName}: </strong> : null}{message}</span>
      </span>
      {block ? (
        <Button size="xs" variant="secondary" loading={pending} onClick={() => { void grant(); }}>
          {t(block === 'remote-control' ? 'chat.botStartedTasks.replyAccess.allow' : 'chat.botStartedTasks.replyAccess.restore')}
        </Button>
      ) : null}
    </div>
  );
}

function ReplyAccessNotices({ prompts, hostSessionId }: { prompts: readonly ReplyAccessPrompt[]; hostSessionId?: string }) {
  const selfDeviceId = useOptionalAuthDeviceId();
  const hostDeviceId = getStickySessionDeviceId(hostSessionId);
  const onThisComputer = !hostDeviceId || hostDeviceId === 'local' || hostDeviceId === selfDeviceId;
  const access = useInboundAccess(onThisComputer);
  const devices = useRemoteDevices();
  if (!onThisComputer || !access) return null;
  const visible = access.enabled ? prompts : [prompts.find(prompt => !prompt.delivered) ?? prompts[0]!];
  return visible.map(prompt => <ReplyAccessNotice key={prompt.deviceId ?? ''} prompt={prompt} access={access}
    deviceName={access.enabled && prompts.length > 1 && prompt.deviceId
      ? devices.find(device => device.deviceId === prompt.deviceId)?.deviceName ?? prompt.deviceId.slice(0, 8)
      : undefined} />);
}

export function BotStartedTasksFooter({ tasks, replyAccess, hostSessionId, messageClientId }: {
  tasks: readonly BotStartedTask[]; replyAccess?: readonly ReplyAccessPrompt[]; hostSessionId?: string; messageClientId?: string;
}) {
  if ((tasks.length === 0 && !replyAccess) || isSharedTaskPeer(getStickySessionDeviceId(hostSessionId) ?? '')) return null;
  const workers = tasks.filter(task => task.orcaDispatch);
  return (
    <div className="mt-2 flex flex-col gap-1" data-testid="bot-started-tasks">
      {tasks.filter(task => !task.orcaDispatch).map((task) => <TaskLink key={task.sessionId} task={task} hostSessionId={hostSessionId} />)}
      {workers.length > 0 && <OrcaDispatchLine tasks={workers} hostSessionId={hostSessionId} messageClientId={messageClientId} />}
      {replyAccess?.length ? <ReplyAccessNotices prompts={replyAccess} hostSessionId={hostSessionId} /> : null}
    </div>
  );
}

const renderItemsWithoutBotStartedTasks = new WeakSet<readonly RenderItem[]>();

export function attachBotStartedTasks(items: RenderItem[]): RenderItem[] {
  if (items.length === 0 || renderItemsWithoutBotStartedTasks.has(items)) return items;
  const lineage = getSingleIndexReplacementRoot(items);
  if (
    lineage &&
    renderItemsWithoutBotStartedTasks.has(lineage.root) &&
    items[lineage.index].type !== 'bot_started_tasks'
  ) {
    renderItemsWithoutBotStartedTasks.add(items);
    return items;
  }
  let hasBotStartedTasks = false;
  for (let i = 0; i < items.length; i++) {
    if (items[i].type === 'bot_started_tasks') {
      hasBotStartedTasks = true;
      break;
    }
  }
  if (!hasBotStartedTasks) {
    renderItemsWithoutBotStartedTasks.add(items);
    if (lineage && lineage.root[lineage.index]?.type !== 'bot_started_tasks') {
      renderItemsWithoutBotStartedTasks.add(lineage.root);
    }
    return items;
  }
  const result: RenderItem[] = [];
  for (const item of items) {
    if (item.type !== 'bot_started_tasks') { result.push(item); continue; }
    let reply = -1;
    for (let index = result.length - 1; index >= 0; index -= 1) {
      const candidate = result[index]!;
      if (candidate.type === 'message' && candidate.message.role === 'user') break;
      if (candidate.type === 'message' && candidate.message.role === 'assistant' && candidate.message.content.trim()) { reply = index; break; }
    }
    if (reply < 0) {
      const tasks = item.tasks.filter(task => !task.orcaDispatch);
      if (tasks.length || item.replyAccess) result.push(tasks.length === item.tasks.length ? item : { ...item, tasks });
      continue;
    }
    const target = result[reply] as Extract<RenderItem, { type: 'message' }>;
    result[reply] = { ...target, message: { ...target.message, botStartedTasks: item.tasks,
      ...(item.replyAccess ? { replyAccess: item.replyAccess } : {}) } };
  }
  return result;
}

export function BotStartedTasks({ tasks, replyAccess, hostSessionId }: {
  tasks: readonly BotStartedTask[]; replyAccess?: readonly ReplyAccessPrompt[]; hostSessionId?: string;
}) {
  const { t } = useTranslation();
  if ((tasks.length === 0 && !replyAccess) || isSharedTaskPeer(getStickySessionDeviceId(hostSessionId) ?? '')) return null;
  return (
    <div className="my-1 flex max-w-[680px] flex-col gap-2" data-testid="bot-started-tasks">
      {tasks.length > 0 ? <>
        <span className="text-12 font-medium text-[var(--text-secondary)]">
          {t(tasks.some((task) => task.created) ? 'chat.botStartedTasks.started' : 'chat.botStartedTasks.handedTo')}
        </span>
        <div className="flex flex-wrap gap-2">
          {tasks.map((task) => <TaskChip key={task.sessionId} task={task} hostSessionId={hostSessionId} />)}
        </div>
      </> : null}
      {replyAccess?.length ? <ReplyAccessNotices prompts={replyAccess} hostSessionId={hostSessionId} /> : null}
    </div>
  );
}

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
  const showPreview = !expanded && Boolean(preview);
  return (
    <div className="flex w-full min-w-0 items-start [container-type:inline-size]">
      <button
        type="button"
        aria-expanded={expanded}
        title={t('chat.botTaskLetter.toggle', { title })}
        onClick={onToggle}
        className={cn(BOT_TASK_PILL_CLASS, CHAT_FOCUS_CLASS, CHAT_COLOR_TRANSITION_CLASS, 'hover:bg-[var(--cmd-palette-item-hover)]')}
      >
        <CornerDownLeft size={14} strokeWidth={1.75} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
        <span className={cn('min-w-0 truncate font-medium', showPreview && 'max-w-[45cqi]')}>{title}</span>
        <span className="shrink-0 text-[var(--text-secondary)]">{t('chat.botTaskLetter.replied')}</span>
        {showPreview ? <span className="min-w-0 truncate text-[var(--text-secondary)]">{preview}</span> : null}
        {expanded
          ? <ChevronDown size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
          : <ChevronRight size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />}
      </button>
      <SessionPrChip sessionId={senderSessionId} hostSessionId={hostSessionId} />
    </div>
  );
}

export interface SessionPrLinkInfo {
  prNumber: number;
  htmlUrl: string;
  status: Extract<PrStatusResult, { ok: true }>['status'];
}

export function pickSessionPrLink(
  statuses: ReadonlyMap<string, PrStatusResult>,
  refs?: readonly SessionPrRef[],
): SessionPrLinkInfo | null {
  const linkedKeys = refs ? new Set(refs.map((ref) => prStatusKey(ref))) : null;
  const successful = [...statuses.values()].filter(
    (status): status is Extract<PrStatusResult, { ok: true }> =>
      status.ok && (!linkedKeys || linkedKeys.has(prStatusKey(status))),
  );
  successful.sort((a, b) => a.prNumber - b.prNumber);
  const first = successful[0];
  return first ? { prNumber: first.prNumber, htmlUrl: first.htmlUrl, status: first.status } : null;
}

function SessionPrChip({ sessionId, hostSessionId }: { sessionId?: string; hostSessionId?: string }) {
  const selfDeviceId = useOptionalAuthDeviceId();
  const target = parseLinkedSessionTarget(sessionId);
  const bareSessionId = target?.sessionId ?? sessionId ?? '';
  const stickyDeviceId = target?.deviceId ?? getStickySessionDeviceId(hostSessionId);
  const deviceId = stickyDeviceId && stickyDeviceId !== 'local' && stickyDeviceId !== selfDeviceId
    ? stickyDeviceId : undefined;
  const { successfulStatuses } = usePrStatuses(bareSessionId);
  const linkedRefs = usePrRefsForSession(bareSessionId);
  const { registerPrConsumer } = usePrActions();
  useEffect(() => {
    if (!bareSessionId) return;
    return registerPrConsumer(bareSessionId, deviceId);
  }, [bareSessionId, deviceId, registerPrConsumer]);
  const pr = pickSessionPrLink(successfulStatuses, linkedRefs);
  if (!pr) return null;
  return (
    <a
      href={pr.htmlUrl}
      target="_blank"
      rel="noreferrer"
      onClick={(event) => event.stopPropagation()}
      className={cn(
        'ml-1.5 inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-[var(--msg-md-inline-code-bg)] px-2 text-12 font-medium text-[var(--msg-assistant-text)] hover:bg-[var(--cmd-palette-item-hover)]',
        CHAT_FOCUS_CLASS,
      )}
    >
      <GitPullRequest size={12} aria-hidden style={{ color: prStatusColor(pr.status) }} />
      #{pr.prNumber}
    </a>
  );
}

export function BotBuddyReplyPill({ senderSessionId, senderTitle, hostSessionId, preview, expanded, onToggle }: {
  senderSessionId?: string;
  senderTitle: string | null;
  hostSessionId?: string;
  preview: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const title = useLinkedTaskTitle(senderSessionId, hostSessionId, senderTitle) || t('chat.botStartedTasks.untitled');
  const showPreview = !expanded && Boolean(preview);
  return (
    <div className="flex w-full min-w-0 items-start [container-type:inline-size]">
      <button
        type="button"
        aria-expanded={expanded}
        title={t('chat.botTaskLetter.ownReplyToggle', { title })}
        onClick={onToggle}
        className={cn(BOT_TASK_PILL_CLASS, CHAT_FOCUS_CLASS, CHAT_COLOR_TRANSITION_CLASS, 'hover:bg-[var(--cmd-palette-item-hover)]')}
      >
        <CornerDownRight size={14} strokeWidth={1.75} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
        <span className={cn('min-w-0 truncate font-medium', showPreview && 'max-w-[45cqi]')}>{title}</span>
        <span className="shrink-0 text-[var(--text-secondary)]">{t('chat.botTaskLetter.ownReply')}</span>
        {showPreview ? <span className="min-w-0 truncate text-[var(--text-secondary)]">{preview}</span> : null}
        {expanded
          ? <ChevronDown size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
          : <ChevronRight size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />}
      </button>
      <SessionPrChip sessionId={senderSessionId} hostSessionId={hostSessionId} />
    </div>
  );
}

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
