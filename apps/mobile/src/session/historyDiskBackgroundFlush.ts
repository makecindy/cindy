import { AppState } from 'react-native';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { listBackgroundCacheFlushers, registerBackgroundCacheFlusher } from './backgroundCacheFlushRegistry';
import { flushParkedHistoryDiskWrites } from './remoteHistoryDiskCache';

export { registerBackgroundCacheFlusher };

const BACKGROUND_FLUSH_BUDGET_MS = 10_000;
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

/**
 * Flush parked history writes and registered disk caches under a native background-work grant.
 * Coalesces overlapping triggers (e.g. iOS `inactive` immediately followed by `background`).
 */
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
    let passes = 0;
    let flusherCount = 0;
    try {
      do {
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
        await Promise.allSettled(tasks);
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
      });
    }
  })();
  activeFlush = run;
  return run;
}

/**
 * Leaving a task parks its history snapshot instead of serializing it on the navigation path.
 * Flush on both `inactive` (iOS app-switcher/lock before termination) and `background`, inside a
 * native background-work grant so serial disk writes complete before OS suspension.
 * The open task page parks its own snapshot from its AppState listener, which may run after this
 * root one; flush after every listener of this change event has run.
 */
export function startHistoryDiskBackgroundFlush(options?: { beginWork?: BeginBackgroundWorkFn }): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pendingTrigger: 'inactive' | 'background' = 'background';
  const scheduleFlush = (trigger: 'inactive' | 'background') => {
    pendingTrigger = trigger;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void flushBackgroundDiskCaches({ ...options, trigger: pendingTrigger });
    }, 0);
  };
  const subscription = AppState.addEventListener('change', (state) => {
    if (state === 'inactive' || state === 'background') scheduleFlush(state);
  });
  return () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    subscription.remove();
  };
}
