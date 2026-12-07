import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The host's per-request write/owner guard, carried through the vendored
 * launch path.
 *
 * The desktop backend re-checks its guard before it calls into the runtime,
 * but the managed Chrome launch itself still awaits: existing-runtime
 * reconciliation, HTTP/CDP reachability, copied-login snapshots, port probing.
 * A profile-hold or owner-generation change during those awaits must stop the
 * request before it writes the managed profile or starts a process. The
 * vendored launcher calls {@link assertManagedLaunchAllowed} right before those
 * irreversible steps; the guard is installed per call with async context so
 * concurrent runtimes never observe each other's guard.
 */
interface ManagedLaunchGuardScope {
  assert: () => void;
  refusal: { error: unknown } | undefined;
}

const guardStorage = new AsyncLocalStorage<ManagedLaunchGuardScope>();

/** Run `fn` (sync or async) inside the guard for one runtime call. */
export function runWithManagedLaunchGuard<T>(guard: (() => void) | undefined, fn: () => T): T {
  if (!guard) return fn();
  return guardStorage.run({ assert: guard, refusal: undefined }, fn);
}

/**
 * Refuse the current launch step when the host revoked it. No-op outside a
 * guarded call, so ordinary launches keep their existing semantics.
 */
export function assertManagedLaunchAllowed(): void {
  const scope = guardStorage.getStore();
  if (!scope) return;
  try {
    scope.assert();
  } catch (error) {
    // Remember the host's own error: the vendored dispatcher turns any throw
    // into a generic 500 body, so the runtime boundary rethrows the original
    // after dispatch to keep the host's error identity (owner changed, etc.).
    scope.refusal ??= { error };
    throw new ManagedLaunchRefusedError(error);
  }
}

/**
 * Original error when the guard refused during this call, consumed once by the
 * runtime boundary. Undefined for calls that never tripped the guard.
 */
export function consumeManagedLaunchRefusal(): unknown {
  const scope = guardStorage.getStore();
  if (!scope?.refusal) return undefined;
  const { error } = scope.refusal;
  scope.refusal = undefined;
  return error;
}

/** Marker error so a refusal is distinguishable from a genuine launch failure. */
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
