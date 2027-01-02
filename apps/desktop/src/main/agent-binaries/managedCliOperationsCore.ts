import type { ManagedCliKind } from './disabledEnginesCore.js';

export type ManagedCliOperation = 'install' | 'uninstall';

export function createManagedCliOperations<T>() {
  const inFlight = new Map<ManagedCliKind, { operation: ManagedCliOperation; task: Promise<T> }>();
  return {
    isBusy: (kind: ManagedCliKind): boolean => inFlight.has(kind),
    runningInstall(kind: ManagedCliKind): Promise<T> | undefined {
      const current = inFlight.get(kind);
      return current?.operation === 'install' ? current.task : undefined;
    },
    run(kind: ManagedCliKind, operation: ManagedCliOperation, work: () => Promise<T>): Promise<T> {
      const task = work().finally(() => {
        if (inFlight.get(kind)?.task === task) inFlight.delete(kind);
      });
      inFlight.set(kind, { operation, task });
      return task;
    },
  };
}
