import type { RateMark } from './runningTokenRateHistory.js';

/**
 * How one finished turn ran, kept with its usage details so the chart shown
 * while it ran can be shown again afterwards. Display only.
 *
 * Both series sit on the turn's generation-time axis (model time, without tool
 * runs and waits) and are capped by the host, so the size does not grow with
 * the length of the turn.
 */
export interface GenerationTrace {
  /** Generation time the turn covered. */
  durationMs: number;
  /** Model requests the turn made. */
  requests: number;
  /** Speed readings: `[atMs, tokensPerSecond]`. */
  speed: Array<[number, number]>;
  /** Chart positions whose speed is the settled average of one request. */
  requestRateTimes?: number[];
  /**
   * Finished requests: `[atMs, thinkingTokens, requests]`. `thinkingTokens` is -1
   * when the provider reported no split; `requests` is above 1 once the host
   * merged neighbours to stay within its cap.
   */
  marks: Array<[number, number, number]>;
  /**
   * Output tokens, reasoning included, of the requests that reported a reasoning
   * split: what the turn's reasoning is a share of. 0 when none did.
   */
  reportedOutputTokens: number;
  /**
   * Whole-turn reasoning tokens reported by the provider when per-request splits
   * were unavailable for some or all steps (for example, ACP `PromptResponse.usage`).
   * Omitted when per-request `marks` already carry the complete split.
   */
  reportedThinkingTokens?: number;
}

const MAX_TRACE_ENTRIES = 512;

function finiteAtLeast(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min;
}

/** Parse a trace from an agent event or persisted message data; anything malformed drops it whole. */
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

/**
 * Total provider-reported reasoning tokens of a trace, or null when the
 * provider reported no reasoning split for this turn.
 */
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

/** Whether a stored trace has a speed curve or per-request reasoning strokes to draw. */
export function traceHasPlot(trace: GenerationTrace): boolean {
  return trace.speed.length > 1 || Boolean(trace.requestRateTimes?.length) || trace.marks.some((mark) => mark[1] >= 0);
}

/**
 * Whether a stored trace has anything worth displaying at the top of usage details:
 * a speed curve, per-request reasoning strokes, or a provider-reported turn reasoning share.
 */
export function traceHasChart(trace: GenerationTrace): boolean {
  return traceHasPlot(trace) || traceThinkingTokens(trace) !== null;
}

/** The marks of a stored trace in the shape the live chart keeps them. */
export function traceRateMarks(trace: GenerationTrace): RateMark[] {
  return trace.marks.map(([durationMs, thinkingTokens, requests]) => ({
    durationMs,
    thinkingTokens: thinkingTokens < 0 ? null : thinkingTokens,
    requests,
  }));
}

/** One drawn stroke: the requests that finished within one slice of the time axis. */
export interface ThinkingColumn {
  /** Slice position, 0-based from the left. */
  column: number;
  /** Reasoning tokens of those requests; null when none of them reported a split. */
  thinkingTokens: number | null;
}

/**
 * Group marks into at most `columns` equal slices of `[fromMs, toMs]`, so a turn
 * of any length draws at a fixed width. Marks outside the range are not drawn.
 */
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

/**
 * Stroke length for a reasoning amount. Square-root scaled so one very long
 * think does not flatten the rest; a request that reported none still leaves
 * `floor`, so a run of answers given without thinking stays visible.
 */
export function thinkingStrokeLength(tokens: number, maxTokens: number, maxLength: number, floor: number): number {
  if (!(tokens > 0) || !(maxTokens > 0)) return floor;
  return Math.max(floor, Math.sqrt(Math.min(tokens, maxTokens) / maxTokens) * maxLength);
}

/**
 * Reasoning as a share of output, for display: the one number that compares
 * across turns of different lengths. Null when there is no output to divide by.
 */
export function formatThinkingShare(thinkingTokens: number, outputTokens: number): string | null {
  if (!(outputTokens > 0) || !(thinkingTokens >= 0)) return null;
  const percent = Math.min(100, (thinkingTokens / outputTokens) * 100);
  // A sliver of reasoning is not none: keep it apart from a true zero.
  if (percent > 0 && percent < 1) return '<1%';
  return `${Math.round(percent)}%`;
}
