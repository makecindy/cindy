const permissionChanges = new Map<string, Promise<void>>();

export function withSessionPermissionChange<T>(
  sessionId: string,
  change: () => Promise<T>,
): Promise<T> {
  const previous = permissionChanges.get(sessionId) ?? Promise.resolve();
  const operation = previous.then(change);
  const settled = operation.then(() => undefined, () => undefined);
  permissionChanges.set(sessionId, settled);
  return operation.finally(() => {
    if (permissionChanges.get(sessionId) === settled) permissionChanges.delete(sessionId);
  });
}

const recoveryWatches = new Map<string, Set<AbortController>>();
const permissionRevisions = new Map<string, WeakRef<object>>();
const releasedRevisions = new FinalizationRegistry<string>(sessionId => {
  if (!permissionRevisions.get(sessionId)?.deref()) permissionRevisions.delete(sessionId);
});

export function captureSessionPermissionRevision(sessionId: string) {
  let revision = permissionRevisions.get(sessionId)?.deref();
  if (!revision) {
    revision = {};
    permissionRevisions.set(sessionId, new WeakRef(revision));
    releasedRevisions.register(revision, sessionId);
  }
  return () => permissionRevisions.get(sessionId)?.deref() === revision;
}

export function watchSessionPermissionChanges(sessionId: string) {
  const controller = new AbortController();
  const watches = recoveryWatches.get(sessionId) ?? new Set<AbortController>();
  watches.add(controller);
  recoveryWatches.set(sessionId, watches);
  return {
    signal: controller.signal,
    dispose() {
      watches.delete(controller);
      if (watches.size === 0 && recoveryWatches.get(sessionId) === watches) recoveryWatches.delete(sessionId);
    },
  };
}

export function invalidateSessionPermissionRevision(sessionId: string): void {
  permissionRevisions.delete(sessionId);
}

export function invalidateSessionPermissionRecoveries(sessionId: string): void {
  invalidateSessionPermissionRevision(sessionId);
  for (const watch of recoveryWatches.get(sessionId) ?? []) watch.abort();
}
