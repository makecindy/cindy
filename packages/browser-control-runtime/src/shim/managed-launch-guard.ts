import { AsyncLocalStorage } from 'node:async_hooks';
import type { WindowsChromeProcessControl } from './chrome-startup.js';

interface ManagedLaunchGuardScope {
  assert?: () => void;
  windowsChromeProcessControl?: WindowsChromeProcessControl;
  refusal?: { error: unknown };
}

const guardStorage = new AsyncLocalStorage<ManagedLaunchGuardScope>();

export function runWithManagedLaunchGuard<T>(
  guard: (() => void) | undefined,
  fn: () => T,
  windowsChromeProcessControl?: WindowsChromeProcessControl,
): T {
  if (!guard && !windowsChromeProcessControl) return fn();
  return guardStorage.run({ assert: guard, windowsChromeProcessControl }, fn);
}

export function getWindowsChromeProcessControl(): WindowsChromeProcessControl | undefined {
  return process.platform === 'win32' ? guardStorage.getStore()?.windowsChromeProcessControl : undefined;
}

export function assertManagedLaunchAllowed(): void {
  const scope = guardStorage.getStore();
  if (!scope) return;
  try {
    scope.assert?.();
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
