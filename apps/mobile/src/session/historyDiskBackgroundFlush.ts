import { AppState } from 'react-native';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { listBackgroundCacheFlushers, registerBackgroundCacheFlusher } from './backgroundCacheFlushRegistry';
import { flushParkedHistoryDiskWrites } from './remoteHistoryDiskCache';

export { registerBackgroundCacheFlusher };

const BACKGROUND_FLUSH_BUDGET_MS = 10_000;
const BACKGROUND_FLUSH_SAFETY_MARGIN_MS = 1_500;
const BACKGROUND_FLUSH_MIN_PASS_BUDGET_MS = 250;
type BackgroundWorkHandle = { budgetMs: number; end(): void };
export type BeginBackgroundWorkFn = (maxMs: number) => Promise<BackgroundWorkHandle>;
export type BackgroundFlushTrigger = 'inactive' | 'background' | 'manual';

let activeFlush: Promise<void> | null = null;
let flushAgain = false;

async function acquireBackgroundWork(beginWork?: BeginBackgroundWorkFn): Promise<BackgroundWorkHandle | null> {
  if (!beginWork) return null;
  try {
    return await beginWork(BACKGROUND_FLUSH_BUDGET_MS);
  } catch {
    return null;
  }
}

function resolveFlushDeadlineBudgetMs(grantedBudgetMs: number | null): number {
  if (grantedBudgetMs === 0) return 0;
  const raw = grantedBudgetMs !== null && Number.isFinite(grantedBudgetMs) && grantedBudgetMs > 0
    ? grantedBudgetMs
    : BACKGROUND_FLUSH_BUDGET_MS;
  if (raw <= BACKGROUND_FLUSH_SAFETY_MARGIN_MS * 2) {
    return Math.max(BACKGROUND_FLUSH_MIN_PASS_BUDGET_MS, Math.floor(raw * 0.85));
  }
  return raw - BACKGROUND_FLUSH_SAFETY_MARGIN_MS;
}

function waitWithinBudget(work: Promise<unknown>, remainingMs: number): Promise<boolean> {
  if (remainingMs <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(true);
    }, remainingMs);
    void work.finally(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(false);
    });
  });
}

export function flushBackgroundDiskCaches(
  options?: { beginWork?: BeginBackgroundWorkFn; trigger?: BackgroundFlushTrigger },
): Promise<void> {
  if (activeFlush) {
    flushAgain = true;
    return activeFlush;
  }
  let run: Promise<void> | undefined;
  run = (async () => {
    const startedAt = Date.now();
    const work = await acquireBackgroundWork(options?.beginWork);
    const deadlineAt = startedAt + resolveFlushDeadlineBudgetMs(work?.budgetMs ?? null);
    let passes = 0;
    let flusherCount = 0;
    let timedOut = false;
    try {
      do {
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0 || (passes > 0 && remainingMs < BACKGROUND_FLUSH_MIN_PASS_BUDGET_MS)) {
          timedOut = true;
          break;
        }
        flushAgain = false;
        passes += 1;
        const flushers = listBackgroundCacheFlushers();
        flusherCount = flushers.length;
        const tasks: Array<Promise<unknown>> = [
          Promise.resolve().then(() => flushParkedHistoryDiskWrites()),
        ];
        for (const flush of flushers) {
          tasks.push(Promise.resolve().then(() => flush()));
        }
        timedOut = await waitWithinBudget(Promise.allSettled(tasks), remainingMs);
        if (timedOut) break;
      } while (flushAgain);
    } finally {
      work?.end();
      if (activeFlush === run) activeFlush = null;
      mobileDebugLog('debug', 'lifecycle', 'background cache flush', {
        trigger: options?.trigger ?? 'manual',
        durationMs: Math.max(0, Date.now() - startedAt),
        grantedBudgetMs: work?.budgetMs ?? null,
        flusherCount,
        passes,
        ...(timedOut ? { timedOut: true } : {}),
      });
    }
  })();
  activeFlush = run;
  return run;
}

export function startHistoryDiskBackgroundFlush(options?: { beginWork?: BeginBackgroundWorkFn }): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pendingTrigger: 'inactive' | 'background' = 'background';
  let previousState: string | null | undefined = AppState.currentState;
  const cancelPending = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
  const scheduleFlush = (trigger: 'inactive' | 'background') => {
    pendingTrigger = trigger;
    cancelPending();
    timer = setTimeout(() => {
      timer = undefined;
      void flushBackgroundDiskCaches({ ...options, trigger: pendingTrigger });
    }, 0);
  };
  const subscription = AppState.addEventListener('change', (state) => {
    const prev = previousState;
    previousState = state;
    if (state === 'active') {
      cancelPending();
      return;
    }
    if (state === 'background') {
      scheduleFlush('background');
      return;
    }
    if (state === 'inactive' && prev !== 'background') {
      scheduleFlush('inactive');
    }
  });
  return () => {
    cancelPending();
    subscription.remove();
  };
}
