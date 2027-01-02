const durations = [0, 1, 10, 100, 1000, 5000, 15000, 60000, 300000, 1800000];
const counts = [0, 1, 2, 4, 8, 16, 32, 64, 128, 256];

export function crashObservationTime(): number | undefined {
  try {
    const now = performance.now();
    return Number.isFinite(now) ? now : undefined;
  } catch {
    return undefined;
  }
}

function bucket(value: number | undefined, thresholds: number[]) {
  if (value === undefined || !Number.isFinite(value) || value < 0) return 'u';
  let index = 0;
  while (index + 1 < thresholds.length && value >= thresholds[index + 1]!) index++;
  return String(index);
}

function createWindow(notify: () => void) {
  return {
    notify, since: crashObservationTime(), pending: 0, peak: 0, reconnects: 0, retries: 0,
    maxWriteMs: undefined as number | undefined, timeouts: 0,
  };
}

let windowState: ReturnType<typeof createWindow> | undefined;

export function observeCrashWork(notify?: () => void) {
  windowState = notify ? createWindow(notify) : undefined;
}

function changed() {
  try { windowState?.notify(); } catch {}
}

export function observeHistoryPending() {
  const current = windowState;
  if (!current) return;
  current.pending++;
  current.peak = Math.max(current.peak, current.pending);
  changed();
  return () => {
    if (current !== windowState) return;
    current.pending--;
    changed();
  };
}

export function observeDiskWrite() {
  const current = windowState;
  if (!current) return;
  const start = crashObservationTime();
  return (failure?: unknown) => {
    if (current !== windowState) return;
    const end = crashObservationTime();
    if (start !== undefined && end !== undefined && end >= start) {
      current.maxWriteMs = Math.max(current.maxWriteMs ?? 0, end - start);
    }
    try {
      const error = failure as { name?: unknown; code?: unknown } | undefined;
      if (error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT' || error?.code === 'ERR_TIMEOUT') current.timeouts++;
    } catch {}
    changed();
  };
}

export function observeRelayEvent(event: 'reconnected' | 'retry') {
  if (!windowState) return;
  if (event === 'retry') windowState.retries++;
  else windowState.reconnects++;
  changed();
}

export function sampleCrashWork(link: string | null): string {
  const state = windowState;
  if (!state) return '3uuuuuuu';
  const connection = link === 'stopped' ? 0 : link === 'connecting' ? 1 : link === 'online' ? 2 : 3;
  const now = crashObservationTime();
  const elapsed = now !== undefined && state.since !== undefined ? now - state.since : undefined;
  const sample = [
    connection, bucket(elapsed, durations), bucket(state.pending, counts), bucket(state.peak, counts),
    bucket(state.reconnects, counts), bucket(state.retries, counts), bucket(state.maxWriteMs, durations),
    state.maxWriteMs === undefined ? 'u' : bucket(state.timeouts, counts),
  ].join('');
  state.since = now;
  state.peak = state.pending;
  state.reconnects = state.retries = state.timeouts = 0;
  state.maxWriteMs = undefined;
  return sample;
}
