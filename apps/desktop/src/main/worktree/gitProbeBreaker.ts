import { GitExecError, type gitExec } from './gitExec';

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

export class GitProbeSkippedError extends Error {
  constructor() {
    super('git probe skipped because the scan circuit tripped after consecutive timeouts');
    this.name = 'GitProbeSkippedError';
  }
}

export interface GitProbeCircuit {
  readonly tripped: boolean;
  readonly timeoutCount: number;
  readonly skippedCount: number;
  readonly trippedProbes: readonly string[];
  trySkip(): boolean;
  run<T>(probe: string, task: () => Promise<T>): Promise<BatchProbeOutcome<T>>;
  guard(exec: typeof gitExec): typeof gitExec;
  track(exec: typeof gitExec): typeof gitExec;
}

export function createGitProbeCircuit(threshold = CONSECUTIVE_STATUS_TIMEOUT_LIMIT): GitProbeCircuit {
  const breakers = new Map<string, ConsecutiveTimeoutBreaker>();
  let gateSkipped = 0;

  const breakerFor = (probe: string): ConsecutiveTimeoutBreaker => {
    let breaker = breakers.get(probe);
    if (!breaker) {
      breaker = createConsecutiveTimeoutBreaker(threshold);
      breakers.set(probe, breaker);
    }
    return breaker;
  };
  const isTripped = (): boolean => {
    for (const breaker of breakers.values()) {
      if (breaker.tripped) return true;
    }
    return false;
  };
  const trySkip = (): boolean => {
    if (!isTripped()) return false;
    gateSkipped += 1;
    return true;
  };
  const run = async <T>(probe: string, task: () => Promise<T>): Promise<BatchProbeOutcome<T>> => {
    if (trySkip()) return { skipped: true };
    return breakerFor(probe).run(task);
  };
  const guard = (exec: typeof gitExec): typeof gitExec => (args, cwd, opts) => {
    if (trySkip()) return Promise.reject(new GitProbeSkippedError());
    return exec(args, cwd, {
      ...opts,
      assertBeforeSpawn: () => {
        opts?.assertBeforeSpawn?.();
        if (trySkip()) throw new GitProbeSkippedError();
      },
    });
  };

  return {
    get tripped() {
      return isTripped();
    },
    get timeoutCount() {
      let total = 0;
      for (const breaker of breakers.values()) total += breaker.timeoutCount;
      return total;
    },
    get skippedCount() {
      let total = gateSkipped;
      for (const breaker of breakers.values()) total += breaker.skippedCount;
      return total;
    },
    get trippedProbes() {
      return [...breakers].filter(([, breaker]) => breaker.tripped).map(([probe]) => probe);
    },
    trySkip,
    run,
    guard,
    track(exec) {
      const guarded = guard(exec);
      return async (args, cwd, opts) => {
        const outcome = await run(args[0] ?? '', () => guarded(args, cwd, opts));
        if (outcome.skipped) throw new GitProbeSkippedError();
        return outcome.value;
      };
    },
  };
}
