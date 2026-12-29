import { AuthApiError } from '@cindy/auth-client';

import { LOGIN_PREPARING_UNLOCK_TIMEOUT_MS, loginPreparingErrorState } from '../shared/authIpc';

export interface StartupTimeoutOpts<T> {
  timeoutMs: number;
  onTimeout: () => T | PromiseLike<T>;
  onLateResult?: (result: T) => void;
  onLateError?: (err: unknown) => void;
}

export async function awaitWithStartupTimeout<T>(
  flow: Promise<T>,
  opts: StartupTimeoutOpts<T>,
): Promise<T> {
  if (opts.timeoutMs <= 0) return flow;

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeout = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        resolve(opts.onTimeout());
      } catch (error) {
        reject(error);
      }
    }, opts.timeoutMs);
  });

  flow.then(
    (result) => {
      if (timedOut) opts.onLateResult?.(result);
    },
    (err) => {
      if (timedOut) opts.onLateError?.(err);
    },
  );

  try {
    return await Promise.race([flow, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function resolveColdStartTimeoutRecovery<TCurrent, TPending, TRecovered>(input: {
  ownerTransitionPending: boolean;
  authChangedSinceInitialize: boolean;
  loginCommitPending: boolean;
  loginCommittedSinceInitialize: boolean;
  refreshAccepted?: boolean;
  isStartupFallbackEpoch: (epoch: number) => boolean;
  timeoutStartEpoch: number;
  currentEpoch: number;
  currentState: TCurrent;
  pendingState: TPending;
  recover: () => Promise<TRecovered>;
}): Promise<TCurrent | TPending | TRecovered> {
  if (input.ownerTransitionPending || input.loginCommitPending) return input.pendingState;
  if (input.loginCommittedSinceInitialize || input.refreshAccepted) return input.currentState;
  if (input.authChangedSinceInitialize || input.currentEpoch !== input.timeoutStartEpoch) {
    if (
      input.currentEpoch === input.timeoutStartEpoch ||
      !input.isStartupFallbackEpoch(input.currentEpoch)
    ) {
      return input.currentState;
    }
  }
  return input.recover();
}

export class ColdStartAuthFallbackRegistry {
  private readonly fallbacks = new Map<number, number>();

  record(fromEpoch: number, toEpoch: number): void {
    if (toEpoch > fromEpoch) this.fallbacks.set(fromEpoch, toEpoch);
  }

  containsOnlyFallbacks(fromEpoch: number, toEpoch: number): boolean {
    let epoch = fromEpoch;
    while (epoch < toEpoch) {
      const nextEpoch = this.fallbacks.get(epoch);
      if (nextEpoch === undefined || nextEpoch <= epoch || nextEpoch > toEpoch) return false;
      epoch = nextEpoch;
    }
    return epoch === toEpoch;
  }

  commitIfCurrent<T>(input: {
    flowEpoch: number;
    currentEpoch: number;
    commit: () => T;
  }): { committed: true; value: T } | { committed: false } {
    if (!this.containsOnlyFallbacks(input.flowEpoch, input.currentEpoch)) {
      return { committed: false };
    }
    return { committed: true, value: input.commit() };
  }

  clear(): void {
    this.fallbacks.clear();
  }
}

export function commitColdStartRefreshIfCurrent<T>(input: {
  registry: ColdStartAuthFallbackRegistry;
  flowEpoch: number;
  currentEpoch: number;
  commit: () => T;
}):
  | { superseded: true }
  | { superseded: false; flowEpoch: number; value: T } {
  const result = input.registry.commitIfCurrent({
    flowEpoch: input.flowEpoch,
    currentEpoch: input.currentEpoch,
    commit: input.commit,
  });
  if (!result.committed) return { superseded: true };
  return { superseded: false, flowEpoch: input.currentEpoch, value: result.value };
}

export const LOGIN_PREPARING_GATE_TIMEOUT_MS = LOGIN_PREPARING_UNLOCK_TIMEOUT_MS;

export interface PreparingGateLog {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

export type LoginProvidersLoadFailure = {
  success: false;
  code: string;
  retryAt?: number;
  state: ReturnType<typeof loginPreparingErrorState>;
};

export function mapLoginProvidersLoadFailure(error: unknown): LoginProvidersLoadFailure {
  const code = error instanceof AuthApiError ? error.code : 'AUTH_SERVICE_UNAVAILABLE';
  const state = loginPreparingErrorState(
    code,
    error instanceof AuthApiError ? error.retryAt : undefined,
    error instanceof AuthApiError ? error.statusCode : undefined,
  );
  return {
    success: false,
    code,
    state,
    ...(state.retryAt !== undefined ? { retryAt: state.retryAt } : {}),
  };
}

export async function awaitLoginProvidersWithPreparingGate<T>(
  getProviders: Promise<T>,
  log: PreparingGateLog,
): Promise<T> {
  return awaitWithStartupTimeout(getProviders, {
    timeoutMs: LOGIN_PREPARING_GATE_TIMEOUT_MS,
    onTimeout: () => {
      log.warn(
        `login providers still pending after ${LOGIN_PREPARING_GATE_TIMEOUT_MS}ms — unlocking the preparing UI`,
      );
      throw new AuthApiError(
        'AUTH_SERVICE_UNAVAILABLE',
        0,
        'Authentication server did not respond in time',
      );
    },
    onLateResult: () => log.info('login providers settled after preparing gate timeout'),
    onLateError: (err) =>
      log.warn('login providers request failed after preparing gate timeout', err),
  });
}
