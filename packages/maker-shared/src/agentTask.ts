import { PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS } from './deviceLinkContract.js';

export type AgentTaskStatus = 'running' | 'completed' | 'failed' | 'stopped';
export type AgentTaskTerminalStatus = Exclude<AgentTaskStatus, 'running'>;

export function isRemoteSubagentControlUpdateRequired(error: unknown): boolean {
  const record = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown } : null;
  if (record?.code === 'CHANNEL_NOT_ALLOWED' || record?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') return true;
  if (record?.code && record.code !== 'IPC_ERROR') return false;
  const message = typeof record?.message === 'string' ? record.message : '';
  return /^(?:Error invoking remote method '[^']+': Error: )?\[(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED\](?:\s|$)/.test(message);
}

export const MAPPED_REMOTE_TRANSIENT_ERROR_MARKERS = [
  ...PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS,
  'DbClient not ready',
  'NOT_CONNECTED',
  'DEVICE_OFFLINE',
  'DEVICE_LINK_TIMEOUT',
  'DEVICE_LINK_BUSY',
] as const;

const RAW_REMOTE_STOP_UNREACHABLE_CODES = ['INVOKE_TIMEOUT', 'BACKPRESSURE', 'LINK_NOT_OPEN', 'PEER_RESET'] as const;

export function remoteSubagentStopFailureKind(error: unknown): 'unsupported' | 'unreachable' | null {
  if (isRemoteSubagentControlUpdateRequired(error)) return 'unsupported';
  const record = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown } : null;
  if (RAW_REMOTE_STOP_UNREACHABLE_CODES.some(code => record?.code === code)) return 'unreachable';
  const message = error instanceof Error ? error.message : String(error);
  if (record?.code === 'REMOTE_DISABLED' || record?.code === 'UNSUPPORTED_CAPABILITY'
    || message.includes('REMOTE_DISABLED') || message.includes('CHANNEL_NOT_ALLOWED')) return null;
  return MAPPED_REMOTE_TRANSIENT_ERROR_MARKERS
    .some(marker => record?.code === marker || message.includes(marker)) ? 'unreachable' : null;
}

export function normalizeAgentTaskTerminalStatus(
  value: unknown,
): AgentTaskTerminalStatus | undefined {
  return value === 'completed' || value === 'failed' || value === 'stopped'
    ? value
    : undefined;
}

export interface AgentTaskUsage {
  totalTokens?: number;
  toolUses?: number;
  durationMs?: number;
  costUsd?: number;
}

export type SubagentToolActivityStatus = 'running' | 'completed' | 'failed';

export interface SubagentRecentActivity {
  id: string;
  toolName: string;
  detail?: string;
  status: SubagentToolActivityStatus;
  error?: string;
}

const SUBAGENT_RECENT_ACTIVITIES_MAX = 6;
const SUBAGENT_ACTIVITY_ID_MAX = 120;
const SUBAGENT_ACTIVITY_TOOL_MAX = 80;
const SUBAGENT_ACTIVITY_DETAIL_MAX = 140;
const SUBAGENT_ACTIVITY_ERROR_MAX = 160;
const SUBAGENT_LAST_TOOL_SUMMARY_MAX = 160;

export function normalizeSubagentRecentActivities(
  raw: unknown,
): SubagentRecentActivity[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: SubagentRecentActivity[] = [];
  for (const item of raw) {
    if (out.length >= SUBAGENT_RECENT_ACTIVITIES_MAX) break;
    if (!item || typeof item !== 'object') continue;
    const e = item as Record<string, unknown>;
    const id = clampedString(e.id, SUBAGENT_ACTIVITY_ID_MAX);
    const toolName = clampedString(e.toolName, SUBAGENT_ACTIVITY_TOOL_MAX);
    const status = e.status === 'running' || e.status === 'completed' || e.status === 'failed'
      ? e.status
      : undefined;
    if (!id || !toolName || !status) continue;
    const detail = clampedString(e.detail, SUBAGENT_ACTIVITY_DETAIL_MAX);
    const error = clampedString(e.error, SUBAGENT_ACTIVITY_ERROR_MAX);
    out.push({
      id,
      toolName,
      ...(detail ? { detail } : {}),
      status,
      ...(error ? { error } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

export function normalizeSubagentLastToolSummary(value: unknown): string | undefined {
  return clampedString(value, SUBAGENT_LAST_TOOL_SUMMARY_MAX);
}

export interface WorkflowProgressEntry {
  type: 'workflow_phase' | 'workflow_agent';
  index: number;
  title?: string;
  label?: string;
  phaseIndex?: number;
  phaseTitle?: string;
  agentId?: string;
  model?: string;
  state?: string;
  queuedAt?: number;
  startedAt?: number;
  lastProgressAt?: number;
  lastToolName?: string;
  lastToolSummary?: string;
  resultPreview?: string;
  promptPreview?: string;
  error?: string;
  attempt?: number;
  cached?: boolean;
  agentType?: string;
}

const WORKFLOW_PROGRESS_MAX_ENTRIES = 2000;
const WORKFLOW_PROGRESS_PREVIEW_MAX = 300;
const WORKFLOW_PROGRESS_SUMMARY_MAX = 160;
const WORKFLOW_PROGRESS_TEXT_MAX = 200;

const WORKFLOW_PROGRESS_STRING_FIELDS: ReadonlyArray<readonly [string, number]> = [
  ['title', WORKFLOW_PROGRESS_TEXT_MAX],
  ['label', WORKFLOW_PROGRESS_TEXT_MAX],
  ['phaseTitle', WORKFLOW_PROGRESS_TEXT_MAX],
  ['agentId', WORKFLOW_PROGRESS_TEXT_MAX],
  ['model', WORKFLOW_PROGRESS_TEXT_MAX],
  ['state', WORKFLOW_PROGRESS_TEXT_MAX],
  ['lastToolName', WORKFLOW_PROGRESS_TEXT_MAX],
  ['agentType', WORKFLOW_PROGRESS_TEXT_MAX],
  ['lastToolSummary', WORKFLOW_PROGRESS_SUMMARY_MAX],
  ['resultPreview', WORKFLOW_PROGRESS_PREVIEW_MAX],
  ['promptPreview', WORKFLOW_PROGRESS_PREVIEW_MAX],
  ['error', WORKFLOW_PROGRESS_PREVIEW_MAX],
];

const WORKFLOW_PROGRESS_NUMBER_FIELDS: ReadonlyArray<string> = [
  'phaseIndex',
  'queuedAt',
  'startedAt',
  'lastProgressAt',
  'attempt',
];

function clampedString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function normalizeWorkflowProgressEntries(
  raw: unknown,
): WorkflowProgressEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: WorkflowProgressEntry[] = [];
  for (const item of raw) {
    if (out.length >= WORKFLOW_PROGRESS_MAX_ENTRIES) break;
    if (!item || typeof item !== 'object') continue;
    const e = item as Record<string, unknown>;
    if (e.type !== 'workflow_phase' && e.type !== 'workflow_agent') continue;
    const index = finiteNumber(e.index);
    if (index === undefined) continue;
    const entry: Record<string, unknown> = { type: e.type, index };
    for (const [key, max] of WORKFLOW_PROGRESS_STRING_FIELDS) {
      const value = clampedString(e[key], max);
      if (value !== undefined) entry[key] = value;
    }
    for (const key of WORKFLOW_PROGRESS_NUMBER_FIELDS) {
      const value = finiteNumber(e[key]);
      if (value !== undefined) entry[key] = value;
    }
    if (typeof e.cached === 'boolean') entry.cached = e.cached;
    out.push(entry as unknown as WorkflowProgressEntry);
  }
  return out.length > 0 ? out : undefined;
}

export type ReportedSubagentActivity = 'unknown' | 'idle' | 'requires_action' | 'observed';

export function reportedSubagentActivity(value: unknown): ReportedSubagentActivity | undefined {
  return value === 'unknown' || value === 'idle' || value === 'requires_action' || value === 'observed' ? value : undefined;
}

export interface AgentTaskUpdate {
  reportedActivity?: ReportedSubagentActivity;
  provider: 'claude-code' | 'codex' | 'pi' | 'acp';
  taskId: string;
  parentToolUseId?: string;
  status: AgentTaskStatus;
  title?: string;
  description?: string;
  summary?: string;
  outputFile?: string;
  usage?: AgentTaskUsage;
  lastToolName?: string;
  lastToolSummary?: string;
  recentActivities?: SubagentRecentActivity[];
  taskType?: string;
  workflowName?: string;
  model?: string | null;
  reasoningEffort?: string;
  observedThinking?: string | null;
  receiverThreadIds?: string[];
  workflowProgress?: WorkflowProgressEntry[];
  createdAt?: string;
  updatedAt?: string;
}

export function deriveAgentTaskStatus(
  updateStatus: AgentTaskStatus | undefined,
  result?: string,
  options?: {
    resultIsLaunchReceipt?: boolean;
    persistedStatus?: AgentTaskTerminalStatus;

    resultIsError?: boolean;

    durableStatus?: AgentTaskStatus;

  },
): AgentTaskStatus {
  const persistedStatus = normalizeAgentTaskTerminalStatus(options?.persistedStatus);
  if (persistedStatus) return persistedStatus;
  const durableTerminalStatus = normalizeAgentTaskTerminalStatus(options?.durableStatus);
  if (durableTerminalStatus) return durableTerminalStatus;
  const resultIsLaunchReceipt =
    options?.resultIsLaunchReceipt === true || options?.durableStatus === 'running';
  const hasResult = typeof result === 'string' && result.trim().length > 0;
  if (
    options?.resultIsError
    && hasResult
    && (updateStatus === undefined || updateStatus === 'running')
  ) {
    return 'failed';
  }
  if (updateStatus === 'running' && hasResult && !resultIsLaunchReceipt) return 'completed';
  return updateStatus ?? (hasResult ? 'completed' : 'running');
}

export function isSubagentResultError(result: string | undefined): boolean {
  const text = typeof result === 'string' ? result.trim() : '';
  if (text.length === 0) return false;
  return text.startsWith('<tool_use_error>');
}

export type SubagentRunStatusIndex = ReadonlyMap<string, AgentTaskStatus>;

export interface SubagentRunStatusSource {
  parentToolUseId?: string;
  logicalAgentId?: string;
  identityAliases?: readonly string[];
  status: string;
  updatedAt?: number;
}

export function buildSubagentRunStatusIndex(
  runs: readonly SubagentRunStatusSource[],
): SubagentRunStatusIndex {
  const index = new Map<string, AgentTaskStatus>();
  const updatedAtByKey = new Map<string, number>();
  for (const run of runs) {
    const status = run.status === 'running' ? 'running' : normalizeAgentTaskTerminalStatus(run.status);
    if (!status) continue;
    const updatedAt = typeof run.updatedAt === 'number' ? run.updatedAt : 0;
    const keys = [run.parentToolUseId, run.logicalAgentId, ...(run.identityAliases ?? [])];
    for (const key of keys) {
      if (typeof key !== 'string' || key.length === 0) continue;
      const previous = updatedAtByKey.get(key);
      if (previous !== undefined && previous > updatedAt) continue;
      index.set(key, status);
      updatedAtByKey.set(key, updatedAt);
    }
  }
  return index;
}

export function lookupSubagentRunStatus(
  index: SubagentRunStatusIndex | undefined,
  toolUseId: string | undefined,
  update?: Pick<AgentTaskUpdate, 'taskId' | 'parentToolUseId'>,
): AgentTaskStatus | undefined {
  if (!index || index.size === 0) return undefined;
  for (const key of [toolUseId, update?.parentToolUseId, update?.taskId]) {
    if (typeof key !== 'string' || key.length === 0) continue;
    const status = index.get(key);
    if (status) return status;
  }
  return undefined;

}

const COLLAB_SPAWN_TOOL_RE = /^collab:spawn/i;

export function isSubagentSpawnToolName(toolName: string): boolean {
  return toolName === 'acp:subagent' || toolName === 'Agent'
    || toolName === 'Task'
    || toolName === PI_SUBAGENT_TOOL_NAME
    || COLLAB_SPAWN_TOOL_RE.test(toolName);
}

export function isAgentTaskToolName(toolName: string): boolean {
  return isSubagentSpawnToolName(toolName);
}

export function isClaudeSubagentToolName(toolName: string | undefined): boolean {
  return toolName === 'Agent' || toolName === 'Task';
}

export function isClaudeSubagentResult(
  toolName: string | undefined,
  provider: AgentTaskUpdate['provider'] = 'claude-code',
): boolean {
  return provider === 'claude-code' && (toolName === undefined || isClaudeSubagentToolName(toolName));
}

export const PI_SUBAGENT_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export function commonObservedThinking(tasks: readonly { observedThinking?: string | null }[]): string | null {
  const level = tasks[0]?.observedThinking;
  return level && tasks.every(task => task.observedThinking === level) ? level : null;
}

export const PI_SUBAGENT_TOOL_NAME = 'subagent';
export const PI_SUBAGENT_RUNTIME_TOOL_NAME = 'cindy_subagent';

export function normalizeAgentTaskUpdate(
  data: unknown,
  source?: 'claude-code' | 'codex' | 'pi' | 'acp',
): AgentTaskUpdate | null {
  if (!data || typeof data !== 'object') return null;
  const raw = data as Record<string, unknown>;
  const taskId = typeof raw.taskId === 'string' && raw.taskId.length > 0 ? raw.taskId : undefined;
  const parentToolUseId =
    typeof raw.parentToolUseId === 'string' && raw.parentToolUseId.length > 0
      ? raw.parentToolUseId
      : undefined;
  if (!taskId && !parentToolUseId) return null;
  const rawStatus = raw.status;
  const status: AgentTaskStatus =
    rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'stopped'
      ? rawStatus
      : 'running';
  const provider = raw.provider === 'codex' || raw.provider === 'claude-code' || raw.provider === 'pi' || raw.provider === 'acp'
    ? raw.provider
    : source === 'codex' || source === 'pi' || source === 'acp'
      ? source
      : 'claude-code';
  const usageRaw = raw.usage && typeof raw.usage === 'object' ? raw.usage as Record<string, unknown> : null;
  const usage: AgentTaskUsage | undefined = usageRaw
    ? {
        ...(typeof usageRaw.totalTokens === 'number' ? { totalTokens: usageRaw.totalTokens } : {}),
        ...(typeof usageRaw.toolUses === 'number' ? { toolUses: usageRaw.toolUses } : {}),
        ...(typeof usageRaw.durationMs === 'number' ? { durationMs: usageRaw.durationMs } : {}),
        ...(typeof usageRaw.costUsd === 'number' ? { costUsd: usageRaw.costUsd } : {}),
      }
    : undefined;
  const workflowProgress = normalizeWorkflowProgressEntries(raw.workflowProgress);
  const lastToolSummary = normalizeSubagentLastToolSummary(raw.lastToolSummary);
  const recentActivities = normalizeSubagentRecentActivities(raw.recentActivities);
  return {
    provider,
    ...(provider === 'acp' ? { reportedActivity: reportedSubagentActivity(raw.reportedActivity) } : {}),
    taskId: taskId ?? parentToolUseId!,
    ...(parentToolUseId ? { parentToolUseId } : {}),
    status,
    ...(typeof raw.title === 'string' && raw.title ? { title: raw.title } : {}),
    ...(typeof raw.description === 'string' && raw.description ? { description: raw.description } : {}),
    ...(typeof raw.summary === 'string' && (raw.summary || provider === 'acp') ? { summary: raw.summary } : {}),
    ...(typeof raw.outputFile === 'string' && raw.outputFile ? { outputFile: raw.outputFile } : {}),
    ...(usage && Object.keys(usage).length > 0 ? { usage } : {}),
    ...(typeof raw.lastToolName === 'string' && raw.lastToolName ? { lastToolName: raw.lastToolName } : {}),
    ...(lastToolSummary ? { lastToolSummary } : {}),
    ...(recentActivities ? { recentActivities } : {}),
    ...(typeof raw.taskType === 'string' && raw.taskType ? { taskType: raw.taskType } : {}),
    ...(typeof raw.workflowName === 'string' && raw.workflowName ? { workflowName: raw.workflowName } : {}),
    ...(raw.model === null
      ? { model: null }
      : typeof raw.model === 'string' && raw.model
        ? { model: raw.model }
        : {}),
    ...(raw.observedThinking === null || typeof raw.observedThinking === 'string'
      ? { observedThinking: raw.observedThinking } : {}),
    ...(typeof raw.reasoningEffort === 'string' && (raw.reasoningEffort || provider === 'acp')
      ? { reasoningEffort: raw.reasoningEffort } : {}),
    ...(Array.isArray(raw.receiverThreadIds)
      ? { receiverThreadIds: raw.receiverThreadIds.filter((id): id is string => typeof id === 'string') }
      : {}),
    ...(workflowProgress ? { workflowProgress } : {}),
    ...(typeof raw.createdAt === 'string' && raw.createdAt ? { createdAt: raw.createdAt } : {}),
    ...(typeof raw.updatedAt === 'string' && raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
  };
}

export function mergeAgentTaskUpdate(prev: AgentTaskUpdate | undefined, next: AgentTaskUpdate): AgentTaskUpdate {
  if (!prev) return next;
  const resumed = next.provider === 'acp' && next.status === 'running' && prev.status !== 'running';
  const hasNewToolActivity = next.lastToolName !== undefined || next.recentActivities !== undefined;
  const lastToolSummary = next.lastToolSummary !== undefined
    ? next.lastToolSummary
    : hasNewToolActivity
      ? undefined
      : prev.lastToolSummary;
  return {
    ...prev,
    ...next,
    usage: next.usage ?? prev.usage,
    title: next.title ?? prev.title,
    description: next.description ?? prev.description,
    summary: resumed ? next.summary : next.summary ?? prev.summary,
    outputFile: next.outputFile ?? prev.outputFile,
    lastToolName: next.lastToolName ?? prev.lastToolName,
    lastToolSummary,
    recentActivities: next.recentActivities ?? prev.recentActivities,
    workflowProgress: next.workflowProgress ?? prev.workflowProgress,
    createdAt: prev.createdAt ?? next.createdAt,
    model: next.model === null ? null : next.model ?? prev.model,
    updatedAt: next.updatedAt ?? prev.updatedAt,
  };
}

export function isSameAgentTaskAlias(left: AgentTaskUpdate, right: AgentTaskUpdate): boolean {
  if (left.taskId === right.taskId) return true;
  if (left.parentToolUseId && left.parentToolUseId === right.taskId) return true;
  if (right.parentToolUseId && right.parentToolUseId === left.taskId) return true;
  return Boolean(left.parentToolUseId && right.parentToolUseId && left.parentToolUseId === right.parentToolUseId);
}

export function applyAgentTaskUpdateEvent(
  prevMap: ReadonlyMap<string, AgentTaskUpdate> | undefined,
  data: unknown,
  source: 'claude-code' | 'codex' | 'pi' | 'acp' | undefined,
  nowIso: string,
): Map<string, AgentTaskUpdate> | null {
  const update = normalizeAgentTaskUpdate(data, source);
  if (!update) return null;
  const nextMap = new Map(prevMap ?? []);
  const keys = new Set<string>([update.taskId]);
  if (update.parentToolUseId) keys.add(update.parentToolUseId);
  for (const [key, value] of nextMap) {
    if (!isSameAgentTaskAlias(value, update)) continue;
    keys.add(key);
    keys.add(value.taskId);
    if (value.parentToolUseId) keys.add(value.parentToolUseId);
  }
  const existing = [...keys].map((key) => nextMap.get(key)).find((value): value is AgentTaskUpdate => Boolean(value));
  const timedUpdate: AgentTaskUpdate = {
    ...update,
    createdAt: update.createdAt ?? existing?.createdAt ?? nowIso,
    updatedAt: update.updatedAt ?? nowIso,
  };
  let merged: AgentTaskUpdate | undefined;
  for (const key of keys) {
    merged = mergeAgentTaskUpdate(nextMap.get(key), merged ?? timedUpdate);
  }
  if (!merged) merged = timedUpdate;
  for (const key of keys) nextMap.set(key, merged);
  return nextMap;
}

export function findAgentTaskUpdate(
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined,
  toolUseId: string | null | undefined,
  clientId: string | null | undefined,
): AgentTaskUpdate | undefined {
  if (!taskUpdates) return undefined;
  if (toolUseId) {
    const byToolUseId = taskUpdates.get(toolUseId);
    if (byToolUseId) return byToolUseId;
  }
  if (clientId) return taskUpdates.get(clientId);
  return undefined;
}

export interface AgentTaskCardModel {
  reportedActivity?: ReportedSubagentActivity;
  status: AgentTaskStatus;
  provider: 'claude-code' | 'codex' | 'pi' | 'acp';
  title: string | null;
  description?: string;
  summary?: string;
  spawnedAgentName?: string;
  lastToolName?: string;
  lastToolSummary?: string;
  recentActivities?: SubagentRecentActivity[];
  outputFile?: string;
  totalTokens?: number;
  toolUses?: number;
  durationMs?: number;
}

export function subagentSpawnReceiptName(
  toolName: string | undefined,
  toolInput: unknown,
  result: string | undefined,
): string | undefined {
  if (toolName !== 'collab:spawn') return undefined;
  const name = readInputString(toolInput, ['name']);
  const trimmed = result?.trim();
  return name && trimmed && trimmed === name ? name : undefined;
}

export function subagentSpawnResultIndicatesRunning(
  toolName: string | undefined,
  result: string | null | undefined,
  provider?: AgentTaskUpdate['provider'],
): boolean {
  const trimmed = typeof result === 'string'
    ? result.trim().replace(/\r\n/g, '\n')
    : '';
  if (toolName === PI_SUBAGENT_TOOL_NAME
    && trimmed === 'Cindy subagent launched. The agent is working in the background.') {
    return true;
  }
  if (toolName !== undefined && isClaudeSubagentResult(toolName, provider)
    && (
      trimmed === 'Async agent launched successfully.'
      || (
        trimmed.startsWith('Async agent launched successfully.')
        && /\nagentId: \S/.test(trimmed)
        && trimmed.includes('\nThe agent is working in the background.')
      )
    )) {
    return true;
  }
  if (toolName !== 'collab:spawnAgent') return false;
  return (result ?? '').split(/\r?\n/).some((line) =>
    /^[^:\n]+:\s*(?:running|in[_-]?progress|started|active)\s*$/i.test(line.trim()),
  );
}

export function backgroundBashResultIndicatesRunning(
  toolName: string | undefined,
  toolInput: unknown,
  result: string | null | undefined,
): boolean {
  if (toolName !== 'Bash' || !toolInput || typeof toolInput !== 'object') return false;
  if ((toolInput as Record<string, unknown>).run_in_background !== true) return false;
  const trimmed = typeof result === 'string' ? result.trim() : '';
  return /^Command running in background with ID:\s+\S+/i.test(trimmed);
}

export const BACKGROUND_COMMAND_STALL_MS = 5 * 60_000;

export function isBackgroundCommandStalled(input: {
  running: boolean;
  service: boolean;
  ageMs: number | undefined;
}): boolean {
  return (
    input.running &&
    !input.service &&
    typeof input.ageMs === 'number' &&
    input.ageMs >= BACKGROUND_COMMAND_STALL_MS
  );
}

export function formatAgentTaskTitle(
  provider: AgentTaskUpdate['provider'],
  title: string | undefined,
): string | undefined {
  const text = title?.trim();
  if (provider === 'codex' && text && /^\/root(?:\/[^/\s]+)+\/?$/.test(text)) {
    return text.split('/').filter(Boolean).at(-1);
  }
  return title;
}

export function buildAgentTaskCardModel(input: {
  toolName?: string;
  toolInput?: unknown;
  update?: AgentTaskUpdate;
  result?: string;
  persistedStatus?: AgentTaskTerminalStatus;
  durableStatus?: AgentTaskStatus;
}): AgentTaskCardModel {
  const { toolName, toolInput, update, result, persistedStatus, durableStatus } = input;
  const providerFallback: 'claude-code' | 'codex' | 'pi' | 'acp' =
    update?.provider
    ?? (toolName?.startsWith('collab:')
      ? 'codex'
      : toolName === 'acp:subagent' ? 'acp' : toolName === PI_SUBAGENT_TOOL_NAME
        ? 'pi'
        : 'claude-code');
  const claudeProtocolResult = isClaudeSubagentResult(toolName, providerFallback);
  const launchReceipt = subagentSpawnResultIndicatesRunning(toolName, result, providerFallback);
  const status = deriveAgentTaskStatus(update?.status, result, {
    persistedStatus,
    durableStatus,
    resultIsLaunchReceipt:
      subagentSpawnReceiptName(toolName, toolInput, result) !== undefined
      || launchReceipt,
    resultIsError: claudeProtocolResult && isSubagentResultError(result),
  });
  const provider = providerFallback;
  const title = compactText(
    formatAgentTaskTitle(provider, update?.title
      ?? readInputString(
        toolInput,
        provider === 'acp' ? ['name', 'description', 'task'] : ['description', 'task', 'name'],
      )
      ?? readInputString(toolInput, ['prompt'])),
    96,
  );
  const description = compactText(
    update?.description ?? readInputString(toolInput, ['prompt', 'description', 'task']),
  );
  const spawnReceiptName = subagentSpawnReceiptName(toolName, toolInput, result);
  const spawnedAgentName = update ? undefined : formatAgentTaskTitle(provider, spawnReceiptName);
  const claudeLaunchReceipt = claudeProtocolResult && launchReceipt;
  const summary = spawnReceiptName || claudeLaunchReceipt
    ? detailText(update?.summary)
    : detailText(result, update?.summary);
  return {
    status,
    provider,
    ...(update?.reportedActivity ? { reportedActivity: update.reportedActivity } : {}),
    title: title ?? null,
    ...(description ? { description } : {}),
    ...(summary ? { summary } : {}),
    ...(spawnedAgentName ? { spawnedAgentName } : {}),
    ...(update?.lastToolName ? { lastToolName: update.lastToolName } : {}),
    ...(update?.lastToolSummary ? { lastToolSummary: update.lastToolSummary } : {}),
    ...(update?.recentActivities ? { recentActivities: update.recentActivities } : {}),
    ...(update?.outputFile ? { outputFile: update.outputFile } : {}),
    ...(typeof update?.usage?.totalTokens === 'number' ? { totalTokens: update.usage.totalTokens } : {}),
    ...(typeof update?.usage?.toolUses === 'number' ? { toolUses: update.usage.toolUses } : {}),
    ...(typeof update?.usage?.durationMs === 'number' ? { durationMs: update.usage.durationMs } : {}),
  };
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
