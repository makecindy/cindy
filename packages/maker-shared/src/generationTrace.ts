import type { RateMark } from './runningTokenRateHistory.js';

export interface GenerationTrace {
  durationMs: number;
  requests: number;
  speed: Array<[number, number]>;
  requestRateTimes?: number[];
  marks: Array<[number, number, number]>;
  reportedOutputTokens: number;
  reportedThinkingTokens?: number;
}

const MAX_TRACE_ENTRIES = 512;

function finiteAtLeast(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min;
}

export function normalizeGenerationTrace(value: unknown): GenerationTrace | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (!finiteAtLeast(raw.durationMs, 0) || !finiteAtLeast(raw.requests, 1)) return undefined;
  if (!Array.isArray(raw.speed) || !Array.isArray(raw.marks)) return undefined;
  if (raw.speed.length > MAX_TRACE_ENTRIES || raw.marks.length > MAX_TRACE_ENTRIES) return undefined;
  const speed: GenerationTrace['speed'] = [];
  for (const entry of raw.speed) {
    if (!Array.isArray(entry) || !finiteAtLeast(entry[0], 0) || !finiteAtLeast(entry[1], 0)) return undefined;
    speed.push([entry[0], entry[1]]);
  }
  const marks: GenerationTrace['marks'] = [];
  for (const entry of raw.marks) {
    if (!Array.isArray(entry) || !finiteAtLeast(entry[0], 0) || !finiteAtLeast(entry[1], -1) ||
      !finiteAtLeast(entry[2], 1)) return undefined;
    marks.push([entry[0], entry[1], Math.floor(entry[2])]);
  }
  if (marks.length === 0) return undefined;
  const reportedOutputTokens = finiteAtLeast(raw.reportedOutputTokens, 0) ? raw.reportedOutputTokens : 0;
  const rawReportedThinking = finiteAtLeast(raw.reportedThinkingTokens, 0)
    ? Math.floor(raw.reportedThinkingTokens)
    : undefined;
  const reportedThinkingTokens = rawReportedThinking !== undefined && reportedOutputTokens > 0
    ? Math.min(reportedOutputTokens, rawReportedThinking)
    : undefined;
  return {
    durationMs: raw.durationMs,
    requests: Math.floor(raw.requests),
    speed,
    ...(Array.isArray(raw.requestRateTimes) && raw.requestRateTimes.length <= speed.length &&
      raw.requestRateTimes.every(t => finiteAtLeast(t, 0))
      ? { requestRateTimes: raw.requestRateTimes as number[] } : {}),
    marks,
    reportedOutputTokens,
    ...(reportedThinkingTokens !== undefined ? { reportedThinkingTokens } : {}),
  };
}

export function traceThinkingTokens(trace: GenerationTrace): number | null {
  if (trace.reportedThinkingTokens !== undefined && trace.reportedOutputTokens > 0) {
    return Math.min(trace.reportedOutputTokens, trace.reportedThinkingTokens);
  }
  let sum = 0;
  let reported = false;
  for (const mark of trace.marks) {
    if (mark[1] >= 0) {
      sum += mark[1];
      reported = true;
    }
  }
  return reported ? sum : null;
}

export function traceHasPlot(trace: GenerationTrace): boolean {
  return trace.speed.length > 1 || Boolean(trace.requestRateTimes?.length) || trace.marks.some((mark) => mark[1] >= 0);
}

export function traceHasChart(trace: GenerationTrace): boolean {
  return traceHasPlot(trace) || traceThinkingTokens(trace) !== null;
}

export function traceRateMarks(trace: GenerationTrace): RateMark[] {
  return trace.marks.map(([durationMs, thinkingTokens, requests]) => ({
    durationMs,
    thinkingTokens: thinkingTokens < 0 ? null : thinkingTokens,
    requests,
  }));
}

export interface ThinkingColumn {
  column: number;
  thinkingTokens: number | null;
}

export function binThinkingMarks(
  marks: readonly RateMark[],
  fromMs: number,
  toMs: number,
  columns: number,
): ThinkingColumn[] {
  const span = toMs - fromMs;
  const out: ThinkingColumn[] = [];
  for (const mark of marks) {
    if (mark.durationMs < fromMs || mark.durationMs > toMs) continue;
    const column = span > 0
      ? Math.min(columns - 1, Math.floor(((mark.durationMs - fromMs) / span) * columns))
      : columns - 1;
    const last = out.at(-1);
    if (last && last.column === column) {
      if (mark.thinkingTokens !== null) last.thinkingTokens = (last.thinkingTokens ?? 0) + mark.thinkingTokens;
    } else {
      out.push({ column, thinkingTokens: mark.thinkingTokens });
    }
  }
  return out;
}

export function thinkingStrokeLength(tokens: number, maxTokens: number, maxLength: number, floor: number): number {
  if (!(tokens > 0) || !(maxTokens > 0)) return floor;
  return Math.max(floor, Math.sqrt(Math.min(tokens, maxTokens) / maxTokens) * maxLength);
}

export function formatThinkingShare(thinkingTokens: number, outputTokens: number): string | null {
  if (!(outputTokens > 0) || !(thinkingTokens >= 0)) return null;
  const percent = Math.min(100, (thinkingTokens / outputTokens) * 100);
  if (percent > 0 && percent < 1) return '<1%';
  return `${Math.round(percent)}%`;
}
