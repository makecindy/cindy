type Progress = (start: number, end: number, size: number, prefix: number) => void;
export type PeerPlaybackStage = 'unwatched' | 'unknown' | 'gap' | 'ended' | 'none' | 'opening' | 'beyond' | 'complete';
const observers = new Map<string, Progress>();
const reporting = new Set<string>();
const seen = new Set<string>();
const generations = new Map<string, number>();

const RECENT_RATE_MS = 1500;
const PLAY_THROUGH_MARGIN = 1.15;
const SLOW_CHECK_AFTER_MS = 2500;
const SLOW_CHECK_EVERY_MS = 1000;
const IN_FLIGHT_BYTES = 1024 * 1024;
const MAX_EXPECTED_SPEEDUP = 1.5;
const PREVIEW_WORTH_WAITING_MS = 8000;
const PREVIEW_PREPARE_BASE_MS = 2000;
const PREVIEW_PREPARE_PER_SECOND_MS = 60;
const START_ESTIMATE_AFTER_MS = 2500;
const PREVIEW_MIN_BYTES = 4 * 1024 * 1024;
const PREVIEW_MAX_BYTES = 128 * 1024 * 1024;
const PREVIEW_MIN_SECONDS = 3;
const PREVIEW_MAX_SECONDS = 150;

export function watchPeerPlaybackStart(
  url: string, duration: () => number, ready: () => boolean, slow?: () => boolean,
) {
  let contiguous = 0;
  let began: number | undefined;
  let total = 0;
  let initial = 0;
  let complete = false;
  let idle = 0;
  let idleBytes = 0;
  let pausedAt: number | undefined;
  let marks: Array<{ at: number; bytes: number }> = [];
  let slowTimer: ReturnType<typeof setInterval> | undefined;
  const historyIncomplete = seen.has(url) || observers.has(url);
  const generation = (generations.get(url) ?? 0) + 1;
  if (reporting.has(url)) {
    seen.add(url);
    generations.set(url, generation);
  }
  let gap = false;
  let ended = false;
  let openingBytes = 0;
  const stopSlowCheck = () => { clearInterval(slowTimer); slowTimer = undefined; };
  const stop = () => {
    stopSlowCheck();
    if (observers.get(url) === update) observers.delete(url);
  };
  const watching = () => observers.get(url) === update && began !== undefined;
  const elapsed = () => (pausedAt ?? performance.now()) - began! - idle;
  const received = () => contiguous - initial - idleBytes;
  const seconds = () => {
    const value = duration();
    return Number.isFinite(value) && value > 0 ? value : 0;
  };
  const waitMs = (bytesPerMs: number) => bytesPerMs > 0
    ? (total - contiguous) * PLAY_THROUGH_MARGIN / bytesPerMs - seconds() * 1000
    : Infinity;
  const overallRate = (at: number) => received() / Math.max(1, at);
  function recentBase(at: number) {
    let base = marks[0];
    for (const mark of marks) if (mark.at <= at - RECENT_RATE_MS) base = mark;
    return base;
  }
  function recentRate(at: number, base = recentBase(at)) {
    return (received() - base.bytes) / Math.max(1, at - base.at);
  }
  const rate = (at: number) => Math.max(recentRate(at), overallRate(at));
  function expectedRate(rising = false) {
    const { at } = marks[marks.length - 1];
    const base = recentBase(at);
    const bound = (received() - base.bytes + IN_FLIGHT_BYTES) / Math.max(1, elapsed() - base.at);
    if (at <= 0) return bound;
    const speedup = rising ? Math.min(MAX_EXPECTED_SPEEDUP, Math.max(1, recentRate(at) / overallRate(at))) : 1;
    return Math.min(rate(at) * speedup, bound);
  }
  function check() {
    if (!watching()) return;
    if (!complete) {
      if (received() <= 0) return;
      const length = seconds();
      if (!length || contiguous < total / length * 2 || waitMs(rate(elapsed())) > 0) return;
    }
    if (ready()) {
      ended = true;
      stop();
    }
  }
  function checkSlow() {
    if (!watching() || complete || pausedAt !== undefined || elapsed() < SLOW_CHECK_AFTER_MS) return;
    const length = seconds();
    if (length < PREVIEW_MIN_SECONDS || length > PREVIEW_MAX_SECONDS) return;
    if (waitMs(expectedRate()) <= PREVIEW_WORTH_WAITING_MS + PREVIEW_PREPARE_BASE_MS + length * PREVIEW_PREPARE_PER_SECOND_MS) return;
    if (slow?.()) stopSlowCheck();
  }
  const update: Progress = (start, end, size, prefix) => {
    openingBytes = prefix;
    if (start > contiguous) {
      gap = true;
      return stop();
    }
    if (end < contiguous) return;
    if (began !== undefined && pausedAt !== undefined) idleBytes += end + 1 - contiguous;
    contiguous = end + 1;
    complete = contiguous >= size;
    if (!complete && contiguous < prefix) return;
    if (began === undefined) {
      began = performance.now();
      idle = 0;
      idleBytes = 0;
      if (pausedAt !== undefined) {
        pausedAt = began;
        idleBytes = contiguous - prefix;
      }
      total = size;
      initial = prefix;
      marks = [{ at: 0, bytes: 0 }];
      if (slow && size >= PREVIEW_MIN_BYTES && size <= PREVIEW_MAX_BYTES) slowTimer = setInterval(checkSlow, SLOW_CHECK_EVERY_MS);
      if (!complete) return;
    }
    const at = elapsed();
    while (marks.length > 1 && marks[1].at <= at - RECENT_RATE_MS) marks.shift();
    marks.push({ at, bytes: received() });
    check();
  };
  observers.set(url, update);
  function sync(active: boolean) {
    const now = performance.now();
    if (!active) pausedAt ??= now;
    else if (pausedAt !== undefined) {
      idle += now - pausedAt;
      pausedAt = undefined;
    }
  }
  const stage = (): PeerPlaybackStage => {
    if (!reporting.has(url)) return 'unwatched';
    if (historyIncomplete || generations.get(url) !== generation) return 'unknown';
    if (gap) return 'gap';
    if (complete) return 'complete';
    if (ended) return 'ended';
    if (contiguous === 0) return 'none';
    return contiguous <= openingBytes ? 'opening' : 'beyond';
  };
  const startsInMs = () => {
    if (!watching() || complete || pausedAt !== undefined || elapsed() < START_ESTIMATE_AFTER_MS || !seconds()) return null;
    const value = waitMs(overallRate(elapsed())) / PLAY_THROUGH_MARGIN;
    return Number.isFinite(value) && value > 0 ? value : null;
  };
  return {
    check, stop, sync, stage, startsInMs,
    received: () => total > 0 ? { loaded: contiguous, total } : null,
    waitingLong: () => watching() && !complete && waitMs(expectedRate(true)) > PREVIEW_WORTH_WAITING_MS,
  };
}

export function markPeerPlaybackReporting(url: string): () => void {
  reporting.add(url);
  return () => {
    reporting.delete(url);
    seen.delete(url);
    generations.delete(url);
  };
}

export function reportPeerPlaybackRange(url: string, start: number, end: number, size: number, prefix: number) {
  if (reporting.has(url)) seen.add(url);
  observers.get(url)?.(start, end, size, prefix);
}
