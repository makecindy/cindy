export interface FrameStats {
  label: string;
  frames: number;
  durationMs: number;
  avgMs: number;
  p50: number;
  p95: number;
  p99: number;
  maxMs: number;
  jank32: number;
  jank50: number;
  fps: number;
}

function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx] * 10) / 10;
}

function summarize(label: string, intervals: number[], durationMs: number): FrameStats {
  const sorted = [...intervals].sort((a, b) => a - b);
  const sum = intervals.reduce((a, b) => a + b, 0);
  return {
    label,
    frames: intervals.length,
    durationMs: Math.round(durationMs),
    avgMs: intervals.length ? Math.round((sum / intervals.length) * 10) / 10 : 0,
    p50: pct(sorted, 50),
    p95: pct(sorted, 95),
    p99: pct(sorted, 99),
    maxMs: sorted.length ? Math.round(sorted[sorted.length - 1] * 10) / 10 : 0,
    jank32: intervals.filter((x) => x > 32).length,
    jank50: intervals.filter((x) => x > 50).length,
    fps: durationMs > 0 ? Math.round((intervals.length / durationMs) * 1000 * 10) / 10 : 0,
  };
}

export function runScrollSweep(opts: {
  label: string;
  fromY: number;
  toY: number;
  pxPerFrame: number;
  scrollTo: (y: number) => void;
  onDone: (stats: FrameStats) => void;
  warmup?: number;
  maxFrames?: number;
}): () => void {
  const { label, fromY, toY, pxPerFrame, scrollTo, onDone } = opts;
  const warmup = opts.warmup ?? 3;
  const maxFrames = opts.maxFrames ?? 400;
  const dir = toY >= fromY ? 1 : -1;
  const step = Math.abs(pxPerFrame) * dir;
  const intervals: number[] = [];
  let y = fromY;
  let lastTs = 0;
  let frameIdx = 0;
  let measureStartTs = 0;
  let cancelled = false;
  let frame: ReturnType<typeof requestAnimationFrame>;

  const tick = (ts: number) => {
    if (cancelled) return;
    if (lastTs === 0) {
      lastTs = ts;
      scrollTo(y);
      frame = requestAnimationFrame(tick);
      return;
    }
    const dt = ts - lastTs;
    lastTs = ts;
    frameIdx += 1;
    if (frameIdx > warmup) {
      if (measureStartTs === 0) measureStartTs = ts - dt;
      intervals.push(dt);
    }
    y += step;
    const reachedEnd = dir < 0 ? y <= toY : y >= toY;
    if (reachedEnd || frameIdx >= maxFrames + warmup) {
      onDone(summarize(label, intervals, ts - (measureStartTs || ts)));
      return;
    }
    scrollTo(y);
    frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);
  return () => {
    cancelled = true;
    cancelAnimationFrame(frame);
  };
}
