import path from 'node:path';

/**
 * Bound native process creation and share pending probes; never cache completed Git state.
 * The probe must bound its Git commands and await cleanup before settling.
 *
 * Callers may pass their own abort signal. Each waiter unsubscribes independently; the shared
 * probe is aborted only once the last waiter has left, so one cancelled window cannot fail the
 * request another window is still waiting on.
 */
export function createCwdProbeScheduler<T, O = undefined>(
  probe: (cwd: string, signal: AbortSignal, opts: O | undefined) => Promise<T>,
) {
  interface PendingEntry {
    promise: Promise<T>;
    controller: AbortController;
    waiters: number;
  }
  const pending = new Map<string, PendingEntry>();
  const queue: Array<() => void> = [];
  let active = 0;

  const drain = () => {
    while (active < 4 && queue.length > 0) {
      queue.shift()!();
    }
  };

  const retire = (key: string, entry: PendingEntry) => {
    if (pending.get(key) === entry) pending.delete(key);
  };

  return (cwd: string, signal?: AbortSignal, opts?: O): Promise<T> => {
    // Refuse before creating or queueing work: an already-cancelled caller must not leave an
    // internal promise that nobody observes (an unhandled rejection can end the Host process).
    if (signal?.aborted) return Promise.reject(signal.reason);
    const key = path.resolve(cwd);
    let entry = pending.get(key);
    if (!entry) {
      const controller = new AbortController();
      let resolve!: (value: T) => void;
      let reject!: (reason: unknown) => void;
      const result = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      // The stored promise may end up unobserved when every waiter aborts; keep it handled.
      result.catch(() => undefined);
      const created: PendingEntry = { promise: result, controller, waiters: 0 };
      pending.set(key, created);
      queue.push(() => {
        active++;
        const finish = () => {
          retire(key, created);
          active--;
          drain();
        };
        void Promise.resolve()
          .then(() => {
            if (controller.signal.aborted) throw controller.signal.reason;
            return probe(key, controller.signal, opts);
          })
          .then(
            (value) => {
              finish();
              resolve(value);
            },
            (error: unknown) => {
              finish();
              reject(error);
            },
          );
      });
      drain();
      entry = created;
    }
    const current = entry;
    current.waiters++;
    if (!signal) return current.promise;
    const abortEntry = (reason: unknown) => {
      current.waiters--;
      if (current.waiters === 0) {
        // Leave the map before aborting so a later caller starts a fresh probe instead of
        // joining the one it just cancelled.
        retire(key, current);
        current.controller.abort(reason);
      }
    };
    if (signal.aborted) {
      abortEntry(signal.reason);
      return Promise.reject(signal.reason);
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        abortEntry(signal.reason);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      current.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          current.waiters--;
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          current.waiters--;
          reject(error);
        },
      );
    });
  };
}
