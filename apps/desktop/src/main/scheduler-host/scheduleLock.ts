interface LockEntry {
  active: number;
  waiters: Array<{
    maxConcurrency: number;
    wake: () => void;
  }>;
}

const locks = new Map<string, LockEntry>();

export async function withScheduleLock<T>(
  scheduleId: string,
  signal: AbortSignal,
  fn: () => Promise<T>,
  maxConcurrency = 1,
): Promise<T> {
  const limit = Math.max(1, Math.floor(maxConcurrency));
  let entry = locks.get(scheduleId);
  if (!entry) {
    entry = { active: 0, waiters: [] };
    locks.set(scheduleId, entry);
  }

  const release = (): void => {
    entry.active = Math.max(0, entry.active - 1);
    while (entry.waiters.length > 0) {
      const next = entry.waiters[0]!;
      if (entry.active >= next.maxConcurrency) break;
      entry.waiters.shift();
      entry.active += 1;
      next.wake();
    }
    if (entry.active === 0 && entry.waiters.length === 0 && locks.get(scheduleId) === entry) {
      locks.delete(scheduleId);
    }
  };

  if (entry.active < limit && entry.waiters.length === 0) {
    if (signal.aborted) {
      if (entry.active === 0 && entry.waiters.length === 0 && locks.get(scheduleId) === entry) {
        locks.delete(scheduleId);
      }
      throw new Error('schedule execution aborted before acquiring schedule lock');
    }
    entry.active += 1;
  } else {
    // Scheduler registers a run before it waits for this per-schedule lock. A
    // delete/pause can therefore abort a run while it is waiting here; do not
    // let that stale callback create a session after it acquires a permit.
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('schedule execution aborted while waiting for schedule lock'));
        return;
      }
      let settled = false;
      const waiter = {
        maxConcurrency: limit,
        wake: () => {
          if (settled) {
            release();
            return;
          }
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        const idx = entry.waiters.indexOf(waiter);
        if (idx >= 0) entry.waiters.splice(idx, 1);
        if (entry.active === 0 && entry.waiters.length === 0 && locks.get(scheduleId) === entry) {
          locks.delete(scheduleId);
        }
        reject(new Error('schedule execution aborted while waiting for schedule lock'));
      };
      entry.waiters.push(waiter);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  try {
    if (signal.aborted) {
      throw new Error('schedule execution aborted before acquiring schedule lock');
    }
    return await fn();
  } finally {
    release();
  }
}
