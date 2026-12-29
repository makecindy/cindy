export interface ReadInvokeDedupPolicy {
  inFlightWindowMs: number;
  resultTtlMs: number;
}

const DEDUP_READ_POLICIES: Readonly<Record<string, ReadInvokeDedupPolicy>> = {
  'git-context:pr-refs:list': { inFlightWindowMs: 2_000, resultTtlMs: 3_000 },
  'git-context:pr-status': { inFlightWindowMs: 2_000, resultTtlMs: 3_000 },
  'git-context:mr-status': { inFlightWindowMs: 2_000, resultTtlMs: 3_000 },
  'maker:get-new-maker-defaults': { inFlightWindowMs: 2_000, resultTtlMs: 2_000 },
  'worktree:detect-cwd': { inFlightWindowMs: 2_000, resultTtlMs: 5_000 },
};

const MAX_CACHED_ENTRIES = 128;

export function isDeduplicatedReadInvoke(channel: string): boolean {
  return Object.prototype.hasOwnProperty.call(DEDUP_READ_POLICIES, channel);
}

interface InFlightEntry {
  deviceId: string;
  channel: string;
  startedAt: number;
  generation: number;
  seq: number;
  promise: Promise<unknown>;
}

interface CachedEntry {
  deviceId: string;
  channel: string;
  expiresAt: number;
  value: unknown;
}

export interface ReadInvokeDeduplicator {
  run<T>(
    deviceId: string,
    channel: string,
    args: readonly unknown[] | undefined,
    task: () => Promise<T>,
    options?: { noResultCache?: boolean },
  ): Promise<T>;
  invalidate(deviceId?: string, channel?: string): void;
}

function buildKey(deviceId: string, channel: string, args: readonly unknown[] | undefined): string | null {
  try {
    return JSON.stringify([deviceId, channel, args ?? []]);
  } catch {
    return null;
  }
}

export function createReadInvokeDeduplicator(
  now: () => number = Date.now,
): ReadInvokeDeduplicator {
  const inFlight = new Map<string, InFlightEntry>();
  const cached = new Map<string, CachedEntry>();
  const latestSeq = new Map<string, number>();
  const generations = new Map<string, number>();
  let globalGeneration = 0;
  let nextSeq = 0;

  const currentGeneration = (deviceId: string, channel: string): number =>
    globalGeneration
    + (generations.get(deviceId) ?? 0)
    + (generations.get(`${deviceId}\u0000${channel}`) ?? 0);

  const recordLatestSeq = (key: string): number => {
    const seq = ++nextSeq;
    latestSeq.delete(key);
    latestSeq.set(key, seq);
    if (latestSeq.size > MAX_CACHED_ENTRIES * 2) {
      for (const candidate of latestSeq.keys()) {
        if (latestSeq.size <= MAX_CACHED_ENTRIES * 2) break;
        if (!inFlight.has(candidate) && !cached.has(candidate)) latestSeq.delete(candidate);
      }
    }
    return seq;
  };

  const pruneCached = (at: number) => {
    for (const [key, entry] of cached) {
      if (at >= entry.expiresAt) cached.delete(key);
    }
    while (cached.size > MAX_CACHED_ENTRIES) {
      const oldest = cached.keys().next().value;
      if (oldest === undefined) break;
      cached.delete(oldest);
    }
  };

  return {
    run<T>(
      deviceId: string,
      channel: string,
      args: readonly unknown[] | undefined,
      task: () => Promise<T>,
      options?: { noResultCache?: boolean },
    ): Promise<T> {
      const policy = DEDUP_READ_POLICIES[channel];
      if (!policy) return task();
      const key = buildKey(deviceId, channel, args);
      if (key === null) return task();
      if (options?.noResultCache === true) {
        cached.delete(key);
        inFlight.delete(key);
        recordLatestSeq(key);
        return task();
      }
      const at = now();
      const hit = cached.get(key);
      if (hit) {
        if (at < hit.expiresAt) return Promise.resolve(hit.value as T);
        cached.delete(key);
      }
      const running = inFlight.get(key);
      if (running && at - running.startedAt < policy.inFlightWindowMs) {
        return running.promise as Promise<T>;
      }
      const generation = currentGeneration(deviceId, channel);
      const seq = recordLatestSeq(key);
      let taskPromise: Promise<T>;
      try {
        taskPromise = Promise.resolve(task());
      } catch (err) {
        return Promise.reject(err);
      }
      const entry: InFlightEntry = {
        deviceId,
        channel,
        startedAt: at,
        generation,
        seq,
        promise: taskPromise,
      };
      inFlight.set(key, entry);
      void entry.promise.then(
        (value) => {
          if (inFlight.get(key) === entry) inFlight.delete(key);
          if (currentGeneration(deviceId, channel) !== entry.generation) return;
          if (latestSeq.get(key) !== entry.seq) return;
          const settledAt = now();
          cached.delete(key);
          cached.set(key, {
            deviceId,
            channel,
            expiresAt: settledAt + policy.resultTtlMs,
            value,
          });
          pruneCached(settledAt);
        },
        () => {
          if (inFlight.get(key) === entry) inFlight.delete(key);
        },
      );
      return entry.promise as Promise<T>;
    },

    invalidate(deviceId?: string, channel?: string): void {
      if (deviceId === undefined) {
        globalGeneration += 1;
        inFlight.clear();
        cached.clear();
        latestSeq.clear();
        return;
      }
      if (channel === undefined) {
        generations.set(deviceId, (generations.get(deviceId) ?? 0) + 1);
        for (const [key, entry] of inFlight) {
          if (entry.deviceId === deviceId) inFlight.delete(key);
        }
        for (const [key, entry] of cached) {
          if (entry.deviceId === deviceId) cached.delete(key);
        }
        return;
      }
      const scope = `${deviceId}\u0000${channel}`;
      generations.set(scope, (generations.get(scope) ?? 0) + 1);
      for (const [key, entry] of inFlight) {
        if (entry.deviceId === deviceId && entry.channel === channel) inFlight.delete(key);
      }
      for (const [key, entry] of cached) {
        if (entry.deviceId === deviceId && entry.channel === channel) cached.delete(key);
      }
    },
  };
}
