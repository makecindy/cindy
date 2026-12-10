import {
  formatAgentTaskTitle,
  type SubagentRecentActivity,
  type SubagentToolActivityStatus,
} from '@cindy/maker-shared/agent-task';
import { codexSubagentItem } from '@cindy/maker-shared/codex-subagent-item';
import type { SubagentTranscriptEntry } from '@cindy/maker-shared/subagent-workspace';
import { normalizeDisplayCommand } from '@cindy/maker-shared/command-display';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { basenameRemotePath } from '@cindy/maker-shared/file-preview';
import { formatWaitDuration, isLikelyInternalThreadId } from '@cindy/maker-shared/tool-use-descriptor';

import { stripTerminalControlSequences } from '../shared/terminal-output.js';
import { displayCommandForCommandExecution } from './command-display.js';
import {
  readCodexSubagentFollowupTargets,
  readCodexSubagentSpawnRegistration,
} from './translator.js';

export type SubagentLiveCardStatus = 'running' | 'completed' | 'failed' | 'stopped';
export type SubagentSpawnItemPhase = 'started' | 'updated' | 'completed';

export interface ResolvedCollabTargets {
  targets: string[];
  targetCount: number;
  namesByThreadId: ReadonlyMap<string, string>;
}

export interface SubagentLiveCardUpdate {
  subagentTranscript?: Omit<SubagentTranscriptEntry, 'sequence'>[];
  taskId: string;
  status: SubagentLiveCardStatus;
  agentPath?: string;
  model?: string | null;
  totalTokens: number;
  toolUses: number;
  durationMs: number;
  usageDelta?: {
    totalTokens: number;
    toolUses: number;
    durationMs: number;
  };
  lastToolName?: string;
  lastToolSummary?: string;
  recentActivities?: SubagentRecentActivity[];
}

export interface SubagentLiveCardTracker {
  noteSpawnItem(
    item: unknown,
    inheritedModel?: string,
    phase?: SubagentSpawnItemPhase,
  ): SubagentLiveCardUpdate | null;
  noteFollowupItem(
    item: unknown,
    phase?: SubagentSpawnItemPhase,
  ): SubagentLiveCardUpdate[];
  noteNestedFollowupItem(
    item: unknown,
    parentThreadId: string,
    phase?: SubagentSpawnItemPhase,
  ): SubagentLiveCardUpdate[];
  noteDescendantThread(
    childThreadId: string,
    parentThreadId: string,
    model?: string,
    spawnFailed?: boolean,
    inheritParentModel?: boolean,
  ): SubagentLiveCardUpdate | null;
  handleDescendantNotification(
    childThreadId: string,
    method: string,
    params: unknown,
  ): SubagentLiveCardUpdate | null;
  drainRunningForShutdown(): SubagentLiveCardUpdate[];
  resolveCollabTargets(receiverThreadIds?: readonly string[]): ResolvedCollabTargets;
  getThreadModel(threadId: string): { model: string; confirmed: boolean } | undefined;
  getThreadStatus(threadId: string): SubagentLiveCardStatus | undefined;
  getRunningChildThreadIds(): string[];
  getCardThreadIds(taskId: string): string[];
  isRecoveredFollowupCard(taskId: string): boolean;
  clear(): void;
  readonly size: number;
  readonly hasRunning: boolean;
}

const TOOL_ITEM_TYPES = new Set([
  'commandExecution',
  'mcpToolCall',
  'dynamicToolCall',
  'webSearch',
  'fileChange',
  'imageView',
  'imageGeneration',
  'collabAgentToolCall',
  'sleep',
]);

const CONSUMED_METHODS = new Set([
  'item/started',
  'item/agentMessage/delta',
  'item/updated',
  'item/completed',
  'thread/tokenUsage/updated',
  'turn/started',
  'turn/completed',
]);

const DEFAULT_MAX_TRACKED_CARDS = 64;
const MAX_PENDING_THREADS = 32;
const MAX_PENDING_PER_THREAD = 64;
const MAX_PENDING_LINEAGE_PARENTS = 32;
const MAX_PENDING_LINEAGE_CHILDREN = 32;
const MAX_PENDING_THREAD_MODELS = MAX_PENDING_LINEAGE_PARENTS * MAX_PENDING_LINEAGE_CHILDREN;
const MAX_COUNTED_ITEM_IDS = 4096;
const MAX_OBSERVED_LIVE_TURN_IDS = 64;
const MAX_RECENT_ACTIVITIES = 6;
const MAX_ACTIVITY_DETAIL_CHARS = 100;
const MAX_ACTIVITY_ERROR_CHARS = 120;
const MAX_RESOLVED_COLLAB_TARGETS = 8;

const SAFE_TOOL_ARG_DETAIL_KEYS = [
  'description',
  'title',
  'name',
  'path',
  'file_path',
  'query',
  'url',
  'command',
] as const;

interface TrackedRecentActivity extends SubagentRecentActivity {
  threadId: string;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function formatSubagentDisplayName(agentPath: string | undefined): string | undefined {
  const formatted = formatAgentTaskTitle('codex', agentPath)?.trim();
  if (!formatted || isLikelyInternalThreadId(formatted)) return undefined;
  return formatted;
}

function sanitizeActivityText(raw: string, maxChars: number): string | undefined {
  const stripped = stripTerminalControlSequences(raw).replace(/\s+/g, ' ').trim();
  if (!stripped) return undefined;
  let safe = redactSensitiveText(stripped);
  safe = safe.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]@');
  safe = safe.replace(
    /((?:^|\s)--?(?:token|api[-_]?key|access[-_]?token|refresh[-_]?token|password|passwd|secret|client[-_]?secret|auth|proxy[-_]?user|user)(?:\s+|=))(?:"[^"]*"|'[^']*'|[^\s;|&]+)/gi,
    '$1[REDACTED]',
  );
  safe = safe.replace(
    /((?:^|\s)(?:-H|--header)(?:\s+|=|))(?:"[^"]*(?:authorization|proxy-authorization|x-api-key|api-key|cookie|token)[^"]*"|'[^']*(?:authorization|proxy-authorization|x-api-key|api-key|cookie|token)[^']*'|(?:authorization|proxy-authorization|x-api-key|api-key|cookie|token):[^\s;|&]+)/gi,
    '$1[REDACTED]',
  );
  safe = safe.replace(
    /((?:^|\s)-[uU](?:\s+|=))(?:"[^"]*"|'[^']*'|[^\s;|&]+)/g,
    '$1[REDACTED]',
  );
  safe = safe.replace(
    /((?:^|\s)-[uU])(?:"[^"]*"|'[^']*'|[^\s;|&]*:[^\s;|&]*)/g,
    '$1[REDACTED]',
  );
  safe = safe.replace(
    /((?:^|[;|&]\s*)(?:curl|wget|http|xh)\b[^;|&]*?\s-[uU])(?:"[^"]*"|'[^']*'|[^\s;|&]+)/gi,
    '$1[REDACTED]',
  );
  safe = safe.replace(
    /((?:^|[;|&]\s*)(?:mysql|mariadb|redis-cli)\b[^;|&]*?\s-p)(?:"[^"]*"|'[^']*'|[^\s;|&]+)/gi,
    '$1[REDACTED]',
  );
  if (safe.length <= maxChars) return safe;
  return `${safe.slice(0, maxChars - 1)}…`;
}

function extractFirstErrorLine(output: unknown): string | undefined {
  if (typeof output !== 'string' || !output.trim()) return undefined;
  const lines = stripTerminalControlSequences(output).split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    return sanitizeActivityText(trimmed, MAX_ACTIVITY_ERROR_CHARS);
  }
  return undefined;
}

function extractSafeToolArgDetail(
  argsValue: unknown,
  toolName?: string,
): string | undefined {
  const args = readRecord(argsValue);
  if (!args) return undefined;
  if (toolName === 'ghost_call') {
    const ghostId = readNonEmptyString(args.ghost_id);
    if (ghostId) {
      const ghostTool = readNonEmptyString(args.tool);
      return sanitizeActivityText(
        ghostTool ? `${ghostId} · ${ghostTool}` : ghostId,
        MAX_ACTIVITY_DETAIL_CHARS,
      );
    }
  }
  for (const key of SAFE_TOOL_ARG_DETAIL_KEYS) {
    const raw = readNonEmptyString(args[key]);
    if (!raw) continue;
    const candidate = key === 'path' || key === 'file_path'
      ? (basenameRemotePath(raw) || raw)
      : raw;
    return sanitizeActivityText(candidate, MAX_ACTIVITY_DETAIL_CHARS);
  }
  return undefined;
}

function extractFileChangeSummary(changesValue: unknown): string | undefined {
  if (!Array.isArray(changesValue) || changesValue.length === 0) return undefined;
  const names: string[] = [];
  const seen = new Set<string>();
  for (const rawChange of changesValue) {
    const change = readRecord(rawChange);
    const path = readNonEmptyString(change?.path);
    if (!path) continue;
    const base = basenameRemotePath(path) || path;
    if (seen.has(base)) continue;
    seen.add(base);
    names.push(base);
  }
  if (names.length === 0) return undefined;
  const visible = names.slice(0, 2);
  const extra = names.length - visible.length;
  const text = extra > 0 ? `${visible.join(', ')} (+${extra})` : visible.join(', ');
  return sanitizeActivityText(text, MAX_ACTIVITY_DETAIL_CHARS);
}

function extractWebSearchSummary(item: Record<string, unknown>): string | undefined {
  const action = readRecord(item.action);
  if (action) {
    const direct = readNonEmptyString(action.query)
      ?? readNonEmptyString(action.url)
      ?? readNonEmptyString(action.pattern);
    if (direct) return sanitizeActivityText(direct, MAX_ACTIVITY_DETAIL_CHARS);
    if (Array.isArray(action.queries)) {
      const first = action.queries.map(readNonEmptyString).find(Boolean);
      if (first) return sanitizeActivityText(first, MAX_ACTIVITY_DETAIL_CHARS);
    }
  }
  const query = readNonEmptyString(item.query);
  return query ? sanitizeActivityText(query, MAX_ACTIVITY_DETAIL_CHARS) : undefined;
}

function extractDynamicContentError(itemsValue: unknown): string | undefined {
  if (!Array.isArray(itemsValue)) return undefined;
  for (const raw of itemsValue) {
    const entry = readRecord(raw);
    if (entry?.type === 'inputText') {
      const line = extractFirstErrorLine(entry.text);
      if (line) return line;
    }
  }
  return undefined;
}

function extractSubagentToolActivity(
  method: string,
  itemType: string,
  item: Record<string, unknown>,
): Omit<SubagentRecentActivity, 'id'> {
  const rawStatus = readNonEmptyString(item.status)?.toLowerCase();
  const isCompletedPhase = method === 'item/completed';

  switch (itemType) {
    case 'commandExecution': {
      const rawCommand = readNonEmptyString(item.command);
      const unwrapped = rawCommand
        ? (normalizeDisplayCommand(displayCommandForCommandExecution(rawCommand))
          ?? displayCommandForCommandExecution(rawCommand))
        : undefined;
      const detail = unwrapped
        ? sanitizeActivityText(unwrapped, MAX_ACTIVITY_DETAIL_CHARS)
        : undefined;
      const exitCode = typeof item.exitCode === 'number' && Number.isFinite(item.exitCode)
        ? item.exitCode
        : undefined;
      const failed = rawStatus === 'failed'
        || rawStatus === 'declined'
        || (exitCode !== undefined && exitCode !== 0);
      const status: SubagentToolActivityStatus = failed
        ? 'failed'
        : isCompletedPhase || rawStatus === 'completed'
          ? 'completed'
          : 'running';
      const error = failed
        ? (rawStatus === 'declined'
          ? 'declined'
          : extractFirstErrorLine(item.aggregatedOutput)
            ?? (exitCode !== undefined && exitCode !== 0 ? `exit ${exitCode}` : 'failed'))
        : undefined;
      return {
        toolName: 'exec',
        ...(detail ? { detail } : {}),
        status,
        ...(error ? { error } : {}),
      };
    }
    case 'mcpToolCall': {
      const server = readNonEmptyString(item.server);
      const tool = readNonEmptyString(item.tool);
      const toolName = server && tool ? `mcp:${server}:${tool}` : tool ? `mcp:${tool}` : 'mcp';
      const detail = extractSafeToolArgDetail(item.arguments, tool);
      const errorObj = readRecord(item.error);
      const errorMessage = readNonEmptyString(errorObj?.message) ?? readNonEmptyString(item.error);
      const failed = rawStatus === 'failed' || Boolean(item.error);
      const status: SubagentToolActivityStatus = failed
        ? 'failed'
        : isCompletedPhase || rawStatus === 'completed'
          ? 'completed'
          : 'running';
      const error = failed
        ? (errorMessage ? sanitizeActivityText(errorMessage, MAX_ACTIVITY_ERROR_CHARS) : 'failed')
        : undefined;
      return {
        toolName,
        ...(detail ? { detail } : {}),
        status,
        ...(error ? { error } : {}),
      };
    }
    case 'dynamicToolCall': {
      const namespace = readNonEmptyString(item.namespace);
      const tool = readNonEmptyString(item.tool);
      const toolName = namespace && tool
        ? `dynamic:${namespace}:${tool}`
        : tool
          ? `dynamic:${tool}`
          : 'dynamic';
      const detail = extractSafeToolArgDetail(item.arguments, tool);
      const failed = rawStatus === 'failed' || item.success === false;
      const status: SubagentToolActivityStatus = failed
        ? 'failed'
        : isCompletedPhase || rawStatus === 'completed'
          ? 'completed'
          : 'running';
      const error = failed ? (extractDynamicContentError(item.contentItems) ?? 'failed') : undefined;
      return {
        toolName,
        ...(detail ? { detail } : {}),
        status,
        ...(error ? { error } : {}),
      };
    }
    case 'fileChange': {
      const detail = extractFileChangeSummary(item.changes);
      const failed = rawStatus === 'failed' || rawStatus === 'declined';
      const status: SubagentToolActivityStatus = failed
        ? 'failed'
        : isCompletedPhase || rawStatus === 'completed'
          ? 'completed'
          : 'running';
      return {
        toolName: 'file_change',
        ...(detail ? { detail } : {}),
        status,
        ...(failed ? { error: rawStatus } : {}),
      };
    }
    case 'webSearch': {
      const detail = extractWebSearchSummary(item);
      const status: SubagentToolActivityStatus = isCompletedPhase || rawStatus === 'completed'
        ? 'completed'
        : 'running';
      return {
        toolName: 'web_search',
        ...(detail ? { detail } : {}),
        status,
      };
    }
    case 'imageView': {
      const path = readNonEmptyString(item.path);
      const detail = path
        ? sanitizeActivityText(basenameRemotePath(path) || path, MAX_ACTIVITY_DETAIL_CHARS)
        : undefined;
      const status: SubagentToolActivityStatus = isCompletedPhase || rawStatus === 'completed'
        ? 'completed'
        : 'running';
      return {
        toolName: 'view_image',
        ...(detail ? { detail } : {}),
        status,
      };
    }
    case 'imageGeneration': {
      const prompt = readNonEmptyString(item.revisedPrompt);
      const detail = prompt ? sanitizeActivityText(prompt, MAX_ACTIVITY_DETAIL_CHARS) : undefined;
      const failed = rawStatus === 'failed';
      const status: SubagentToolActivityStatus = failed
        ? 'failed'
        : isCompletedPhase || rawStatus === 'completed'
          ? 'completed'
          : 'running';
      return {
        toolName: 'image_generation',
        ...(detail ? { detail } : {}),
        status,
        ...(failed ? { error: 'failed' } : {}),
      };
    }
    case 'collabAgentToolCall': {
      const tool = readNonEmptyString(item.tool);
      const toolName = tool ? `collab:${tool}` : 'collab';
      const prompt = readNonEmptyString(item.prompt);
      const detail = prompt ? sanitizeActivityText(prompt, MAX_ACTIVITY_DETAIL_CHARS) : undefined;
      const failed = rawStatus === 'failed';
      const status: SubagentToolActivityStatus = failed
        ? 'failed'
        : isCompletedPhase || rawStatus === 'completed'
          ? 'completed'
          : 'running';
      return {
        toolName,
        ...(detail ? { detail } : {}),
        status,
        ...(failed ? { error: 'failed' } : {}),
      };
    }
    case 'sleep': {
      const rawDuration = item.durationMs ?? item.duration_ms;
      const detail = typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration >= 0
        ? formatWaitDuration(rawDuration)
        : undefined;
      const status: SubagentToolActivityStatus = isCompletedPhase || rawStatus === 'completed'
        ? 'completed'
        : 'running';
      return {
        toolName: 'sleep',
        ...(detail ? { detail } : {}),
        status,
      };
    }
    default: {
      const status: SubagentToolActivityStatus = isCompletedPhase || rawStatus === 'completed'
        ? 'completed'
        : 'running';
      return {
        toolName: itemType,
        status,
      };
    }
  }
}

interface ThreadState {
  message?: { id: string; text: string; lastPublished: number };
  status: SubagentLiveCardStatus;
  lastTerminalSeq?: number;
  totalTokens: number;
  tokenUsageBaseline?: number;
  observedLiveTurnIds: Set<string>;
  model?: string;
  modelSource?: ThreadModelSource;
  spawnFailed: boolean;
}

type ThreadModelSource = 'inherited' | 'configured' | 'explicit' | 'runtime';

const MODEL_SOURCE_PRIORITY: Record<ThreadModelSource, number> = {
  inherited: 0,
  configured: 1,
  explicit: 2,
  runtime: 3,
};

interface ThreadModelObservation {
  model: string;
  source: ThreadModelSource;
}

function spawnItemHasRunningAgentState(item: unknown): boolean {
  if (!item || typeof item !== 'object') return false;
  const record = item as { type?: unknown; agentsStates?: unknown };
  if (
    record.type !== 'collabAgentToolCall'
    || !record.agentsStates
    || typeof record.agentsStates !== 'object'
  ) return false;
  return Object.values(record.agentsStates as Record<string, unknown>).some((state) => {
    let label: unknown = typeof state === 'string' ? state : undefined;
    if (!label && state && typeof state === 'object') {
      const stateRecord = state as Record<string, unknown>;
      for (const key of ['status', 'state', 'phase']) {
        if (typeof stateRecord[key] === 'string') {
          label = stateRecord[key];
          break;
        }
      }
    }
    return typeof label === 'string'
      && /^(running|in[_-]?progress|started|active)$/i.test(label.trim());
  });
}

function agentStateTerminalStatus(state: unknown): SubagentLiveCardStatus | undefined {
  let label: unknown = typeof state === 'string' ? state : undefined;
  if (!label && state && typeof state === 'object') {
    const stateRecord = state as Record<string, unknown>;
    for (const key of ['status', 'state', 'phase']) {
      if (typeof stateRecord[key] === 'string') {
        label = stateRecord[key];
        break;
      }
    }
  }
  if (typeof label !== 'string') return undefined;
  const trimmed = label.trim().toLowerCase();
  if (trimmed === 'completed' || trimmed === 'complete' || trimmed === 'succeeded' || trimmed === 'done') return 'completed';
  if (trimmed === 'failed' || trimmed === 'error') return 'failed';
  if (trimmed === 'stopped' || trimmed === 'interrupted' || trimmed === 'cancelled') return 'stopped';
  return undefined;
}

interface TrackedCard {
  pendingTranscript: Omit<SubagentTranscriptEntry, 'sequence'>[];
  taskId: string;
  agentPath?: string;
  startedAt: number;
  toolUses: number;
  countedItemIds: Set<string>;
  recentActivities: TrackedRecentActivity[];
  threads: Map<string, ThreadState>;
  spawnFailed: boolean;
  recoveredFollowup?: boolean;
  reportedTotalTokens?: number;
  reportedToolUses?: number;
  reportedDurationMs?: number;
}

interface PendingNotification {
  method: string;
  params: unknown;
}

export function createSubagentLiveCardTracker(opts: {
  now?: () => number;
  maxTrackedCards?: number;
  subagentModelFallback?: string;
  lockSubagentModel?: boolean;
} = {}): SubagentLiveCardTracker {
  const now = opts.now ?? (() => Date.now());
  const maxTrackedCards = opts.maxTrackedCards ?? DEFAULT_MAX_TRACKED_CARDS;
  const subagentModelFallback = typeof opts.subagentModelFallback === 'string' && opts.subagentModelFallback.trim()
    ? opts.subagentModelFallback.trim()
    : undefined;
  const lockSubagentModel = opts.lockSubagentModel === true && Boolean(subagentModelFallback);
  const cards = new Map<string, TrackedCard>();
  const taskIdByThread = new Map<string, string>();
  const pending = new Map<string, PendingNotification[]>();
  const pendingLineage = new Map<string, Set<string>>();
  const pendingThreadModels = new Map<string, ThreadModelObservation>();
  const pendingFailedThreads = new Set<string>();
  const pendingFollowupStartSeq = new Map<string, number>();
  const firstSeenAt = new Map<string, number>();
  let eventSeq = 0;

  const noteFirstSeen = (threadId: string): void => {
    if (!firstSeenAt.has(threadId)) firstSeenAt.set(threadId, now());
  };

  const earliestSeen = (threadIds: readonly string[]): number => {
    let earliest = now();
    for (const id of threadIds) {
      const seen = firstSeenAt.get(id);
      if (seen !== undefined && seen < earliest) earliest = seen;
    }
    return earliest;
  };

  const isTerminal = (status: SubagentLiveCardStatus): boolean => status !== 'running';

  const aggregateStatus = (card: TrackedCard): SubagentLiveCardStatus => {
    if (card.spawnFailed) return 'failed';
    let sawFailed = false;
    let sawStopped = false;
    for (const thread of card.threads.values()) {
      if (thread.status === 'running') return 'running';
      if (thread.status === 'failed') sawFailed = true;
      else if (thread.status === 'stopped') sawStopped = true;
    }
    if (card.threads.size === 0) return 'running';
    if (sawFailed) return 'failed';
    if (sawStopped) return 'stopped';
    return 'completed';
  };

  const aggregateModel = (card: TrackedCard): string | null | undefined => {
    const observedModels = new Set<string>();
    let threadsWithModel = 0;
    for (const thread of card.threads.values()) {
      if (thread.model) {
        threadsWithModel += 1;
        observedModels.add(thread.model);
      }
    }
    return threadsWithModel === 0
      ? subagentModelFallback
      : threadsWithModel === card.threads.size && observedModels.size === 1
        ? observedModels.values().next().value
        : null;
  };

  const snapshot = (card: TrackedCard): SubagentLiveCardUpdate => {
    let totalTokens = 0;
    for (const thread of card.threads.values()) totalTokens += thread.totalTokens;
    const status = aggregateStatus(card);
    const model = aggregateModel(card);
    const recentActivities: SubagentRecentActivity[] = card.recentActivities.map(
      ({ threadId: _threadId, ...activity }) => activity,
    );
    let latestActivity: SubagentRecentActivity | undefined;
    for (let i = recentActivities.length - 1; i >= 0; i -= 1) {
      if (recentActivities[i].status === 'running') {
        latestActivity = recentActivities[i];
        break;
      }
    }
    latestActivity ??= recentActivities.at(-1);
    const lastToolName = latestActivity?.toolName;
    const lastToolSummary = latestActivity?.detail ?? latestActivity?.error;
    const durationMs = Math.max(0, now() - card.startedAt);
    let usageDelta: SubagentLiveCardUpdate['usageDelta'];
    if (card.recoveredFollowup) {
      const prevTokens = card.reportedTotalTokens ?? 0;
      const prevToolUses = card.reportedToolUses ?? 0;
      const prevDurationMs = card.reportedDurationMs ?? 0;
      const deltaTokens = Math.max(0, totalTokens - prevTokens);
      const deltaToolUses = Math.max(0, card.toolUses - prevToolUses);
      const deltaDurationMs = Math.max(0, durationMs - prevDurationMs);
      card.reportedTotalTokens = prevTokens + deltaTokens;
      card.reportedToolUses = prevToolUses + deltaToolUses;
      card.reportedDurationMs = prevDurationMs + deltaDurationMs;
      usageDelta = {
        totalTokens: deltaTokens,
        toolUses: deltaToolUses,
        durationMs: deltaDurationMs,
      };
    }
    return {
      taskId: card.taskId,
      ...(card.pendingTranscript.length ? { subagentTranscript: card.pendingTranscript.splice(0) } : {}),
      status,
      ...(card.agentPath ? { agentPath: card.agentPath } : {}),
      ...(model !== undefined ? { model } : {}),
      totalTokens,
      toolUses: card.toolUses,
      durationMs,
      ...(usageDelta ? { usageDelta } : {}),
      ...(lastToolName ? { lastToolName } : {}),
      ...(lastToolSummary ? { lastToolSummary } : {}),
      ...(recentActivities.length > 0 ? { recentActivities } : {}),
    };
  };

  const pruneCards = (): void => {
    if (cards.size < maxTrackedCards) return;
    for (const [taskId, card] of cards) {
      if (isTerminal(aggregateStatus(card))) {
        dropCard(taskId);
        return;
      }
    }
    const oldest = cards.keys().next();
    if (!oldest.done) dropCard(oldest.value);
  };

  const dropCard = (taskId: string): void => {
    const card = cards.get(taskId);
    if (card) {
      for (const childThreadId of card.threads.keys()) {
        if (taskIdByThread.get(childThreadId) === taskId) taskIdByThread.delete(childThreadId);
      }
    }
    cards.delete(taskId);
  };

  const unbindThread = (childThreadId: string): void => {
    const previousTaskId = taskIdByThread.get(childThreadId);
    if (previousTaskId === undefined) return;
    taskIdByThread.delete(childThreadId);
    const previousCard = cards.get(previousTaskId);
    if (!previousCard) return;
    previousCard.threads.delete(childThreadId);
    if (previousCard.threads.size === 0) cards.delete(previousTaskId);
  };

  const bufferPending = (childThreadId: string, method: string, params: unknown): void => {
    if (!CONSUMED_METHODS.has(method)) return;
    noteFirstSeen(childThreadId);
    let queue = pending.get(childThreadId);
    if (!queue) {
      if (pending.size >= MAX_PENDING_THREADS) {
        const oldest = pending.keys().next();
        if (!oldest.done) pending.delete(oldest.value);
      }
      queue = [];
      pending.set(childThreadId, queue);
    }
    if (queue.length >= MAX_PENDING_PER_THREAD) queue.shift();
    queue.push({ method, params });
  };

  const bufferLineage = (childThreadId: string, parentThreadId: string): void => {
    noteFirstSeen(childThreadId);
    let children = pendingLineage.get(parentThreadId);
    if (!children) {
      if (pendingLineage.size >= MAX_PENDING_LINEAGE_PARENTS) {
        const oldest = pendingLineage.keys().next();
        if (!oldest.done) pendingLineage.delete(oldest.value);
      }
      children = new Set<string>();
      pendingLineage.set(parentThreadId, children);
    }
    if (children.size >= MAX_PENDING_LINEAGE_CHILDREN && !children.has(childThreadId)) return;
    children.add(childThreadId);
  };

  const noteObservedLiveTurn = (thread: ThreadState, turnId: string | undefined): void => {
    if (!turnId || thread.tokenUsageBaseline !== undefined || thread.observedLiveTurnIds.has(turnId)) return;
    if (thread.observedLiveTurnIds.size >= MAX_OBSERVED_LIVE_TURN_IDS) {
      const oldest = thread.observedLiveTurnIds.values().next();
      if (!oldest.done) thread.observedLiveTurnIds.delete(oldest.value);
    }
    thread.observedLiveTurnIds.add(turnId);
  };

  const updateThreadModel = (
    thread: ThreadState,
    observation: ThreadModelObservation | undefined,
  ): boolean => {
    if (!observation) return false;
    if (
      lockSubagentModel
      && thread.modelSource === 'configured'
      && observation.source === 'runtime'
    ) return false;
    const previousPriority = thread.modelSource === undefined
      ? -1
      : MODEL_SOURCE_PRIORITY[thread.modelSource];
    const nextPriority = MODEL_SOURCE_PRIORITY[observation.source];
    if (
      nextPriority < previousPriority
      || (nextPriority === previousPriority && observation.source !== 'runtime')
    ) return false;
    const changed = thread.model !== observation.model;
    thread.model = observation.model;
    thread.modelSource = observation.source;
    return changed;
  };

  const bufferThreadModel = (
    childThreadId: string,
    observation: ThreadModelObservation,
  ): void => {
    const previous = pendingThreadModels.get(childThreadId);
    if (
      previous
      && (
        MODEL_SOURCE_PRIORITY[previous.source] > MODEL_SOURCE_PRIORITY[observation.source]
        || (
          previous.source === observation.source
          && observation.source !== 'runtime'
        )
      )
    ) return;
    if (!previous && pendingThreadModels.size >= MAX_PENDING_THREAD_MODELS) {
      const oldest = pendingThreadModels.keys().next();
      if (!oldest.done) pendingThreadModels.delete(oldest.value);
    }
    pendingThreadModels.set(childThreadId, observation);
  };

  const applyNotification = (
    card: TrackedCard,
    childThreadId: string,
    thread: ThreadState,
    method: string,
    params: unknown,
  ): boolean => {
    switch (method) {
      case 'item/agentMessage/delta': {
        const delta = readRecord(params);
        if (typeof delta?.itemId !== 'string' || typeof delta.delta !== 'string' || !delta.delta) return false;
        const time = now();
        const message = thread.message?.id === delta.itemId ? thread.message
          : { id: delta.itemId, text: '', lastPublished: -Infinity };
        thread.message = message;
        message.text += delta.delta.slice(0, Math.max(0, 131072 - message.text.length));
        if (time - message.lastPublished < 1000) return false;
        message.lastPublished = time;
        card.pendingTranscript.push({ id: childThreadId + '/' + message.id + '/end', childId: childThreadId,
          role: 'subagent', content: message.text, occurredAt: time });
        return true;
      }
      case 'item/started':
      case 'item/updated':
      case 'item/completed': {
        const itemParams = params as {
          turnId?: unknown;
          item?: Record<string, unknown>;
        } | null;
        const itemTurnId = typeof itemParams?.turnId === 'string' ? itemParams.turnId : undefined;
        noteObservedLiveTurn(thread, itemTurnId);
        const item = readRecord(itemParams?.item);
        const itemType = typeof item?.type === 'string' ? item.type : '';
        const itemId = typeof item?.id === 'string' ? item.id : '';
        if (!item || !itemId) return false;
        const done = method === 'item/completed';
        if (done && thread.message?.id === itemId) thread.message = undefined;
        const entry = codexSubagentItem(item, childThreadId, done, now());
        if (entry) card.pendingTranscript.push(entry);
        if (!TOOL_ITEM_TYPES.has(itemType)) return Boolean(entry);

        let changed = Boolean(entry);
        const isNewCount = !card.countedItemIds.has(itemId);
        if (isNewCount) {
          if (card.countedItemIds.size >= MAX_COUNTED_ITEM_IDS) {
            const oldest = card.countedItemIds.values().next();
            if (!oldest.done) card.countedItemIds.delete(oldest.value);
          }
          card.countedItemIds.add(itemId);
          card.toolUses += 1;
          changed = true;
        }

        const extracted = extractSubagentToolActivity(method, itemType, item);
        const existingActivity = card.recentActivities.find((entry) => entry.id === itemId);
        if (existingActivity) {
          const nextDetail = extracted.detail ?? existingActivity.detail;
          const nextError = extracted.status === 'failed'
            ? (extracted.error ?? existingActivity.error)
            : undefined;
          if (
            existingActivity.toolName !== extracted.toolName
            || existingActivity.detail !== nextDetail
            || existingActivity.status !== extracted.status
            || existingActivity.error !== nextError
          ) {
            existingActivity.toolName = extracted.toolName;
            if (nextDetail !== undefined) existingActivity.detail = nextDetail;
            else delete existingActivity.detail;
            existingActivity.status = extracted.status;
            if (nextError !== undefined) existingActivity.error = nextError;
            else delete existingActivity.error;
            changed = true;
          }
        } else if (isNewCount) {
          card.recentActivities.push({
            id: itemId,
            threadId: childThreadId,
            ...extracted,
          });
          while (card.recentActivities.length > MAX_RECENT_ACTIVITIES) {
            card.recentActivities.shift();
          }
          changed = true;
        }

        return changed;
      }
      case 'thread/tokenUsage/updated': {
        const usageParams = params as {
          turnId?: unknown;
          tokenUsage?: {
            total?: { totalTokens?: unknown };
            last?: { totalTokens?: unknown };
          };
        } | null;
        const total = usageParams?.tokenUsage?.total?.totalTokens;
        if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) return false;
        const usageTurnId = typeof usageParams?.turnId === 'string' ? usageParams.turnId : undefined;
        const last = usageParams?.tokenUsage?.last?.totalTokens;

        if (thread.tokenUsageBaseline === undefined && last === undefined) {
          if (thread.totalTokens === total) return false;
          thread.totalTokens = total;
          return true;
        }

        if (
          usageTurnId
          && !thread.observedLiveTurnIds.has(usageTurnId)
          && thread.tokenUsageBaseline === undefined
        ) {
          thread.tokenUsageBaseline = total;
          thread.observedLiveTurnIds.clear();
          return false;
        }
        if (!usageTurnId && thread.observedLiveTurnIds.size === 0) {
          if (thread.totalTokens === total) return false;
          thread.totalTokens = total;
          return true;
        }

        if (thread.tokenUsageBaseline === undefined) {
          thread.tokenUsageBaseline = typeof last === 'number'
            && Number.isFinite(last)
            && last >= 0
            && last <= total
            ? total - last
            : total;
          thread.observedLiveTurnIds.clear();
        }
        const relativeTotal = Math.max(0, total - thread.tokenUsageBaseline);
        if (relativeTotal <= thread.totalTokens) return false;
        thread.totalTokens = relativeTotal;
        return true;
      }
      case 'turn/started': {
        const turnId = (params as { turn?: { id?: unknown } } | null)?.turn?.id;
        noteObservedLiveTurn(thread, typeof turnId === 'string' ? turnId : undefined);
        if (thread.spawnFailed) return false;
        thread.status = 'running';
        return true;
      }
      case 'turn/completed': {
        if (thread.spawnFailed) return false;
        const turnStatus = (params as { turn?: { status?: unknown } } | null)?.turn?.status;
        thread.status = turnStatus === 'failed'
          ? 'failed'
          : turnStatus === 'interrupted'
            ? 'stopped'
            : turnStatus === 'inProgress'
              ? 'running'
              : 'completed';
        if (thread.status !== 'running') {
          thread.lastTerminalSeq = ++eventSeq;
          const settledStatus: SubagentToolActivityStatus =
            thread.status === 'failed' ? 'failed' : 'completed';
          for (const entry of card.recentActivities) {
            if (entry.threadId === childThreadId && entry.status === 'running') {
              entry.status = settledStatus;
            }
          }
        }
        return true;
      }
      default:
        return false;
    }
  };

  const attachThread = (
    card: TrackedCard,
    childThreadId: string,
    visited: Set<string>,
    spawnModel?: string,
    spawnModelSource: ThreadModelSource = 'inherited',
    spawnFailed = false,
    inheritedModel?: string,
  ): boolean => {
    if (visited.has(childThreadId)) return false;
    visited.add(childThreadId);

    if (taskIdByThread.get(childThreadId) !== card.taskId) unbindThread(childThreadId);
    const failedBeforeAttachment = pendingFailedThreads.delete(childThreadId);
    const latchSpawnFailure = spawnFailed || failedBeforeAttachment;
    let changed = false;
    if (!card.threads.has(childThreadId)) {
      const observedModel = pendingThreadModels.get(childThreadId);
      pendingThreadModels.delete(childThreadId);
      const lockedSpawnModel = lockSubagentModel && spawnModelSource === 'configured'
        ? { model: spawnModel, source: spawnModelSource }
        : undefined;
      const initialObservation = lockedSpawnModel?.model
        ? lockedSpawnModel
        : observedModel
          ?? (spawnModel
            ? { model: spawnModel, source: spawnModelSource }
            : inheritedModel
              ? { model: inheritedModel, source: 'inherited' as const }
              : undefined);
      const initialModel = initialObservation?.model;
      const initialModelSource = initialObservation?.source;
      changed = Boolean(observedModel);
      card.threads.set(childThreadId, {
        status: card.spawnFailed || latchSpawnFailure ? 'failed' : 'running',
        totalTokens: 0,
        observedLiveTurnIds: new Set<string>(),
        ...(initialModel ? { model: initialModel } : {}),
        ...(initialModelSource ? { modelSource: initialModelSource } : {}),
        spawnFailed: latchSpawnFailure,
      });
    } else if (spawnModel) {
      changed = updateThreadModel(card.threads.get(childThreadId)!, {
        model: spawnModel,
        source: spawnModelSource,
      }) || changed;
    }
    taskIdByThread.set(childThreadId, card.taskId);
    const thread = card.threads.get(childThreadId)!;
    if (latchSpawnFailure) {
      thread.spawnFailed = true;
      thread.status = 'failed';
    }

    const queued = pending.get(childThreadId);
    if (queued) {
      pending.delete(childThreadId);
      for (const entry of queued) {
        if (applyNotification(card, childThreadId, thread, entry.method, entry.params)) changed = true;
      }
    }

    const descendants = pendingLineage.get(childThreadId);
    if (descendants) {
      pendingLineage.delete(childThreadId);
      for (const grandChildId of descendants) {
        if (attachThread(card, grandChildId, visited, undefined, 'inherited', false, thread.model)) changed = true;
      }
    }
    return changed;
  };

  return {
    noteSpawnItem(
      item: unknown,
      inheritedModel?: string,
      phase: SubagentSpawnItemPhase = 'started',
    ): SubagentLiveCardUpdate | null {
      const registration = readCodexSubagentSpawnRegistration(item);
      if (!registration) return null;
      const spawnModel = lockSubagentModel
        ? subagentModelFallback
        : registration.model ?? subagentModelFallback ?? inheritedModel;
      const spawnModelSource: ThreadModelSource | undefined = lockSubagentModel
        ? 'configured'
        : registration.model
          ? 'explicit'
          : subagentModelFallback
            ? 'configured'
            : inheritedModel
              ? 'inherited'
              : undefined;

      const existing = cards.get(registration.taskId);
      const card: TrackedCard = existing ?? {
        taskId: registration.taskId,
        ...(registration.agentPath ? { agentPath: registration.agentPath } : {}),
        startedAt: earliestSeen(registration.childThreadIds),
        toolUses: 0,
        pendingTranscript: [],
        countedItemIds: new Set<string>(),
        recentActivities: [],
        threads: new Map<string, ThreadState>(),
        spawnFailed: false,
      };
      if (!existing) {
        pruneCards();
        cards.set(card.taskId, card);
      }

      if (registration.failed) {
        card.spawnFailed = true;
        const visited = new Set<string>();
        let replayedOnFailure = false;
        for (const childThreadId of registration.childThreadIds) {
          if (attachThread(card, childThreadId, visited, spawnModel, spawnModelSource)) replayedOnFailure = true;
          const thread = card.threads.get(childThreadId);
          if (thread) thread.status = 'failed';
        }
        return replayedOnFailure ? snapshot(card) : null;
      }

      const visited = new Set<string>();
      let replayed = false;
      for (const childThreadId of registration.childThreadIds) {
        if (attachThread(card, childThreadId, visited, spawnModel, spawnModelSource)) replayed = true;
      }

      let terminalObserved = false;
      if (phase === 'completed') {
        const states = (item as { agentsStates?: unknown }).agentsStates;
        const stateByThread = states && typeof states === 'object' && !Array.isArray(states)
          ? states as Record<string, unknown>
          : undefined;
        for (const childThreadId of registration.childThreadIds) {
          const thread = card.threads.get(childThreadId);
          if (!thread || thread.spawnFailed) continue;
          const terminal = stateByThread ? agentStateTerminalStatus(stateByThread[childThreadId]) : undefined;
          if (terminal && terminal !== 'running') {
            thread.status = terminal;
            terminalObserved = true;
          }
        }
      }

      if (existing) return snapshot(card);
      if (phase === 'completed') {
        if (spawnItemHasRunningAgentState(item)) return snapshot(card);
        if (terminalObserved) return snapshot(card);
      }
      return replayed ? snapshot(card) : null;
    },

    noteFollowupItem(
      item: unknown,
      phase: SubagentSpawnItemPhase = 'started',
    ): SubagentLiveCardUpdate[] {
      const followup = readCodexSubagentFollowupTargets(item);
      if (!followup) return [];
      if (phase === 'started') {
        if (!followup.failed && !pendingFollowupStartSeq.has(followup.itemId)) {
          if (pendingFollowupStartSeq.size >= MAX_PENDING_THREAD_MODELS) {
            const oldest = pendingFollowupStartSeq.keys().next();
            if (!oldest.done) pendingFollowupStartSeq.delete(oldest.value);
          }
          pendingFollowupStartSeq.set(followup.itemId, eventSeq);
        }
        return [];
      }
      if (phase !== 'completed') return [];
      const dispatchedSeq = pendingFollowupStartSeq.get(followup.itemId);
      pendingFollowupStartSeq.delete(followup.itemId);
      if (followup.failed) return [];
      const states = (item as { agentsStates?: unknown }).agentsStates;
      const stateByThread = states && typeof states === 'object' && !Array.isArray(states)
        ? states as Record<string, unknown>
        : undefined;
      const touchedCards = new Map<string, TrackedCard>();
      const seenThreads = new Set<string>();
      for (const childThreadId of followup.childThreadIds) {
        if (seenThreads.has(childThreadId)) continue;
        seenThreads.add(childThreadId);
        const terminal = stateByThread
          ? agentStateTerminalStatus(stateByThread[childThreadId])
          : undefined;
        const existingTaskId = taskIdByThread.get(childThreadId);
        if (existingTaskId !== undefined) {
          const card = cards.get(existingTaskId);
          const thread = card?.threads.get(childThreadId);
          if (!card || !thread) continue;
          let changed = false;
          if (terminal && terminal !== 'running') {
            if (thread.status !== terminal) {
              thread.status = terminal;
              changed = true;
            }
          } else {
            const settledAfterDispatch =
              dispatchedSeq !== undefined && (thread.lastTerminalSeq ?? 0) > dispatchedSeq;
            if (!settledAfterDispatch) {
              if (card.spawnFailed) {
                card.spawnFailed = false;
                changed = true;
              }
              if (thread.spawnFailed) {
                thread.spawnFailed = false;
                changed = true;
              }
              if (thread.status !== 'running') {
                thread.status = 'running';
                changed = true;
              }
            }
          }
          if (changed) touchedCards.set(card.taskId, card);
          continue;
        }
        const card: TrackedCard = {
          taskId: childThreadId,
          startedAt: earliestSeen([childThreadId]),
          toolUses: 0,
          pendingTranscript: [],
          countedItemIds: new Set<string>(),
          recentActivities: [],
          threads: new Map<string, ThreadState>(),
          spawnFailed: false,
          recoveredFollowup: true,
          reportedTotalTokens: 0,
          reportedToolUses: 0,
          reportedDurationMs: 0,
        };
        pruneCards();
        cards.set(card.taskId, card);
        attachThread(card, childThreadId, new Set<string>());
        const thread = card.threads.get(childThreadId);
        if (thread && terminal && terminal !== 'running') {
          thread.status = terminal;
        }
        touchedCards.set(card.taskId, card);
      }
      return [...touchedCards.values()].map((card) => snapshot(card));
    },

    noteNestedFollowupItem(
      item: unknown,
      parentThreadId: string,
      phase: SubagentSpawnItemPhase = 'started',
    ): SubagentLiveCardUpdate[] {
      const followup = readCodexSubagentFollowupTargets(item);
      if (!followup || followup.failed || phase !== 'completed' || !parentThreadId) return [];
      const states = (item as { agentsStates?: unknown }).agentsStates;
      const stateByThread = states && typeof states === 'object' && !Array.isArray(states)
        ? states as Record<string, unknown>
        : undefined;
      const parentTaskId = taskIdByThread.get(parentThreadId);
      const parentModel = parentTaskId === undefined
        ? undefined
        : cards.get(parentTaskId)?.threads.get(parentThreadId)?.model;
      const effectiveModel = lockSubagentModel
        ? subagentModelFallback
        : subagentModelFallback ?? parentModel;
      const effectiveModelSource: ThreadModelSource | undefined = lockSubagentModel
        ? 'configured'
        : subagentModelFallback
          ? 'configured'
          : parentModel
            ? 'inherited'
            : undefined;
      const touchedCards = new Map<string, TrackedCard>();
      const seenThreads = new Set<string>();
      for (const grandChildThreadId of followup.childThreadIds) {
        if (!grandChildThreadId || grandChildThreadId === parentThreadId || seenThreads.has(grandChildThreadId)) {
          continue;
        }
        seenThreads.add(grandChildThreadId);
        const terminal = stateByThread
          ? agentStateTerminalStatus(stateByThread[grandChildThreadId])
          : undefined;
        const directTaskId = taskIdByThread.get(grandChildThreadId);
        if (directTaskId !== undefined) {
          pendingThreadModels.delete(grandChildThreadId);
          pendingFailedThreads.delete(grandChildThreadId);
          const directCard = cards.get(directTaskId);
          const directThread = directCard?.threads.get(grandChildThreadId);
          if (!directCard || !directThread) continue;
          let changed = false;
          if (effectiveModel && effectiveModelSource) {
            changed = updateThreadModel(directThread, {
              model: effectiveModel,
              source: effectiveModelSource,
            }) || changed;
          }
          if (terminal && terminal !== 'running' && !directThread.spawnFailed && directThread.status !== terminal) {
            directThread.status = terminal;
            changed = true;
          }
          if (changed) touchedCards.set(directCard.taskId, directCard);
          continue;
        }
        if (effectiveModel && effectiveModelSource) {
          bufferThreadModel(grandChildThreadId, {
            model: effectiveModel,
            source: effectiveModelSource,
          });
        }
        if (parentTaskId === undefined) {
          bufferLineage(grandChildThreadId, parentThreadId);
          continue;
        }
        const card = cards.get(parentTaskId);
        if (!card) continue;
        const beforeStatus = aggregateStatus(card);
        const beforeModel = aggregateModel(card);
        const replayed = attachThread(
          card,
          grandChildThreadId,
          new Set<string>(),
          effectiveModel,
          effectiveModelSource,
          false,
        );
        const attachedThread = card.threads.get(grandChildThreadId);
        if (attachedThread && terminal && terminal !== 'running' && !attachedThread.spawnFailed) {
          attachedThread.status = terminal;
        }
        if (
          replayed
          || aggregateStatus(card) !== beforeStatus
          || aggregateModel(card) !== beforeModel
        ) {
          touchedCards.set(card.taskId, card);
        }
      }
      return [...touchedCards.values()].map((card) => snapshot(card));
    },

    noteDescendantThread(
      childThreadId: string,
      parentThreadId: string,
      model?: string,
      spawnFailed = false,
      inheritParentModel = false,
    ): SubagentLiveCardUpdate | null {
      if (!childThreadId || !parentThreadId || childThreadId === parentThreadId) return null;
      const parentTaskId = taskIdByThread.get(parentThreadId);
      const parentModel = parentTaskId === undefined
        ? undefined
        : cards.get(parentTaskId)?.threads.get(parentThreadId)?.model;
      const effectiveModel = lockSubagentModel
        ? subagentModelFallback
        : model ?? (inheritParentModel ? subagentModelFallback ?? parentModel : undefined);
      const effectiveModelSource: ThreadModelSource | undefined = lockSubagentModel
        ? 'configured'
        : model
          ? inheritParentModel ? 'explicit' : 'runtime'
          : inheritParentModel && subagentModelFallback
            ? 'configured'
            : inheritParentModel && parentModel
              ? 'inherited'
              : undefined;
      const directTaskId = taskIdByThread.get(childThreadId);
      if (directTaskId !== undefined) {
        pendingThreadModels.delete(childThreadId);
        pendingFailedThreads.delete(childThreadId);
        const directCard = cards.get(directTaskId);
        const directThread = directCard?.threads.get(childThreadId);
        if (directCard && directThread) {
          let changed = false;
          if (effectiveModel && effectiveModelSource) {
            changed = updateThreadModel(directThread, {
              model: effectiveModel,
              source: effectiveModelSource,
            }) || changed;
          }
          if (spawnFailed && !directThread.spawnFailed) {
            directThread.spawnFailed = true;
            directThread.status = 'failed';
            changed = true;
          }
          if (changed) return snapshot(directCard);
        }
        return null;
      }
      if (effectiveModel && effectiveModelSource) {
        bufferThreadModel(childThreadId, {
          model: effectiveModel,
          source: effectiveModelSource,
        });
      }
      if (spawnFailed) {
        if (!pendingFailedThreads.has(childThreadId) && pendingFailedThreads.size >= MAX_PENDING_THREAD_MODELS) {
          const oldest = pendingFailedThreads.values().next();
          if (!oldest.done) pendingFailedThreads.delete(oldest.value);
        }
        pendingFailedThreads.add(childThreadId);
      }
      const taskId = parentTaskId;
      if (taskId === undefined) {
        bufferLineage(childThreadId, parentThreadId);
        return null;
      }
      const card = cards.get(taskId);
      if (!card) return null;
      const beforeStatus = aggregateStatus(card);
      const beforeModel = aggregateModel(card);
      const replayed = attachThread(
        card,
        childThreadId,
        new Set<string>(),
        effectiveModel,
        effectiveModelSource,
        spawnFailed,
      );
      return replayed
        || aggregateStatus(card) !== beforeStatus
        || aggregateModel(card) !== beforeModel
        ? snapshot(card)
        : null;
    },

    handleDescendantNotification(
      childThreadId: string,
      method: string,
      params: unknown,
    ): SubagentLiveCardUpdate | null {
      const taskId = taskIdByThread.get(childThreadId);
      if (taskId === undefined) {
        bufferPending(childThreadId, method, params);
        return null;
      }
      const card = cards.get(taskId);
      const thread = card?.threads.get(childThreadId);
      if (!card || !thread) return null;
      if (!applyNotification(card, childThreadId, thread, method, params)) return null;
      return snapshot(card);
    },

    drainRunningForShutdown(): SubagentLiveCardUpdate[] {
      const out: SubagentLiveCardUpdate[] = [];
      for (const card of cards.values()) {
        if (isTerminal(aggregateStatus(card))) continue;
        for (const thread of card.threads.values()) {
          if (thread.status === 'running') thread.status = 'stopped';
        }
        if (card.threads.size === 0) {
          card.threads.set('__shutdown__', {
            status: 'stopped',
            totalTokens: 0,
            observedLiveTurnIds: new Set<string>(),
            spawnFailed: false,
          });
        }
        out.push(snapshot(card));
      }
      return out;
    },

    resolveCollabTargets(receiverThreadIds?: readonly string[]): ResolvedCollabTargets {
      const namesByThreadId = new Map<string, string>();
      for (const card of cards.values()) {
        const displayName = formatSubagentDisplayName(card.agentPath);
        if (!displayName) continue;
        for (const threadId of card.threads.keys()) {
          namesByThreadId.set(threadId, displayName);
        }
      }

      const targets: string[] = [];
      const seen = new Set<string>();
      const pushName = (name: string | undefined) => {
        if (!name || seen.has(name) || targets.length >= MAX_RESOLVED_COLLAB_TARGETS) return;
        seen.add(name);
        targets.push(name);
      };

      if (receiverThreadIds && receiverThreadIds.length > 0) {
        const nonEmptyReceivers = receiverThreadIds.filter(
          (id): id is string => typeof id === 'string' && id.trim().length > 0,
        );
        for (const threadId of nonEmptyReceivers) {
          pushName(namesByThreadId.get(threadId));
        }
        return {
          targets,
          targetCount: nonEmptyReceivers.length,
          namesByThreadId,
        };
      }

      let runningCount = 0;
      for (const card of cards.values()) {
        if (aggregateStatus(card) !== 'running') continue;
        runningCount += 1;
        pushName(formatSubagentDisplayName(card.agentPath));
      }
      return {
        targets,
        targetCount: runningCount,
        namesByThreadId,
      };
    },

    getThreadModel(threadId: string): { model: string; confirmed: boolean } | undefined {
      const taskId = taskIdByThread.get(threadId);
      const thread = taskId !== undefined ? cards.get(taskId)?.threads.get(threadId) : undefined;
      if (thread?.model) {
        return {
          model: thread.model,
          confirmed:
            thread.modelSource === 'runtime' ||
            (lockSubagentModel && thread.modelSource === 'configured'),
        };
      }
      const pendingModel = pendingThreadModels.get(threadId);
      if (pendingModel?.model) {
        return {
          model: pendingModel.model,
          confirmed:
            pendingModel.source === 'runtime' ||
            (lockSubagentModel && pendingModel.source === 'configured'),
        };
      }
      return undefined;
    },

    getThreadStatus(threadId: string): SubagentLiveCardStatus | undefined {
      const taskId = taskIdByThread.get(threadId);
      if (taskId === undefined) return undefined;
      return cards.get(taskId)?.threads.get(threadId)?.status;
    },

    getRunningChildThreadIds(): string[] {
      const running: string[] = [];
      for (const card of cards.values()) {
        if (card.spawnFailed) continue;
        for (const [childThreadId, thread] of card.threads) {
          if (childThreadId !== '__shutdown__' && thread.status === 'running' && !thread.spawnFailed) {
            running.push(childThreadId);
          }
        }
      }
      return running;
    },

    getCardThreadIds(taskId: string): string[] {
      const card = cards.get(taskId);
      if (!card) return [];
      return [...card.threads.keys()].filter((childThreadId) => childThreadId !== '__shutdown__');
    },

    isRecoveredFollowupCard(taskId: string): boolean {
      return cards.get(taskId)?.recoveredFollowup === true;
    },

    clear(): void {
      cards.clear();
      taskIdByThread.clear();
      pending.clear();
      pendingLineage.clear();
      pendingThreadModels.clear();
      pendingFailedThreads.clear();
      pendingFollowupStartSeq.clear();
      firstSeenAt.clear();
    },

    get size(): number {
      return cards.size;
    },
    get hasRunning(): boolean {
      return [...cards.values()].some((card) => aggregateStatus(card) === 'running');
    },
  };
}
