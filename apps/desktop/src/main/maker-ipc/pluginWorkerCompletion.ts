import { ORCA_WORKER_READY_MESSAGE } from './orcaLifecycleService.js';

export interface PluginWorkerMessageAnchor {
  role: string;
  createdAt: number;
  agentMeta: string | null;
  content?: string;
  rowid?: number;
}

export interface PluginWorkerErrorAnchor {
  createdAt: number;
  agentMeta: string | null;
  content?: string | null;
  rowid?: number;
}

export interface PluginWorkerCompletionInput {
  status: string;
  working: boolean;
  queued: number;
  paused: boolean;
  startedAt: number | null;
  endedAt: number | null;
  clearedAt?: number | null;
  anchor?: PluginWorkerMessageAnchor;
  errorAnchor?: PluginWorkerErrorAnchor;
  taskInput?: {createdAt: number; content: string};
}

function isValidPluginWorkerTaskInput(
  taskInput: {createdAt: number; content: string} | undefined,
  clearedAt: number | null | undefined,
  maxCreatedAt: number,
): boolean {
  if (!taskInput || taskInput.createdAt <= (clearedAt ?? 0) || taskInput.createdAt > maxCreatedAt) return false;
  let content: unknown = taskInput.content;
  try { content = JSON.parse(taskInput.content); } catch { }
  if (content === ORCA_WORKER_READY_MESSAGE || (typeof content === 'object' && content !== null && 'text' in content && content.text === ORCA_WORKER_READY_MESSAGE)) return false;
  return true;
}

function parseAnchorMeta(agentMeta: string | null): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(agentMeta ?? '{}');
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch { return null; }
}

function isAutoResumeMeta(meta: Record<string, unknown> | null): boolean {
  return meta?.autoResume === true || meta?.autoResume === 1;
}

function isAfterMessage(
  candidate: {createdAt: number; rowid?: number},
  baseline: {createdAt: number; rowid?: number},
): boolean {
  if (candidate.createdAt !== baseline.createdAt) return candidate.createdAt > baseline.createdAt;
  if (candidate.rowid !== undefined && baseline.rowid !== undefined) return candidate.rowid > baseline.rowid;
  return false;
}

function parseErrorOccurredAtMs(content: string | null | undefined): number | null {
  if (typeof content !== 'string') return null;
  try {
    const parsed = JSON.parse(content) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const occurredAtMs = (parsed as Record<string, unknown>).occurredAtMs;
      if (typeof occurredAtMs === 'number' && Number.isFinite(occurredAtMs) && occurredAtMs > 0) {
        return occurredAtMs;
      }
    }
  } catch { }
  return null;
}

function resolveValidErrorAnchorTime(
  errorAnchor: PluginWorkerErrorAnchor | undefined,
  clearedAt: number | null | undefined,
  startedAt: number,
  endedAt: number,
): number | null {
  if (!errorAnchor || errorAnchor.createdAt <= (clearedAt ?? 0)) return null;
  const errorMeta = parseAnchorMeta(errorAnchor.agentMeta);
  if (errorMeta?.parentUuid) return null;
  const errorTime = parseErrorOccurredAtMs(errorAnchor.content) ?? errorAnchor.createdAt;
  if (errorTime <= (clearedAt ?? 0) || errorTime < startedAt || errorTime > endedAt) return null;
  return errorTime;
}

export function pluginWorkerCompletedAt(input: PluginWorkerCompletionInput): number | null {
  if (input.working || input.queued !== 0 || input.paused || !['idle', 'done'].includes(input.status)) return null;
  const {startedAt, endedAt, anchor, errorAnchor} = input;
  if (!startedAt || !endedAt || endedAt < startedAt || !anchor || anchor.role !== 'assistant' || anchor.createdAt < startedAt || anchor.createdAt > endedAt || anchor.createdAt <= (input.clearedAt ?? 0)) return null;
  if (errorAnchor && resolveValidErrorAnchorTime(errorAnchor, input.clearedAt, startedAt, endedAt) !== null && isAfterMessage(errorAnchor, anchor)) return null;
  if (!isValidPluginWorkerTaskInput(input.taskInput, input.clearedAt, anchor.createdAt)) return null;
  const meta = parseAnchorMeta(anchor.agentMeta);
  return meta?.turnCompleted === true && !meta.parentUuid ? endedAt : null;
}

export function pluginWorkerFailedAt(input: PluginWorkerCompletionInput): number | null {
  if (input.working || input.queued !== 0 || input.paused) return null;
  const {status, startedAt, endedAt, clearedAt, anchor, errorAnchor, taskInput} = input;
  if (!startedAt || !endedAt || endedAt < startedAt || endedAt <= (clearedAt ?? 0)) return null;
  const errorTime = resolveValidErrorAnchorTime(errorAnchor, clearedAt, startedAt, endedAt);
  if (errorTime !== null && errorAnchor && (!anchor || isAfterMessage(errorAnchor, anchor))) {
    if (!['error', 'done', 'idle'].includes(status)) return null;
    if (!anchor || anchor.createdAt <= (clearedAt ?? 0) || anchor.createdAt > endedAt) return null;
    const anchorMeta = parseAnchorMeta(anchor.agentMeta);
    if (anchorMeta?.parentUuid) return null;
    const inputForError = anchor.role === 'user' && !isAutoResumeMeta(anchorMeta) && typeof anchor.content === 'string'
      ? {createdAt: anchor.createdAt, content: anchor.content}
      : taskInput;
    return isValidPluginWorkerTaskInput(inputForError, clearedAt, errorAnchor.createdAt) ? endedAt : null;
  }
  if (status !== 'error' || !anchor || anchor.createdAt <= (clearedAt ?? 0) || anchor.createdAt > endedAt) return null;
  const anchorMeta = parseAnchorMeta(anchor.agentMeta);
  if (anchorMeta?.parentUuid) return null;
  if (anchor.role === 'assistant') {
    if (anchor.createdAt < startedAt || anchorMeta?.turnCompleted === true) return null;
    return isValidPluginWorkerTaskInput(taskInput, clearedAt, anchor.createdAt) ? endedAt : null;
  }
  if (anchor.role === 'user') {
    if (errorTime !== null && errorAnchor && isAfterMessage(anchor, errorAnchor)) return null;
    if (anchor.createdAt > startedAt) return null;
    if (isAutoResumeMeta(anchorMeta)) {
      return isValidPluginWorkerTaskInput(taskInput, clearedAt, anchor.createdAt) ? endedAt : null;
    }
    return typeof anchor.content === 'string' && isValidPluginWorkerTaskInput({createdAt: anchor.createdAt, content: anchor.content}, clearedAt, startedAt) ? endedAt : null;
  }
  return null;
}
