type Coordinator = <T>(sessionIds: readonly string[], operation: () => Promise<T>) => Promise<T>;

let coordinator: Coordinator = async (_sessionIds, operation) => operation();

export function configureBotModelSelectionCoordinator(next: Coordinator): void {
  coordinator = next;
}

export function coordinateBotModelSelection<T>(sessionIds: readonly string[], operation: () => Promise<T>): Promise<T> {
  return coordinator(sessionIds, operation);
}

export function createBotModelSelectionCoordinator(deps: {
  acquireSessionLock(sessionId: string): Promise<() => void>;
  cancelRecovery(sessionId: string): void;
  invalidate(sessionId: string): void;
}): Coordinator {
  return async (sessionIds, operation) => {
    const ids = [...new Set(sessionIds)].sort();
    const releases: Array<() => void> = [];
    try {
      for (const id of ids) releases.push(await deps.acquireSessionLock(id));
      const result = await operation();
      for (const id of ids) {
        deps.cancelRecovery(id);
        deps.invalidate(id);
      }
      return result;
    } finally {
      for (const release of releases.reverse()) release();
    }
  };
}
