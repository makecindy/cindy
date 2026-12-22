const OP_TTL_MS = 2_000;

const MAX_ASSERTIONS = 3;

const TOMBSTONE_LIFETIME_FACTOR = 3;

const MAX_OPS_PER_KEY = 100;

interface LoggedOp<Op> {
  op: Op;
  recordedAt: number;
  assertions: number;
}

export interface StorageReconcilerConfig<S, Op> {
  read: (key: string) => S;
  apply: (state: S, op: Op) => S;
  persist: (key: string, state: S) => void;
  adopt: (key: string, state: S) => void;
  compact?: ((log: readonly Op[], op: Op) => readonly Op[]) | undefined;
  tombstone?: ((op: Op) => boolean) | undefined;
}

export interface StorageReconciler<Op> {
  record: (key: string, op: Op) => void;
  schedule: (key: string) => void;
  hasOps: (key: string) => boolean;
  loggedKeys: () => string[];
  __resetForTest: () => void;
}

function lockManager(): LockManager | undefined {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  return locks && typeof locks.request === 'function' ? locks : undefined;
}

export function createStorageReconciler<S, Op>(
  config: StorageReconcilerConfig<S, Op>,
): StorageReconciler<Op> {
  const logs = new Map<string, Array<LoggedOp<Op>>>();
  const inflight = new Set<string>();
  const rerun = new Set<string>();

  function lifetimeFactor(op: Op): number {
    return config.tombstone?.(op) === true ? TOMBSTONE_LIFETIME_FACTOR : 1;
  }

  function prune(key: string): Array<LoggedOp<Op>> {
    const log = logs.get(key);
    if (!log) return [];
    const now = Date.now();
    const alive = log.filter((entry) => {
      const factor = lifetimeFactor(entry.op);
      return (
        now - entry.recordedAt < OP_TTL_MS * factor
        && entry.assertions < MAX_ASSERTIONS * factor
      );
    });
    if (alive.length === log.length) return log;
    if (alive.length === 0) {
      logs.delete(key);
      return [];
    }
    logs.set(key, alive);
    return alive;
  }

  function record(key: string, op: Op): void {
    const log = prune(key);
    const plain = log.map((entry) => entry.op);
    const compacted = config.compact ? config.compact(plain, op) : [...plain, op];
    const existing = new Map<Op, LoggedOp<Op>>();
    for (const entry of log) existing.set(entry.op, entry);
    const now = Date.now();
    let next = compacted.map(
      (o) => existing.get(o) ?? { op: o, recordedAt: now, assertions: 0 },
    );
    if (next.length > MAX_OPS_PER_KEY) next = next.slice(next.length - MAX_OPS_PER_KEY);
    if (next.length === 0) logs.delete(key);
    else logs.set(key, next);
  }

  function reconcileNow(key: string): void {
    const log = prune(key);
    if (log.length === 0) return;
    let state: S;
    try {
      state = config.read(key);
    } catch {
      return;
    }
    const base = state;
    for (const entry of log) {
      let next: S;
      try {
        next = config.apply(state, entry.op);
      } catch {
        continue;
      }
      if (next === state) continue;
      entry.assertions += 1;
      state = next;
    }
    if (state !== base) config.persist(key, state);
    else config.adopt(key, state);
    prune(key);
  }

  function schedule(key: string): void {
    if (prune(key).length === 0) return;
    if (inflight.has(key)) {
      rerun.add(key);
      return;
    }
    const locks = lockManager();
    if (!locks) return;
    inflight.add(key);
    const finish = (): void => {
      inflight.delete(key);
      if (rerun.delete(key)) schedule(key);
    };
    let request: Promise<unknown>;
    try {
      request = Promise.resolve(
        locks.request(key, () => {
          try {
            reconcileNow(key);
          } catch {
          }
        }),
      );
    } catch {
      inflight.delete(key);
      return;
    }
    void request.then(finish, finish);
  }

  return {
    record,
    schedule,
    hasOps: (key) => prune(key).length > 0,
    loggedKeys: () => [...logs.keys()].filter((key) => prune(key).length > 0),
    __resetForTest: () => {
      logs.clear();
      inflight.clear();
      rerun.clear();
    },
  };
}
