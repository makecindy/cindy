import type { AgentTaskUpdateEventData } from '../../types/events.js';

export type PiSubagentStatus = 'running' | 'completed' | 'failed' | 'stopped';

const STATUSES = new Set<PiSubagentStatus>(['running', 'completed', 'failed', 'stopped']);

const MAX_TEXT = 2_000;

export const PI_SUBAGENT_PROGRESS_MARKER = '__cindySubagent';

export interface PiSubagentUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

export interface PiSubagentUsageSegment extends PiSubagentUsage {
  id: string;
  model?: string;
  requestedAt?: number;
}

export interface PiSubagentProgress {
  update: AgentTaskUpdateEventData;
  delegatedUsage?: PiSubagentUsage;
  delegatedUsageSegments?: PiSubagentUsageSegment[];
}

function readUsage(value: unknown): PiSubagentUsage | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const read = (key: string): number => {
    const n = raw[key];
    return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
  };
  const usage: PiSubagentUsage = {
    input: read('input'),
    output: read('output'),
    cacheRead: read('cacheRead'),
    cacheWrite: read('cacheWrite'),
    cost: read('cost'),
  };
  if (!usage.input && !usage.output && !usage.cacheRead && !usage.cacheWrite && !usage.cost) {
    return undefined;
  }
  return usage;
}

function readUsageSegments(value: unknown): PiSubagentUsageSegment[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const segments: PiSubagentUsageSegment[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const raw = item as Record<string, unknown>;
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    const usage = readUsage(raw);
    if (!id || !usage) continue;
    const model = readString(raw.model, 200);
    const requestedAt =
      typeof raw.requestedAt === 'number' && Number.isFinite(raw.requestedAt) && raw.requestedAt > 0
        ? raw.requestedAt
        : undefined;
    segments.push({
      id,
      ...usage,
      ...(model ? { model } : {}),
      ...(requestedAt !== undefined ? { requestedAt } : {}),
    });
  }
  return segments.length > 0 ? segments : undefined;
}

function readString(value: unknown, max = MAX_TEXT): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function readCount(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

export function parsePiSubagentProgress(partialResult: unknown): PiSubagentProgress | null {
  const raw = readProgressDetails(partialResult);
  if (!raw) return null;

  const taskId = typeof raw.taskId === 'string' ? raw.taskId.trim() : '';
  if (!taskId) return null;

  const status: PiSubagentStatus = STATUSES.has(raw.status as PiSubagentStatus)
    ? (raw.status as PiSubagentStatus)
    : 'running';

  const totalTokens = readCount(raw.totalTokens);
  const toolUses = readCount(raw.toolUses);
  const durationMs = readCount(raw.durationMs);
  const usage = totalTokens !== undefined || toolUses !== undefined || durationMs !== undefined
    ? {
        ...(totalTokens !== undefined ? { totalTokens } : {}),
        ...(toolUses !== undefined ? { toolUses } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      }
    : undefined;

  const title = readString(raw.agentName, 96);
  const description = readString(raw.task);
  const summary = readString(raw.summary);
  const model = readString(raw.model, 200);

  const delegatedUsage = readUsage(raw.usage);
  const delegatedUsageSegments = readUsageSegments(raw.usageSegments);

  return {
    update: {
      provider: 'pi',
      taskId,
      parentToolUseId: taskId,
      status,
      subagentObservation: {
        kind: status === 'running' ? 'progress' : 'terminal',
        logicalSubagentId: taskId,
        parentToolUseId: taskId,
      },
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(summary ? { summary } : {}),
      ...(raw.observedThinking === null || typeof raw.observedThinking === 'string'
        ? { observedThinking: raw.observedThinking } : {}),
      ...(model ? { model } : {}),
      ...(usage ? { usage } : {}),
    },
    ...(delegatedUsage ? { delegatedUsage } : {}),
    ...(delegatedUsageSegments ? { delegatedUsageSegments } : {}),
  };
}

function readProgressDetails(partialResult: unknown): Record<string, unknown> | null {
  if (!partialResult || typeof partialResult !== 'object' || Array.isArray(partialResult)) return null;
  const details = (partialResult as { details?: unknown }).details;
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null;
  const raw = details as Record<string, unknown>;
  if (raw[PI_SUBAGENT_PROGRESS_MARKER] !== 1) return null;
  return raw;
}
