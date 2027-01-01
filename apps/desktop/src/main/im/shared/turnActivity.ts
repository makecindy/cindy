import type { StreamingPlanItem, StreamingPlanSnapshot } from '@cindy/im';
import { imText } from './imText';
import { summarizeToolUseText } from '@cindy/maker-shared/message-presentation';
import {
  createLivePlanTracker,
  isAgentPlanToolName,
  type LivePlanTracker,
  type MessageRenderSourceMessageLike,
} from '@cindy/maker-shared/message-render';
import { tokenizeThinkingText } from '@cindy/maker-shared/thinking-text';
import { RATE_SAMPLE_FRESH_MS, readTokenSpeedSnapshot, tokenSpeedSampleAt } from '@cindy/maker-shared/usage-format';

export const MAX_VISIBLE_STEPS = 5;

const STEP_LABEL_MAX = 80;

export const MAX_RECORD_STEPS = 50;

export const MAX_VISIBLE_PLAN_ITEMS = 8;

export const MAX_RECORD_PLAN_ITEMS = 20;

export type TurnActivityPlanItem = StreamingPlanItem;

export interface TurnActivityStep {
  key: string;
  kind: 'thinking' | 'tool';
  label: string;
}

export interface TurnActivityState {
  recentSteps: TurnActivityStep[];
  totalSteps: number;
  plan: TurnActivityPlanItem[];
  startedAt: number;
  writing: boolean;
  notice: string | null;
  interactionNotice: string | null;
  tokenRate: number | null;
}

interface TurnActivityInternalState {
  seenKeys: Set<string>;
  thinkingTextByBlockId: Map<string, string>;
  sequence: number;
  history: TurnActivityStep[];
  planTracker: LivePlanTracker;
}

const internalStateByActivity = new WeakMap<TurnActivityState, TurnActivityInternalState>();

function getInternalState(activity: TurnActivityState): TurnActivityInternalState {
  const internal = internalStateByActivity.get(activity);
  if (!internal) throw new Error('Turn activity must be created with createTurnActivity()');
  return internal;
}

export function createTurnActivity(startedAt: number): TurnActivityState {
  const activity: TurnActivityState = {
    recentSteps: [],
    totalSteps: 0,
    plan: [],
    startedAt,
    writing: false,
    notice: null,
    interactionNotice: null,
    tokenRate: null,
  };
  internalStateByActivity.set(activity, {
    seenKeys: new Set(),
    thinkingTextByBlockId: new Map(),
    sequence: 0,
    history: [],
    planTracker: createLivePlanTracker(),
  });
  return activity;
}

function truncate(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

function safePlanLineText(text: string): string {
  const noFence = text.replace(/`{3,}/g, "'''");
  return (noFence.match(/`/g)?.length ?? 0) % 2 === 1 ? noFence.replace(/`/g, "'") : noFence;
}

function safeBoldText(text: string): string {
  return safePlanLineText(text).replace(/`/g, "'").replace(/\*/g, '∗');
}

function syncPlanState(activity: TurnActivityState, internal: TurnActivityInternalState): void {
  const todos = internal.planTracker.getPlan();
  activity.plan = todos
    ? todos
        .map((item) => ({
          content: truncate(item.content, STEP_LABEL_MAX),
          status: item.status,
        }))
        .filter((item) => item.content.length > 0)
    : [];
}

export function seedActivityPlanHistory(
  activity: TurnActivityState,
  messages: readonly MessageRenderSourceMessageLike[],
): void {
  const internal = getInternalState(activity);
  internal.planTracker.seedFromMessages(messages);
  syncPlanState(activity, internal);
}

export function applyToolResultToActivity(
  activity: TurnActivityState,
  toolUseId: string | undefined,
  resultText: string,
): boolean {
  const internal = getInternalState(activity);
  if (!internal.planTracker.applyToolResult(toolUseId, resultText)) return false;
  syncPlanState(activity, internal);
  activity.writing = false;
  clearNotice(activity);
  return true;
}

export function applyPlanTerminalSnapshot(activity: TurnActivityState, plan: unknown): boolean {
  const internal = getInternalState(activity);
  if (!internal.planTracker.applyTerminalSnapshot(plan)) return false;
  syncPlanState(activity, internal);
  return true;
}

function appendStep(activity: TurnActivityState, step: TurnActivityStep): boolean {
  const internal = getInternalState(activity);
  if (internal.seenKeys.has(step.key)) return false;
  internal.seenKeys.add(step.key);
  activity.totalSteps += 1;
  activity.recentSteps.push(step);
  if (activity.recentSteps.length > MAX_VISIBLE_STEPS) activity.recentSteps.shift();
  internal.history.push(step);
  if (internal.history.length > MAX_RECORD_STEPS) internal.history.shift();
  return true;
}

export function setActivityNotice(activity: TurnActivityState, notice: string | null): boolean {
  const next = notice && notice.trim().length > 0 ? truncate(notice, STEP_LABEL_MAX) : null;
  if (activity.notice === next) return false;
  activity.notice = next;
  return true;
}

export function setInteractionNotice(
  activity: TurnActivityState,
  notice: string | null,
): boolean {
  const next = notice && notice.trim().length > 0 ? truncate(notice, STEP_LABEL_MAX) : null;
  if (activity.interactionNotice === next) return false;
  activity.interactionNotice = next;
  return true;
}

export function setActivityTokenRate(activity: TurnActivityState, rate: number | null): boolean {
  const next = rate !== null && Number.isFinite(rate) && rate > 0 ? Math.round(rate) : null;
  if (activity.tokenRate === next) return false;
  activity.tokenRate = next;
  return true;
}

export function applyStatusTokenRate(activity: TurnActivityState, data: unknown): boolean {
  return setActivityTokenRate(activity, tokenRateFromStatus(data, activity.tokenRate));
}

export function tokenRateFromStatus(data: unknown, previous: number | null): number | null {
  if (!data || typeof data !== 'object') return previous;
  const record = data as { generationReliable?: unknown; tokenSpeed?: unknown };
  if (record.generationReliable === false) return null;
  const speed = readTokenSpeedSnapshot(record.tokenSpeed);
  if (speed?.measurement) {
    const reading = speed.measurement.latest;
    const now = Date.now();
    const sampleAt = tokenSpeedSampleAt(speed, now);
    return reading && sampleAt !== undefined && now - sampleAt < RATE_SAMPLE_FRESH_MS
      ? Math.round(reading.rate) : null;
  }
  if (!speed || speed.rate <= 0) return previous;
  return Math.round(speed.rate);
}

export function clearRunningIndicators(activity: TurnActivityState): void {
  activity.notice = null;
  activity.tokenRate = null;
}

function clearNotice(activity: TurnActivityState): void {
  activity.notice = null;
}

export function formatToolStep(toolName: string, input: unknown): string {
  return truncate(summarizeToolUseText(toolName, input).label || toolName, STEP_LABEL_MAX);
}

export function pushToolStep(
  activity: TurnActivityState,
  toolName: string,
  input: unknown,
  toolUseId?: string,
): boolean {
  const internal = getInternalState(activity);
  if (isAgentPlanToolName(toolName)) {
    if (!internal.planTracker.applyToolUse(toolName, input, toolUseId)) return false;
    syncPlanState(activity, internal);
    activity.writing = false;
    clearNotice(activity);
    return true;
  }
  const key = toolUseId ? `tool:${toolUseId}` : `tool:auto:${++internal.sequence}`;
  if (internal.seenKeys.has(key)) return false;
  activity.writing = false;
  clearNotice(activity);
  return appendStep(activity, {
    key,
    kind: 'tool',
    label: formatToolStep(toolName, input),
  });
}

function thinkingPlainText(value: string): string {
  return tokenizeThinkingText(value)
    .map((token) => token.value)
    .join('')
    .replace(/\*\*/g, '');
}

export function formatThinkingStep(value: string): string {
  return truncate(thinkingPlainText(value), STEP_LABEL_MAX);
}

export function pushThinkingStep(activity: TurnActivityState, data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const record = data as Record<string, unknown>;
  if (record.stage === 'redacted') return false;
  const text = typeof record.text === 'string' ? record.text : '';
  const blockId = typeof record.blockId === 'string' && record.blockId
    ? record.blockId
    : 'current';
  const internal = getInternalState(activity);
  const previous = internal.thinkingTextByBlockId.get(blockId) ?? '';
  const next = record.stage === 'final' ? text : `${previous}${text}`;
  if (next === previous) return false;
  internal.thinkingTextByBlockId.set(blockId, next);

  const label = formatThinkingStep(next);
  if (!label) return false;
  const key = `thinking:${blockId}`;
  const existing = activity.recentSteps.find((step) => step.key === key);
  if (existing) {
    activity.writing = false;
    clearNotice(activity);
    existing.label = label;
    return true;
  }
  if (internal.seenKeys.has(key)) return false;
  activity.writing = false;
  clearNotice(activity);
  return appendStep(activity, { key, kind: 'thinking', label });
}

export function markActivityWriting(activity: TurnActivityState): void {
  activity.writing = true;
  clearNotice(activity);
}

function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  return `${min}m${sec % 60 ? `${sec % 60}s` : ''}`;
}

export function buildPlanSnapshot(
  activity: TurnActivityState,
  options?: { maxVisible?: number },
): StreamingPlanSnapshot | null {
  const total = activity.plan.length;
  if (total === 0) return null;
  const maxVisible = Math.max(1, options?.maxVisible ?? MAX_VISIBLE_PLAN_ITEMS);
  const completed = activity.plan.filter((item) => item.status === 'completed').length;
  const activeIndex = activity.plan.findIndex((item) => item.status === 'in_progress');
  const activeItem = activeIndex >= 0 ? activity.plan[activeIndex] : undefined;
  const summary = activeItem?.content ?? activity.plan.find((item) => item.status === 'pending')?.content ?? activity.plan[total - 1]?.content ?? '';
  const title = summary ? `${completed}/${total} · ${summary}` : `${completed}/${total}`;

  let start = 0;
  let end = total;
  if (total > maxVisible) {
    const focusIndex =
      activeIndex >= 0 ? activeIndex : activity.plan.findIndex((item) => item.status === 'pending');
    start =
      focusIndex < 0
        ? total - maxVisible
        : Math.max(0, Math.min(focusIndex - 2, total - maxVisible));
    end = start + maxVisible;
  }
  const omittedBefore = start;
  const omittedAfter = total - end;
  return {
    title,
    items: activity.plan.slice(start, end).map((item) => ({ ...item })),
    ...(omittedBefore > 0
      ? {
          omittedBefore,
          omittedBeforeLabel: imText('imBot.text.shared.activity.planOmittedBefore', {
            count: omittedBefore,
          }),
        }
      : {}),
    ...(omittedAfter > 0
      ? {
          omittedAfter,
          omittedAfterLabel: imText('imBot.text.shared.activity.planOmittedAfter', {
            count: omittedAfter,
          }),
        }
      : {}),
  };
}

export function renderPlanMarkdown(plan: StreamingPlanSnapshot): string {
  const lines = [`**${safeBoldText(plan.title)}**`];
  if (plan.omittedBefore && plan.omittedBefore > 0 && plan.omittedBeforeLabel) {
    lines.push(plan.omittedBeforeLabel);
  }
  for (const item of plan.items) {
    if (item.status === 'completed') {
      lines.push(`☑ ${safePlanLineText(item.content)}`);
    } else if (item.status === 'in_progress') {
      lines.push(`◉ **${safeBoldText(item.content)}**`);
    } else {
      lines.push(`○ ${safePlanLineText(item.content)}`);
    }
  }
  if (plan.omittedAfter && plan.omittedAfter > 0 && plan.omittedAfterLabel) {
    lines.push(plan.omittedAfterLabel);
  }
  return lines.join('\n');
}

export function renderActivity(
  activity: TurnActivityState,
  now: number,
  options?: { includePlan?: boolean },
): string {
  const includePlan = options?.includePlan ?? true;
  const plan = includePlan ? buildPlanSnapshot(activity) : null;
  const hasRolling =
    activity.totalSteps > 0 || activity.notice !== null || activity.interactionNotice !== null;
  if (!plan && !hasRolling) return '';

  let rollingText = '';
  if (hasRolling) {
    const elapsed = formatElapsed(now - activity.startedAt);
    const rate = activity.tokenRate !== null ? ` · ${activity.tokenRate} tok/s` : '';
    const lines = [
      activity.totalSteps > 0
        ? imText('imBot.text.shared.activity.workingSteps', { count: activity.totalSteps, elapsed, rate })
        : imText('imBot.text.shared.activity.working', { elapsed, rate }),
    ];
    const last = activity.recentSteps.length - 1;
    activity.recentSteps.forEach((step, index) => {
      const isTail =
        index === last &&
        !activity.writing &&
        activity.notice === null &&
        activity.interactionNotice === null;
      const marker = isTail ? '▸' : '✓';
      const prefix = step.kind === 'thinking' ? '✦ ' : '';
      lines.push(`> ${marker} ${prefix}${step.label}`);
    });
    if (activity.notice !== null) lines.push(`> ⏳ ${activity.notice}`);
    if (activity.interactionNotice !== null) lines.push(`> ⏳ ${activity.interactionNotice}`);
    rollingText = lines.join('\n');
  }

  if (plan && rollingText) {
    return `${renderPlanMarkdown(plan)}\n\n---\n${rollingText}`;
  }
  if (plan) return renderPlanMarkdown(plan);
  return rollingText;
}

export interface TurnActivityRecord {
  title: string;
  lines: string[];
  plan?: StreamingPlanSnapshot;
}

export function buildActivityRecord(
  activity: TurnActivityState,
  now: number,
): TurnActivityRecord | null {
  const plan = buildPlanSnapshot(activity, { maxVisible: MAX_RECORD_PLAN_ITEMS });
  if (activity.totalSteps === 0 && !plan) return null;
  const elapsed = formatElapsed(now - activity.startedAt);
  if (activity.totalSteps === 0 && plan) {
    const completed = activity.plan.filter((item) => item.status === 'completed').length;
    return {
      title: imText('imBot.text.shared.activity.planRecordTitle', {
        completed,
        total: activity.plan.length,
        elapsed,
      }),
      lines: [],
      plan,
    };
  }
  const { history } = getInternalState(activity);
  const lines = history.map((step) => `✓ ${step.kind === 'thinking' ? '✦ ' : ''}${step.label}`);
  const earlier = activity.totalSteps - history.length;
  if (earlier > 0) lines.unshift(imText('imBot.text.shared.activity.earlierSteps', { count: earlier }));
  if (plan) {
    const completed = activity.plan.filter((item) => item.status === 'completed').length;
    return {
      title: imText('imBot.text.shared.activity.recordTitleWithPlan', {
        completed,
        total: activity.plan.length,
        count: activity.totalSteps,
        elapsed,
      }),
      lines,
      plan,
    };
  }
  return {
    title: imText('imBot.text.shared.activity.recordTitle', {
      count: activity.totalSteps,
      elapsed,
    }),
    lines,
  };
}
