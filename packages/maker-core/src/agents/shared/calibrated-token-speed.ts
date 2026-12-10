import type { GenerationTrace, SpeedReading, TokenSpeedRequestMark, TokenSpeedSnapshot } from '@cindy/maker-shared/usage-format';

export type SpeedDeltaKind = 'visible' | 'thinking';

export interface SpeedCalibrationReport {
  requestTokens: number;
  requestMs: number;
  requestTps?: number;
  serverMs?: number;
  thinkingTokens?: number;
  estimatedVisible: number;
  estimatedThinking: number;
  visibleScale: number;
  thinkingScale: number;
}

const WINDOW_MS = 5_000;
const MIN_SPAN_MS = 2_000;
const SUMMARY_WINDOW_MS = 30_000;
const SUMMARY_MIN_SPAN_MS = 10_000;
const MIN_WINDOW_TOKENS = 5;
const MIN_BURST_SPAN_MS = 100;
const BACKLOG_MS = 300;
const NEW_REQUEST_PAUSE_MS = 500;
const MAX_VALID_TPS = 10_000;
const MIN_VALID_DURATION_MS = 1_000;
const MIN_READING_REQUEST_MS = 1_000;
const MIN_SERVER_SAMPLING_MS = 100;
const FLUSH_SPAN_MS = 100;
const FLUSH_TOKENS = 200;
const MIN_LEARN_TOKENS = 40;
const SCALE_MEMORY = 0.6;
const SCALE_PRIOR_TOKENS = 300;
const MIN_SCALE = 0.25;
const MAX_SCALE = 6;
const PUBLISH_INTERVAL_MS = 250;
const TRACE_SAMPLE_MS = 1_000;
const TRACE_MAX_POINTS = 48;
const COMPACTION_THRESHOLD = 1_024;
export const CLAUDE_THINKING_SUMMARY_SCALE = 2;
export const CLAUDE_SUMMARY_LEAD_TOKENS = 100;
const SUMMARY_LEAD_SCALE = 0.5;
export const CLAUDE_TOOL_CALL_OVERHEAD_TOKENS = 60;

const NARROW_CHARS_PER_TOKEN = 2.14;
const WIDE_TOKENS_PER_CHAR = 1.26;

function isWideChar(code: number): boolean {
  return (code >= 0x2e80 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) || (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0xd840 && code <= 0xd87f);
}

export function countWideChars(text: string): number {
  let wide = 0;
  for (let i = 0; i < text.length; i += 1) if (isWideChar(text.charCodeAt(i))) wide += 1;
  return wide;
}

export function estimateStreamTokens(text: string): number {
  const wide = countWideChars(text);
  return (text.length - wide) / NARROW_CHARS_PER_TOKEN + wide * WIDE_TOKENS_PER_CHAR;
}

const WORD_OR_SYMBOL = /\w+|[^\s\w]/g;

export function estimateWordTokens(text: string): number {
  return text ? (text.match(WORD_OR_SYMBOL)?.length ?? 0) : 0;
}

export interface TokenSpeedMeterOptions {
  estimate?: (text: string) => number;
  summaryLeadTokens?: number;
  thinkingScale?: number;
  summarizedThinking?: boolean;
}

class Scale {
  private real = 0;
  private estimated = 0;
  value = 1;
  known = false;

  assume(value: number): void {
    if (this.known) return;
    this.real = value * SCALE_PRIOR_TOKENS;
    this.estimated = SCALE_PRIOR_TOKENS;
    this.value = value;
    this.known = true;
  }

  learn(real: number, estimated: number): void {
    this.real = this.real * SCALE_MEMORY + real;
    this.estimated = this.estimated * SCALE_MEMORY + estimated;
    this.value = Math.min(MAX_SCALE, Math.max(MIN_SCALE, this.real / this.estimated));
    this.known = true;
  }
}

type Measuring = 'yes' | 'no' | 'undecided';

export class CalibratedTokenSpeedMeter {
  private visibleScale = new Scale();
  private thinkingTextScale = new Scale();
  private thinkingCountScale = new Scale();
  private lastRequestTps = 0;
  private silentTokens = 0;
  private silentTokensMs = 0;
  private readonly estimate: (text: string) => number;
  private readonly summaryLeadTokens: number;
  private summarizedThinking: boolean;

  private started = false;
  private stopped = false;
  private paused = false;
  private invalid = false;
  private lastTick = 0;
  private pausedAt = 0;
  private clockMs = 0;
  private clockAtSettle = 0;
  private settledMs = 0;
  private settledTokens = 0;
  private liveTokens = 0;
  private liveMs = 0;
  private flowMs = 0;
  private measuring: Measuring = 'yes';
  private undecidedMs = 0;
  private blockKind: SpeedDeltaKind = 'visible';
  private awaitingSummary = false;
  private summaryLeadLeft = 0;
  private backlogUntilClock = 0;
  private backlogTokens = 0;
  private streamed = false;
  private sawThinking = false;
  private silentMs = 0;
  private provisionalTokens = 0;
  private provisionalOwnMs = 0;
  private provisionalCreditMs = 0;
  private rawVisible = 0;
  private rawThinkingText = 0;
  private rawThinkingLead = 0;
  private rawThinkingCount = 0;
  private events: { at: number; tokens: number }[] = [];
  private windowStartIndex = 0;
  private boundaryIndex = -1;
  private boundaryUntil = -Infinity;
  private lastEventAt: number | null = null;
  private flushStartAt = -Infinity;
  private flushTokens = 0;
  private lastSettle: {
    index: number;
    tokens: number;
    axisMs: number;
    provisionalCreditMs: number;
    readingRate?: number;
    measured?: { tokens: number; ms: number };
    server: boolean;
  } | undefined;
  private tps = 0;
  private peak = 0;
  private latestReading: SpeedReading | null = null;
  private lastWasSummary = false;
  private measuredTokens = 0;
  private measuredMs = 0;
  private lastPublishAt = -Infinity;
  private requests = 0;
  private lastRequest: TokenSpeedRequestMark | undefined;
  private traceSpeed: Array<[number, number, SpeedReading['kind']]> = [];
  private traceSampleMs = TRACE_SAMPLE_MS;
  private traceMarks: GenerationTrace['marks'] = [];
  private traceMarkStarts: number[] = [];
  private traceMarkEnds: number[] = [];
  private reportedOutputTokens = 0;
  private turnThinkingSummary: { thinkingTokens: number; outputTokens: number; fallbackRequests: number } | undefined;

  constructor(options: TokenSpeedMeterOptions = {}) {
    this.estimate = options.estimate ?? estimateStreamTokens;
    this.summaryLeadTokens = options.summaryLeadTokens ?? 0;
    this.summarizedThinking = options.summarizedThinking ?? this.summaryLeadTokens > 0;
    if (options.thinkingScale !== undefined) this.thinkingTextScale.assume(options.thinkingScale);
    this.visibleScale.assume(1);
    this.thinkingCountScale.assume(1);
  }

  reset(): void {
    this.started = false;
    this.stopped = false;
    this.paused = false;
    this.invalid = false;
    this.lastTick = 0;
    this.pausedAt = 0;
    this.clockMs = 0;
    this.clockAtSettle = 0;
    this.settledMs = 0;
    this.settledTokens = 0;
    this.flowMs = 0;
    this.measuring = 'yes';
    this.blockKind = 'visible';
    this.awaitingSummary = false;
    this.backlogUntilClock = 0;
    this.events = [];
    this.windowStartIndex = 0;
    this.boundaryIndex = -1;
    this.boundaryUntil = -Infinity;
    this.lastEventAt = null;
    this.flushStartAt = -Infinity;
    this.flushTokens = 0;
    this.lastSettle = undefined;
    this.tps = 0;
    this.peak = 0;
    this.latestReading = null;
    this.lastWasSummary = false;
    this.measuredTokens = 0;
    this.measuredMs = 0;
    this.lastPublishAt = -Infinity;
    this.provisionalTokens = 0;
    this.provisionalOwnMs = 0;
    this.provisionalCreditMs = 0;
    this.requests = 0;
    this.lastRequest = undefined;
    this.traceSpeed = [];
    this.traceSampleMs = TRACE_SAMPLE_MS;
    this.traceMarks = [];
    this.traceMarkStarts = [];
    this.traceMarkEnds = [];
    this.reportedOutputTokens = 0;
    this.turnThinkingSummary = undefined;
    this.clearLive();
  }

  assumeThinkingSummaryScale(scale: number, summarized = scale > 1): void {
    this.summarizedThinking = summarized;
    this.thinkingTextScale.assume(scale);
  }

  setSummarizedThinking(summarized: boolean): void {
    this.summarizedThinking = summarized;
  }

  invalidate(): void {
    this.invalid = true;
  }

  start(now = Date.now(), kind: SpeedDeltaKind = 'visible'): void {
    if (this.stopped) return;
    this.streamed = true;
    if (!this.started) {
      this.started = true;
      this.lastTick = now;
      this.openRequest();
    } else if (this.paused) {
      this.paused = false;
      this.lastTick = now;
      if (now - this.pausedAt >= NEW_REQUEST_PAUSE_MS) this.openRequest();
    } else {
      this.tick(now);
    }
    this.enterBlock(kind);
  }

  recordDelta(text: string, now = Date.now(), kind: SpeedDeltaKind = 'visible'): boolean {
    const raw = this.estimate(text);
    return raw > 0 ? this.record(raw, now, kind, false) : false;
  }

  recordTokens(tokens: number, now = Date.now(), kind: SpeedDeltaKind = 'thinking'): boolean {
    return Number.isFinite(tokens) && tokens > 0 ? this.record(tokens, now, kind, true) : false;
  }

  pause(now = Date.now()): void {
    if (!this.started || this.stopped || this.paused) return;
    this.tick(now);
    this.paused = true;
    this.pausedAt = now;
  }

  settle(
    turnOutputTokens: number,
    now = Date.now(),
    thinkingTokens?: number,
    requestWallMs?: number,
    server?: { tokens: number; ms: number },
  ): SpeedCalibrationReport | undefined {
    if (this.stopped) return undefined;
    if (this.started) {
      this.pause(now);
    } else {
      this.started = true;
      this.paused = true;
      this.pausedAt = now;
      this.lastTick = now;
    }
    if (!Number.isFinite(turnOutputTokens)) return undefined;
    const requestTokens = turnOutputTokens - this.settledTokens;
    if (requestTokens < 0) return undefined;
    if (requestTokens === 0) {
      this.discardRequest(now);
      return undefined;
    }
    const requestMs = this.clockMs - this.clockAtSettle;
    const leadThinking = this.rawThinkingLead * SUMMARY_LEAD_SCALE;
    const estimatedThinking = this.rawThinkingText + this.rawThinkingLead + this.rawThinkingCount;
    const reportedThinking = typeof thinkingTokens === 'number' && Number.isFinite(thinkingTokens) && thinkingTokens > 0
      ? Math.min(requestTokens, thinkingTokens) : undefined;
    const realThinking = reportedThinking ??
      (estimatedThinking >= MIN_LEARN_TOKENS
        ? Math.max(0, requestTokens - this.rawVisible * this.visibleScale.value) : 0);
    if ((reportedThinking !== undefined || estimatedThinking < MIN_LEARN_TOKENS) && this.rawVisible >= MIN_LEARN_TOKENS) {
      this.visibleScale.learn(requestTokens - realThinking, this.rawVisible);
    }
    if (realThinking > 0) {
      if (this.rawThinkingText >= MIN_LEARN_TOKENS && this.rawThinkingCount === 0) {
        if (realThinking > leadThinking) this.thinkingTextScale.learn(realThinking - leadThinking, this.rawThinkingText);
      } else if (this.rawThinkingCount >= MIN_LEARN_TOKENS && this.rawThinkingText + this.rawThinkingLead === 0) {
        this.thinkingCountScale.learn(realThinking, this.rawThinkingCount);
      }
    }
    const unseenThinking = reportedThinking !== undefined && !this.sawThinking ? reportedThinking : 0;
    const head = this.streamed
      ? Math.min(requestTokens, this.backlogTokens + unseenThinking) : requestTokens;
    const paced = requestTokens - head;
    let requestTps: number | undefined;
    const serverTps = server && Number.isFinite(server.ms) && server.ms >= MIN_SERVER_SAMPLING_MS &&
      Number.isFinite(server.tokens) && server.tokens > 0 && (server.tokens * 1_000) / server.ms <= MAX_VALID_TPS
      ? (server.tokens * 1_000) / server.ms : undefined;
    if (serverTps !== undefined) requestTps = serverTps;
    else if (requestMs >= MIN_VALID_DURATION_MS && paced >= MIN_WINDOW_TOKENS) {
      const rate = (paced * 1_000) / requestMs;
      if (rate <= MAX_VALID_TPS) requestTps = rate;
    }
    const knownTps = requestTps ?? (this.lastRequestTps || this.tps);
    if (realThinking > 0 && this.silentMs >= MIN_VALID_DURATION_MS && estimatedThinking < MIN_LEARN_TOKENS) {
      this.silentTokens = this.silentTokens * SCALE_MEMORY + realThinking;
      this.silentTokensMs = this.silentTokensMs * SCALE_MEMORY + this.silentMs;
    }
    const waitMs = requestWallMs !== undefined && Number.isFinite(requestWallMs)
      ? Math.max(0, requestWallMs - requestMs) : undefined;
    let creditMs: number;
    if (serverTps !== undefined) creditMs = server!.ms - requestMs;
    else if (requestTps !== undefined) creditMs = (head * 1_000) / requestTps;
    else if (knownTps > 0) creditMs = Math.max(0, (requestTokens * 1_000) / knownTps - requestMs);
    else creditMs = waitMs ?? 0;
    if (waitMs !== undefined && serverTps === undefined) creditMs = Math.min(creditMs, waitMs);
    const provisionalCreditMs = knownTps <= 0 ? Math.max(0, creditMs) : 0;
    const axisMs = requestMs + creditMs;
    if (provisionalCreditMs > 0) {
      this.provisionalTokens += requestTokens;
      this.provisionalOwnMs += requestMs;
      this.provisionalCreditMs += provisionalCreditMs;
    } else if (requestTps !== undefined) {
      this.recalibrateProvisionalTime(requestTps);
    }
    const report: SpeedCalibrationReport = {
      requestTokens,
      requestMs,
      ...(requestTps !== undefined ? { requestTps } : {}),
      ...(serverTps !== undefined ? { serverMs: server!.ms } : {}),
      ...(reportedThinking !== undefined ? { thinkingTokens: reportedThinking } : {}),
      estimatedVisible: this.rawVisible,
      estimatedThinking,
      visibleScale: this.visibleScale.value,
      thinkingScale: this.rawThinkingCount > 0 ? this.thinkingCountScale.value : this.thinkingTextScale.value,
    };
    this.settledTokens = turnOutputTokens;
    this.settledMs += axisMs;
    this.clockAtSettle = this.clockMs;
    this.clearLive();
    const measured = serverTps !== undefined
      ? { tokens: requestTokens, ms: server!.ms }
      : requestTps !== undefined ? { tokens: paced, ms: requestMs } : undefined;
    this.peak = Math.max(this.peak, this.lastSettle?.readingRate ?? 0);
    let readingRate: number | undefined;
    if (requestTps !== undefined && measured) {
      this.lastRequestTps = requestTps;
      this.measuredTokens += measured.tokens;
      this.measuredMs += measured.ms;
      if (serverTps !== undefined || requestMs >= MIN_READING_REQUEST_MS) {
        this.tps = requestTps;
        readingRate = requestTps;
        this.rememberReading(requestTps, 'request', requestMs > 0 ? this.pausedAt : now);
      }
    }
    this.markRequest(typeof thinkingTokens === 'number' && Number.isFinite(thinkingTokens) && thinkingTokens >= 0
      ? Math.min(requestTokens, Math.floor(thinkingTokens)) : undefined, requestTokens);
    this.lastSettle = {
      index: this.requests,
      tokens: requestTokens,
      axisMs,
      provisionalCreditMs,
      readingRate,
      measured,
      server: serverTps !== undefined,
    };
    return report;
  }

  get lastRequestIndex(): number {
    return this.requests;
  }

  get lastRequestRate(): number | undefined {
    return this.invalid ? undefined : this.lastSettle?.readingRate;
  }

  applyServerTiming(index: number, ms: number): boolean {
    const last = this.lastSettle;
    if (!last || last.index !== index || last.server || this.invalid) return false;
    if (!Number.isFinite(ms) || ms < MIN_SERVER_SAMPLING_MS) return false;
    const rate = (last.tokens * 1_000) / ms;
    if (!(rate <= MAX_VALID_TPS)) return false;
    if (last.measured) {
      this.measuredTokens -= last.measured.tokens;
      this.measuredMs -= last.measured.ms;
    }
    this.measuredTokens += last.tokens;
    this.measuredMs += ms;
    const oldEnd = Math.round(this.settledMs);
    if (last.provisionalCreditMs > 0) {
      this.provisionalTokens -= last.tokens;
      this.provisionalOwnMs -= last.axisMs - last.provisionalCreditMs;
      this.provisionalCreditMs -= last.provisionalCreditMs;
    }
    this.recalibrateProvisionalTime(rate);
    this.settledMs += ms - last.axisMs;
    const atMs = Math.round(this.settledMs);
    const mark = this.lastRequest!;
    const markIndex = this.traceMarks.length - 1;
    this.clampRequestMarks(atMs, markIndex);
    this.lastRequest = { ...mark, atMs };
    this.traceMarks[markIndex] = [atMs, mark.thinkingTokens ?? -1, 1];
    this.traceMarkStarts[markIndex] = atMs;
    this.traceMarkEnds[markIndex] = atMs;

    const shift = atMs - oldEnd;
    const nextRequestPoints = this.traceSpeed
      .filter(([at]) => at > oldEnd)
      .map(([at, speed, kind]): [number, number, SpeedReading['kind']] => [at + shift, speed, kind]);
    this.traceSpeed = this.traceSpeed.filter(([at]) => at < Math.min(oldEnd, atMs));
    this.traceSpeed.push([atMs, Math.round(rate * 10) / 10, 'request'], ...nextRequestPoints);
    this.compactTraceSpeed();

    const latest = this.latestReading;
    this.latestReading = latest?.kind === 'stream' && latest.atMs > oldEnd
      ? { ...latest, atMs: latest.atMs + shift }
      : { kind: 'request', rate, atMs, measuredAt: Date.now() };
    this.lastSettle = {
      ...last, axisMs: ms, provisionalCreditMs: 0, readingRate: rate,
      measured: { tokens: last.tokens, ms }, server: true,
    };
    this.lastRequestTps = rate;
    if (this.paused || this.stopped) this.tps = rate;
    return true;
  }

  private recalibrateProvisionalTime(rate: number): void {
    if (this.provisionalCreditMs <= 0) return;
    const credit = Math.max(0, (this.provisionalTokens * 1_000) / rate - this.provisionalOwnMs);
    this.settledMs -= Math.max(0, this.provisionalCreditMs - credit);
    this.provisionalTokens = 0;
    this.provisionalOwnMs = 0;
    this.provisionalCreditMs = 0;
  }

  stop(realOutputTokens?: number, now = Date.now()): void {
    if (!this.started) return;
    if (!this.stopped) {
      this.pause(now);
      this.stopped = true;
    }
    if (realOutputTokens === undefined || !(realOutputTokens > this.settledTokens)) return;
    this.settledTokens = realOutputTokens;
    this.settledMs += this.clockMs - this.clockAtSettle;
    this.clockAtSettle = this.clockMs;
    this.clearLive();
  }

  discardRequest(now = Date.now()): void {
    if (!this.started || this.stopped) return;
    this.pause(now);
    this.clockAtSettle = this.clockMs;
    this.clearLive();
    this.bound(this.flowMs);
  }

  finishUnreportedRequest(now = Date.now()): void {
    this.pause(now);
    const snapshot = this.snapshot(now);
    if (snapshot) {
      this.settledTokens = snapshot.tokens;
      this.settledMs = snapshot.elapsedMs;
    }
    this.discardRequest(now);
  }

  reopen(): void {
    this.stopped = false;
  }

  setTurnThinkingSummary(thinkingTokens: number, outputTokens: number, fallbackRequests = 1): void {
    if (this.invalid || !Number.isFinite(thinkingTokens) || thinkingTokens < 0 ||
        !Number.isFinite(outputTokens) || outputTokens <= 0) return;
    const output = Math.floor(outputTokens);
    if (output <= 0) return;
    this.turnThinkingSummary = {
      thinkingTokens: Math.min(output, Math.floor(thinkingTokens)),
      outputTokens: output,
      fallbackRequests: Number.isFinite(fallbackRequests) && fallbackRequests >= 1
        ? Math.floor(fallbackRequests) : 1,
    };
  }

  get hasLiveRate(): boolean {
    return this.started && !this.stopped && !this.paused && !this.invalid && this.tps > 0;
  }

  snapshot(now = Date.now()): TokenSpeedSnapshot | undefined {
    if (!this.started || this.invalid) return undefined;
    const streaming = !this.stopped && !this.paused;
    const sinceTick = streaming ? Math.max(0, now - this.lastTick) : 0;
    const silentPace = this.silentTokensMs >= MIN_VALID_DURATION_MS ? this.silentTokens / this.silentTokensMs : 0;
    const silentMs = silentPace > 0
      ? this.silentMs + (this.blockKind === 'thinking' && this.measuring !== 'yes' ? sinceTick : 0) : 0;
    const tokens = this.settledTokens + this.liveTokens + silentMs * silentPace;
    if (tokens <= 0) return undefined;
    const elapsedMs = this.settledMs + this.liveMs + silentMs + (this.measuring === 'yes' ? sinceTick : 0);
    const average = elapsedMs >= MIN_VALID_DURATION_MS ? (tokens * 1_000) / elapsedMs : 0;
    const peak = Math.max(this.peak, this.lastSettle?.readingRate ?? 0);
    const trace = this.lastRequest || this.turnThinkingSummary ? this.trace() : undefined;
    return {
      rate: streaming ? this.tps : average,
      average,
      measurement: {
        average: this.measuredMs > 0 ? this.measuredTokens * 1_000 / this.measuredMs : null,
        latest: this.latestReading,
        ...(this.latestReading ? { sampleAgeMs: Math.max(0, now - this.latestReading.measuredAt) } : {}),
      },
      tokens: Math.round(tokens),
      elapsedMs,
      streaming,
      ...(peak > 0 ? { peak } : {}),
      ...(this.lastRequest ? { request: this.lastRequest } : {}),
      ...(trace ? { trace } : {}),
    };
  }

  trace(): GenerationTrace | undefined {
    if (this.invalid) return undefined;
    if (this.requests === 0) {
      if (!this.turnThinkingSummary) return undefined;
      const durationMs = Math.round(Math.max(this.settledMs, this.traceSpeed.at(-1)?.[0] ?? 0));
      return {
        durationMs,
        requests: this.turnThinkingSummary.fallbackRequests,
        speed: this.traceSpeed.map(([at, rate]) => [at, rate]),
        requestRateTimes: this.traceSpeed.filter(point => point[2] === 'request').map(point => point[0]),
        marks: [[durationMs, -1, 1]],
        reportedOutputTokens: this.turnThinkingSummary.outputTokens,
        reportedThinkingTokens: this.turnThinkingSummary.thinkingTokens,
      };
    }
    return {
      durationMs: Math.round(this.settledMs),
      requests: this.requests,
      speed: this.traceSpeed.map(([at, rate]) => [at, rate]),
      requestRateTimes: this.traceSpeed.filter(point => point[2] === 'request').map(point => point[0]),
      marks: this.traceMarks.slice(),
      reportedOutputTokens: this.turnThinkingSummary
        ? this.turnThinkingSummary.outputTokens
        : this.reportedOutputTokens,
      ...(this.turnThinkingSummary
        ? { reportedThinkingTokens: this.turnThinkingSummary.thinkingTokens }
        : {}),
    };
  }

  private markRequest(thinkingTokens: number | undefined, outputTokens: number): void {
    this.requests += 1;
    const atMs = Math.round(this.settledMs);
    this.clampRequestMarks(atMs, this.traceMarks.length);
    this.lastRequest = {
      index: this.requests,
      atMs,
      ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
      outputTokens,
    };
    if (thinkingTokens !== undefined) this.reportedOutputTokens += outputTokens;
    this.traceMarks.push([atMs, thinkingTokens ?? -1, 1]);
    this.traceMarkStarts.push(atMs);
    this.traceMarkEnds.push(atMs);
    if (this.traceMarks.length <= TRACE_MAX_POINTS) return;
    let closest = 0;
    let smallestSpan = Infinity;
    for (let i = 0; i < this.traceMarks.length - 2; i += 1) {
      const end = this.traceMarkEnds[i + 1];
      const span = end - this.traceMarkStarts[i];
      if (span < smallestSpan) { smallestSpan = span; closest = i; }
    }
    const a = this.traceMarks[closest];
    const b = this.traceMarks[closest + 1];
    const requests = a[2] + b[2];
    this.traceMarks.splice(closest, 2, [
      (a[0] * a[2] + b[0] * b[2]) / requests,
      a[1] < 0 && b[1] < 0 ? -1 : Math.max(0, a[1]) + Math.max(0, b[1]),
      requests,
    ]);
    this.traceMarkStarts.splice(closest + 1, 1);
    this.traceMarkEnds.splice(closest, 1);
  }

  private clampRequestMarks(atMs: number, beforeIndex: number): void {
    for (let i = beforeIndex - 1; i >= 0 && this.traceMarkEnds[i] > atMs; i -= 1) {
      const [at, thinking, count] = this.traceMarks[i];
      this.traceMarks[i] = [Math.min(at, atMs), thinking, count];
      this.traceMarkStarts[i] = Math.min(this.traceMarkStarts[i], atMs);
      this.traceMarkEnds[i] = atMs;
    }
  }

  private rememberReading(rate: number, kind: SpeedReading['kind'], measuredAt: number): void {
    const atMs = Math.round(this.settledMs + this.liveMs);
    const last = this.traceSpeed.at(-1);
    this.latestReading = { kind, rate, atMs, measuredAt };
    if (kind === 'stream') this.peak = Math.max(this.peak, rate);
    if (last && atMs - last[0] < this.traceSampleMs) {
      if (kind === 'stream') return;
      while (this.traceSpeed.length && this.traceSpeed.at(-1)![0] >= atMs) this.traceSpeed.pop();
    }
    this.traceSpeed.push([atMs, Math.round(rate * 10) / 10, kind]);
    this.compactTraceSpeed();
  }

  private compactTraceSpeed(): void {
    if (this.traceSpeed.length <= TRACE_MAX_POINTS) return;
    this.traceSpeed = this.traceSpeed.filter((_, index) => index % 2 === 0);
    this.traceSampleMs *= 2;
  }

  private openRequest(): void {
    this.tps = 0;
    this.backlogUntilClock = this.clockMs + BACKLOG_MS;
    this.bound(this.flowMs);
    this.boundaryUntil = this.flowMs + BACKLOG_MS;
    this.lastEventAt = this.flowMs;
  }

  private enterBlock(kind: SpeedDeltaKind): void {
    if (kind !== this.blockKind) this.bound(this.flowMs);
    this.blockKind = kind;
    if (kind === 'thinking') this.sawThinking = true;
    this.awaitingSummary = kind === 'thinking' && this.summarizedThinking;
    this.summaryLeadLeft = kind === 'thinking' && this.summarizedThinking ? this.summaryLeadTokens : 0;
    this.undecidedMs = 0;
    this.measuring = kind === 'visible' ? 'yes' : 'undecided';
  }

  private tick(now: number): void {
    if (this.started && !this.stopped && !this.paused) {
      const delta = Math.max(0, now - this.lastTick);
      this.clockMs += delta;
      if (this.measuring === 'yes') {
        this.liveMs += delta;
        this.flowMs += delta;
      } else {
        if (this.measuring === 'undecided') this.undecidedMs += delta;
        if (this.blockKind === 'thinking') this.silentMs += delta;
      }
    }
    this.lastTick = now;
  }

  private record(raw: number, now: number, kind: SpeedDeltaKind, counted: boolean): boolean {
    if (this.stopped) return false;
    if (!this.started || this.paused) this.start(now, kind);
    else this.tick(now);
    if (kind !== this.blockKind) this.enterBlock(kind);
    const summary = kind === 'thinking' && !counted && this.summarizedThinking;
    if (this.lastWasSummary && !summary) this.bound(this.flowMs);
    this.lastWasSummary = summary;
    const lead = summary ? Math.min(raw, this.summaryLeadLeft) : 0;
    if (kind === 'visible') this.rawVisible += raw;
    else if (counted) this.rawThinkingCount += raw;
    else {
      this.summaryLeadLeft -= lead;
      this.rawThinkingLead += lead;
      this.rawThinkingText += raw - lead;
    }
    if (this.measuring === 'undecided') {
      if (counted || this.thinkingTextScale.known) {
        this.measuring = 'yes';
        this.silentMs -= this.undecidedMs;
        this.liveMs += this.undecidedMs;
        this.flowMs += this.undecidedMs;
      } else {
        this.measuring = 'no';
      }
      this.undecidedMs = 0;
    }
    const scale = kind === 'visible' ? this.visibleScale : counted ? this.thinkingCountScale : this.thinkingTextScale;
    const tokens = lead * SUMMARY_LEAD_SCALE + (raw - lead) * scale.value;
    if (this.measuring !== 'yes') return this.publishDue(now);
    const at = this.flowMs;
    const windowMs = summary ? SUMMARY_WINDOW_MS : WINDOW_MS;
    const previousAt = this.lastEventAt;
    if ((summary && this.awaitingSummary) || (this.lastEventAt !== null && at - this.lastEventAt > windowMs)) {
      this.boundaryUntil = at + BACKLOG_MS;
    }
    this.awaitingSummary = false;
    this.lastEventAt = at;
    if (this.clockMs < this.backlogUntilClock) {
      this.backlogTokens += tokens;
      this.bound(at);
      return this.publishDue(now);
    }
    this.liveTokens += tokens;
    if (!summary && !counted) {
      if (at - this.flushStartAt > FLUSH_SPAN_MS) {
        this.flushStartAt = at;
        this.flushTokens = 0;
      }
      this.flushTokens += tokens;
      if (this.flushTokens >= FLUSH_TOKENS) {
        this.bound(at);
        return this.publishDue(now);
      }
    }
    const sincePrevious = previousAt === null ? 0 : at - previousAt;
    const arrivalMs = sincePrevious > 0 ? sincePrevious : tokens < MIN_WINDOW_TOKENS ? MIN_BURST_SPAN_MS : 1;
    if (!summary && (tokens * 1_000) / arrivalMs > MAX_VALID_TPS) {
      this.bound(at);
      return this.publishDue(now);
    }
    if (at <= this.boundaryUntil) this.bound(at);
    else this.events.push({ at, tokens });
    const reading = this.windowTps(at, windowMs, summary ? SUMMARY_MIN_SPAN_MS : MIN_SPAN_MS);
    if (reading !== undefined) {
      this.tps = reading;
      if (!summary) this.rememberReading(reading, 'stream', now);
    }
    return this.publishDue(now);
  }

  private publishDue(now: number): boolean {
    if (now - this.lastPublishAt < PUBLISH_INTERVAL_MS) return false;
    this.lastPublishAt = now;
    return true;
  }

  private bound(at: number): void {
    this.events.push({ at, tokens: 0 });
    this.boundaryIndex = this.events.length - 1;
  }

  private windowTps(at: number, windowMs: number, minSpanMs: number): number | undefined {
    const events = this.events;
    while (this.windowStartIndex + 1 < events.length && events[this.windowStartIndex + 1].at <= at - SUMMARY_WINDOW_MS) {
      this.windowStartIndex += 1;
    }
    if (this.windowStartIndex >= COMPACTION_THRESHOLD) {
      events.splice(0, this.windowStartIndex);
      this.boundaryIndex = Math.max(-1, this.boundaryIndex - this.windowStartIndex);
      this.windowStartIndex = 0;
    }
    const lowest = Math.max(this.boundaryIndex, this.windowStartIndex) + 1;
    let first = events.length;
    let tokens = 0;
    while (first > lowest && events[first - 1].at > at - windowMs) {
      first -= 1;
      tokens += events[first].tokens;
    }
    if (first === events.length) return undefined;
    const span = at - events[first - 1].at;
    if (span < minSpanMs || tokens < MIN_WINDOW_TOKENS) return undefined;
    const rate = (tokens * 1_000) / span;
    return rate <= MAX_VALID_TPS ? rate : undefined;
  }

  private clearLive(): void {
    this.liveTokens = 0;
    this.liveMs = 0;
    this.undecidedMs = 0;
    this.backlogTokens = 0;
    this.streamed = false;
    this.sawThinking = false;
    this.silentMs = 0;
    this.rawVisible = 0;
    this.rawThinkingText = 0;
    this.rawThinkingLead = 0;
    this.rawThinkingCount = 0;
  }
}
