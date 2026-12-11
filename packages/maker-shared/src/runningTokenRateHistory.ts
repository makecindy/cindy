import { normalizeGenerationTrace, traceThinkingTokens, type GenerationTrace } from './generationTrace.js';

interface RateCounters {
  durationMs: number;
  outputTokens: number;
}

export interface RateSample {
  outputTokens?: number;
  durationMs: number;
  rate: number;
  kind?: SpeedReading['kind'];
}

const MIN_SAMPLE_DURATION_MS = 1000;
export const RATE_SAMPLE_FRESH_MS = 60_000;

export interface RateMark {
  durationMs: number;
  thinkingTokens: number | null;
  requests: number;
}

export interface RateHistory {
  startedAt: number | null;
  baseline: RateCounters | null;
  lastReport: RateCounters | null;
  samples: RateSample[];
  peak: number;
  latestRate: number | null;
  latestSampleAt?: number;
  hostMeasuredAt?: number;
  latestKind?: SpeedReading['kind'];
  speedOffsetMs?: number;
  speedElapsedMs?: number;
  marks?: RateMark[];
  markStartedAt?: number | null;
  markIndex?: number;
  turnThinkingTokens?: number;
  turnThinkingOutputTokens?: number;
}

export function emptyRateHistory(startedAt: number | null): RateHistory {
  return {
    startedAt,
    baseline: null,
    lastReport: null,
    samples: [],
    peak: 0,
    latestRate: null,
  };
}

const MAX_RATE_SAMPLES = 60;
const MAX_RATE_MARKS = 240;

export function recordRunningTokenRate(
  history: RateHistory,
  input: {
    startedAt: number | null;
    outputTokens: number;
    generationDurationMs: number;
    generationReliable: boolean;
    now?: number;
  },
): RateHistory {
  const { outputTokens, generationDurationMs, generationReliable } = input;
  const startedAt = input.startedAt ?? history.startedAt;
  if (history.startedAt !== startedAt) history = emptyRateHistory(history.startedAt);
  const previous = history.lastReport;
  const reset =
    history.startedAt !== startedAt ||
    (previous !== null &&
      (generationDurationMs < previous.durationMs ||
        outputTokens < previous.outputTokens));
  const current = reset
    ? {
        ...history,
        startedAt,
        peak: history.startedAt !== startedAt ? 0 : history.peak,
        baseline: null,
        lastReport: null,
        latestRate: null,
        speedOffsetMs: undefined,
        speedElapsedMs: undefined,
      }
    : history;
  if (
    !generationReliable ||
    startedAt === null ||
    !Number.isFinite(outputTokens) ||
    !Number.isFinite(generationDurationMs) ||
    outputTokens < 0 ||
    generationDurationMs < 0
  ) {
    return current.baseline || current.lastReport || current.latestRate !== null
      ? { ...current, baseline: null, lastReport: null, latestRate: null }
      : current;
  }
  if (
    previous?.durationMs === generationDurationMs &&
    previous.outputTokens === outputTokens &&
    !reset
  ) {
    return current;
  }
  const baseline = { durationMs: generationDurationMs, outputTokens };
  const observed = { ...current, lastReport: baseline };
  if (!current.baseline) {
    return { ...observed, baseline };
  }
  const durationDelta = generationDurationMs - current.baseline.durationMs;
  const tokenDelta = outputTokens - current.baseline.outputTokens;
  if (outputTokens > 0 && outputTokens === previous?.outputTokens)
    return observed;
  if (durationDelta === 0) {
    return { ...observed, baseline };
  }
  if (durationDelta < MIN_SAMPLE_DURATION_MS) return observed;
  const rate = (tokenDelta * 1000) / durationDelta;
  if (!Number.isFinite(rate)) return { ...observed, baseline };
  const samples = [
    ...current.samples.slice(-(MAX_RATE_SAMPLES - 1)),
    {
      durationMs: (current.samples.at(-1)?.durationMs ?? 0) + durationDelta,
      outputTokens,
      rate,
    },
  ];
  return {
    ...observed,
    baseline,
    samples,
    latestKind: undefined,
    peak: Math.max(current.peak, rate),
    latestRate: rate,
    latestSampleAt: input.now ?? Date.now(),
  };
}

const MAX_CACHED_SESSIONS = 20;

const rateHistoryBySession = new Map<string, RateHistory>();

export function loadCachedRateHistory(sessionKey: string): RateHistory | null {
  const cached = rateHistoryBySession.get(sessionKey);
  if (!cached) return null;
  rateHistoryBySession.delete(sessionKey);
  rateHistoryBySession.set(sessionKey, cached);
  return cached;
}

export function saveCachedRateHistory(
  sessionKey: string,
  history: RateHistory,
): void {
  if (history.samples.length === 0) return;
  rateHistoryBySession.delete(sessionKey);
  rateHistoryBySession.set(sessionKey, history);
  while (rateHistoryBySession.size > MAX_CACHED_SESSIONS) {
    const oldestKey = rateHistoryBySession.keys().next().value;
    if (oldestKey === undefined) break;
    rateHistoryBySession.delete(oldestKey);
  }
}

export function clearRateHistoryCache(): void {
  rateHistoryBySession.clear();
}

export interface SpeedReading {
  kind: 'stream' | 'request';
  rate: number;
  atMs: number;
  measuredAt: number;
}

export interface TokenSpeedSnapshot {
  measurement?: { latest: SpeedReading | null; average: number | null; sampleAgeMs?: number };
  localSampleAt?: number;

  rate: number;
  average: number;
  tokens: number;
  elapsedMs: number;
  streaming: boolean;
  peak?: number;
  totalOutputTokens?: number;
  request?: TokenSpeedRequestMark;
  trace?: GenerationTrace;
}

export interface TokenSpeedRequestMark {
  index: number;
  atMs: number;
  thinkingTokens?: number;
  outputTokens?: number;
}

function readRequestMark(value: unknown): TokenSpeedRequestMark | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const mark = value as Partial<TokenSpeedRequestMark>;
  const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  if (!finite(mark.index) || mark.index < 1 || !finite(mark.atMs)) return undefined;
  return { index: Math.floor(mark.index), atMs: mark.atMs,
    ...(finite(mark.thinkingTokens) ? { thinkingTokens: Math.floor(mark.thinkingTokens) } : {}),
    ...(finite(mark.outputTokens) ? { outputTokens: Math.floor(mark.outputTokens) } : {}) };
}

export function readTokenSpeedSnapshot(value: unknown): TokenSpeedSnapshot | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const speed = value as Partial<TokenSpeedSnapshot>;
  const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  if (!finite(speed.rate) || !finite(speed.average) || !finite(speed.tokens) ||
    !finite(speed.elapsedMs) || typeof speed.streaming !== 'boolean') return undefined;
  const trace = normalizeGenerationTrace(speed.trace);
  const measurement = speed.measurement;
  const latest = measurement?.latest;
  let reading: SpeedReading | null | undefined;
  if (latest === null) reading = null;
  else if (latest && finite(latest.rate) && latest.rate > 0 && finite(latest.atMs) &&
      finite(latest.measuredAt) && (latest.kind === 'stream' || latest.kind === 'request')) {
    reading = { kind: latest.kind, rate: latest.rate, atMs: latest.atMs, measuredAt: latest.measuredAt };
  }
  return { rate: speed.rate, average: speed.average, tokens: speed.tokens,
    ...(trace ? { trace } : {}),
    ...(measurement && reading !== undefined && (measurement.average === null || finite(measurement.average))
      ? { measurement: { average: measurement.average, latest: reading,
        ...(reading && finite(measurement.sampleAgeMs) ? { sampleAgeMs: measurement.sampleAgeMs } : {}) } } : {}),
    elapsedMs: speed.elapsedMs, streaming: speed.streaming,
    ...(finite(speed.totalOutputTokens) && speed.totalOutputTokens >= speed.tokens
      ? { totalOutputTokens: speed.totalOutputTokens } : {}),
    ...(finite(speed.peak) ? { peak: speed.peak } : {}),
    ...(readRequestMark(speed.request) ? { request: readRequestMark(speed.request) } : {}) };
}

export function tokenSpeedSampleAt(speed: TokenSpeedSnapshot, now: number): number | undefined {
  const reading = speed.measurement?.latest;
  if (!reading) return undefined;
  const age = speed.measurement?.sampleAgeMs;
  return speed.localSampleAt ?? (age === undefined ? Math.min(now, reading.measuredAt) : now - age);
}

export function receiveTokenSpeedSnapshot(
  value: unknown, previous?: TokenSpeedSnapshot, now = Date.now(),
): TokenSpeedSnapshot | undefined {
  const speed = readTokenSpeedSnapshot(value);
  if (!speed) return undefined;
  const sampleAt = tokenSpeedSampleAt(speed, now);
  if (sampleAt === undefined) return speed;
  const sameSample = previous?.measurement?.latest?.measuredAt === speed.measurement?.latest?.measuredAt;
  return {
    ...speed,
    localSampleAt: sameSample ? Math.min(previous?.localSampleAt ?? sampleAt, sampleAt) : sampleAt,
  };
}

export function recordTokenSpeed(
  previous: RateHistory,
  input: { startedAt: number | null; speed: TokenSpeedSnapshot; now?: number },
): RateHistory {
  const { speed } = input;
  const startedAt = input.startedAt ?? previous.startedAt;
  const history = startedAt !== previous.startedAt ? emptyRateHistory(previous.startedAt) : previous;
  const sameTurn = startedAt !== null && history.startedAt === startedAt;
  const reset = history.startedAt !== startedAt || history.speedOffsetMs === undefined ||
    (!sameTurn && speed.elapsedMs < (history.speedElapsedMs ?? 0));
  const lastSampleDuration = history.samples.at(-1)?.durationMs;
  const baseOffset = reset ? (lastSampleDuration ?? 0) : (history.speedOffsetMs ?? 0);
  const offset = !speed.measurement && !reset &&
    lastSampleDuration !== undefined &&
    baseOffset + speed.elapsedMs < lastSampleDuration
    ? lastSampleDuration - speed.elapsedMs
    : baseOffset;
  const request = speed.request;
  const newMark = request !== undefined && startedAt !== null &&
    (history.markStartedAt !== startedAt || request.index > (history.markIndex ?? 0));
  const previousMarks = history.marks ?? [];
  const sameMarkTurn = history.markStartedAt === startedAt;
  const shareTokens = newMark && request.thinkingTokens !== undefined && (request.outputTokens ?? 0) > 0
    ? { thinking: request.thinkingTokens, output: request.outputTokens! } : undefined;
  const reading = speed.measurement?.latest;
  const measured = speed.measurement === undefined && speed.streaming && speed.rate > 0;
  const now = input.now ?? Date.now();
  const sampleAt = tokenSpeedSampleAt(speed, now);
  const sampleTime = sampleAt !== undefined && sameTurn && reading?.measuredAt === history.hostMeasuredAt
    ? Math.min(sampleAt, history.latestSampleAt ?? sampleAt)
    : sampleAt;
  const traceThinking = speed.trace ? traceThinkingTokens(speed.trace) : null;
  const next: RateHistory = {
    ...history,
    ...(newMark ? {
      marks: [
        ...previousMarks.slice(-(MAX_RATE_MARKS - 1)),
        {
          durationMs: Math.max(offset + request.atMs, previousMarks.at(-1)?.durationMs ?? 0),
          thinkingTokens: request.thinkingTokens ?? null,
          requests: 1,
        },
      ],
      markStartedAt: startedAt,
      markIndex: request.index,
      turnThinkingTokens: shareTokens
        ? (sameMarkTurn ? history.turnThinkingTokens ?? 0 : 0) + shareTokens.thinking
        : sameMarkTurn ? history.turnThinkingTokens : undefined,
      turnThinkingOutputTokens: shareTokens
        ? (sameMarkTurn ? history.turnThinkingOutputTokens ?? 0 : 0) + shareTokens.output
        : sameMarkTurn ? history.turnThinkingOutputTokens : undefined,
    } : {}),
    ...(speed.trace ? {
      marks: [
        ...(sameMarkTurn ? previousMarks.filter((mark) => mark.durationMs <= baseOffset) : previousMarks),
        ...speed.trace.marks.map(([atMs, thinking, requests]) => ({
          durationMs: offset + atMs, thinkingTokens: thinking < 0 ? null : thinking, requests,
        })),
      ].slice(-MAX_RATE_MARKS),
      markStartedAt: startedAt,
      markIndex: speed.trace.requests,
      turnThinkingTokens: traceThinking !== null && speed.trace.reportedOutputTokens > 0
        ? traceThinking : undefined,
      turnThinkingOutputTokens: traceThinking !== null && speed.trace.reportedOutputTokens > 0
        ? speed.trace.reportedOutputTokens : undefined,
    } : {}),
    startedAt,
    baseline: null,
    lastReport: null,
    speedOffsetMs: offset,
    speedElapsedMs: speed.elapsedMs,
    peak: speed.measurement && speed.peak !== undefined
      ? speed.peak
      : Math.max(history.startedAt !== startedAt ? 0 : history.peak, speed.peak ?? 0,
          reading?.rate ?? (measured ? speed.rate : 0)),
    hostMeasuredAt: reading?.measuredAt,
    latestKind: reading?.kind,
    latestRate: speed.measurement ? reading?.rate ?? null : measured ? speed.rate : reset ? null : history.latestRate,
    latestSampleAt: speed.measurement ? sampleTime : measured ? now : reset ? undefined : history.latestSampleAt,
  };
  if (speed.measurement) {
    const latest = reading && { durationMs: baseOffset + reading.atMs, rate: reading.rate, kind: reading.kind };
    const chart = speed.trace?.speed;
    const settledTimes = new Set(speed.trace?.requestRateTimes);
    const points: RateSample[] = chart?.length
      ? [
          ...history.samples.filter(sample => sample.durationMs <= baseOffset),
          ...chart.map(([atMs, rate]): RateSample => ({
            durationMs: baseOffset + atMs,
            rate,
            kind: settledTimes.has(atMs) ? 'request' : 'stream',
          })),
        ]
      : [...history.samples];
    if (latest && latest.durationMs >= (points.at(-1)?.durationMs ?? 0)) {
      if (latest.durationMs === points.at(-1)?.durationMs) points.pop();
      points.push(latest);
    }
    return { ...next, speedOffsetMs: baseOffset, samples: points.slice(-MAX_RATE_SAMPLES) };
  }
  const at = offset + speed.elapsedMs;
  const lastAt = reset ? offset : (lastSampleDuration ?? offset);
  if (!measured || at - lastAt < MIN_SAMPLE_DURATION_MS) return next;
  const samples = [
    ...history.samples.slice(-(MAX_RATE_SAMPLES - 1)),
    { durationMs: at, outputTokens: speed.tokens, rate: speed.rate },
  ];
  return { ...next, samples };
}
