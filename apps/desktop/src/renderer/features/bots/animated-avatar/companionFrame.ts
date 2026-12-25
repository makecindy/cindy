interface PendingFrame {
  callback: FrameRequestCallback;
  due: number;
  needsPaint: boolean;
}

const CLOCK_TOLERANCE_MS = 0.001;
const MIN_SLEEP_MS = 20;
const pending = new Map<number, PendingFrame>();
let sequence = 0;
let frame: number | null = null;
let timer: number | null = null;
let wakeAt = Infinity;
let flushing = false;

function requestPaint() {
  timer = null;
  wakeAt = Infinity;
  frame = requestAnimationFrame(flush);
}

function wake() {
  if (document.hidden) {
    requestPaint();
    return;
  }
  timer = null;
  wakeAt = Infinity;
  flush(performance.now(), true);
}

function schedule(due: number) {
  if (flushing || frame !== null || due >= wakeAt) return;
  if (timer !== null) window.clearTimeout(timer);
  const delay = due - performance.now();
  if (delay > MIN_SLEEP_MS) {
    wakeAt = due;
    timer = window.setTimeout(wake, Math.ceil(delay));
  } else {
    requestPaint();
  }
}

function flush(now: number, fromTimer = false) {
  frame = null;
  flushing = true;
  try {
    const lastId = sequence;
    for (const [id, entry] of pending) {
      if (id > lastId) break;
      if (fromTimer && entry.needsPaint) continue;
      if (now + CLOCK_TOLERANCE_MS < entry.due) continue;
      pending.delete(id);
      try {
        entry.callback(now);
      } catch (error) {
        window.reportError(error);
      }
    }
  } finally {
    flushing = false;
    let next = Infinity;
    for (const entry of pending.values()) next = Math.min(next, entry.due);
    schedule(next);
  }
}

function enqueue(callback: FrameRequestCallback, due: number, needsPaint: boolean) {
  const id = ++sequence;
  pending.set(id, { callback, due, needsPaint });
  schedule(due);
  return id;
}

export const companionFrames = {
  request(callback: FrameRequestCallback, lastDrawMs?: number, idle = false): number {
    const fps = idle ? 20 : 30;
    const due = lastDrawMs === undefined
      ? 0
      : (Math.floor((lastDrawMs + CLOCK_TOLERANCE_MS) * fps / 1000) + 1) * 1000 / fps;
    return enqueue(callback, due, true);
  },
  requestAt(callback: FrameRequestCallback, due: number): number {
    return enqueue(callback, due, false);
  },
  cancel(id: number) {
    pending.delete(id);
    if (pending.size) return;
    if (frame !== null) cancelAnimationFrame(frame);
    if (timer !== null) window.clearTimeout(timer);
    frame = null;
    timer = null;
    wakeAt = Infinity;
  },
};
