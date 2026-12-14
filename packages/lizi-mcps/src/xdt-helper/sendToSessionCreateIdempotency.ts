export interface SendToSessionCreateDeduplicatorOptions {
  getScopeKey?: () => string | null | undefined;
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

interface CompletedEntry<TResult> {
  result: TResult;
  expiresAt: number;
}

interface InFlightEntry<TResult> {
  controller: AbortController;
  waiters: Set<symbol>;
  promise: Promise<TResult>;
}

const DEFAULT_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_ENTRIES = 512;

export interface SendToSessionCreateDeduplicator {
  run<TResult extends { ok: boolean }>(input: {
    callerKey: string;
    device?: string;
    idempotencyKey: string;
    signal?: AbortSignal;
    execute: (signal: AbortSignal) => Promise<TResult>;
    cancelledResult: () => TResult;
  }): Promise<TResult>;
  clear(): void;
}

export function createSendToSessionCreateDeduplicator(
  options: SendToSessionCreateDeduplicatorOptions = {},
): SendToSessionCreateDeduplicator {
  const ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_TTL_MS);
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const now = options.now ?? Date.now;
  const completed = new Map<string, CompletedEntry<unknown>>();
  const inFlight = new Map<string, InFlightEntry<unknown>>();

  const buildKey = (callerKey: string, device: string | undefined, idempotencyKey: string): string =>
    JSON.stringify([options.getScopeKey?.() ?? '', callerKey, device ?? 'local', idempotencyKey]);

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
    async run<TResult extends { ok: boolean }>(input: {
      callerKey: string;
      device?: string;
      idempotencyKey: string;
      signal?: AbortSignal;
      execute: (signal: AbortSignal) => Promise<TResult>;
      cancelledResult: () => TResult;
    }): Promise<TResult> {
      if (input.signal?.aborted) {
        return input.cancelledResult();
      }
      const key = buildKey(input.callerKey, input.device, input.idempotencyKey);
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
        const entry: InFlightEntry<TResult> = {
          controller,
          waiters: new Set<symbol>(),
          promise: Promise.resolve() as unknown as Promise<TResult>,
        };
        entry.promise = Promise.resolve()
          .then(() => input.execute(controller.signal))
          .then(
            (result) => {
              if (inFlight.get(key) === entry) {
                inFlight.delete(key);
              }
              if (result.ok) {
                storeCompleted(key, result);
              }
              return result;
            },
            (error) => {
              if (inFlight.get(key) === entry) {
                inFlight.delete(key);
              }
              throw error;
            },
          );
        entry.promise.catch(() => undefined);
        inFlight.set(key, entry as InFlightEntry<unknown>);
        active = entry;
      }

      const waiterId = Symbol('send-to-session-create-waiter');
      active.waiters.add(waiterId);

      const signal = input.signal;
      if (!signal) {
        try {
          return await active.promise;
        } finally {
          active.waiters.delete(waiterId);
        }
      }

      let onAbort: (() => void) | undefined;
      const aborted = new Promise<{ kind: 'aborted' }>((resolve) => {
        if (signal.aborted) {
          resolve({ kind: 'aborted' });
          return;
        }
        onAbort = () => resolve({ kind: 'aborted' });
        signal.addEventListener('abort', onAbort, { once: true });
      });

      try {
        const raced = await Promise.race([
          active.promise.then(
            (value) => ({ kind: 'done' as const, value }),
            (error) => ({ kind: 'rejected' as const, error }),
          ),
          aborted,
        ]);
        if (raced.kind === 'aborted') {
          active.waiters.delete(waiterId);
          if (active.waiters.size === 0) {
            if (inFlight.get(key) === active) {
              inFlight.delete(key);
            }
            active.controller.abort();
          }
          return input.cancelledResult();
        }
        if (raced.kind === 'rejected') {
          throw raced.error;
        }
        return raced.value;
      } finally {
        if (onAbort) signal.removeEventListener('abort', onAbort);
        active.waiters.delete(waiterId);
      }
    },

    clear(): void {
      completed.clear();
      for (const entry of inFlight.values()) {
        entry.controller.abort();
      }
      inFlight.clear();
    },
  };
}
