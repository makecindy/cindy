import { formatToolRowText, isToolResultFailureLike, type ToolRowWording } from './messagePresentation';
/**
 * Shared work activity projection for desktop and mobile.
 *
 * One Codex command execution may contain several safe structured actions.
 * This module expands those actions into readable rows, de-duplicates repeated
 * file reads in exploratory runs, and provides the same latest-N projection
 * for every client. It stays framework-agnostic and never executes commands.
 */

import {
  commandIntentsFromActions,
  type CommandIntent,
} from './commandIntent';
import {
  describeToolUse,
  humanizeToolToken,
  type ToolUseDescriptor,
} from './toolUseDescriptor';
import type { HistoryWorkLine } from './historyWorkLines';
import { shouldHideToolResult } from './messageNormalize';

export interface WorkActivityMessageLike {
  clientId: string;
  content: string;
  toolName?: string | null;
  toolInput?: unknown;
  thinkingRedacted?: boolean;
}

export type ExplorationActivityKind = 'read' | 'search' | 'list';

export interface ExplorationActivity {
  kind: ExplorationActivityKind;
  /** Present only for reads that can be safely de-duplicated. */
  readKey?: string;
}

export interface ProjectedToolActivity<
  TMessage extends WorkActivityMessageLike = WorkActivityMessageLike,
> {
  kind: 'tool';
  key: string;
  message: TMessage;
  toolResult?: string;
  status: 'running' | 'done';
  /** One structured sub-action from the parent Codex command execution. */
  intentOverride?: CommandIntent;
  exploration?: ExplorationActivity;
  /** Number of contiguous non-error polling calls collapsed into this row (present only when > 1). */
  repeatCount?: number;
}

export interface ProjectedThinkingActivity {
  kind: 'thinking';
  key: string;
  /** Original trimmed content, retained for an expanded live-preview row. */
  rawContent: string;
  content: string;
}

export type ProjectedWorkActivity<
  TMessage extends WorkActivityMessageLike = WorkActivityMessageLike,
> = ProjectedToolActivity<TMessage> | ProjectedThinkingActivity;

export type WorkStepState = 'running' | 'completed' | 'empty' | 'error';

export interface WorkTimelineNode {
  state: WorkStepState;
  /** The current position is independent of the tool's own outcome. */
  live: boolean;
  last: boolean;
}

export type WorkStep = ProjectedWorkActivity | HistoryWorkLine;

export function resolveWorkStepState(step: WorkStep, descriptor?: ToolUseDescriptor): WorkStepState {
  if (step.kind === 'thinking') return 'completed';
  if (step.status === 'running') return 'running';
  if ('message' in step) {
    const toolName = step.message.toolName ?? '';
    const result = step.toolResult;
    if (!result?.trim() || shouldHideToolResult(toolName, result)) return 'empty';
    const tool = descriptor ?? describeToolUse(toolName, step.message.toolInput);
    return isToolResultFailureLike(tool, result) ? 'error' : 'completed';
  }
  if (step.hasError) return 'error';
  return step.emptyResult ? 'empty' : 'completed';
}

/** Resolve only the rows actually on screen (latest-N, Host lines, or expanded details).
 * A fast result stays live until the next step arrives, unless another visible call is in flight. */
export function projectWorkTimeline(steps: readonly WorkStep[], running: boolean): Map<string, WorkTimelineNode> {
  const lastId = steps.at(-1)?.key;
  let currentId = lastId;
  for (let index = steps.length - 1; running && index >= 0; index -= 1) {
    const step = steps[index];
    if (step.kind === 'tool' && step.status === 'running') {
      currentId = step.key;
      break;
    }
  }
  return new Map(steps.map(step => {
    const state = resolveWorkStepState(step);
    const live = running && step.key === currentId;
    return [step.key, { state, live, last: step.key === lastId }];
  }));
}

export interface WorkActivityProjection<
  TMessage extends WorkActivityMessageLike = WorkActivityMessageLike,
> {
  /** Full chronological activity list after repeated-read de-duplication. */
  activities: ProjectedWorkActivity<TMessage>[];
  /** Expanded tool rows keyed by the source tool-segment child. */
  toolActivitiesByChildKey: Map<string, ProjectedToolActivity<TMessage>[]>;
  explorationCounts: Record<ExplorationActivityKind, number>;
  /** True only when every tool row in this direct work group is exploration. */
  isPureExploration: boolean;
}

export interface ProjectableWorkChild<
  TMessage extends WorkActivityMessageLike = WorkActivityMessageLike,
> {
  kind: string;
  key: string;
  toolCalls?: TMessage[];
  resultMap?: Map<string, string>;
  settledIds?: Set<string>;
  message?: TMessage;
}

interface StructuredCommandActions {
  count: number;
  complete: boolean;
}

function inspectStructuredCommandActions(raw: unknown): StructuredCommandActions {
  if (!Array.isArray(raw) || raw.length === 0) return { count: 0, complete: false };
  let count = 0;
  let complete = true;
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      complete = false;
      continue;
    }
    const type = (entry as Record<string, unknown>).type;
    if (type !== 'read' && type !== 'search' && type !== 'listFiles') {
      complete = false;
      continue;
    }
    count += 1;
  }
  return { count, complete };
}

function normalizeReadPath(path: string | undefined, cwd: string | undefined): string | undefined {
  const trimmed = path?.trim();
  if (!trimmed) return undefined;
  const normalizedPath = trimmed.replace(/\\/g, '/');
  const rawCwd = cwd?.trim().replace(/\\/g, '/');
  const normalizedCwd = rawCwd === '/' || /^[A-Za-z]:\/$/.test(rawCwd ?? '')
    ? rawCwd
    : rawCwd?.replace(/\/+$/, '');
  const isAbsolute = normalizedPath.startsWith('/') || /^[A-Za-z]:\//.test(normalizedPath);
  const combined = !isAbsolute && normalizedCwd
    ? `${normalizedCwd}${normalizedCwd.endsWith('/') ? '' : '/'}${normalizedPath}`
    : normalizedPath;
  const isUnc = /^\/\/[^/]/.test(combined);
  const isPosixAbsolute = !isUnc && combined.startsWith('/');
  const prefix = isUnc ? '//' : isPosixAbsolute ? '/' : '';
  const body = prefix ? combined.slice(prefix.length) : combined;
  const parts: string[] = [];
  for (const part of body.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' && parts.length > 0 && parts.at(-1) !== '..') {
      parts.pop();
      continue;
    }
    if (part === '..' && prefix) continue;
    parts.push(part);
  }
  const result = `${prefix}${parts.join('/')}`;
  return isUnc || /^[A-Za-z]:\//.test(result) ? result.toLowerCase() : result;
}

function resetsReadDeduplication<TMessage extends WorkActivityMessageLike>(
  activity: ProjectedWorkActivity<TMessage>,
): boolean {
  return activity.kind === 'tool' && !activity.exploration;
}

function explorationForDescriptor(
  descriptor: ToolUseDescriptor,
  intentOverride: CommandIntent | undefined,
  allowCommandIntent: boolean,
): ExplorationActivity | undefined {
  if (descriptor.kind === 'file' && descriptor.action === 'read') {
    const readKey = normalizeReadPath(descriptor.filePath, undefined);
    return { kind: 'read', ...(readKey ? { readKey } : {}) };
  }
  if (descriptor.kind === 'search') return { kind: 'search' };
  if (descriptor.kind !== 'command' || !allowCommandIntent) return undefined;

  const intent = intentOverride ?? descriptor.intent;
  if (intent?.action === 'read') {
    const readKey = normalizeReadPath(intent.path ?? intent.target, descriptor.cwd);
    return { kind: 'read', ...(readKey ? { readKey } : {}) };
  }
  if (intent?.action === 'search') return { kind: 'search' };
  if (intent?.action === 'list') return { kind: 'list' };
  return undefined;
}

function projectToolMessage<TMessage extends WorkActivityMessageLike>(
  child: ProjectableWorkChild<TMessage>,
  message: TMessage,
  isStreaming: boolean,
): ProjectedToolActivity<TMessage>[] {
  const input = (message.toolInput as Record<string, unknown> | null) ?? null;
  const descriptor = describeToolUse(message.toolName ?? '', input);
  const rawActions = input?.commandActions;
  const structured = inspectStructuredCommandActions(rawActions);
  const intents = descriptor.kind === 'command'
    ? commandIntentsFromActions(rawActions, descriptor.command)
    : [];
  const canSplit = structured.complete && structured.count > 1 && intents.length === structured.count;
  const commandProjectionIsComplete =
    structured.count === 0 || (structured.complete && intents.length === structured.count);
  const done =
    child.resultMap?.has(message.clientId) === true
    || child.settledIds?.has(message.clientId) === true;
  const status = isStreaming && !done ? 'running' : 'done';
  const toolResult = child.resultMap?.get(message.clientId);

  if (canSplit) {
    return intents.map((intent, index) => ({
      kind: 'tool',
      key: `${message.clientId}:action:${index}`,
      message,
      ...(toolResult !== undefined ? { toolResult } : {}),
      status,
      intentOverride: intent,
      exploration: explorationForDescriptor(descriptor, intent, true),
    }));
  }

  return [{
    kind: 'tool',
    key: message.clientId,
    message,
    ...(toolResult !== undefined ? { toolResult } : {}),
    status,
    exploration: explorationForDescriptor(descriptor, undefined, commandProjectionIsComplete),
  }];
}

function projectThinkingMessage<TMessage extends WorkActivityMessageLike>(
  message: TMessage,
): ProjectedThinkingActivity | null {
  if (message.thinkingRedacted) return null;
  const rawContent = message.content.trim();
  const content = rawContent.replace(/\s+/g, ' ');
  return content
    ? { kind: 'thinking', key: message.clientId, rawContent, content }
    : null;
}

function extractRawCollabWaitThreadIds(toolInput: unknown): string[] {
  if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) return [];
  const inp = toolInput as Record<string, unknown>;
  const ids = new Set<string>();
  const addId = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed) ids.add(trimmed);
  };
  for (const key of ['receiverThreadIds', 'receiver_thread_ids', 'agentIds', 'agent_ids'] as const) {
    const raw = inp[key];
    if (Array.isArray(raw)) {
      for (const entry of raw) addId(entry);
    }
  }
  for (const key of ['threadId', 'thread_id', 'agentId', 'agent_id', 'id'] as const) {
    addId(inp[key]);
  }
  return Array.from(ids).sort();
}

/**
 * Return a stable collapse key for non-error `collab:wait` polling calls so
 * contiguous polls waiting on the same target set collapse into one row (`×N`),
 * while waits targeting different subagents remain separate rows.
 */
export function getCollapsibleCollabWaitKey(
  toolName: string,
  toolInput: unknown,
  toolResult?: string | null,
): string | null {
  const descriptor = describeToolUse(toolName, toolInput);
  if (descriptor.kind !== 'collab' || descriptor.action !== 'wait') return null;
  if (toolResult && isToolResultFailureLike(descriptor, toolResult)) return null;
  if (descriptor.targets?.length) {
    const normalized = Array.from(
      new Set(descriptor.targets.map((target) => target.trim().toLowerCase()).filter(Boolean)),
    ).sort();
    if (normalized.length > 0) return `targets:${normalized.join('\u0000')}`;
  }
  const threadIds = extractRawCollabWaitThreadIds(toolInput);
  if (threadIds.length > 0) {
    return `threads:${threadIds.join('\u0000')}`;
  }
  if (descriptor.targetCount && descriptor.targetCount > 0) {
    return `count:${descriptor.targetCount}`;
  }
  return 'any';
}

function getCollapsibleCollabWaitActivityKey<TMessage extends WorkActivityMessageLike>(
  activity: ProjectedWorkActivity<TMessage>,
): string | null {
  if (activity.kind !== 'tool') return null;
  return getCollapsibleCollabWaitKey(
    activity.message.toolName ?? '',
    activity.message.toolInput,
    activity.toolResult,
  );
}

/** Reverse hot path used by the running latest-N preview. */
export function projectRecentWorkActivities<TMessage extends WorkActivityMessageLike>(
  childItems: readonly ProjectableWorkChild<TMessage>[],
  isStreaming: boolean,
  limit: number,
): ProjectedWorkActivity<TMessage>[] {
  if (limit <= 0) return [];
  const reversed: ProjectedWorkActivity<TMessage>[] = [];
  const seenReadKeys = new Set<string>();

  const append = (activity: ProjectedWorkActivity<TMessage>): boolean => {
    const prev = reversed[reversed.length - 1];
    const prevWaitKey = prev ? getCollapsibleCollabWaitActivityKey(prev) : null;
    const nextWaitKey = getCollapsibleCollabWaitActivityKey(activity);
    if (prev && prev.kind === 'tool' && prevWaitKey && nextWaitKey && prevWaitKey === nextWaitKey) {
      prev.repeatCount = (prev.repeatCount ?? 1) + 1;
      return false;
    }
    if (reversed.length >= limit) return true;
    if (resetsReadDeduplication(activity)) seenReadKeys.clear();
    if (
      activity.kind === 'tool'
      && activity.exploration?.kind === 'read'
      && activity.exploration.readKey
    ) {
      if (seenReadKeys.has(activity.exploration.readKey)) return false;
      seenReadKeys.add(activity.exploration.readKey);
    }
    reversed.push(nextWaitKey ? { ...activity } : activity);
    return reversed.length === limit && !nextWaitKey;
  };

  for (let childIndex = childItems.length - 1; childIndex >= 0; childIndex -= 1) {
    const child = childItems[childIndex];
    if (child.kind === 'tools' && Array.isArray(child.toolCalls)) {
      for (let toolIndex = child.toolCalls.length - 1; toolIndex >= 0; toolIndex -= 1) {
        const activities = projectToolMessage(child, child.toolCalls[toolIndex], isStreaming);
        for (let actionIndex = activities.length - 1; actionIndex >= 0; actionIndex -= 1) {
          if (append(activities[actionIndex])) return reversed.reverse();
        }
      }
      continue;
    }
    if (child.kind === 'thinking' && child.message) {
      const activity = projectThinkingMessage(child.message);
      if (activity && append(activity)) return reversed.reverse();
    }
  }
  return reversed.reverse();
}

/** Rows a running work group shows while folded, on Desktop, Mobile and in Host-projected lines. */
export const MAX_LIVE_WORK_ACTIVITIES = 3;

type LivePreviewStep = { kind: string; key: string; status?: 'running' | 'done' };

function isRunningStep(step: LivePreviewStep): boolean {
  return step.kind === 'tool' && step.status === 'running';
}

/**
 * The latest `limit` steps. When none of them is executing but an older one still is (a slow
 * call among parallel ones), the most recent such step takes the oldest row, so the preview
 * never shows only finished work while something runs. Also applied by controllers to the
 * lines an older Host sends, which can hold more rows than this preview shows.
 */
export function pickLiveWorkPreview<T extends LivePreviewStep>(
  steps: readonly T[],
  limit = MAX_LIVE_WORK_ACTIVITIES,
): T[] {
  const tail = limit > 0 ? steps.slice(-limit) : [];
  if (steps.length <= limit || limit < 2 || tail.some(isRunningStep)) return tail;
  for (let index = steps.length - limit - 1; index >= 0; index -= 1) {
    if (isRunningStep(steps[index])) return [steps[index], ...tail.slice(1)];
  }
  return tail;
}

export interface LiveWorkPreview<TMessage extends WorkActivityMessageLike = WorkActivityMessageLike> {
  activities: ProjectedWorkActivity<TMessage>[];
  /** More activities exist than the preview shows, so expanding reveals something. */
  hasHidden: boolean;
}

/**
 * Folded running preview: the latest `limit` activities plus the slow-call rule of
 * `pickLiveWorkPreview`. The older running call is found by a status-only reverse scan,
 * so the hot path still projects just the rows on screen.
 */
export function projectLiveWorkPreview<TMessage extends WorkActivityMessageLike>(
  childItems: readonly ProjectableWorkChild<TMessage>[],
  isStreaming: boolean,
  limit = MAX_LIVE_WORK_ACTIVITIES,
): LiveWorkPreview<TMessage> {
  if (limit <= 0) return { activities: [], hasHidden: projectRecentWorkActivities(childItems, isStreaming, 1).length > 0 };
  const recent = projectRecentWorkActivities(childItems, isStreaming, limit + 1);
  const hasHidden = recent.length > limit;
  const tail = recent.slice(-limit);
  if (!hasHidden || !isStreaming || limit < 2 || tail.some(isRunningStep)) return { activities: tail, hasHidden };
  const shown = new Set(tail.map((activity) => activity.kind === 'tool' ? activity.message.clientId : activity.key));
  for (let childIndex = childItems.length - 1; childIndex >= 0; childIndex -= 1) {
    const child = childItems[childIndex];
    if (child.kind !== 'tools' || !Array.isArray(child.toolCalls)) continue;
    for (let toolIndex = child.toolCalls.length - 1; toolIndex >= 0; toolIndex -= 1) {
      const message = child.toolCalls[toolIndex];
      if (child.resultMap?.has(message.clientId) || child.settledIds?.has(message.clientId)) continue;
      if (shown.has(message.clientId)) continue;
      // Split Codex actions share their command's status; the newest one stands for the call.
      const pinned = projectToolMessage(child, message, isStreaming).at(-1);
      return { activities: pinned ? [pinned, ...tail.slice(1)] : tail, hasHidden };
    }
  }
  return { activities: tail, hasHidden };
}

/** Build the shared presentation model used by expanded work-group views. */
export function projectWorkActivities<TMessage extends WorkActivityMessageLike>(
  childItems: readonly ProjectableWorkChild<TMessage>[],
  isStreaming: boolean,
  preserveRepeatedReads = false,
): WorkActivityProjection<TMessage> {
  const rawActivities: ProjectedWorkActivity<TMessage>[] = [];
  const rawToolActivitiesByChildKey = new Map<string, ProjectedToolActivity<TMessage>[]>();

  for (const child of childItems) {
    if (child.kind === 'tools' && Array.isArray(child.toolCalls)) {
      const childActivities = child.toolCalls.flatMap((message) =>
        projectToolMessage(child, message, isStreaming));
      rawToolActivitiesByChildKey.set(child.key, childActivities);
      rawActivities.push(...childActivities);
      continue;
    }
    if (child.kind === 'thinking' && child.message) {
      const activity = projectThinkingMessage(child.message);
      if (activity) rawActivities.push(activity);
    }
  }

  const keptKeys = new Set<string>();
  const seenReadKeys = new Set<string>();
  for (let index = rawActivities.length - 1; index >= 0; index -= 1) {
    const activity = rawActivities[index];
    if (resetsReadDeduplication(activity)) seenReadKeys.clear();
    if (
      !preserveRepeatedReads
      && activity.kind === 'tool'
      && activity.exploration?.kind === 'read'
      && activity.exploration.readKey
    ) {
      if (seenReadKeys.has(activity.exploration.readKey)) continue;
      seenReadKeys.add(activity.exploration.readKey);
    }
    keptKeys.add(activity.key);
  }

  const dedupedActivities = rawActivities.filter((activity) => keptKeys.has(activity.key));
  // Collapse contiguous non-error `collab:wait` polls targeting the same subagents into the latest row.
  const droppedWaitKeys = new Set<string>();
  const waitRepeatCountByKey = new Map<string, number>();
  let index = 0;
  while (index < dedupedActivities.length) {
    const startKey = getCollapsibleCollabWaitActivityKey(dedupedActivities[index]);
    if (!startKey) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < dedupedActivities.length && getCollapsibleCollabWaitActivityKey(dedupedActivities[end]) === startKey) {
      end += 1;
    }
    const count = end - index;
    if (count > 1) {
      for (let i = index; i < end - 1; i += 1) droppedWaitKeys.add(dedupedActivities[i].key);
      waitRepeatCountByKey.set(dedupedActivities[end - 1].key, count);
    }
    index = end;
  }

  const attachRepeatCount = <T extends ProjectedWorkActivity<TMessage>>(activity: T): T => {
    if (activity.kind !== 'tool') return activity;
    const repeatCount = waitRepeatCountByKey.get(activity.key);
    return repeatCount && repeatCount > 1 ? { ...activity, repeatCount } : activity;
  };

  const activities = dedupedActivities
    .filter((activity) => !droppedWaitKeys.has(activity.key))
    .map(attachRepeatCount);
  const toolActivitiesByChildKey = new Map<string, ProjectedToolActivity<TMessage>[]>();
  for (const [childKey, childActivities] of rawToolActivitiesByChildKey) {
    toolActivitiesByChildKey.set(
      childKey,
      childActivities
        .filter((activity) => keptKeys.has(activity.key) && !droppedWaitKeys.has(activity.key))
        .map(attachRepeatCount),
    );
  }

  const toolActivities = activities.filter(
    (activity): activity is ProjectedToolActivity<TMessage> => activity.kind === 'tool',
  );
  const explorationCounts: WorkActivityProjection<TMessage>['explorationCounts'] = {
    read: 0,
    search: 0,
    list: 0,
  };
  for (const activity of toolActivities) {
    if (activity.exploration) explorationCounts[activity.exploration.kind] += 1;
  }

  return {
    activities,
    toolActivitiesByChildKey,
    explorationCounts,
    isPureExploration:
      toolActivities.length > 0 && toolActivities.every((activity) => !!activity.exploration),
  };
}

/** Teammate-only summaries are deterministic projections of existing events.
 * No prompt, generated copy, model request, or hidden reasoning is needed. */
export type TeammateWorkKind = 'read' | 'edit' | 'search' | 'web' | 'command' | 'tools' | 'delegate' | 'plan';
export interface TeammateWorkSummary {
  kinds: TeammateWorkKind[];
  toolCount: number;
  failedCount: number;
  running: boolean;
  thinking: boolean;
  latestTool?: ToolUseDescriptor;
  runningTool?: ToolUseDescriptor;
}

export function summarizeTeammateWork<T extends WorkActivityMessageLike>(
  activities: readonly ProjectedWorkActivity<T>[],
): TeammateWorkSummary {
  const kinds = new Set<TeammateWorkKind>();
  const calls = new Set<string>();
  const failed = new Set<string>();
  let running = false;
  let thinking = false;
  let latestTool: ToolUseDescriptor | undefined;
  let runningTool: ToolUseDescriptor | undefined;
  for (const activity of activities) {
    if (activity.kind === 'thinking') { thinking = true; continue; }
    const message = activity.message;
    calls.add(message.clientId);
    running ||= activity.status === 'running';
    const descriptor = describeToolUse(message.toolName ?? '', message.toolInput);
    latestTool = descriptor.kind === 'command' && activity.intentOverride
      ? { ...descriptor, intent: activity.intentOverride } : descriptor;
    // Dispatch wrappers should identify the requested operation, not just
    // repeat "call tool". Do not project arbitrary arguments or result text.
    const input = message.toolInput;
    if ((latestTool.kind === 'mcp' || latestTool.kind === 'dynamic') && latestTool.tool === 'call_tool'
      && input && typeof input === 'object' && 'name' in input && typeof input.name === 'string' && input.name.trim()) {
      latestTool = { ...latestTool, toolLabel: humanizeToolToken(input.name.trim()) };
    }
    if (activity.status === 'running') runningTool = latestTool;
    if (activity.toolResult && isToolResultFailureLike(descriptor, activity.toolResult)) failed.add(message.clientId);
    if (activity.exploration) kinds.add(activity.exploration.kind === 'search' ? 'search' : 'read');
    else switch (descriptor.kind) {
      case 'file': kinds.add(descriptor.action === 'read' ? 'read' : 'edit'); break;
      case 'fileChange': kinds.add('edit'); break;
      case 'search': kinds.add('search'); break;
      case 'web': kinds.add('web'); break;
      case 'command': kinds.add('command'); break;
      case 'task': case 'collab': kinds.add('delegate'); break;
      case 'todo': kinds.add('plan'); break;
      default: kinds.add('tools');
    }
  }
  return { kinds: [...kinds], toolCount: calls.size, failedCount: failed.size, running, thinking, latestTool, runningTool };
}

/** Prose and recovery cards are boundaries, never extracted to a separate list.
 * Keys follow the preceding visible boundary, remaining stable across lazy hydration. */
export function segmentTeammateWork<T extends { key: string }>(
  items: readonly T[], isActivity: (item: T) => boolean,
): Array<{ kind: 'work'; key: string; items: T[] } | { kind: 'content'; key: string; item: T }> {
  const result: Array<{ kind: 'work'; key: string; items: T[] } | { kind: 'content'; key: string; item: T }> = [];
  let pending: T[] = [];
  let anchor = 'start';
  const flush = () => {
    if (pending.length) result.push({ kind: 'work', key: `segment:${anchor}`, items: pending });
    pending = [];
  };
  for (const item of items) {
    if (isActivity(item)) pending.push(item);
    else { flush(); result.push({ kind: 'content', key: item.key, item }); anchor = item.key; }
  }
  flush();
  return result;
}

/**
 * Rhythm bar of a work fold: one tick per step, its height saying how much the step changes —
 * thinking (1), looking (2: read, search, list, fetch), acting (3: commands and other tools) or
 * editing files (4). Failed steps are marked so the bar can draw them in the error color.
 * Clusters are the fold's phases: a phase is one activity group, introduced by its narration.
 */
export type WorkBeatLevel = 1 | 2 | 3 | 4;

export interface WorkBeat {
  level: WorkBeatLevel;
  error: boolean;
}

/** The strip never draws more ticks than this; longer runs share ticks between neighbours. */
export const WORK_RHYTHM_MAX_BEATS = 40;

const LOOKING_COMMAND_ACTIONS: ReadonlySet<string> = new Set([
  'read', 'list', 'search', 'inspect', 'inspectRepository', 'inspectEnvironment', 'fetch',
]);

function beatLevelForDescriptor(descriptor: ToolUseDescriptor, intentOverride?: CommandIntent): WorkBeatLevel {
  switch (descriptor.kind) {
    case 'file':
      return descriptor.action === 'read' ? 2 : 4;
    case 'fileChange':
      return 4;
    case 'search':
    case 'web':
      return 2;
    case 'command': {
      const action = (intentOverride ?? descriptor.intent)?.action;
      return action && LOOKING_COMMAND_ACTIONS.has(action) ? 2 : 3;
    }
    default:
      return 3;
  }
}

interface ClassifiedWorkStep {
  beat: WorkBeat;
  /** The message a jump to this step lands on. */
  stepId: string;
  /** Present for tool steps; a split Codex action carries its own intent. */
  descriptor?: ToolUseDescriptor;
  completed?: boolean;
  thought?: string;
}

function classifyWorkStep(step: WorkStep): ClassifiedWorkStep {
  if (step.kind === 'thinking') {
    return {
      beat: { level: 1, error: false },
      stepId: step.key,
      thought: 'content' in step ? step.content : step.text,
    };
  }
  if ('message' in step) {
    const source = describeToolUse(step.message.toolName ?? '', step.message.toolInput);
    const descriptor = source.kind === 'command' && step.intentOverride
      ? { ...source, intent: step.intentOverride }
      : source;
    const state = resolveWorkStepState(step, source);
    return {
      beat: {
        level: step.exploration ? 2 : beatLevelForDescriptor(source, step.intentOverride),
        error: state === 'error',
      },
      stepId: step.message.clientId,
      descriptor,
      completed: state === 'completed',
    };
  }
  const state = resolveWorkStepState(step);
  return {
    beat: { level: beatLevelForDescriptor(step.descriptor), error: state === 'error' },
    stepId: step.descriptor.kind === 'command' ? step.key.replace(/:action:\d+$/, '') : step.key,
    descriptor: step.descriptor,
    completed: state === 'completed',
  };
}

/** Classifies one projected step (or a Host-projected running line) for the rhythm bar. */
export function workBeatForStep(step: WorkStep): WorkBeat {
  return classifyWorkStep(step).beat;
}

/**
 * What one phase of a fold did: the facts behind a rhythm cluster's hover card and the fold's
 * overview line. Derived from the same steps and the same failure rule as the ticks, so the
 * numbers always match what the strip draws.
 */
export interface WorkPhaseSummary {
  /** One beat per step, in order. */
  beats: WorkBeat[];
  /** Steps per tick level: thinking (1), looking (2), acting (3), editing (4). */
  counts: Record<WorkBeatLevel, number>;
  failedCount: number;
  /** First failed step: the message to open and the tool to name. */
  firstFailure?: { stepId: string; descriptor: ToolUseDescriptor };
  /** First step, where a jump to the phase lands. */
  firstStepId?: string;
  /** Names of the files the phase edited, created or deleted, first touch first. */
  editedFiles: Array<{ path: string; fileName: string }>;
  /** The phase's first visible thought, for a phase that has no narration. */
  firstThought?: string;
}

function editedFilesOf(descriptor: ToolUseDescriptor): Array<{ path: string; fileName: string }> {
  if (descriptor.kind === 'file') {
    return descriptor.action === 'read' ? [] : [{ path: descriptor.filePath, fileName: descriptor.fileName }];
  }
  if (descriptor.kind !== 'fileChange') return [];
  return descriptor.changes.map((change) => ({
    path: change.movePath ?? change.path,
    fileName: change.moveFileName ?? change.fileName,
  }));
}

export function summarizeWorkPhase(steps: readonly WorkStep[]): WorkPhaseSummary {
  const summary: WorkPhaseSummary = {
    beats: [],
    counts: { 1: 0, 2: 0, 3: 0, 4: 0 },
    failedCount: 0,
    editedFiles: [],
  };
  const editedPaths = new Set<string>();
  for (const step of steps) {
    const { beat, stepId, descriptor, completed, thought } = classifyWorkStep(step);
    summary.beats.push(beat);
    summary.counts[beat.level] += 1;
    summary.firstStepId ??= stepId;
    if (thought) summary.firstThought ??= thought;
    if (!descriptor) continue;
    if (beat.error) {
      summary.failedCount += 1;
      summary.firstFailure ??= { stepId, descriptor };
    }
    if (!completed) continue;
    for (const file of editedFilesOf(descriptor)) {
      const identity = file.path || file.fileName;
      if (!file.fileName || editedPaths.has(identity)) continue;
      editedPaths.add(identity);
      summary.editedFiles.push(file);
    }
  }
  return summary;
}

/** The whole fold as one summary: what the overview line counts and what a merged strip shows. */
export function mergeWorkPhaseSummaries(phases: readonly WorkPhaseSummary[]): WorkPhaseSummary {
  const total: WorkPhaseSummary = {
    beats: [],
    counts: { 1: 0, 2: 0, 3: 0, 4: 0 },
    failedCount: 0,
    editedFiles: [],
  };
  const editedPaths = new Set<string>();
  for (const phase of phases) {
    total.beats.push(...phase.beats);
    for (const level of [1, 2, 3, 4] as const) total.counts[level] += phase.counts[level];
    total.failedCount += phase.failedCount;
    total.firstFailure ??= phase.firstFailure;
    total.firstStepId ??= phase.firstStepId;
    total.firstThought ??= phase.firstThought;
    for (const file of phase.editedFiles) {
      const identity = file.path || file.fileName;
      if (editedPaths.has(identity)) continue;
      editedPaths.add(identity);
      total.editedFiles.push(file);
    }
  }
  return total;
}

function keepInlineLinkLabels(line: string): string {
  const parts: string[] = [];
  let copiedThrough = 0;
  let searchFrom = 0;
  while (searchFrom < line.length) {
    const labelStart = line.indexOf('[', searchFrom);
    if (labelStart === -1) break;
    const labelEnd = line.indexOf(']', labelStart + 1);
    if (labelEnd === -1) break;
    searchFrom = labelEnd + 1;
    if (line[searchFrom] !== '(') continue;
    const destinationEnd = line.indexOf(')', searchFrom + 1);
    if (destinationEnd === -1) break;
    const linkStart = labelStart > copiedThrough && line[labelStart - 1] === '!' ? labelStart - 1 : labelStart;
    parts.push(line.slice(copiedThrough, linkStart), line.slice(labelStart + 1, labelEnd));
    copiedThrough = destinationEnd + 1;
    searchFrom = copiedThrough;
  }
  if (parts.length === 0) return line;
  parts.push(line.slice(copiedThrough));
  return parts.join('');
}

function stripHeadlineFormatting(text: string): string {
  return keepInlineLinkLabels(text)
    .replace(/(?<![\w*])\*\*(?![\s.*])([^*]*[^\s*])\*\*(?![\w*]|\.\w)/g, '$1')
    .replace(/(?<!\w)__(?![\s._])([^_]*[^\s_])__(?!\w|\.\w)/g, '$1')
    .replace(/(?<!~)~~(?![\s~])([^~]*[^\s~])~~(?!~)/g, '$1')
    .replace(/(?<![\w*])\*(?![\s.*])([^*]*[^\s*])\*(?![\w*]|\.\w)/g, '$1');
}

function plainHeadlineText(line: string): string {
  const parts = line.split(/(`+)/);
  if (parts.length === 1) return stripHeadlineFormatting(line);
  const nearestFence = new Map<number, number>();
  const closeAt = new Map<number, number>();
  for (let index = parts.length - 2; index > 0; index -= 2) {
    const width = parts[index].length;
    const closer = nearestFence.get(width);
    if (closer !== undefined) closeAt.set(index, closer);
    nearestFence.set(width, index);
  }

  const codeSpans: string[] = [];
  const protectedParts: string[] = [];
  let proseStart = 0;
  for (let index = 1; index < parts.length; index += 2) {
    const closer = closeAt.get(index);
    if (closer === undefined) continue;
    protectedParts.push(parts.slice(proseStart, index).join('').replaceAll('\uFFFC', '\uFFFC\uFFFC'));
    protectedParts.push('\uFFFC' + codeSpans.length + '\uFFFC');
    codeSpans.push(parts.slice(index + 1, closer).join('').trim());
    proseStart = closer + 1;
    index = closer;
  }
  protectedParts.push(parts.slice(proseStart).join('').replaceAll('\uFFFC', '\uFFFC\uFFFC'));
  return stripHeadlineFormatting(protectedParts.join('')).replace(
    /\uFFFC(?:\uFFFC|(\d+)\uFFFC)/g,
    (_, index: string | undefined) => index === undefined ? '\uFFFC' : codeSpans[Number(index)],
  );
}

/**
 * A phase's narration as one plain line for the rhythm card's title: its first line of prose with
 * Markdown marks removed. Code fences and rules are skipped; an empty result means no title.
 * `maxColumns` caps the line by display width (a CJK character counts as two columns), so the
 * card holds about two lines in any language without clipping its text.
 */
export function narrationHeadline(markdown: string, maxColumns = 84): string {
  let fenced = false;
  let line = '';
  for (const raw of markdown.split('\n')) {
    const candidate = raw.trim();
    if (candidate.startsWith('```') || candidate.startsWith('~~~')) {
      fenced = !fenced;
      continue;
    }
    if (fenced || !candidate || /^([-*_]\s*){3,}$/.test(candidate)) continue;
    line = candidate;
    break;
  }
  const plain = plainHeadlineText(line.replace(/^(#{1,6}|>|[-*+]|\d+[.)])\s+/, ''))
    .replace(/\s+/g, ' ')
    .trim();
  return clipToColumns(plain, maxColumns);
}

/** Cuts text to a display width, counting a CJK character as two columns, and marks the cut. */
export function clipToColumns(text: string, maxColumns: number): string {
  let columns = 0;
  let kept = '';
  for (const char of text) {
    columns += (char.codePointAt(0) ?? 0) >= 0x2e80 ? 2 : 1;
    if (columns > maxColumns) return `${kept.trimEnd()}…`;
    kept += char;
  }
  return text;
}

/** Merges neighbouring steps into `count` ticks: the strongest step sets the height, any failure marks it. */
function sampleBeats(beats: readonly WorkBeat[], count: number): WorkBeat[] {
  const sampled: WorkBeat[] = [];
  for (let index = 0; index < count; index += 1) {
    const from = Math.floor((index * beats.length) / count);
    const to = Math.max(from + 1, Math.floor(((index + 1) * beats.length) / count));
    let level: WorkBeatLevel = 1;
    let error = false;
    for (let at = from; at < to; at += 1) {
      level = Math.max(level, beats[at].level) as WorkBeatLevel;
      error ||= beats[at].error;
    }
    sampled.push({ level, error });
  }
  return sampled;
}

/**
 * Lays out a fold's rhythm: one cluster per group of steps, one tick per step. Past `maxBeats`
 * steps every group keeps at least one tick and the remaining budget goes by size (largest
 * remainder first), so the strip never exceeds `maxBeats` ticks; with more groups than ticks
 * all steps share one cluster.
 */
export function buildWorkRhythm(
  groups: readonly (readonly WorkBeat[])[],
  maxBeats: number = WORK_RHYTHM_MAX_BEATS,
): WorkBeat[][] {
  const clusters = groups.filter((beats) => beats.length > 0);
  const total = clusters.reduce((sum, beats) => sum + beats.length, 0);
  if (total === 0) return [];
  const cap = Math.max(1, Math.floor(maxBeats));
  if (total <= cap) return clusters.map((beats) => [...beats]);
  if (clusters.length > cap) return [sampleBeats(clusters.flat(), cap)];
  const spare = cap - clusters.length;
  const shares = clusters.map((beats) => ((beats.length - 1) * spare) / (total - clusters.length));
  const counts = shares.map((share) => 1 + Math.floor(share));
  let left = cap - counts.reduce((sum, count) => sum + count, 0);
  const byRemainder = shares
    .map((share, index) => ({ index, remainder: share - Math.floor(share) }))
    .sort((a, b) => b.remainder - a.remainder);
  for (const { index } of byRemainder) {
    if (left <= 0) break;
    if (counts[index] >= clusters[index].length) continue;
    counts[index] += 1;
    left -= 1;
  }
  return clusters.map((beats, index) => sampleBeats(beats, Math.min(beats.length, counts[index])));
}

export function teammateWorkSummaryText(
  summary: TeammateWorkSummary,
  active: boolean,
  t: (key: string, options?: { count?: number }) => string,
  wording?: ToolRowWording,
): string {
  const prefix = 'chat.teammateProcess.';
  // A failed attempt is not a failed turn. Keep errors in the original records;
  // the summary describes the current action, not an accumulating error counter.
  const tool = active ? summary.runningTool ?? summary.latestTool : summary.latestTool;
  if (tool) return formatToolRowText(tool, wording).label;
  const state = active && summary.running ? 'running' : 'done';
  const actions = summary.kinds.map(kind => t(`${prefix}actions.${state}.${kind}`));
  const text = actions.length ? actions.join(t(`${prefix}separator`))
    : t(`${prefix}${active ? 'thinking' : summary.thinking ? 'thought' : 'worked'}`);
  return text;
}
