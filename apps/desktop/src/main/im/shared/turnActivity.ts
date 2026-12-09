import { imText } from './imText';
import { summarizeToolUseText } from '@cindy/maker-shared/message-presentation';
import { tokenizeThinkingText } from '@cindy/maker-shared/thinking-text';
import { RATE_SAMPLE_FRESH_MS, readTokenSpeedSnapshot, tokenSpeedSampleAt } from '@cindy/maker-shared/usage-format';

export const MAX_VISIBLE_STEPS = 5;

const STEP_LABEL_MAX = 80;

export const MAX_RECORD_STEPS = 50;

export interface TurnActivityStep {
  key: string;
  kind: 'thinking' | 'tool';
  label: string;
}

export interface TurnActivityState {
  recentSteps: TurnActivityStep[];
  totalSteps: number;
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
  });
  return activity;
}

function truncate(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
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

export function renderActivity(activity: TurnActivityState, now: number): string {
  if (activity.totalSteps === 0 && activity.notice === null && activity.interactionNotice === null)
    return '';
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
  return lines.join('\n');
}

export interface TurnActivityRecord {
  title: string;
  lines: string[];
}

export function buildActivityRecord(
  activity: TurnActivityState,
  now: number,
): TurnActivityRecord | null {
  if (activity.totalSteps === 0) return null;
  const { history } = getInternalState(activity);
  const lines = history.map((step) => `✓ ${step.kind === 'thinking' ? '✦ ' : ''}${step.label}`);
  const earlier = activity.totalSteps - history.length;
  if (earlier > 0) lines.unshift(imText('imBot.text.shared.activity.earlierSteps', { count: earlier }));
  return {
    title: imText('imBot.text.shared.activity.recordTitle', {
      count: activity.totalSteps,
      elapsed: formatElapsed(now - activity.startedAt),
    }),
    lines,
  };
}
