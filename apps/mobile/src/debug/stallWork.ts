import { mobileDebugLog } from './mobileDebugLog';

const additionalWork = {
  home_restore: 0, home_build: 0, store_notify: 0, code_lex: 0, history_fit: 0, history_json: 0, history_fs: 0,
  history_compare: 0, react_render: 0,
};
export const stallPhases = Object.freeze(Object.keys(additionalWork) as (keyof typeof additionalWork)[]);
type StallTotals = typeof additionalWork & { frameHandleMs: number; messageBuildMs: number; cryptoMs: number };
export type StallWork = StallTotals & { longestCallMs: Partial<Record<keyof StallTotals, number>> };

const localOnlyWork = { home_snapshot: 0, schedule_index: 0, direct_parse: 0 };
type LocalOnlyPhase = keyof typeof localOnlyWork;
const localPhases = [
  ...stallPhases, ...(Object.keys(localOnlyWork) as LocalOnlyPhase[]),
  'frameHandleMs', 'messageBuildMs', 'cryptoMs',
] as const;
type LocalPhase = (typeof localPhases)[number];
const localPhaseLabels: Partial<Record<LocalPhase, string>> = {
  frameHandleMs: 'frame_handle',
  messageBuildMs: 'message_build',
  cryptoMs: 'crypto',
};

function emptyWork(): StallTotals {
  return { ...additionalWork, frameHandleMs: 0, messageBuildMs: 0, cryptoMs: 0 };
}

function emptyLocalWork() {
  return { ...emptyWork(), ...localOnlyWork };
}

let renderTimed = false;

export function markRenderTimed(): void {
  renderTimed = true;
}

let active: ReturnType<typeof createWindow<keyof StallTotals>> | undefined;
let local: ReturnType<typeof createWindow<keyof StallTotals | LocalOnlyPhase>> | undefined;

function createWindow<K extends string>(now: () => number, totals: Record<K, number>, reportFailure?: () => void) {
  const window = {
    now: readClock, totals, longestCallMs: {} as Partial<Record<K, number>>,
    parent: undefined as K | undefined, nestedMs: 0, failed: false,
  };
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
  const window = createWindow(now, emptyWork(), () => {
    mobileDebugLog('warn', 'performance', 'stall timing stopped', { reason: 'clock_failed' });
  });
  active = window;
  return {
    take(): StallWork | undefined {
      if (window.failed) return undefined;
      const { totals, longestCallMs } = window;
      window.totals = emptyWork();
      window.longestCallMs = {};
      if (!renderTimed) totals.react_render = NaN;
      return { ...totals, longestCallMs };
    },
    stop() {
      if (active === window) active = undefined;
    },
  };
}

export function startLocalStallWork(now: () => number) {
  const window = createWindow(now, emptyLocalWork());
  local = window;
  return {
    takePhase(stalled: boolean) {
      const totals = window.totals;
      window.totals = emptyLocalWork();
      if (!stalled || window.failed) return undefined;
      let phase: LocalPhase | undefined;
      let phaseMs = 0;
      for (const key of localPhases) {
        const ms = totals[key];
        if (Number.isFinite(ms) && ms > phaseMs) {
          phase = key;
          phaseMs = ms;
        }
      }
      const roundedMs = Math.round(phaseMs);
      return phase && roundedMs > 0 ? { phase: localPhaseLabels[phase] ?? phase, phaseMs: roundedMs } : undefined;
    },
    stop() {
      if (local === window) local = undefined;
    },
  };
}

function timeInWindow<K extends string, A extends unknown[], T>(
  window: ReturnType<typeof createWindow<K>>,
  key: K,
  work: (...args: A) => T,
  args: A,
): T {
  const { parent, totals, longestCallMs, nestedMs, now } = window;
  if (parent === key) return work(...args);
  const started = now();
  window.parent = key;
  window.nestedMs = 0;
  try {
    return work(...args);
  } finally {
    const elapsed = now() - started;
    const ownMs = elapsed - window.nestedMs;
    window.parent = parent;
    window.nestedMs = nestedMs + elapsed;
    totals[key] += ownMs;
    longestCallMs[key] = Math.max(longestCallMs[key] ?? 0, ownMs);
  }
}

export function timedLocalStallWork<A extends unknown[], T>(key: LocalOnlyPhase, work: (...args: A) => T) {
  return (...args: A): T => {
    const window = local;
    if (!window || window.failed) return work(...args);
    return timeInWindow(window, key, work, args);
  };
}

export function timedStallWork<A extends unknown[], T>(key: keyof StallTotals, work: (...args: A) => T) {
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
