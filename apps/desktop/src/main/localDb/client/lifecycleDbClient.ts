import type { CreateDbClientOptions, DbClient } from './DbClient.js';
import { isSqliteCorruption } from './sqliteCorruption.js';
import { waitForRetainedDbClient } from './pendingOperations.js';

export type LifecycleDbClientMode =
  | 'worker'
  | 'inproc-fallback'
  | 'unchanged'
  | 'skipped'
  | 'failed';

export interface LifecycleDbClientEnsureResult {
  mode: LifecycleDbClientMode;
  shouldReleaseMainDb: boolean;
}

export interface LifecycleDbClientLog {
  info(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, meta?: unknown): void;
}

export interface LifecycleDbClientManagerDeps {
  getCurrentDbPath(): string | null;
  closeMainDb(userId: string): void;
  quarantineMainDb(userId: string, error: Error): void;
  createWorkerClient(opts: CreateDbClientOptions): Promise<DbClient>;
  createInprocClient(options?: Pick<CreateDbClientOptions, 'onCorruption'>): Promise<DbClient>;
  setCurrentDbClient(client: DbClient, userId: string): void;
  clearCurrentDbClient(client?: DbClient): void;
  log: LifecycleDbClientLog;
}

export interface LifecycleDbClientManager {
  prepareForEnsure(userId: string, recoverCorruption?: boolean, isCurrent?: () => boolean): Promise<void>;
  ensure(
    userId: string,
    workerOptions: Omit<CreateDbClientOptions, 'userId' | 'dbPath'>,
  ): Promise<LifecycleDbClientEnsureResult>;
  dispose(reason: string): Promise<void>;
}

export interface AccountBoundaryTeardownStep {
  label: string;
  run(): Promise<void> | void;
}

export async function runAccountBoundaryTeardownSteps(
  steps: readonly AccountBoundaryTeardownStep[],
  blockingFailures: unknown[],
  onFailure: (label: string, error: unknown) => void,
): Promise<void> {
  for (const step of steps) {
    try {
      await step.run();
    } catch (error) {
      blockingFailures.push(error);
      onFailure(step.label, error);
    }
  }
}

export function createLifecycleDbClientManager(
  deps: LifecycleDbClientManagerDeps,
): LifecycleDbClientManager {
  let lifecycleDbClient: DbClient | null = null;
  let lifecycleDbClientUserId: string | null = null;
  let notifyCurrentCorruption: CreateDbClientOptions['onCorruption'];
  let lifecycleDbClientMode: Extract<
    LifecycleDbClientMode,
    'worker' | 'inproc-fallback'
  > | null = null;
  let pendingOperation: Promise<unknown> | undefined;
  let pendingDispose: Promise<void> | undefined;

  function runInOrder<T>(run: () => Promise<T>): Promise<T> {
    const previous = pendingOperation;
    const operation = previous ? previous.then(run, run) : run();
    pendingOperation = operation;
    const clear = () => {
      if (pendingOperation === operation) pendingOperation = undefined;
      if (pendingDispose === operation) pendingDispose = undefined;
    };
    void operation.then(clear, clear);
    return operation;
  }

  function dispose(reason: string): Promise<void> {
    if (pendingDispose && pendingOperation === pendingDispose) return pendingDispose;
    if (!pendingOperation && !lifecycleDbClient) return Promise.resolve();
    pendingDispose = runInOrder(() => disposeCurrent(reason));
    return pendingDispose;
  }

  async function disposeCurrent(reason: string): Promise<void> {
    const client = lifecycleDbClient;
    if (!client) return;
    lifecycleDbClient = null;
    lifecycleDbClientUserId = null;
    notifyCurrentCorruption = undefined;
    lifecycleDbClientMode = null;
    deps.clearCurrentDbClient(client);
    try {
      await waitForRetainedDbClient(client);
      await client.dispose();
      deps.log.info('[DbClient] disposed', { reason });
    } catch (err) {
      deps.log.warn('[DbClient] dispose failed', {
        reason,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  async function prepareForEnsureUnqueued(
    userId: string,
    recoverCorruption = false,
    isCurrent = () => true,
  ): Promise<void> {
    if (!isCurrent()) return;
    const client = lifecycleDbClient;
    if (!client?.corruptionError || lifecycleDbClientUserId !== userId) {
      if (recoverCorruption && isCurrent()) deps.closeMainDb(userId);
      return;
    }
    deps.quarantineMainDb(userId, client.corruptionError);
    if (!recoverCorruption) throw client.corruptionError;
    await waitForRetainedDbClient(client);
    if (lifecycleDbClient !== client || !isCurrent()) return;
    try {
      await client.dispose();
    } catch (err) {
      deps.log.warn('[DbClient] dispose during corruption recovery failed', {
        userId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (lifecycleDbClient !== client || !isCurrent()) return;
    deps.closeMainDb(userId);
    if (lifecycleDbClient !== client || !isCurrent()) return;
    lifecycleDbClient = null;
    lifecycleDbClientUserId = null;
    notifyCurrentCorruption = undefined;
    lifecycleDbClientMode = null;
    deps.clearCurrentDbClient(client);
  }

  async function ensure(
    userId: string,
    workerOptions: Omit<CreateDbClientOptions, 'userId' | 'dbPath'>,
  ): Promise<LifecycleDbClientEnsureResult> {
    await prepareForEnsureUnqueued(userId);
    const dbPath = deps.getCurrentDbPath();
    if (!dbPath) {
      deps.log.warn('[DbClient] skip lifecycle start: localDb path unavailable', { userId });
      return { mode: 'skipped', shouldReleaseMainDb: false };
    }

    if (lifecycleDbClient && lifecycleDbClientUserId === userId) {
      notifyCurrentCorruption = workerOptions.onCorruption;
      return {
        mode: 'unchanged',
        shouldReleaseMainDb: lifecycleDbClientMode === 'worker',
      };
    }
    if (lifecycleDbClient) {
      await disposeCurrent('user-switch');
    }

    let workerClient: DbClient | null = null;
    try {
      workerClient = await deps.createWorkerClient({
        ...workerOptions,
        userId,
        dbPath,
        onCorruption: (error) => {
          if (lifecycleDbClient === workerClient && lifecycleDbClientUserId === userId) {
            deps.quarantineMainDb(userId, error);
            notifyCurrentCorruption?.(error);
          }
        },
      });
      const rows = await workerClient.query<{ c: number }>(
        'SELECT count(*) as c FROM sqlite_master',
        [],
      );
      const tableCount = rows[0]?.c ?? 0;
      lifecycleDbClient = workerClient;
      lifecycleDbClientUserId = userId;
      notifyCurrentCorruption = workerOptions.onCorruption;
      lifecycleDbClientMode = 'worker';
      deps.setCurrentDbClient(workerClient, userId);
      deps.log.info(`[DbClient] smoke OK, table count = ${tableCount}`, {
        userId,
        dbPath,
        tableCount,
      });
      return { mode: 'worker', shouldReleaseMainDb: true };
    } catch (err) {
      deps.log.error('[DbClient] worker smoke failed; main localDb path remains active', {
        userId,
        dbPath,
        error: err instanceof Error ? err.message : String(err),
      });
      if (workerClient && isSqliteCorruption(err)) {
        lifecycleDbClient = workerClient;
        lifecycleDbClientUserId = userId;
        notifyCurrentCorruption = workerOptions.onCorruption;
        lifecycleDbClientMode = 'worker';
        deps.setCurrentDbClient(workerClient, userId);
        if (workerClient.corruptionError) {
          deps.quarantineMainDb(userId, workerClient.corruptionError);
          try { notifyCurrentCorruption?.(workerClient.corruptionError); } catch { }
        }
        throw err;
      }
      if (workerClient) {
        try {
          await workerClient.dispose();
        } catch (disposeErr) {
          deps.log.warn('[DbClient] dispose after failed smoke failed', {
            userId,
            error: disposeErr instanceof Error ? disposeErr.message : String(disposeErr),
          });
        }
      }
      if (isSqliteCorruption(err)) throw err;
      return activateInprocFallback(userId, dbPath, workerOptions.onCorruption);
    }
  }

  async function activateInprocFallback(
    userId: string,
    dbPath: string,
    onCorruption?: (error: Error) => void,
  ): Promise<LifecycleDbClientEnsureResult> {
    try {
      const fallbackClient = await deps.createInprocClient({ onCorruption: (error) => {
        if (lifecycleDbClient === fallbackClient && lifecycleDbClientUserId === userId) {
          deps.quarantineMainDb(userId, error);
          notifyCurrentCorruption?.(error);
        }
      } });
      lifecycleDbClient = fallbackClient;
      lifecycleDbClientUserId = userId;
      notifyCurrentCorruption = onCorruption;
      lifecycleDbClientMode = 'inproc-fallback';
      deps.setCurrentDbClient(fallbackClient, userId);
      deps.log.warn('[DbClient] inproc fallback active after worker takeover failed', {
        userId,
        dbPath,
      });
      return { mode: 'inproc-fallback', shouldReleaseMainDb: false };
    } catch (fallbackErr) {
      deps.log.error('[DbClient] inproc fallback failed after worker takeover failed', {
        userId,
        dbPath,
        error: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
      });
      return { mode: 'failed', shouldReleaseMainDb: false };
    }
  }

  return {
    async prepareForEnsure(userId, recoverCorruption = false, isCurrent = () => true) {
      while (pendingOperation) {
        const activeOperation = pendingOperation;
        await activeOperation.catch(() => undefined);
      }
      if (!isCurrent()) return;
      return prepareForEnsureUnqueued(userId, recoverCorruption, isCurrent);
    },
    ensure: (...args) => runInOrder(() => ensure(...args)),
    dispose,
  };
}
