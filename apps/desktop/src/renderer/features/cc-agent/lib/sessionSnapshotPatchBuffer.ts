export interface SessionSnapshotPatchBuffer<T extends object> {
  setSession(sessionId: string | null): void;
  stage(sessionId: string, patch: Partial<T>): void;
  merge(sessionId: string, snapshot: T): T;
  acknowledgeCommitted(sessionId: string, snapshot: T): void;
}

export function createSessionSnapshotPatchBuffer<
  T extends object,
>(): SessionSnapshotPatchBuffer<T> {
  let currentSessionId: string | null = null;
  let pending: {
    patch: Partial<T>;
    mergedByBase: WeakMap<T, T>;
    results: WeakSet<T>;
  } | null = null;

  return {
    setSession(sessionId) {
      if (sessionId === currentSessionId) return;
      currentSessionId = sessionId;
      pending = null;
    },
    stage(sessionId, patch) {
      if (sessionId !== currentSessionId) return;
      pending = {
        patch: { ...pending?.patch, ...patch },
        mergedByBase: new WeakMap(),
        results: new WeakSet(),
      };
    },
    merge(sessionId, snapshot) {
      if (sessionId !== currentSessionId || !pending || pending.results.has(snapshot)) return snapshot;
      const cached = pending.mergedByBase.get(snapshot);
      if (cached) return cached;
      const merged = { ...snapshot, ...pending.patch };
      pending.mergedByBase.set(snapshot, merged);
      pending.results.add(merged);
      return merged;
    },
    acknowledgeCommitted(sessionId, snapshot) {
      if (sessionId === currentSessionId && pending?.results.has(snapshot)) pending = null;
    },
  };
}
