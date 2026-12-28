export const DEFAULT_SHARE_RECOVERY_RETRY_DELAYS_MS = Object.freeze([1_500, 3_000, 6_000, 12_000, 30_000] as const);
export const DEFAULT_SHARE_RECOVERY_MAX_SIGNAL_RETRIES = 3;

export interface ShareRecoveryRetryTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface ShareRecoveryRetryOptions {
  delaysMs?: readonly number[];
  maxSignalRetries?: number;
  timers?: ShareRecoveryRetryTimers;
  canRetry(): boolean;
  run(): Promise<boolean>;
}

const defaultTimers: ShareRecoveryRetryTimers = {
  set(fn, ms) {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clear(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export function createShareRecoveryRetry(options: ShareRecoveryRetryOptions) {
  const delays = options.delaysMs ?? DEFAULT_SHARE_RECOVERY_RETRY_DELAYS_MS;
  const maxSignals = options.maxSignalRetries ?? DEFAULT_SHARE_RECOVERY_MAX_SIGNAL_RETRIES;
  const timers = options.timers ?? defaultTimers;
  let stopped = false;
  let needsRecovery = false;
  let inFlight = false;
  let pendingSignal = false;
  let timedAttempts = 0;
  let signalAttempts = 0;
  let generation = 0;
  let timer: unknown;

  function clearTimer() {
    if (timer === undefined) return;
    const handle = timer;
    timer = undefined;
    timers.clear(handle);
  }

  function arm() {
    if (stopped || !needsRecovery || inFlight || timer !== undefined || timedAttempts >= delays.length) return;
    if (!options.canRetry()) {
      cancel();
      return;
    }
    const delay = delays[timedAttempts]!;
    const at = generation;
    timer = timers.set(() => {
      timer = undefined;
      if (stopped || at !== generation || !needsRecovery || inFlight) return;
      if (!options.canRetry()) {
        cancel();
        return;
      }
      timedAttempts++;
      launch();
    }, delay);
  }

  function launch() {
    if (stopped || inFlight) return;
    if (!options.canRetry()) {
      cancel();
      return;
    }
    clearTimer();
    inFlight = true;
    const at = generation;
    Promise.resolve().then(() => {
      if (stopped || at !== generation) return false;
      if (!options.canRetry()) {
        cancel();
        return false;
      }
      return options.run();
    }).then(
      ok => {
        if (stopped || at !== generation) return;
        inFlight = false;
        if (ok) {
          succeeded();
          return;
        }
        if (!options.canRetry()) {
          cancel();
          return;
        }
        needsRecovery = true;
        if (pendingSignal && signalAttempts < maxSignals) {
          pendingSignal = false;
          signalAttempts++;
          launch();
          return;
        }
        pendingSignal = false;
        arm();
      },
      () => {
        if (stopped || at !== generation) return;
        inFlight = false;
        if (!options.canRetry()) {
          cancel();
          return;
        }
        needsRecovery = true;
        pendingSignal = false;
        arm();
      },
    );
  }

  function succeeded() {
    clearTimer();
    needsRecovery = false;
    inFlight = false;
    pendingSignal = false;
    timedAttempts = 0;
    signalAttempts = 0;
    generation++;
  }

  function cancel() {
    clearTimer();
    needsRecovery = false;
    inFlight = false;
    pendingSignal = false;
    timedAttempts = 0;
    signalAttempts = 0;
    generation++;
  }

  function begin() {
    if (stopped) return;
    clearTimer();
    needsRecovery = false;
    inFlight = true;
    pendingSignal = false;
    timedAttempts = 0;
    signalAttempts = 0;
    generation++;
  }

  function reset() {
    cancel();
  }

  function failed() {
    if (stopped || !options.canRetry()) {
      cancel();
      return;
    }
    inFlight = false;
    needsRecovery = true;
    if (pendingSignal && signalAttempts < maxSignals) {
      pendingSignal = false;
      signalAttempts++;
      launch();
      return;
    }
    pendingSignal = false;
    arm();
  }

  function signal() {
    if (stopped) return;
    if (!options.canRetry()) {
      cancel();
      return;
    }
    if (inFlight) {
      if (signalAttempts < maxSignals) pendingSignal = true;
      return;
    }
    if (!needsRecovery || signalAttempts >= maxSignals) return;
    clearTimer();
    signalAttempts++;
    launch();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    cancel();
  }

  return { begin, succeeded, failed, signal, reset, cancel, stop };
}

export type ShareRecoveryRetry = ReturnType<typeof createShareRecoveryRetry>;
