import { AsyncLocalStorage } from 'node:async_hooks';

interface ManagedLaunchGuardScope {
  assert: () => void;
  refusal: { error: unknown } | undefined;
}

const guardStorage = new AsyncLocalStorage<ManagedLaunchGuardScope>();

export function runWithManagedLaunchGuard<T>(guard: (() => void) | undefined, fn: () => T): T {
  if (!guard) return fn();
  return guardStorage.run({ assert: guard, refusal: undefined }, fn);
}

export function assertManagedLaunchAllowed(): void {
  const scope = guardStorage.getStore();
  if (!scope) return;
  try {
    scope.assert();
  } catch (error) {
    scope.refusal ??= { error };
    throw new ManagedLaunchRefusedError(error);
  }
}

export function consumeManagedLaunchRefusal(): unknown {
  const scope = guardStorage.getStore();
  if (!scope?.refusal) return undefined;
  const { error } = scope.refusal;
  scope.refusal = undefined;
  return error;
}

export class ManagedLaunchRefusedError extends Error {
  constructor(readonly cause: unknown) {
    super(
      `managed browser launch refused: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
    this.name = 'ManagedLaunchRefusedError';
  }
}
