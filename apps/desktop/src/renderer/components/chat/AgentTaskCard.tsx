import { piThinkingLabel, reportedActivityLabel, subagentEffortLabel } from '@/features/right-sidebar/plugins/subagents/subagentFormat';
import type { TFunction } from 'i18next';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { Fragment, memo, useEffect, useMemo, useCallback, useId, useRef, useState, useSyncExternalStore } from 'react';
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  ChevronRight,
  CircleStop,
  LoaderCircle,
  PanelRight,
  Square,
  SquareTerminal,
  Workflow,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  deriveAgentTaskStatus,
  PI_SUBAGENT_TOOL_NAME,
  formatAgentTaskTitle,
  isClaudeSubagentResult,
  isSubagentResultError,
  subagentSpawnReceiptName,
  subagentSpawnResultIndicatesRunning,
  type AgentTaskStatus,
  type AgentTaskTerminalStatus,
  type SubagentRecentActivity,
} from '@cindy/maker-shared/agent-task';
import {
  describeToolUse,
  humanizeToolToken,
  parseToolName,
} from '@cindy/maker-shared/tool-use-descriptor';
import {
  formatCollabRowLabel,
  verbLabelKeyForIntent,
} from '@/lib/agent-actions/verbAggregator';

import { useExpandedBlockMemory } from '@/hooks/useExpandedBlockMemory';
import {
  BackgroundCommandDetails,
  RunningElapsed,
  parseTaskTimestamp,
} from './AgentTaskLiveDetails';
import { Collapse } from '@/components/ui/collapse';
import { Spinner } from '@/components/ui/spinner';
import type { AgentTaskUpdate, ChatMessage } from '@/hooks/useCCAgentChat';
import { canManageBackgroundTasks, stopBackgroundTask } from '@/lib/backgroundTaskStop';
import { backgroundTaskStopKey, trackStop, useStopPending } from '@/lib/pendingStops';
import { reportBackgroundTaskStopFailure } from '@/lib/backgroundTaskStopFailure';
import { getWorkflowProgressFor, isRemoteSessionSticky } from '@/lib/makerTransport';
import { openBackgroundTasksTab } from '@/features/right-sidebar/lib/openBackgroundTasksTab';
import { isScopedPeer } from '@cindy/device-link';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { openSubagentsTab } from '@/features/right-sidebar/lib/openSubagentsTab';
import { extractWorkflowTaskId } from '@/features/right-sidebar/plugins/background-tasks/listSessionTasks';
import { canLocateBashTaskInSession } from '@/features/right-sidebar/plugins/background-tasks/selectedTask';
import { WorkflowAgentStrip } from '@/features/right-sidebar/plugins/background-tasks/WorkflowAgentStrip';
import {
  fileStatusToTaskStatus,
  workflowAgentVisualState,
} from '@/features/right-sidebar/plugins/background-tasks/workflowProgressModel';
import { useSidebarPanelReachable } from '@/features/cc-agent/embeddedSessionNavigation';
import { makerChatStore } from '@/lib/makerChatStore';
import { isStreamingContentOnlyUpdate } from './streamingMessageProjection';
import { cn } from '@/lib/utils';
import { formatModelShortLabel } from '@/lib/modelShortLabel';
import { formatCompactTokens } from '@/lib/usageFormat';
import { settleUserSidebarOpen } from '@/features/right-sidebar/lib/sidebarTabLimit';

function formatSubagentActivity(
  activity: SubagentRecentActivity,
  t: TFunction,
): { label: string; detail?: string } {
  const { toolName, detail } = activity;
  if (toolName === 'exec') {
    if (detail) {
      const descriptor = describeToolUse('exec', { command: detail });
      if (descriptor.kind === 'command' && descriptor.intent) {
        return { label: t(verbLabelKeyForIntent(descriptor.intent.action)), detail };
      }
    }
    return { label: t('chat.agentActionRow.verb.ranCommand'), ...(detail ? { detail } : {}) };
  }
  if (toolName === 'file_change') {
    return { label: t('chat.agentActionRow.verb.edited'), ...(detail ? { detail } : {}) };
  }
  if (toolName === 'web_search') {
    return { label: t('chat.agentActionRow.verb.searched'), ...(detail ? { detail } : {}) };
  }
  if (toolName === 'view_image') {
    return { label: t('chat.agentActionRow.verb.read'), ...(detail ? { detail } : {}) };
  }
  if (toolName === 'sleep') {
    return { label: t('chat.agentActionRow.verb.waited'), ...(detail ? { detail } : {}) };
  }
  const parsed = parseToolName(toolName);
  if (parsed.kind === 'mcp') {
    return {
      label: `${parsed.server} · ${humanizeToolToken(parsed.tool)}`,
      ...(detail ? { detail } : {}),
    };
  }
  if (parsed.kind === 'dynamic') {
    const label = parsed.namespace
      ? `${parsed.namespace} · ${humanizeToolToken(parsed.tool)}`
      : humanizeToolToken(parsed.tool);
    return { label, ...(detail ? { detail } : {}) };
  }
  if (parsed.kind === 'collab') {
    const descriptor = describeToolUse(toolName, detail ? { prompt: detail } : null);
    if (descriptor.kind === 'collab') {
      return { label: formatCollabRowLabel(descriptor, t), ...(detail ? { detail } : {}) };
    }
  }
  return { label: humanizeToolToken(toolName), ...(detail ? { detail } : {}) };
}

interface AgentTaskCardProps {
  renderItemKey?: string;
  toolCall?: ChatMessage;
  update?: AgentTaskUpdate;
  result?: string;
  persistedStatus?: AgentTaskTerminalStatus;
  fallbackStatus?: 'stopped';
  durableStatus?: AgentTaskStatus;
  subagentModel?: string;
  sessionId?: string;
  sessionAgentKind?: 'cc' | 'codex' | 'pi';
}

function readInputString(input: unknown, keys: string[]): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const obj = input as Record<string, unknown>;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function readInputStringArray(input: unknown, key: string): string[] {
  if (!input || typeof input !== 'object') return [];
  const value = (input as Record<string, unknown>)[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

const PI_SUBAGENT_MAX_TASKS = 8;
const TRANSPORT_TRUNCATION_MARKERS = [
  '[device-link truncated]',
  '[remote content truncated: payload too large]',
];

function isTransportTruncated(value: unknown): boolean {
  if (typeof value === 'string') return TRANSPORT_TRUNCATION_MARKERS.some((marker) => value.endsWith(marker));
  return Boolean(value && typeof value === 'object' && '__deviceLinkTruncated' in value);
}

function readPiRequestedCount(input: unknown): number | undefined {
  if (!input || typeof input !== 'object' || isTransportTruncated(input)) return undefined;
  const { action, tasks } = input as Record<string, unknown>;
  if (action !== undefined && action !== 'run') return undefined;
  if (!Array.isArray(tasks) || tasks.length < 2 || tasks.length > PI_SUBAGENT_MAX_TASKS) return undefined;
  const complete = tasks.every((entry) => !isTransportTruncated(entry) && ['agent', 'task'].every((key) => {
    const value = readInputString(entry, [key]);
    return value !== undefined && !isTransportTruncated(value);
  }));
  return complete
    ? tasks.length
    : undefined;
}

function compactText(text: string | undefined, max = 260): string | undefined {
  if (!text) return undefined;
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= max) return oneLine;
  return `${oneLine.slice(0, max - 1)}…`;
}

function detailText(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function formatDuration(ms: number | undefined, t?: TFunction): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return undefined;
  if (ms < 1000) return `${ms}ms`;
  return formatSessionDuration(ms, t);
}

function statusIcon(status: AgentTaskUpdate['status']) {
  if (status === 'completed') return CheckCircle2;
  if (status === 'failed') return AlertCircle;
  if (status === 'stopped') return CircleStop;
  return LoaderCircle;
}

const MAX_HISTORY_FILE_STATUS_CACHE = 512;
const historyFileStatusCache = new Map<
  string,
  Promise<'completed' | 'failed' | 'stopped' | null>
>();

function readHistoryFileStatus(
  sessionId: string,
  taskId: string,
): Promise<'completed' | 'failed' | 'stopped' | null> {
  const key = `${sessionId} ${taskId}`;
  let pending = historyFileStatusCache.get(key);
  if (pending) {
    historyFileStatusCache.delete(key);
    historyFileStatusCache.set(key, pending);
    return pending;
  }
  pending = getWorkflowProgressFor(sessionId, taskId)
    .then((progress) => {
      const mapped = fileStatusToTaskStatus(progress?.status);
      if (mapped === null && historyFileStatusCache.get(key) === pending) {
        historyFileStatusCache.delete(key);
      }
      return mapped;
    })
    .catch(() => {
      if (historyFileStatusCache.get(key) === pending) {
        historyFileStatusCache.delete(key);
      }
      return null;
    });
  historyFileStatusCache.set(key, pending);
  while (historyFileStatusCache.size > MAX_HISTORY_FILE_STATUS_CACHE) {
    const oldest = historyFileStatusCache.keys().next().value;
    if (oldest === undefined) break;
    historyFileStatusCache.delete(oldest);
  }
  return pending;
}

function useBashTaskPanelLocatable(
  sessionId: string | undefined,
  taskId: string | undefined,
  enabled: boolean,
): boolean {
  const cacheRef = useRef<{
    sessionId: string;
    taskId: string;
    messages: ChatMessage[];
    taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined;
    isStreaming: boolean;
    locatable: boolean;
  } | null>(null);

  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      enabled && sessionId ? makerChatStore.subscribe(sessionId, onStoreChange) : () => {},
    [enabled, sessionId],
  );

  const getSnapshot = useCallback((): boolean => {
    if (!enabled || !sessionId || !taskId) return false;
    const state = makerChatStore.getSnapshot(sessionId);
    const cached = cacheRef.current;
    if (
      cached &&
      cached.sessionId === sessionId &&
      cached.taskId === taskId &&
      cached.taskUpdates === state.taskUpdates &&
      cached.isStreaming === state.isStreaming &&
      (cached.messages === state.messages ||
        isStreamingContentOnlyUpdate(cached.messages, state.messages))
    ) {
      return cached.locatable;
    }
    const locatable = canLocateBashTaskInSession({
      taskId,
      messages: state.messages,
      taskUpdates: state.taskUpdates,
      isSessionStreaming: state.isStreaming,
    });
    cacheRef.current = {
      sessionId,
      taskId,
      messages: state.messages,
      taskUpdates: state.taskUpdates,
      isStreaming: state.isStreaming,
      locatable,
    };
    return locatable;
  }, [enabled, sessionId, taskId]);

  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}

export const AgentTaskCard = memo(function AgentTaskCard({
  renderItemKey,
  toolCall,
  update,
  result,
  persistedStatus,
  fallbackStatus,
  durableStatus,
  subagentModel,
  sessionId,
  sessionAgentKind,
}: AgentTaskCardProps) {
  const { t } = useTranslation();
  const blockId = `task:${toolCall?.clientId ?? update?.taskId ?? 'unknown'}`;
  const receiverThreadIds = readInputStringArray(toolCall?.toolInput, 'receiverThreadIds');
  const isPiDurableSubagent = update?.provider === 'pi' && update.taskType === 'pi_subagent';
  const codexSpawnModel = toolCall?.toolName?.startsWith('collab:') === true
    ? readInputString(toolCall.toolInput, ['model'])
    : undefined;
  const ambiguousMultiReceiverHistory =
    !update && toolCall?.toolName?.startsWith('collab:') === true && receiverThreadIds.length > 1;
  const modelLabel = formatModelShortLabel(
    update?.model === null
      ? undefined
      : update?.model ?? (ambiguousMultiReceiverHistory
        ? undefined
        : subagentModel ?? codexSpawnModel),
  );
  const isPiSubagent = isPiDurableSubagent || toolCall?.toolName === PI_SUBAGENT_TOOL_NAME
    || update?.provider === 'pi' && update.observedThinking !== undefined;
  const effortRaw = update?.provider === 'acp'
    ? update.reasoningEffort
    : readInputString(toolCall?.toolInput, ['reasoningEffort']);
  const effortLabel = isPiSubagent
    ? piThinkingLabel(update?.observedThinking === undefined ? toolCall?.observedThinking : update.observedThinking, t)
    : subagentEffortLabel(effortRaw, t);
  const chipLabel = [modelLabel, effortLabel].filter(Boolean).join(' · ');
  const { expanded, setExpanded } = useExpandedBlockMemory(blockId);
  const toggle = useCallback(() => setExpanded((v) => !v), [setExpanded]);
  const [piResultExpanded, setPiResultExpanded] = useState(false);

  const isWorkflow = update?.taskType === 'local_workflow' || toolCall?.toolName === 'Workflow';
  const panelTaskId =
    update?.taskId?.trim() || (isWorkflow ? extractWorkflowTaskId(result) : undefined);

  const [historyFileStatus, setHistoryFileStatus] = useState<
    'completed' | 'failed' | 'stopped' | null
  >(null);
  useEffect(() => {
    if (!isWorkflow || update?.status || !sessionId || !panelTaskId) return;
    let disposed = false;
    try {
      void readHistoryFileStatus(sessionId, panelTaskId).then((mapped) => {
        if (disposed) return;
        if (mapped) setHistoryFileStatus(mapped);
      });
    } catch {
    }
    return () => {
      disposed = true;
    };
  }, [isWorkflow, update?.status, sessionId, panelTaskId]);



  const isBash = update?.taskType === 'local_bash';
  const isSubagent = !isWorkflow && !isBash;
  const provider = update?.provider
    ?? (toolCall?.toolName?.startsWith('collab:')
      ? 'codex'
      : toolCall?.toolName === 'acp:subagent' ? 'acp' : toolCall?.toolName === PI_SUBAGENT_TOOL_NAME ? 'pi' : 'claude-code');
  const claudeProtocolResult = isSubagent && isClaudeSubagentResult(toolCall?.toolName, provider);
  const launchReceipt = subagentSpawnResultIndicatesRunning(toolCall?.toolName, result, provider);

  const status = isWorkflow
    ? (update?.status ?? historyFileStatus ?? (result ? 'completed' : 'running'))
    : deriveAgentTaskStatus(update?.status ?? fallbackStatus, result, {
        persistedStatus,
        durableStatus,
        resultIsLaunchReceipt:
          subagentSpawnReceiptName(toolCall?.toolName, toolCall?.toolInput, result) !== undefined
          || launchReceipt,
        resultIsError: claudeProtocolResult && isSubagentResultError(result),
      });
  const reportedStatus = reportedActivityLabel(update?.reportedActivity, t);
  const StatusIcon = statusIcon(status);
  const statusIconClassName = cn(
    'text-[var(--text-secondary)]',
    isSubagent && status === 'completed' && 'font-medium text-[var(--status-success)]',
    isSubagent && status === 'running' && 'font-medium text-[var(--warning-accent)]',
    status === 'failed' && 'font-medium text-[var(--error-fg)]',
  );
  const cardSurfaceClassName = cn(
    'w-full rounded-xl border px-3 py-2',
    isSubagent && 'border-l-[3px]',
    status === 'failed' && isSubagent
      ? 'border-[var(--error-border)] border-l-[var(--error-fg)] bg-[var(--error-bg)]'
      : cn(
          'border-[var(--border-default)] bg-[var(--surface-elevated)]',
          isSubagent && status === 'completed' && 'border-l-[var(--status-success)]',
          isSubagent && status === 'running' && 'border-l-[var(--warning-accent)]',
          isSubagent && status === 'stopped' && 'border-l-[var(--text-tertiary)]',
        ),
  );
  const AvatarIcon = isWorkflow ? Workflow : isBash ? SquareTerminal : Bot;
  const title = compactText(
    formatAgentTaskTitle(provider, (isWorkflow ? update?.workflowName : undefined) ??
      update?.title ??
      readInputString(
        toolCall?.toolInput,
        provider === 'acp' ? ['name', 'description', 'task'] : ['description', 'task', 'name'],
      ) ??
      readInputString(toolCall?.toolInput, ['prompt'])),
    96,
  ) ?? t(isWorkflow ? 'chat.agentTask.provider.workflow' : 'chat.agentTask.emptyTitle');
  const description = compactText(
    update?.description ??
      readInputString(toolCall?.toolInput, ['prompt', 'description', 'task']),
  );
  const spawnReceiptName = subagentSpawnReceiptName(toolCall?.toolName, toolCall?.toolInput, result);
  const resultIsPiLaunchReceipt = isPiDurableSubagent && launchReceipt;
  const resultIsClaudeLaunchReceipt = claudeProtocolResult && launchReceipt;
  const summary = spawnReceiptName
    ? (update
        ? detailText(update.summary)
        : t('chat.agentTask.subagentStarted', { name: formatAgentTaskTitle(provider, spawnReceiptName) }))
    : resultIsPiLaunchReceipt
      ? detailText(update?.summary, result)
      : resultIsClaudeLaunchReceipt
        ? detailText(update?.summary)
        : detailText(result, update?.summary);
  const showEmptyCodexDetails = isSubagent && provider === 'codex'
    && !description && !summary && !update?.recentActivities?.length
    && !update?.lastToolName && !update?.outputFile;
  const piResultNeedsCollapse = Boolean(
    isPiDurableSubagent
      && summary
      && (summary.length > 320 || summary.split(/\r?\n/).length > 4),
  );
  const toolCallStartedAtMs = parseTaskTimestamp(toolCall?.createdAt);
  const updateStartedAtMs = parseTaskTimestamp(update?.createdAt);
  const startedAtMs = sessionId && isRemoteSessionSticky(sessionId)
    ? updateStartedAtMs ?? toolCallStartedAtMs
    : toolCallStartedAtMs ?? updateStartedAtMs;
  const showLiveElapsed = status === 'running' && startedAtMs !== undefined;
  const endedAtMs = status === 'running' ? undefined : parseTaskTimestamp(update?.updatedAt);
  const duration = showLiveElapsed
    ? undefined
    : formatDuration(
        update?.usage?.durationMs
          ?? (startedAtMs !== undefined && endedAtMs !== undefined && endedAtMs >= startedAtMs
            ? endedAtMs - startedAtMs
            : undefined),
        t,
      );
  const bashCommand = isBash ? readInputString(toolCall?.toolInput, ['command']) : undefined;
  const bashPanelCommand = isBash
    ? (bashCommand ?? (update?.description?.trim() || undefined))
    : undefined;
  const providerLabel = isWorkflow
    ? t('chat.agentTask.provider.workflow')
    : isBash
      ? t('chat.agentTask.provider.shell')
      : provider === 'codex'
        ? t('chat.agentTask.provider.codex')
        : provider === 'pi'
          ? t('chat.agentTask.provider.pi')
          : provider === 'acp' ? 'ACP' : t('chat.agentTask.provider.claude');

  const isPiCall = toolCall?.toolName === PI_SUBAGENT_TOOL_NAME
    && !toolCall.acp
    && !toolCall.mcpToolName
    && (update?.provider ?? sessionAgentKind) === 'pi';
  const requestedCount = isPiCall ? readPiRequestedCount(toolCall.toolInput) : undefined;
  const requestedCountId = useId();

  const stopKey = sessionId && update?.taskId ? backgroundTaskStopKey(sessionId, update.taskId) : null;
  const stopping = useStopPending(stopKey, status === 'running');
  const providerCanStop = update?.provider === 'claude-code'
    || (update?.provider === 'pi' && update.taskType === 'pi_subagent');
  const canStop =
    status === 'running' &&
    Boolean(sessionId) &&
    Boolean(update?.taskId) &&
    providerCanStop &&
    Boolean(sessionId && canManageBackgroundTasks(sessionId));
  const handleStop = useCallback(() => {
    const taskId = update?.taskId;
    if (!sessionId || !taskId || !stopKey) return;
    void trackStop(stopKey, () => stopBackgroundTask(sessionId, taskId)).catch((error: unknown) => {
      reportBackgroundTaskStopFailure(error, t);
    });
  }, [sessionId, stopKey, update?.taskId, t]);

  const panelReachable = useSidebarPanelReachable(sessionId);
  const canOpenInPanel = Boolean(sessionId) && Boolean(panelTaskId) && panelReachable;
  const canOpenWorkflowInPanel = isWorkflow && canOpenInPanel;
  const bashTaskLocatable = useBashTaskPanelLocatable(
    sessionId,
    panelTaskId,
    isBash && canOpenInPanel,
  );
  const canOpenBashInPanel = isBash && canOpenInPanel && bashTaskLocatable;
  const canOpenInBackgroundTasksPanel = canOpenWorkflowInPanel || canOpenBashInPanel;
  const subagentFocusId = update?.taskId ?? toolCall?.toolUseId;
  const readOnlyDetailAvailable = provider !== 'pi' && isSubagent && sessionId
    && !isScopedPeer(getStickySessionDeviceId(sessionId) ?? '');
  const canOpenSubagentInPanel =
    ((isPiDurableSubagent && sessionAgentKind === 'pi') || readOnlyDetailAvailable) &&
    Boolean(sessionId) &&
    Boolean(subagentFocusId) &&
    panelReachable;
  const openInPanel = useCallback(() => {
    if (!sessionId || !panelTaskId) return;
    void settleUserSidebarOpen(
      openBackgroundTasksTab(
        sessionId,
        isBash
          ? {
              focusTaskId: panelTaskId,
              focusTaskKind: 'bash',
              ...(title ? { focusTaskTitle: title } : {}),
              ...(bashPanelCommand ? { focusTaskCommand: bashPanelCommand } : {}),
            }
          : { focusTaskId: panelTaskId },
      ),
    );
  }, [sessionId, panelTaskId, isBash, title, bashPanelCommand]);
  const openSubagentInPanel = useCallback(() => {
    if (!sessionId || !subagentFocusId) return;
    void settleUserSidebarOpen(openSubagentsTab(sessionId, {
      focusRunId: subagentFocusId,
      focusProvider: provider,
    }));
  }, [provider, sessionId, subagentFocusId]);

  const workflowSummary = useMemo(() => {
    if (!isWorkflow) return null;
    const entries = update?.workflowProgress;
    if (!entries || entries.length === 0) return null;
    let total = 0;
    let done = 0;
    let phase: string | undefined;
    for (const entry of entries) {
      if (entry.type !== 'workflow_agent') continue;
      total += 1;
      const visual = workflowAgentVisualState(entry.state);
      if (visual === 'done' || visual === 'failed') {
        done += 1;
      } else if (visual === 'running' && entry.phaseTitle) {
        phase = entry.phaseTitle;
      }
    }
    return total > 0 ? { phase, done, total } : null;
  }, [isWorkflow, update?.workflowProgress]);

  const workflowAgentCells = useMemo(() => {
    if (!isWorkflow) return [];
    return (update?.workflowProgress ?? [])
      .filter((entry) => entry.type === 'workflow_agent')
      .map((entry) => ({
        ...(entry.state !== undefined ? { state: entry.state } : {}),
        ...(entry.label !== undefined ? { label: entry.label } : {}),
      }));
  }, [isWorkflow, update?.workflowProgress]);

  const meta = useMemo(() => {
    const parts: Array<{ key: string; text: string }> = [
      { key: 'provider', text: providerLabel },
    ];
    if (typeof update?.usage?.totalTokens === 'number') {
      parts.push({
        key: 'tokens',
        text: t('chat.agentTask.tokens', { count: formatCompactTokens(update.usage.totalTokens) }),
      });
    }
    if (typeof update?.usage?.toolUses === 'number') {
      parts.push({ key: 'toolUses', text: t('chat.agentTask.toolUses', { count: update.usage.toolUses }) });
    }
    if (duration) parts.push({ key: 'duration', text: duration });
    return parts;
  }, [duration, providerLabel, t, update?.usage?.totalTokens, update?.usage?.toolUses]);

  const liveActivity = useMemo(() => {
    if (status !== 'running' || isWorkflow || isBash) return null;
    const recent = update?.recentActivities;
    if (recent && recent.length > 0) {
      let current: SubagentRecentActivity | undefined;
      for (let i = recent.length - 1; i >= 0; i -= 1) {
        if (recent[i].status === 'running') {
          current = recent[i];
          break;
        }
      }
      current ??= recent.at(-1);
      if (!current) return null;
      const formatted = formatSubagentActivity(current, t);
      const text = [formatted.label, formatted.detail, current.error]
        .filter(Boolean)
        .join(' · ');
      return text ? { text, failed: current.status === 'failed' } : null;
    }
    if (update?.lastToolName) {
      const formatted = formatSubagentActivity(
        {
          id: 'last-tool',
          toolName: update.lastToolName,
          ...(update.lastToolSummary ? { detail: update.lastToolSummary } : {}),
          status: 'running',
        },
        t,
      );
      const text = [formatted.label, formatted.detail].filter(Boolean).join(' · ');
      return text ? { text, failed: false } : null;
    }
    return null;
  }, [isBash, isWorkflow, status, t, update?.lastToolName, update?.lastToolSummary, update?.recentActivities]);

  const summaryPreview =
    isSubagent && status !== 'running' && !expanded
      ? compactText(summary, 180)
      : undefined;

  return (
    <div
      data-render-item-key={renderItemKey}
      className="flex w-full justify-start"
      {...(toolCall?.clientId ? { 'data-message-client-id': toolCall.clientId } : {})}
    >
      <div
        data-agent-task-status={status}
        className={cardSurfaceClassName}
      >
        <div className="flex w-full items-start gap-2">
        <button
          type="button"
          onClick={
            canOpenSubagentInPanel
              ? openSubagentInPanel
              : canOpenInBackgroundTasksPanel
                ? openInPanel
                : toggle
          }
          data-agent-task-open-subagents={canOpenSubagentInPanel ? 'true' : undefined}
          className="flex min-w-0 flex-1 items-start gap-2 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          {...(canOpenSubagentInPanel || canOpenInBackgroundTasksPanel
            ? { 'aria-label': t('chat.agentTask.openInPanel') }
            : {
                'aria-expanded': expanded,
                'aria-label': expanded
                  ? t('chat.agentTask.hideDetails')
                  : t('chat.agentTask.showDetails'),
              })}
          aria-describedby={requestedCount ? requestedCountId : undefined}
        >
          <span
            className={cn(
              'mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full',
              status === 'failed' && isSubagent
                ? 'border border-[var(--error-border)] bg-[var(--surface-elevated)] text-[var(--error-fg)]'
                : 'bg-[var(--surface-chip)] text-[var(--text-secondary)]',
            )}
          >
            <AvatarIcon size={14} aria-hidden="true" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-2">
              {isSubagent && (
                <span
                  className={cn(
                    'shrink-0 rounded px-1.5 py-0.5 text-11 font-medium leading-none',
                    status === 'failed'
                      ? 'border border-[var(--error-border)] bg-[var(--surface-elevated)] text-[var(--error-fg)]'
                      : 'bg-[var(--surface-chip)] text-[var(--text-secondary)]',
                  )}
                >
                  {t('rightSidebar.tabs.kinds.subagents')}
                </span>
              )}
              <span className="min-w-0 flex-1 truncate text-14 font-medium leading-[1.428571] text-[var(--text-primary)]">
                {title}
              </span>
              <span className={cn('inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-12 leading-[1.333333]', statusIconClassName)}>
                <Spinner icon={StatusIcon} size={12} spinning={!reportedStatus && status === 'running'} />
                {reportedStatus ?? t(`chat.agentTask.status.${status}`)}
              </span>
            </span>
            <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-12 leading-[1.333333] tabular-nums text-[var(--text-tertiary)]">
              {meta.map((part) => (
                <Fragment key={part.key}>
                  <span>{part.text}</span>
                  {part.key === 'provider' && chipLabel && (
                    <span
                      data-agent-task-model-chip="true"
                      className="inline-flex items-center rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5"
                    >
                      {chipLabel}
                    </span>
                  )}
                  {part.key === 'provider' && requestedCount && (
                    <span id={requestedCountId} data-agent-task-requested-count="true">
                      {t('chat.agentTask.requestedCount', { count: requestedCount })}
                    </span>
                  )}
                </Fragment>
              ))}
              {showLiveElapsed && startedAtMs !== undefined && <RunningElapsed startedAtMs={startedAtMs} />}
            </span>
            {summaryPreview && (
              <span
                data-agent-task-summary-preview="true"
                className={cn(
                  'mt-1 block truncate text-12 leading-[1.4]',
                  status === 'failed'
                    ? 'text-[var(--error-fg)]'
                    : 'text-[var(--text-secondary)]',
                )}
                title={summaryPreview}
              >
                {summaryPreview}
              </span>
            )}
            {liveActivity && (
              <span
                data-agent-task-live-activity="true"
                className={cn(
                  'mt-0.5 block truncate text-12 leading-[1.333333]',
                  liveActivity.failed
                    ? 'text-[var(--error-fg)]'
                    : 'text-[var(--text-tertiary)]',
                )}
                title={liveActivity.text}
              >
                {liveActivity.text}
              </span>
            )}
            {workflowSummary && (
              <span
                data-workflow-progress-line="true"
                className="mt-0.5 block truncate text-12 leading-4 text-[var(--text-tertiary)]"
              >
                {workflowSummary.phase
                  ? t('chat.agentTask.workflowProgressLine', {
                      phase: workflowSummary.phase,
                      done: workflowSummary.done,
                      total: workflowSummary.total,
                    })
                  : t('chat.agentTask.workflowProgressCount', {
                      done: workflowSummary.done,
                      total: workflowSummary.total,
                    })}
              </span>
            )}
            {workflowAgentCells.length > 0 && (
              <span className="mt-1 block">
                <WorkflowAgentStrip cells={workflowAgentCells} maxVisible={40} />
              </span>
            )}
          </span>
          {canOpenSubagentInPanel ? (
            <span
              data-agent-task-inspect-label="true"
              className={cn(
                'mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-11 font-medium leading-[1.454545]',
                status === 'failed'
                  ? 'border-[var(--error-border)] bg-[var(--surface-elevated)] text-[var(--error-fg)]'
                  : 'border-[var(--border-default)] bg-[var(--surface)] text-[var(--text-secondary)]',
              )}
            >
              <PanelRight size={12} aria-hidden="true" />
              <span>{t('chat.agentTask.viewProcess')}</span>
            </span>
          ) : canOpenInBackgroundTasksPanel ? (
            <PanelRight
              size={14}
              className="mt-1 shrink-0 text-[var(--text-tertiary)]"
              aria-hidden="true"
            />
          ) : (
            <ChevronRight
              size={14}
              className={cn(
                'mt-1 shrink-0 text-[var(--text-tertiary)]',
                'transition-transform duration-[var(--motion-fast,150ms)] motion-reduce:transition-none',
                expanded && 'rotate-90',
              )}
              aria-hidden="true"
            />
          )}
        </button>
        {(canOpenSubagentInPanel || canOpenBashInPanel) && (
          <button
            type="button"
            onClick={toggle}
            title={t(expanded ? 'chat.agentTask.hideDetails' : 'chat.agentTask.showDetails')}
            aria-label={t(expanded ? 'chat.agentTask.hideDetails' : 'chat.agentTask.showDetails')}
            aria-expanded={expanded}
            className={cn(
              'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full',
              'text-[var(--text-secondary)] hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]',
              'transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            )}
          >
            <ChevronRight size={14} className={cn(expanded && 'rotate-90')} aria-hidden="true" />
          </button>
        )}
        {canStop && (
          <button
            type="button"
            onClick={handleStop}
            disabled={stopping}
            title={t('chat.agentTask.stop')}
            aria-label={t('chat.agentTask.stop')}
            data-agent-task-stop="true"
            className={cn(
              'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full',
              'text-[var(--text-secondary)] hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]',
              'transition-colors disabled:cursor-not-allowed disabled:opacity-50',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            )}
          >
            <Square size={11} aria-hidden="true" />
          </button>
        )}
        </div>

        {!canOpenWorkflowInPanel && (
          <Collapse open={expanded}>
            <div className="mt-2 border-l-2 border-[var(--agent-actions-rail)] pl-3 text-13 leading-5 text-[var(--text-secondary)]">
              {isBash && (
                <BackgroundCommandDetails
                  sessionId={sessionId}
                  command={bashCommand}
                  startedAtMs={startedAtMs}
                  taskId={update?.taskId}
                  running={status === 'running'}
                  expanded={expanded}
                />
              )}
              {showEmptyCodexDetails && <p>{t('chat.agentTask.noDetailsAvailable')}</p>}
              {description && <p className="mb-1">{description}</p>}
              {summary && (
                <>
                  <p
                    data-agent-task-result-preview={isPiDurableSubagent ? 'true' : undefined}
                    className={cn(
                      'mb-1 whitespace-pre-wrap',
                      piResultNeedsCollapse && !piResultExpanded && 'line-clamp-4',
                    )}
                  >
                    {summary}
                  </p>
                  {piResultNeedsCollapse && (
                    <button
                      type="button"
                      aria-expanded={piResultExpanded}
                      onClick={() => setPiResultExpanded((current) => !current)}
                      className="mb-1 rounded-full text-12 text-[var(--accent-emphasis)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                    >
                      {t(piResultExpanded
                        ? 'chat.agentTask.hideFullResult'
                        : 'chat.agentTask.showFullResult')}
                    </button>
                  )}
                </>
              )}
              {update?.recentActivities && update.recentActivities.length > 0 ? (
                <div
                  data-agent-task-recent-activities="true"
                  className="mb-1 flex flex-col gap-1"
                >
                  <p className="text-11 font-medium text-[var(--text-tertiary)]">
                    {t('chat.agentTask.recentActivity')}
                  </p>
                  <ul className="m-0 flex list-none flex-col gap-1 p-0">
                    {update.recentActivities.map((activity) => {
                      const stepSpinning = status === 'running' && activity.status === 'running';
                      const StepIcon = activity.status === 'failed'
                        ? AlertCircle
                        : activity.status === 'completed'
                          ? CheckCircle2
                          : LoaderCircle;
                      const formatted = formatSubagentActivity(activity, t);
                      return (
                        <li
                          key={activity.id}
                          className="flex min-w-0 items-start gap-1.5 text-12 leading-[1.333333] text-[var(--text-tertiary)]"
                        >
                          <span
                            className={cn(
                              'mt-0.5 inline-flex shrink-0 items-center',
                              activity.status === 'failed'
                                ? 'text-[var(--error-fg)]'
                                : 'text-[var(--text-tertiary)]',
                            )}
                          >
                            <Spinner icon={StepIcon} size={11} spinning={stepSpinning} />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate">
                              <span className="text-[var(--text-secondary)]">
                                {formatted.label}
                              </span>
                              {formatted.detail && (
                                <span className="ml-1.5 font-mono text-[var(--text-tertiary)]">
                                  {formatted.detail}
                                </span>
                              )}
                            </span>
                            {activity.error && (
                              <span className="block truncate text-[var(--error-fg)]">
                                {activity.error}
                              </span>
                            )}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : update?.lastToolName ? (
                <p className="text-12 leading-4 text-[var(--text-tertiary)]">
                  {t('chat.agentTask.lastTool', {
                    tool: update.lastToolSummary
                      ? `${update.lastToolName} · ${update.lastToolSummary}`
                      : update.lastToolName,
                  })}
                </p>
              ) : null}
              {update?.outputFile && (
                <p className="text-12 leading-4 text-[var(--text-tertiary)]">
                  {t('chat.agentTask.outputFile', { path: update.outputFile })}
                </p>
              )}
            </div>
          </Collapse>
        )}
      </div>
    </div>
  );
});
