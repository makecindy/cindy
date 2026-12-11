import { GitExecError } from './gitExec';

export const CONSECUTIVE_STATUS_TIMEOUT_LIMIT = 3;

export type BatchProbeOutcome<T> =
  | { skipped: true }
  | { skipped: false; value: T };

export interface ConsecutiveTimeoutBreaker {
  readonly tripped: boolean;
  readonly timeoutCount: number;
  readonly skippedCount: number;
  trySkip(): boolean;
  run<T>(task: () => Promise<T>): Promise<BatchProbeOutcome<T>>;
}

export function isGitTimeoutError(error: unknown): boolean {
  if (error instanceof GitExecError) return error.timedOut;
  if (!error || typeof error !== 'object') return false;
  return (error as { timedOut?: unknown }).timedOut === true;
}

export function createConsecutiveTimeoutBreaker(
  threshold = CONSECUTIVE_STATUS_TIMEOUT_LIMIT,
  isTimeout: (error: unknown) => boolean = isGitTimeoutError,
): ConsecutiveTimeoutBreaker {
  const limit = Number.isFinite(threshold)
    ? Math.max(1, Math.floor(threshold))
    : CONSECUTIVE_STATUS_TIMEOUT_LIMIT;
  let consecutiveTimeouts = 0;
  let totalTimeouts = 0;
  let totalSkipped = 0;
  let inFlight = 0;
  let tripped = false;
  const waiters: Array<() => void> = [];

  const wakeWaiters = () => {
    while (waiters.length > 0 && (tripped || consecutiveTimeouts === 0 || inFlight === 0)) {
      const next = waiters.shift()!;
      next();
      if (!tripped && consecutiveTimeouts > 0) break;
    }
  };

  const acquire = async (): Promise<boolean> => {
    while (true) {
      if (tripped) return false;
      if (consecutiveTimeouts === 0 || inFlight === 0) {
        inFlight += 1;
        return true;
      }
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    }
  };

  return {
    get tripped() {
      return tripped;
    },
    get timeoutCount() {
      return totalTimeouts;
    },
    get skippedCount() {
      return totalSkipped;
    },
    trySkip() {
      if (!tripped) return false;
      totalSkipped += 1;
      return true;
    },
    async run<T>(task: () => Promise<T>): Promise<BatchProbeOutcome<T>> {
      if (!(await acquire())) {
        totalSkipped += 1;
        return { skipped: true };
      }
      try {
        const value = await task();
        if (!tripped) consecutiveTimeouts = 0;
        return { skipped: false, value };
      } catch (error) {
        if (isTimeout(error)) {
          totalTimeouts += 1;
          if (!tripped) {
            consecutiveTimeouts += 1;
            if (consecutiveTimeouts >= limit) {
              tripped = true;
            }
          }
        } else if (!tripped) {
          consecutiveTimeouts = 0;
        }
        throw error;
      } finally {
        inFlight -= 1;
        wakeWaiters();
      }
    },
  };
}
