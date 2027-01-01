import { mobileDebugLog } from './mobileDebugLog';

const additionalWork = {
  home_restore: 0, home_build: 0, store_notify: 0, code_lex: 0, history_fit: 0, history_json: 0, history_fs: 0,
  history_compare: 0, react_render: 0,
};
export const stallPhases = Object.freeze(Object.keys(additionalWork) as (keyof typeof additionalWork)[]);
export type StallWork = typeof additionalWork & { frameHandleMs: number; messageBuildMs: number; cryptoMs: number };

function emptyWork(): StallWork {
  return { ...additionalWork, frameHandleMs: 0, messageBuildMs: 0, cryptoMs: 0 };
}

let renderTimed = false;

export function markRenderTimed(): void {
  renderTimed = true;
}

let active: ReturnType<typeof createWindow> | undefined;
let local: ReturnType<typeof createWindow> | undefined;

function createWindow(now: () => number, reportFailure?: () => void) {
  const window = { now: readClock, totals: emptyWork(), parent: undefined as keyof StallWork | undefined, failed: false };
  function readClock(): number {
    try {
      return now();
    } catch {
      if (!window.failed) {
        window.failed = true;
        reportFailure?.();
      }
      return NaN;
    }
  }
  return window;
}

export function startStallWork(now: () => number) {
  const window = createWindow(now, () => {
    mobileDebugLog('warn', 'performance', 'stall timing stopped', { reason: 'clock_failed' });
  });
  active = window;
  return {
    take() {
      if (window.failed) return undefined;
      const totals = window.totals;
      window.totals = emptyWork();
      if (!renderTimed) totals.react_render = NaN;
      return totals;
    },
    stop() {
      if (active === window) active = undefined;
    },
  };
}

export function startLocalStallWork(now: () => number) {
  const window = createWindow(now);
  local = window;
  return {
    takePhase(stalled: boolean) {
      const totals = window.totals;
      window.totals = emptyWork();
      if (!stalled || window.failed) return undefined;
      let phase: string | undefined;
      let phaseMs = 0;
      for (const key of stallPhases) {
        const ms = totals[key];
        if (Number.isFinite(ms) && ms > phaseMs) {
          phase = key;
          phaseMs = ms;
        }
      }
      if (Number.isFinite(totals.frameHandleMs) && totals.frameHandleMs > phaseMs) {
        phase = 'frame_handle';
        phaseMs = totals.frameHandleMs;
      }
      const roundedMs = Math.round(phaseMs);
      return phase && roundedMs > 0 ? { phase, phaseMs: roundedMs } : undefined;
    },
    stop() {
      if (local === window) local = undefined;
    },
  };
}

function timeInWindow<A extends unknown[], T>(
  window: ReturnType<typeof createWindow>,
  key: keyof StallWork,
  work: (...args: A) => T,
  args: A,
): T {
  const { parent, totals, now } = window;
  const started = now();
  window.parent = key;
  try {
    return work(...args);
  } finally {
    const elapsed = now() - started;
    window.parent = parent;
    totals[key] += elapsed;
    if (parent) totals[parent] -= elapsed;
  }
}

export function timedStallWork<A extends unknown[], T>(key: keyof StallWork, work: (...args: A) => T) {
  const timeAutomatic = (...args: A): T => {
    const window = active;
    if (!window || window.failed) return work(...args);
    return timeInWindow(window, key, work, args);
  };
  return (...args: A): T => {
    const window = local;
    if (!window || window.failed) return timeAutomatic(...args);
    return timeInWindow(window, key, timeAutomatic, args);
  };
}
