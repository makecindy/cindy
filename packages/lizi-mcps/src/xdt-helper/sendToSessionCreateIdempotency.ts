export interface SendToSessionCreateDeduplicatorOptions {
  getScopeKey?: () => string | null | undefined;
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

export interface SendToSessionCreateRunInput<TResult extends { ok: boolean }> {
  callerKey: string;
  device?: string;
  idempotencyKey: string;
  signal?: AbortSignal;
  execute: (signal: AbortSignal) => Promise<TResult>;
  cancelledResult: () => TResult;
}

interface CompletedEntry<TResult> {
  result: TResult;
  expiresAt: number;
}

type SettledOutcome<TResult> =
  | { kind: 'resolved'; value: TResult }
  | { kind: 'rejected'; error: unknown };

interface InFlightEntry<TResult> {
  controller: AbortController;
  generation: number;
  liveWaiters: Set<symbol>;
  subscribers: Set<(outcome: SettledOutcome<TResult>) => void>;
  aborted: boolean;
  settled?: SettledOutcome<TResult>;
}

const DEFAULT_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_ENTRIES = 512;

export function isCacheableSendToSessionCreateResult(result: {
  ok: boolean;
  errorCode?: unknown;
  recoverySessionId?: unknown;
}): boolean {
  if (result.ok) return true;
  if (typeof result.recoverySessionId === 'string' && result.recoverySessionId.length > 0) {
    return true;
  }
  return result.errorCode === 'DELIVERY_UNKNOWN' || result.errorCode === 'CREATED_NOT_DELIVERED';
}

export interface SendToSessionCreateDeduplicator {
  run<TResult extends { ok: boolean }>(input: SendToSessionCreateRunInput<TResult>): Promise<TResult>;
  clear(): void;
}

export function createSendToSessionCreateDeduplicator(
  options: SendToSessionCreateDeduplicatorOptions = {},
): SendToSessionCreateDeduplicator {
  const ttlMs = Number.isFinite(options.ttlMs) ? Math.max(1, options.ttlMs!) : DEFAULT_TTL_MS;
  const maxEntries = Number.isFinite(options.maxEntries)
    ? Math.max(1, Math.floor(options.maxEntries!))
    : DEFAULT_MAX_ENTRIES;
  const now = options.now ?? Date.now;
  const completed = new Map<string, CompletedEntry<unknown>>();
  const inFlight = new Map<string, InFlightEntry<unknown>>();
  let generation = 0;

  const buildKey = (
    scopeKey: string,
    callerKey: string,
    device: string | undefined,
    idempotencyKey: string,
  ): string => JSON.stringify([scopeKey, callerKey, device ?? 'local', idempotencyKey]);

  const pruneCompleted = (currentTime: number): void => {
    for (const [key, entry] of completed) {
      if (entry.expiresAt <= currentTime) {
        completed.delete(key);
      }
    }
    while (completed.size > maxEntries) {
      const oldest = completed.keys().next().value;
      if (oldest === undefined) break;
      completed.delete(oldest);
    }
  };

  const storeCompleted = (key: string, result: unknown): void => {
    const currentTime = now();
    completed.delete(key);
    completed.set(key, { result, expiresAt: currentTime + ttlMs });
    pruneCompleted(currentTime);
  };

  return {
    async run<TResult extends { ok: boolean }>(
      input: SendToSessionCreateRunInput<TResult>,
    ): Promise<TResult> {
      const initialScopeKey = options.getScopeKey?.() ?? '';
      const key = buildKey(initialScopeKey, input.callerKey, input.device, input.idempotencyKey);

      for (;;) {
        if (input.signal?.aborted) {
          return input.cancelledResult();
        }
        const currentTime = now();
        const cached = completed.get(key);
        if (cached) {
          if (cached.expiresAt > currentTime) {
            completed.delete(key);
            completed.set(key, cached);
            return cached.result as TResult;
          }
          completed.delete(key);
        }

        let active = inFlight.get(key) as InFlightEntry<TResult> | undefined;
        if (!active) {
          const controller = new AbortController();
          const entryGeneration = generation;
          const entry: InFlightEntry<TResult> = {
            controller,
            generation: entryGeneration,
            liveWaiters: new Set<symbol>(),
            subscribers: new Set<(outcome: SettledOutcome<TResult>) => void>(),
            aborted: false,
          };
          const finishEntry = (outcome: SettledOutcome<TResult>): void => {
            if (inFlight.get(key) === entry) {
              inFlight.delete(key);
            }
            if (
              entryGeneration === generation &&
              outcome.kind === 'resolved' &&
              isCacheableSendToSessionCreateResult(outcome.value)
            ) {
              storeCompleted(key, outcome.value);
            }
            entry.settled = outcome;
            const listeners = [...entry.subscribers];
            entry.subscribers.clear();
            entry.liveWaiters.clear();
            for (const listener of listeners) {
              listener(outcome);
            }
          };

          inFlight.set(key, entry as InFlightEntry<unknown>);
          Promise.resolve()
            .then(() =>
              entry.controller.signal.aborted
                ? input.cancelledResult()
                : input.execute(controller.signal),
            )
            .then(
              (value) => finishEntry({ kind: 'resolved', value }),
              (error) => finishEntry({ kind: 'rejected', error }),
            );
          active = entry;
        }

        const entry = active;
        const waiterId = Symbol('send-to-session-create-waiter');
        const signal = input.signal;
        const waitResult = await new Promise<{ kind: 'aborted' } | { kind: 'settled'; outcome: SettledOutcome<TResult> }>(
          (resolve) => {
            if (entry.settled) {
              resolve({ kind: 'settled', outcome: entry.settled });
              return;
            }
            if (signal?.aborted) {
              resolve({ kind: 'aborted' });
              return;
            }
            if (!entry.aborted) {
              entry.liveWaiters.add(waiterId);
            }

            let done = false;
            const onSettled = (outcome: SettledOutcome<TResult>) => {
              if (done) return;
              done = true;
              if (onAbort && signal) signal.removeEventListener('abort', onAbort);
              entry.liveWaiters.delete(waiterId);
              resolve({ kind: 'settled', outcome });
            };
            const onAbort = signal
              ? () => {
                  if (done) return;
                  done = true;
                  entry.subscribers.delete(onSettled);
                  entry.liveWaiters.delete(waiterId);
                  if (!entry.aborted && entry.liveWaiters.size === 0) {
                    entry.aborted = true;
                    entry.controller.abort();
                  }
                  resolve({ kind: 'aborted' });
                }
              : undefined;

            entry.subscribers.add(onSettled);
            if (signal && onAbort) {
              signal.addEventListener('abort', onAbort, { once: true });
            }
          },
        );

        if (waitResult.kind === 'aborted') {
          return input.cancelledResult();
        }

        const { outcome } = waitResult;
        if (entry.generation !== generation) {
          if (outcome.kind === 'rejected') throw outcome.error;
          return outcome.value;
        }
        if (outcome.kind === 'resolved' && isCacheableSendToSessionCreateResult(outcome.value)) {
          return outcome.value;
        }
        if (
          entry.aborted &&
          (options.getScopeKey?.() ?? '') === initialScopeKey &&
          !input.signal?.aborted
        ) {
          continue;
        }
        if (outcome.kind === 'rejected') {
          throw outcome.error;
        }
        return outcome.value;
      }
    },

    clear(): void {
      generation += 1;
      completed.clear();
      for (const entry of inFlight.values()) {
        entry.aborted = true;
        entry.controller.abort();
      }
      inFlight.clear();
    },
  };
}
