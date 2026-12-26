const TAIL_GAP_MS = 400;
const MAX_WAIT_MS = 2_000;
const SWR_FAILURE_BACKOFF_BASE_MS = 2_000;
const SWR_FAILURE_BACKOFF_MAX_MS = 30_000;
const MAX_TRACKED_KEYS = 64;

export interface GroupListReadOptions {
  ttlMs?: number;
  swrMs?: number;
}

export interface GroupListRunOptions {
  allowCache?: boolean;
}

export function createGroupListReads<T extends { ok: boolean }>(
  revision: () => number,
  options: GroupListReadOptions = {},
) {
  const ttlMs = Math.max(0, options.ttlMs ?? 0);
  const swrMs = Math.max(ttlMs, options.swrMs ?? 0);
  type Read = { revision: number; startedAt: number; settledAt?: number; promise: Promise<T>; tail?: Promise<T> };
  type CachedEntry = { revision: number; settledAt: number; value: T };
  type BackoffEntry = { failures: number; retryAt: number };
  const reads = new Map<string, Read>();
  const cached = new Map<string, CachedEntry>();
  const swrBackoff = new Map<string, BackoffEntry>();
  const waits = new Set<() => void>();
  let generation = 0;
  let disposed = false;
  const trim = <V>(map: Map<string, V>) => {
    while (map.size > MAX_TRACKED_KEYS) map.delete(map.keys().next().value!);
  };
  const resting = (read: Read) => read.settledAt !== undefined && Date.now() < read.settledAt + TAIL_GAP_MS;
  const recordSwrFailure = (key: string, startedGeneration: number) => {
    if (generation !== startedGeneration) return;
    const prev = swrBackoff.get(key);
    const failures = (prev?.failures ?? 0) + 1;
    const delay = Math.min(SWR_FAILURE_BACKOFF_MAX_MS, SWR_FAILURE_BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 6));
    swrBackoff.set(key, { failures, retryAt: Date.now() + delay });
    trim(swrBackoff);
  };
  const start = (key: string, load: () => Promise<T>, following = false, background = false): Promise<T> => {
    const startedGeneration = generation;
    for (const [old, read] of reads) if (read.settledAt !== undefined && !read.tail && !resting(read)) reads.delete(old);
    const read: Read = { revision: revision(), startedAt: Date.now(), promise: load() };
    reads.set(key, read);
    const settle = (rest: boolean) => {
      read.settledAt = Date.now();
      if (!rest && !read.tail && reads.get(key) === read) reads.delete(key);
    };
    read.promise.then(result => {
      settle(following && result.ok);
      if (result.ok) {
        if (generation === startedGeneration) swrBackoff.delete(key);
        if (generation === startedGeneration && (ttlMs > 0 || swrMs > 0) && revision() === read.revision) {
          cached.set(key, { revision: read.revision, settledAt: read.settledAt!, value: result });
          trim(cached);
        }
      } else if (background) {
        recordSwrFailure(key, startedGeneration);
      }
    }, () => {
      settle(false);
      if (background) recordSwrFailure(key, startedGeneration);
    });
    return read.promise;
  };
  const turn = (read: Read) => new Promise<void>(resolve => {
    const until = (at: number) => Math.max(0, Math.min(at, read.startedAt + MAX_WAIT_MS) - Date.now());
    const finish = () => {
      clearTimeout(timer);
      waits.delete(finish);
      resolve();
    };
    let timer = setTimeout(finish, until(Infinity));
    waits.add(finish);
    read.promise.then(result => {
      if (!waits.has(finish)) return;
      if (!result.ok) return finish();
      clearTimeout(timer);
      timer = setTimeout(finish, until(read.settledAt! + TAIL_GAP_MS));
    }, finish);
  });
  return {
    run(key: string, load: () => Promise<T>, runOptions?: GroupListRunOptions): Promise<T> {
      const currentRevision = revision();
      if (runOptions?.allowCache === true && (ttlMs > 0 || swrMs > 0)) {
        const hit = cached.get(key);
        if (hit && hit.revision === currentRevision) {
          const age = Date.now() - hit.settledAt;
          if (age < ttlMs) return Promise.resolve(hit.value);
          if (age < swrMs) {
            const previous = reads.get(key);
            const backoff = swrBackoff.get(key);
            const idle = !previous || (previous.settledAt !== undefined && !previous.tail && !resting(previous));
            if (idle && (!backoff || Date.now() >= backoff.retryAt)) {
              void start(key, load, false, true).catch(() => undefined);
            }
            return Promise.resolve(hit.value);
          }
        }
      }
      const previous = reads.get(key);
      if (!previous || (previous.settledAt !== undefined && !previous.tail && !resting(previous))) return start(key, load);
      if (previous.settledAt === undefined && previous.revision === currentRevision) return previous.promise;
      const queuedGeneration = generation;
      return previous.tail ??= turn(previous).then(() => {
        if (generation !== queuedGeneration) return disposed ? { ok: false } as T : previous.promise;
        const latest = reads.get(key);
        return latest && latest !== previous && latest.settledAt === undefined && latest.revision === revision()
          ? latest.promise
          : start(key, load, true);
      });
    },
    clear() {
      generation += 1;
      reads.clear();
      cached.clear();
      swrBackoff.clear();
    },
    dispose() {
      disposed = true;
      generation += 1;
      reads.clear();
      cached.clear();
      swrBackoff.clear();
      for (const finish of [...waits]) finish();
    },
    trackedKeyCount() {
      return { cached: cached.size, backoff: swrBackoff.size };
    },
  };
}
