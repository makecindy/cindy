import type { TFunction } from 'i18next';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertCircle,
  ArrowLeft,
  Bot,
  CheckCircle2,
  CircleDashed,
  CircleStop,
  Clock,
  ListTodo,
  Server,
  LoaderCircle,
  Square,
  SquareTerminal,
  Workflow,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

import { cn } from '@/lib/utils';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { getSessionDeviceId, useRemoteDevices } from '@/features/device-link/remoteProjectsStore';
import { useSubagentRunStatusIndex } from '@/hooks/useSubagentRunStatusIndex';
import { makerChatStore } from '@/lib/makerChatStore';
import type { AgentTaskUpdate, ChatMessage } from '@/lib/makerChatStore';
import { useSessionTaskInputs } from '@/hooks/useSessionTaskInputs';
import {
  useBackgroundCommandOutputTails,
  type BackgroundCommandOutputSnapshot,
} from '@/hooks/useBackgroundCommandOutputTails';
import { ServiceUrlChip } from '@/components/background-commands/BackgroundCommandParts';
import { formatTaskElapsed, tailOutputLines, useNowTicker } from '@/components/chat/AgentTaskLiveDetails';
import {
  findServiceUrl,
  findToolCallByToolUseId,
  isBackgroundCommandStalled,
  parseBackgroundCommandExitCode,
  resolveBackgroundCommandStartedAtMs,
} from '@/lib/backgroundCommands';
import { canManageBackgroundTasks, stopBackgroundTask } from '@/lib/backgroundTaskStop';
import { backgroundTaskStopKey, trackStop, useStopPending } from '@/lib/pendingStops';
import { reportBackgroundTaskStopFailure } from '@/lib/backgroundTaskStopFailure';
import {
  getWorkflowProgressFor,
  isRemoteSessionSticky,
  listSessionBackgroundTasksFor,
} from '@/lib/makerTransport';
import { formatCompactTokens } from '@/lib/usageFormat';
import type { Message } from '@/lib/ccAgent.types';
import type { WorkflowProgress } from '../../../../../shared/workflow-progress';
import type { TabKindHostContext } from '../../types';
import type { BackgroundTasksState } from './index';
import { listSessionTasks, type SessionTaskItem } from './listSessionTasks';
import {
  buildWorkflowTreeModel,
  fileStatusToTaskStatus,
  isTerminalWorkflowFileStatus,
  workflowAgentVisualState,
} from './workflowProgressModel';
import { WorkflowProgressTree } from './WorkflowProgressTree';
import { requestChatTaskFocus } from './chatTaskFocusIntent';
import { BashCommandDetail } from './BashCommandDetail';
import {
  hasBashReceiptInMessages,
  resolveSelectedTaskItem,
  resolveTaskFocusTarget,
} from './selectedTask';
import { findUnconfirmedCommands } from './unconfirmedCommands';

const LIST_OUTPUT_POLL_LOCAL_MS = 3_000;
const LIST_OUTPUT_POLL_REMOTE_MS = 10_000;

function kindIcon(kind: SessionTaskItem['kind']): LucideIcon {
  if (kind === 'workflow') return Workflow;
  if (kind === 'bash') return SquareTerminal;
  if (kind === 'agent') return Bot;
  return CircleDashed;
}

function fallbackTitleKey(kind: SessionTaskItem['kind']): string {
  if (kind === 'workflow') return 'chat.agentTask.provider.workflow';
  if (kind === 'bash') return 'chat.agentTask.provider.shell';
  return 'chat.agentTask.emptyTitle';
}

function statusIcon(status: string): LucideIcon {
  if (status === 'completed') return CheckCircle2;
  if (status === 'failed') return AlertCircle;
  if (status === 'stopped') return CircleStop;
  return LoaderCircle;
}

function formatDuration(ms: number | undefined, t?: TFunction): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return undefined;
  if (ms < 1000) return `${ms}ms`;
  return formatSessionDuration(ms, t);
}

function workflowAgentCounts(
  update: AgentTaskUpdate | undefined,
): { done: number; total: number } | null {
  const entries = update?.workflowProgress;
  if (!entries || entries.length === 0) return null;
  let total = 0;
  let done = 0;
  for (const entry of entries) {
    if (entry.type !== 'workflow_agent') continue;
    total += 1;
    const visual = workflowAgentVisualState(entry.state);
    if (visual === 'done' || visual === 'failed') done += 1;
  }
  return total > 0 ? { done, total } : null;
}

function canStopItem(item: SessionTaskItem, sessionId: string | null): boolean {
  return (
    item.status === 'running' &&
    item.provider === 'claude-code' &&
    Boolean(item.update?.taskId) &&
    Boolean(sessionId && canManageBackgroundTasks(sessionId))
  );
}

function StopButton({ sessionId, taskId }: { sessionId: string; taskId: string }) {
  const { t } = useTranslation();
  const stopKey = backgroundTaskStopKey(sessionId, taskId);
  const stopping = useStopPending(stopKey, true);
  const handleStop = useCallback(
    (e: MouseEvent) => {
      e.stopPropagation();
      void trackStop(stopKey, () => stopBackgroundTask(sessionId, taskId)).catch((error: unknown) => {
        reportBackgroundTaskStopFailure(error, t);
      });
    },
    [sessionId, stopKey, taskId, t],
  );
  const actionLabel = t('rightSidebar.backgroundTasks.stop');
  const label = stopping
    ? `${actionLabel} — ${t('rightSidebar.backgroundTasks.stopping')}`
    : actionLabel;
  const button = (
    <button
      type="button"
      onClick={handleStop}
      disabled={stopping}
      aria-label={actionLabel}
      aria-hidden={stopping ? true : undefined}
      className={cn(
        'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
        stopping && 'cursor-default opacity-50',
      )}
    >
      <Square size={12} aria-hidden="true" />
    </button>
  );

  return (
    <Tip text={label} side="bottom">
      {stopping ? (
        <span
          role="button"
          aria-disabled="true"
          aria-label={label}
          tabIndex={0}
          className="inline-flex rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          {button}
        </span>
      ) : (
        button
      )}
    </Tip>
  );
}

function TaskRow({
  item,
  sessionId,
  onOpenWorkflow,
}: {
  item: SessionTaskItem;
  sessionId: string | null;
  onOpenWorkflow: (key: string) => void;
}) {
  const { t } = useTranslation();
  const KindIcon = kindIcon(item.kind);
  const StatusIcon = statusIcon(item.status);
  const running = item.status === 'running';

  const metaParts = useMemo(() => {
    const parts: string[] = [];
    const knownStatus =
      item.status === 'running' ||
      item.status === 'completed' ||
      item.status === 'failed' ||
      item.status === 'stopped';
    if (knownStatus) parts.push(t(`chat.agentTask.status.${item.status}`));
    if (item.kind === 'workflow') {
      const counts = workflowAgentCounts(item.update);
      if (counts) {
        parts.push(
          t('rightSidebar.backgroundTasks.progressSummary', {
            done: counts.done,
            total: counts.total,
          }),
        );
      }
    }
    const usage = item.update?.usage;
    const duration = formatDuration(usage?.durationMs, t);
    if (duration) parts.push(duration);
    if (typeof usage?.totalTokens === 'number') {
      parts.push(
        t('rightSidebar.backgroundTasks.tokens', {
          value: formatCompactTokens(usage.totalTokens),
        }),
      );
    }
    if (typeof usage?.toolUses === 'number') {
      parts.push(t('chat.agentTask.toolUses', { count: usage.toolUses }));
    }
    return parts;
  }, [item, t]);

  const clickable =
    item.kind === 'workflow' ||
    (Boolean(sessionId) && Boolean(item.toolCallClientId) && !isSidebarWindow());
  const handleClick = useCallback(() => {
    if (item.kind === 'workflow') {
      onOpenWorkflow(item.key);
      return;
    }
    if (sessionId && item.toolCallClientId) {
      requestChatTaskFocus(sessionId, item.toolCallClientId);
    }
  }, [item, sessionId, onOpenWorkflow]);

  return (
    <div className="flex items-start gap-1">
      <button
        type="button"
        onClick={clickable ? handleClick : undefined}
        className={cn(
          'flex min-w-0 flex-1 items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          clickable ? 'hover:bg-[var(--surface-hover)]' : 'cursor-default',
        )}
      >
        <span className="mt-px inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]">
          <KindIcon size={12} aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <Spinner
              icon={StatusIcon}
              size={13}
              spinning={running}
              className={cn(
                'shrink-0 text-[var(--text-secondary)]',
                item.status === 'failed' && 'text-[var(--error-fg)]',
              )}
            />
            <span className="truncate text-13 leading-5 text-[var(--text-primary)]">
              {item.title || t(fallbackTitleKey(item.kind))}
            </span>
          </span>
          {metaParts.length > 0 && (
            <span className="mt-0.5 block truncate text-11 leading-4 text-[var(--text-tertiary)]">
              {metaParts.join(' · ')}
            </span>
          )}
        </span>
      </button>
      {canStopItem(item, sessionId) && sessionId && item.update?.taskId && (
        <div className="pt-1.5">
          <StopButton sessionId={sessionId} taskId={item.update.taskId} />
        </div>
      )}
    </div>
  );
}

function parseTime(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function BashTaskRow({
  item,
  unconfirmed = false,
  sessionId,
  messages,
  remote,
  snapshot,
  now,
  onOpen,
}: {
  item: SessionTaskItem;
  unconfirmed?: boolean;
  sessionId: string | null;
  messages: readonly ChatMessage[];
  remote: boolean;
  snapshot: BackgroundCommandOutputSnapshot | undefined;
  now: number;
  onOpen: (key: string) => void;
}) {
  const { t } = useTranslation();
  const update = item.update;
  const running = item.status === 'running';
  const service = update?.backgroundCommandKind === 'service';
  const toolCall = useMemo(
    () => findToolCallByToolUseId(messages, item.toolUseId ?? update?.parentToolUseId),
    [messages, item.toolUseId, update?.parentToolUseId],
  );
  const startedAtMs = resolveBackgroundCommandStartedAtMs(toolCall, update, remote);
  const result = running ? snapshot?.result : undefined;
  const lines = result?.ok ? tailOutputLines(result.text, 400) : [];
  const lastLine = [...lines].reverse().find((line) => line.trim())?.trim();
  const ageMs =
    snapshot && result?.ok ? result.ageMs + Math.max(0, now - snapshot.receivedAtMs) : undefined;
  const stalled = isBackgroundCommandStalled({ running, service, ageMs });
  const serviceUrl = service && running ? findServiceUrl(lines) : undefined;

  const metaParts: string[] = [];
  if (running) {
    metaParts.push(service ? t('chat.backgroundCommands.service') : t('chat.agentTask.status.running'));
    if (startedAtMs !== undefined) metaParts.push(formatTaskElapsed(Math.max(0, now - startedAtMs), t));
    if (!service && !stalled && ageMs !== undefined) {
      metaParts.push(t('chat.backgroundCommands.outputAgo', { time: formatTaskElapsed(ageMs, t) }));
    }
  } else {
    metaParts.push(unconfirmed ? t('rightSidebar.backgroundTasks.unconfirmed') : t(`chat.agentTask.status.${item.status}`));
    const exitCode = parseBackgroundCommandExitCode(update?.summary);
    if (exitCode !== undefined) metaParts.push(t('rightSidebar.backgroundTasks.exitCode', { code: exitCode }));
    const endedAtMs = parseTime(update?.updatedAt);
    if (startedAtMs !== undefined && endedAtMs !== undefined && endedAtMs >= startedAtMs) {
      metaParts.push(formatTaskElapsed(endedAtMs - startedAtMs, t));
    }
  }
  const StatusIcon = unconfirmed ? CircleDashed : statusIcon(item.status);
  const KindIcon = service ? Server : SquareTerminal;

  return (
    <div className="flex items-start gap-1" data-background-task-row={item.key}>
      <button
        type="button"
        onClick={() => onOpen(item.key)}
        className="flex min-w-0 flex-1 items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      >
        <span className="mt-px inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]">
          <KindIcon size={12} aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            {running ? (
              <span
                aria-hidden="true"
                className={cn(
                  'h-[7px] w-[7px] shrink-0 rounded-full',
                  service ? 'bg-[var(--text-tertiary)]' : 'bg-[var(--status-bar-accent)]',
                )}
              />
            ) : (
              <StatusIcon
                size={13}
                aria-hidden="true"
                className={cn(
                  'shrink-0 text-[var(--text-secondary)]',
                  item.status === 'failed' && 'text-[var(--error-fg)]',
                )}
              />
            )}
            <span className="truncate text-13 leading-[1.54] text-[var(--text-primary)]">
              {item.title || t(fallbackTitleKey(item.kind))}
            </span>
          </span>
          <span className="mt-0.5 flex min-w-0 items-center gap-1 whitespace-nowrap text-11 leading-[1.455] text-[var(--text-tertiary)]">
            <span className="truncate tabular-nums">{metaParts.join(' · ')}</span>
            {stalled && ageMs !== undefined && (
              <span className="inline-flex shrink-0 items-center gap-1 text-[var(--text-secondary)]">
                <span aria-hidden="true">·</span>
                <Clock size={11} className="text-[var(--warning-fg)]" aria-hidden="true" />
                <span className="tabular-nums">
                  {t('chat.backgroundCommands.stalled', { time: formatTaskElapsed(ageMs, t) })}
                </span>
              </span>
            )}
          </span>
          {lastLine && (
            <span
              title={lastLine}
              className="mt-0.5 block truncate font-mono text-11 leading-[1.455] text-[var(--text-secondary)]"
            >
              {lastLine}
            </span>
          )}
        </span>
      </button>
      {serviceUrl && sessionId && (
        <div className="flex min-w-0 max-w-[45%] pt-1.5">
          <ServiceUrlChip sessionId={sessionId} url={serviceUrl} onOtherComputer={remote} />
        </div>
      )}
      {canStopItem(item, sessionId) && sessionId && item.update?.taskId && (
        <div className="pt-1.5">
          <StopButton sessionId={sessionId} taskId={item.update.taskId} />
        </div>
      )}
    </div>
  );
}

function SectionHeader({ label }: { label: string }) {
  return (
    <div className="px-2 pb-1 pt-3 text-11 font-medium uppercase tracking-[0.5px] text-[var(--text-tertiary)]">
      {label}
    </div>
  );
}

function WorkflowDetail({
  item,
  sessionId,
  onBack,
}: {
  item: SessionTaskItem;
  sessionId: string | null;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const taskId = item.update?.taskId ?? item.taskId ?? null;
  const [fileProgress, setFileProgress] = useState<WorkflowProgress | null>(null);

  const isTerminal = item.status !== 'running';
  const remoteDevices = useRemoteDevices();
  const detailDeviceId = sessionId ? getSessionDeviceId(sessionId) : undefined;
  const deviceConnectivity = detailDeviceId
    ? `${detailDeviceId}:${
        remoteDevices.find((d) => d.deviceId === detailDeviceId)?.connected ? '1' : '0'
      }`
    : 'local';
  useEffect(() => {
    if (!sessionId || !taskId) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = (retriesLeft: number) => {
      void getWorkflowProgressFor(sessionId, taskId)
        .then((progress) => {
          if (disposed) return;
          if (progress) setFileProgress(progress);
          const settled = isTerminalWorkflowFileStatus(progress?.status);
          if (isTerminal && !settled && retriesLeft > 0) {
            timer = setTimeout(() => read(retriesLeft - 1), 1500);
          }
        })
        .catch(() => {
        });
    };
    read(isTerminal ? 2 : 0);
    return () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [sessionId, taskId, isTerminal, deviceConnectivity]);

  const model = useMemo(
    () =>
      buildWorkflowTreeModel({
        entries: item.update?.workflowProgress,
        fileProgress,
        taskStatus: item.status,
        usage: item.update?.usage,
      }),
    [item.update?.workflowProgress, fileProgress, item.status, item.update?.usage],
  );

  const title = item.update?.workflowName ?? (item.title || t(fallbackTitleKey(item.kind)));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--border-default)] px-2 py-1.5">
        <Tip text={t('rightSidebar.backgroundTasks.back')} side="bottom">
          <button
            type="button"
            onClick={onBack}
            aria-label={t('rightSidebar.backgroundTasks.back')}
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          >
            <ArrowLeft size={14} aria-hidden="true" />
          </button>
        </Tip>
        <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]">
          <Workflow size={12} aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1 truncate text-13 font-medium leading-5 text-[var(--text-primary)]">
          {title}
        </span>
        {canStopItem(item, sessionId) && sessionId && item.update?.taskId && (
          <StopButton sessionId={sessionId} taskId={item.update.taskId} />
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {model ? (
          <WorkflowProgressTree model={model} />
        ) : item.update?.summary || item.resultPreview ? (
          <div className="whitespace-pre-wrap break-words px-2 py-1 text-12 leading-5 text-[var(--text-secondary)]">
            {item.update?.summary ?? item.resultPreview}
          </div>
        ) : (
          <div className="px-2 py-6 text-center text-12 text-[var(--text-tertiary)]">
            {t('rightSidebar.backgroundTasks.noProgress')}
          </div>
        )}
      </div>
    </div>
  );
}

export function BackgroundTasksBody({
  state,
  ctx,
  active,
  shellVisible,
}: {
  state: BackgroundTasksState;
  ctx: TabKindHostContext;
  active?: boolean;
  shellVisible?: boolean;
}) {
  const { t } = useTranslation();
  const sessionId = ctx.sessionId || null;
  const visible = (active ?? true) && (shellVisible ?? true);

  const inputs = useSessionTaskInputs(sessionId, !visible);
  const subscribeHistoryLoading = useCallback(
    (cb: () => void) => (sessionId && visible ? makerChatStore.subscribe(sessionId, cb) : () => {}),
    [sessionId, visible],
  );
  const getInitialHistoryLoading = useCallback(() => {
    if (!sessionId) return false;
    return !makerChatStore.getSnapshot(sessionId).historyLoaded && makerChatStore.isInitialHistoryLoading(sessionId);
  }, [sessionId]);
  const initialHistoryLoading = useSyncExternalStore(
    subscribeHistoryLoading,
    getInitialHistoryLoading,
    () => false,
  );

  useEffect(() => {
    if (!sessionId || !visible) return;
    const dispose = makerChatStore.enterView(sessionId);
    makerChatStore.ensureInitialMessages(sessionId);
    return dispose;
  }, [sessionId, visible]);

  const taskUpdatesEmpty = inputs.taskUpdates.size === 0;
  const remoteDevices = useRemoteDevices();
  const sessionDeviceId = sessionId ? getSessionDeviceId(sessionId) : undefined;
  const subagentRunStatuses = useSubagentRunStatusIndex({
    sessionId,
    deviceId: sessionDeviceId,
    enabled: visible,
  });
  const deviceConnectivity = sessionDeviceId
    ? `${sessionDeviceId}:${
        remoteDevices.find((d) => d.deviceId === sessionDeviceId)?.connected ? '1' : '0'
      }`
    : 'local';
  useEffect(() => {
    if (!sessionId || !visible) return;
    let disposed = false;
    const staleRunningCandidates = isRemoteSessionSticky(sessionId)
      ? undefined
      : makerChatStore.captureRunningClaudeTaskIds(sessionId);
    void listSessionBackgroundTasksFor(sessionId)
      .then(({ tasks }) => {
        if (disposed || !Array.isArray(tasks)) return;
        const candidates =
          staleRunningCandidates && !isRemoteSessionSticky(sessionId)
            ? staleRunningCandidates
            : undefined;
        if (tasks.length === 0 && !(candidates && candidates.size > 0)) {
          return;
        }
        makerChatStore.seedBackgroundTaskSnapshots(
          sessionId,
          tasks,
          candidates ? { staleRunningCandidates: candidates } : undefined,
        );
      })
      .catch(() => {
      });
    return () => {
      disposed = true;
    };
  }, [sessionId, taskUpdatesEmpty, deviceConnectivity, visible]);

  const { running, completed } = useMemo(
    () =>
      listSessionTasks({
        messages: inputs.messages as unknown as readonly Message[],
        taskUpdates: inputs.taskUpdates,
        isSessionStreaming: inputs.isStreaming,
        subagentRunStatuses,
      }),
    [inputs, subagentRunStatuses],
  );

  const [fileStatusByTaskId, setFileStatusByTaskId] = useState<
    ReadonlyMap<string, AgentTaskUpdate['status']>
  >(() => new Map());
  const fileStatusRequestedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    fileStatusRequestedRef.current = new Set();
    setFileStatusByTaskId(new Map());
  }, [sessionId, deviceConnectivity]);
  useEffect(() => {
    if (!sessionId || !visible) return;
    const pending: string[] = [];
    const consider = (it: SessionTaskItem) => {
      if (it.kind !== 'workflow' || !it.taskId) return;
      if (it.update && it.update.status !== 'running') return;
      if (fileStatusRequestedRef.current.has(it.taskId)) return;
      fileStatusRequestedRef.current.add(it.taskId);
      pending.push(it.taskId);
    };
    for (const it of completed) consider(it);
    for (const it of running) consider(it);
    if (pending.length === 0) return;
    let disposed = false;
    let inFlightIndex = -1;
    let inFlightCompleted = false;
    void (async () => {
      for (let i = 0; i < pending.length; i++) {
        if (disposed) return;
        inFlightIndex = i;
        inFlightCompleted = false;
        const taskId = pending[i];
        let mapped: ReturnType<typeof fileStatusToTaskStatus> = null;
        try {
          const progress = await getWorkflowProgressFor(sessionId, taskId);
          mapped = fileStatusToTaskStatus(progress?.status);
          inFlightCompleted = true;
        } catch {
          fileStatusRequestedRef.current.delete(taskId);
          continue;
        }
        if (disposed) {
          fileStatusRequestedRef.current.delete(taskId);
          return;
        }
        if (mapped) {
          const status = mapped;
          setFileStatusByTaskId((prev) => {
            if (prev.get(taskId) === status) return prev;
            const next = new Map(prev);
            next.set(taskId, status);
            return next;
          });
        }
      }
    })();
    return () => {
      disposed = true;
      const startIndex = inFlightIndex >= 0 && !inFlightCompleted ? inFlightIndex : inFlightIndex + 1;
      for (let i = startIndex; i < pending.length; i++) {
        fileStatusRequestedRef.current.delete(pending[i]);
      }
    };
  }, [sessionId, completed, running, deviceConnectivity, visible]);
  const { runningResolved, completedResolved } = useMemo(() => {
    if (fileStatusByTaskId.size === 0) {
      return { runningResolved: running, completedResolved: completed };
    }
    const moved: SessionTaskItem[] = [];
    const runningKept = running.filter((it) => {
      if (it.kind !== 'workflow' || !it.taskId) return true;
      const fileStatus = fileStatusByTaskId.get(it.taskId);
      if (!fileStatus) return true;
      moved.push({ ...it, status: fileStatus });
      return false;
    });
    const completedPatched = completed.map((it) => {
      if (it.kind !== 'workflow' || it.update || !it.taskId) return it;
      const fileStatus = fileStatusByTaskId.get(it.taskId);
      return fileStatus && fileStatus !== it.status ? { ...it, status: fileStatus } : it;
    });
    return {
      runningResolved: runningKept,
      completedResolved: moved.length > 0 ? [...moved, ...completedPatched] : completedPatched,
    };
  }, [running, completed, fileStatusByTaskId]);

  const unconfirmedCommands = useMemo(
    () => findUnconfirmedCommands(completedResolved, inputs.messages, inputs.taskUpdates),
    [completedResolved, inputs.messages, inputs.taskUpdates],
  );
  const unconfirmedKeys = useMemo(
    () => new Set([...unconfirmedCommands].map((item) => item.key)),
    [unconfirmedCommands],
  );
  const settledItems = useMemo(
    () => unconfirmedCommands.size === 0
      ? completedResolved
      : completedResolved.filter((item) => !unconfirmedCommands.has(item)),
    [completedResolved, unconfirmedCommands],
  );

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [syntheticFocusItem, setSyntheticFocusItem] = useState<SessionTaskItem | null>(null);
  const selectedItem = useMemo(
    () =>
      resolveSelectedTaskItem({
        selectedKey,
        running: runningResolved,
        completed: completedResolved,
        synthetic: syntheticFocusItem,
        taskUpdates: inputs.taskUpdates,
        messages: inputs.messages,
      }),
    [selectedKey, runningResolved, completedResolved, syntheticFocusItem, inputs.taskUpdates, inputs.messages],
  );

  const focusTaskId = state.focusTaskId ?? null;
  const focusTaskKind = state.focusTaskKind ?? null;
  const focusTaskTitle = state.focusTaskTitle ?? null;
  const focusTaskCommand = state.focusTaskCommand ?? null;
  useEffect(() => {
    if (!focusTaskId) return;
    const clearFocusState = () => {
      ctx.patchState({
        focusTaskId: null,
        focusTaskKind: null,
        focusTaskTitle: null,
        focusTaskCommand: null,
      });
    };
    const resolved = resolveTaskFocusTarget({
      focusTaskId,
      running: runningResolved,
      completed: completedResolved,
      taskUpdates: inputs.taskUpdates,
      messages: inputs.messages,
    });
    if (resolved) {
      setSyntheticFocusItem(null);
      setSelectedKey(resolved.key);
    } else if (
      initialHistoryLoading ||
      (sessionId !== null &&
        !makerChatStore.getSnapshot(sessionId).historyLoaded &&
        makerChatStore.isInitialHistoryLoading(sessionId))
    ) {
      return;
    } else if (hasBashReceiptInMessages(focusTaskId, inputs.messages)) {
      clearFocusState();
      return;
    } else if (focusTaskKind === 'bash') {
      const titleText = typeof focusTaskTitle === 'string' ? focusTaskTitle.trim() : '';
      const commandText =
        typeof focusTaskCommand === 'string' && focusTaskCommand.trim()
          ? focusTaskCommand.trim()
          : undefined;
      setSyntheticFocusItem({
        key: focusTaskId,
        taskId: focusTaskId,
        kind: 'bash',
        title: titleText,
        status: 'completed',
        provider: 'claude-code',
        ...(commandText
          ? {
              update: {
                provider: 'claude-code',
                taskId: focusTaskId,
                status: 'completed',
                taskType: 'local_bash',
                ...(titleText ? { title: titleText } : {}),
                description: commandText,
              },
            }
          : {}),
        orderIndex: -1,
      });
      setSelectedKey(focusTaskId);
    } else {
      setSyntheticFocusItem({
        key: focusTaskId,
        taskId: focusTaskId,
        kind: 'workflow',
        title: '',
        status: 'completed',
        provider: 'claude-code',
        orderIndex: -1,
      });
      setSelectedKey(focusTaskId);
    }
    clearFocusState();
  }, [
    focusTaskId,
    focusTaskKind,
    focusTaskTitle,
    focusTaskCommand,
    runningResolved,
    completedResolved,
    inputs.taskUpdates,
    inputs.messages,
    initialHistoryLoading,
    sessionId,
    ctx,
  ]);

  const handleOpenWorkflow = useCallback((key: string) => {
    setSelectedKey(key);
  }, []);
  const handleBack = useCallback(() => {
    setSyntheticFocusItem(null);
    setSelectedKey(null);
  }, []);

  const remote = sessionId ? isRemoteSessionSticky(sessionId) : false;
  const deviceName = sessionDeviceId
    ? remoteDevices.find((d) => d.deviceId === sessionDeviceId)?.deviceName
    : undefined;
  const runningBashTaskIds = useMemo(
    () =>
      runningResolved
        .filter((it) => it.kind === 'bash' && it.taskId)
        .map((it) => it.taskId as string),
    [runningResolved],
  );
  const listOutputs = useBackgroundCommandOutputTails(sessionId, runningBashTaskIds, {
    enabled: visible && !selectedItem,
    intervalMs: remote ? LIST_OUTPUT_POLL_REMOTE_MS : LIST_OUTPUT_POLL_LOCAL_MS,
  });
  const listNow = useNowTicker(visible && !selectedItem && runningBashTaskIds.length > 0);

  if (selectedItem && selectedItem.kind === 'bash') {
    const isSyntheticBash = syntheticFocusItem !== null && selectedItem === syntheticFocusItem;
    return (
      <BashCommandDetail
        key={selectedItem.key}
        item={selectedItem}
        unconfirmed={
          isSyntheticBash ||
          unconfirmedCommands.has(selectedItem) ||
          unconfirmedKeys.has(selectedItem.key)
        }
        sessionId={sessionId}
        messages={inputs.messages}
        remote={remote}
        deviceName={deviceName}
        visible={visible}
        onBack={handleBack}
      />
    );
  }

  if (selectedItem && selectedItem.kind === 'workflow') {
    return (
      <WorkflowDetail
        key={selectedItem.key}
        item={selectedItem}
        sessionId={sessionId}
        onBack={handleBack}
      />
    );
  }

  if (runningResolved.length === 0 && completedResolved.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
        <ListTodo size={20} className="text-[var(--text-tertiary)]" aria-hidden="true" />
        <div className="text-12 text-[var(--text-tertiary)]">
          {t('rightSidebar.backgroundTasks.empty')}
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-1 pb-2">
      {runningResolved.length > 0 && (
        <>
          <SectionHeader label={t('rightSidebar.backgroundTasks.running')} />
          {runningResolved.map((item) => (
            item.kind === 'bash' ? (
              <BashTaskRow
                key={item.key}
                item={item}
                sessionId={sessionId}
                messages={inputs.messages}
                remote={remote}
                snapshot={item.taskId ? listOutputs.get(item.taskId) : undefined}
                now={listNow}
                onOpen={handleOpenWorkflow}
              />
            ) : (
              <TaskRow
                key={item.key}
                item={item}
                sessionId={sessionId}
                onOpenWorkflow={handleOpenWorkflow}
              />
            )
          ))}
        </>
      )}
      {unconfirmedCommands.size > 0 && (
        <>
          <SectionHeader label={t('rightSidebar.backgroundTasks.unconfirmed')} />
          {[...unconfirmedCommands].map((item) => (
            <BashTaskRow
              key={item.key}
              item={item}
              unconfirmed
              sessionId={sessionId}
              messages={inputs.messages}
              remote={remote}
              snapshot={undefined}
              now={listNow}
              onOpen={handleOpenWorkflow}
            />
          ))}
        </>
      )}
      {settledItems.length > 0 && (
        <>
          <SectionHeader label={t('rightSidebar.backgroundTasks.completed')} />
          {settledItems.map((item) => (
            item.kind === 'bash' ? (
              <BashTaskRow
                key={item.key}
                item={item}
                sessionId={sessionId}
                messages={inputs.messages}
                remote={remote}
                snapshot={item.taskId ? listOutputs.get(item.taskId) : undefined}
                now={listNow}
                onOpen={handleOpenWorkflow}
              />
            ) : (
              <TaskRow
                key={item.key}
                item={item}
                sessionId={sessionId}
                onOpenWorkflow={handleOpenWorkflow}
              />
            )
          ))}
        </>
      )}
    </div>
  );
}
