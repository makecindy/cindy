export interface OrcaUiAssignmentHistoryGate {
  waitUntilQueryable(leadSessionId: string, snapshotBeforeMs: number): Promise<boolean>;
  notifyUserMessagePersisted(leadSessionId: string): void;
}

export interface OrcaUiAssignmentDispatchClaims {
  runOnce<T>(
    params: { leadSessionId: string; workerSessionId: string; snapshotBeforeMs: number },
    dispatch: () => Promise<T>,
  ): Promise<T>;
}

export function createOrcaUiAssignmentDispatchClaims(): OrcaUiAssignmentDispatchClaims {
  const claims = new Map<string, Promise<unknown>>();

  return {
    runOnce(params, dispatch) {
      const key = JSON.stringify([
        params.leadSessionId,
        params.workerSessionId,
        params.snapshotBeforeMs,
      ]);
      const existing = claims.get(key);
      if (existing) return existing as ReturnType<typeof dispatch>;

      const claimed = Promise.resolve().then(dispatch);
      claims.set(key, claimed);
      return claimed;
    },
  };
}

export function createOrcaUiAssignmentHistoryGate(deps: {
  hasUserMessageSince: (leadSessionId: string, snapshotBeforeMs: number) => Promise<boolean>;
  timeoutMs?: number;
}): OrcaUiAssignmentHistoryGate {
  const waiters = new Map<string, Set<() => void>>();
  const timeoutMs = deps.timeoutMs ?? 30_000;

  const removeWaiter = (leadSessionId: string, resolve: () => void) => {
    const current = waiters.get(leadSessionId);
    current?.delete(resolve);
    if (current?.size === 0) waiters.delete(leadSessionId);
  };

  return {
    async waitUntilQueryable(leadSessionId, snapshotBeforeMs) {
      const deadline = Date.now() + timeoutMs;
      while (true) {
        let notify!: () => void;
        const persisted = new Promise<void>((resolve) => {
          notify = resolve;
        });
        const current = waiters.get(leadSessionId) ?? new Set<() => void>();
        current.add(notify);
        waiters.set(leadSessionId, current);

        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          if (await deps.hasUserMessageSince(leadSessionId, snapshotBeforeMs)) return true;
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) return false;
          const notified = await Promise.race([
            persisted.then(() => true),
            new Promise<false>((resolve) => {
              timer = setTimeout(() => resolve(false), remainingMs);
            }),
          ]);
          if (!notified) {
            return deps.hasUserMessageSince(leadSessionId, snapshotBeforeMs);
          }
        } finally {
          if (timer) clearTimeout(timer);
          removeWaiter(leadSessionId, notify);
        }
      }
    },

    notifyUserMessagePersisted(leadSessionId) {
      for (const resolve of waiters.get(leadSessionId) ?? []) resolve();
    },
  };
}
