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
  let pendingPatch: Partial<T> | null = null;
  let revision = 0;
  const mergedRevisions = new WeakMap<T, number>();

  return {
    setSession(sessionId) {
      if (sessionId === currentSessionId) return;
      currentSessionId = sessionId;
      pendingPatch = null;
      revision += 1;
    },
    stage(sessionId, patch) {
      if (sessionId !== currentSessionId) return;
      pendingPatch = { ...(pendingPatch ?? {}), ...patch };
      revision += 1;
    },
    merge(sessionId, snapshot) {
      if (sessionId !== currentSessionId || !pendingPatch) return snapshot;
      const merged = { ...snapshot, ...pendingPatch };
      mergedRevisions.set(merged, revision);
      return merged;
    },
    acknowledgeCommitted(sessionId, snapshot) {
      if (sessionId !== currentSessionId || !pendingPatch) return;
      if (mergedRevisions.get(snapshot) === revision) pendingPatch = null;
    },
  };
}
