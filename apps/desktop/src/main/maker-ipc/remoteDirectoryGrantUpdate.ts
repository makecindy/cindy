export type RemoteDirectoryGrantAxis = 'extraDirs' | 'writableDirs';

export interface RemoteDirectoryGrantSession {
  setExtraDirs(dirs: string[], options?: { rollback: true }): Promise<void>;
  setWritableDirs(dirs: string[]): Promise<void>;
}

export interface RemoteDirectoryGrantUpdateDeps {
  assertWriteAllowed?(): void;
  validate(dirs: string[]): Promise<{ valid: string[]; rejected: unknown[] }>;
  readExtraDirs(): Promise<string[]>;
  readWritableDirs(): Promise<string[]>;
  excludeConflicts(candidates: readonly string[], blocked: readonly string[]): Promise<string[]>;
  persist(patch: { extraDirs?: string[]; writableDirs?: string[] }): Promise<void>;
  /** Close the live harness when rollback cannot prove that old permissions were restored. */
  terminate(): Promise<unknown>;
}

export interface RemoteDirectoryGrantUpdateResult {
  dirs: string[];
  rejectedCount: number;
  changed: boolean;
}

/** Remote executors have no native picker on the controller; only retain/revoke exact grants. */
export function isPersistedDirectoryGrantSubset(
  requested: readonly string[],
  persisted: readonly string[],
): boolean {
  const allowed = new Set(persisted);
  return requested.every((directory) => allowed.has(directory));
}

/**
 * Apply one directory-grant axis while the caller holds the session route lock.
 * Both persisted axes are read inside that lock, so a concurrent controller validates
 * against the latest complete grant state. Persistence failure restores the harness
 * closure first, then best-effort restores SQLite + patched-session mirrors.
 */
export async function applyRemoteDirectoryGrantUpdate(
  axis: RemoteDirectoryGrantAxis,
  requestedDirs: string[],
  session: RemoteDirectoryGrantSession,
  deps: RemoteDirectoryGrantUpdateDeps,
): Promise<RemoteDirectoryGrantUpdateResult> {
  const validation = await deps.validate(requestedDirs);
  const [previousExtraDirs, previousWritableDirs] = await Promise.all([
    deps.readExtraDirs(),
    deps.readWritableDirs(),
  ]);
  const previousDirs = axis === 'extraDirs' ? previousExtraDirs : previousWritableDirs;
  const blockedDirs = axis === 'extraDirs' ? previousWritableDirs : previousExtraDirs;
  const nextDirs = await deps.excludeConflicts(validation.valid, blockedDirs);
  const changed = previousDirs.length !== nextDirs.length
    || previousDirs.some((dir, index) => dir !== nextDirs[index]);
  const applyRuntime = (dirs: string[]) => axis === 'extraDirs'
    ? session.setExtraDirs(dirs)
    : session.setWritableDirs(dirs);
  const rollbackRuntime = () => axis === 'extraDirs'
    ? session.setExtraDirs(previousDirs, { rollback: true })
    : session.setWritableDirs(previousDirs);
  const patch = (dirs: string[]) => axis === 'extraDirs'
    ? { extraDirs: dirs }
    : { writableDirs: dirs };

  deps.assertWriteAllowed?.();
  try {
    await applyRuntime(nextDirs);
  } catch (applyError) {
    try {
      await rollbackRuntime();
    } catch (rollbackError) {
      const errors: unknown[] = [applyError, rollbackError];
      try {
        await deps.terminate();
      } catch (terminateError) {
        errors.push(terminateError);
      }
      throw new AggregateError(
        errors,
        `${axis} runtime apply and rollback both failed; live session terminated`,
      );
    }
    throw applyError;
  }

  let persistenceStarted = false;
  try {
    deps.assertWriteAllowed?.();
    // A rebuilt runtime still needs the grants even when SQLite already has them.
    // Only persistence/mirror broadcasts are redundant in that case.
    if (changed) {
      persistenceStarted = true;
      await deps.persist(patch(nextDirs));
    }
  } catch (persistenceError) {
    const rollbackErrors: unknown[] = [];
    try {
      await rollbackRuntime();
    } catch (error) {
      rollbackErrors.push(error);
    }
    try {
      if (persistenceStarted) {
        deps.assertWriteAllowed?.();
        await deps.persist(patch(previousDirs));
      }
    } catch (error) {
      rollbackErrors.push(error);
    }
    if (rollbackErrors.length > 0) {
      try {
        await deps.terminate();
      } catch (error) {
        rollbackErrors.push(error);
      }
      throw new AggregateError(
        [persistenceError, ...rollbackErrors],
        `${axis} persistence rollback failed; live session terminated`,
      );
    }
    throw persistenceError;
  }

  return {
    dirs: nextDirs,
    rejectedCount: validation.rejected.length + validation.valid.length - nextDirs.length,
    changed,
  };
}
