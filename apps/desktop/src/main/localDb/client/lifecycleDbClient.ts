import type { CreateDbClientOptions, DbClient } from './DbClient.js';
import { isSqliteCorruption } from './sqliteCorruption.js';
import { waitForRetainedDbClient } from './pendingOperations.js';

const RECOVERY_DISPOSE_LOG_THROTTLE_MS = 60_000;
const MAX_ERROR_DEPTH = 8;
const MAX_ERROR_NODES = 64;
const MAX_AGGREGATE_ERRORS = 32;
const MAX_ERROR_CODES = 5;
const FALLBACK_SAFE_ERROR_SUMMARY = 'Error (UNKNOWN)';

const ALLOWED_ERROR_NAMES: ReadonlySet<string> = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'URIError',
  'EvalError',
  'AggregateError',
]);

const ALLOWED_ERROR_CODES: ReadonlySet<string> = new Set([
  'EPIPE',
  'ERR_IPC_CHANNEL_CLOSED',
  'ERR_WORKER_NOT_RUNNING',
  'ERR_WORKER_OUT_OF_MEMORY',
  'ECONNRESET',
  'ECONNABORTED',
  'ECANCELED',
  'ENOENT',
  'EACCES',
  'EPERM',
  'EBUSY',
  'EIO',
  'ENOMEM',
  'EMFILE',
  'ENFILE',
  'ETIMEDOUT',
  'EINVAL',
  'ESRCH',
  'EBADF',
  'EAGAIN',
  'EWOULDBLOCK',
  'ESPIPE',
  'ENOSPC',
  'EROFS',
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_CORRUPT',
  'SQLITE_IOERR',
  'SQLITE_FULL',
  'SQLITE_CANTOPEN',
  'SQLITE_READONLY',
  'SQLITE_NOMEM',
  'SQLITE_MISUSE',
  'SQLITE_ABORT',
  'SQLITE_INTERRUPT',
  'SQLITE_PROTOCOL',
  'SQLITE_NOTADB',
]);

function readWhitelistedErrorCode(value: unknown): string | undefined {
  return typeof value === 'string' && ALLOWED_ERROR_CODES.has(value) ? value : undefined;
}

function readSafeErrorCategory(error: unknown): string {
  try {
    if (error instanceof AggregateError) return 'AggregateError';
    if (!(error instanceof Error)) return 'non-Error';
    try {
      const name = error.name;
      if (typeof name === 'string' && ALLOWED_ERROR_NAMES.has(name)) {
        return name;
      }
    } catch {
    }
    return 'Error';
  } catch {
    return 'Error';
  }
}

function readSafeErrorCodes(error: unknown): string {
  const codes: string[] = [];
  const seen = new Set<unknown>();
  const queue: Array<{ value: unknown; depth: number }> = [{ value: error, depth: 0 }];
  let visited = 0;

  for (
    let index = 0;
    index < queue.length && visited < MAX_ERROR_NODES && codes.length < MAX_ERROR_CODES;
    index += 1
  ) {
    const item = queue[index];
    const current = item.value;
    if (current === null || typeof current !== 'object') continue;
    if (seen.has(current)) continue;
    seen.add(current);
    visited += 1;

    let code: string | undefined;
    try {
      code = readWhitelistedErrorCode((current as { code?: unknown }).code);
    } catch {
    }
    if (code && !codes.includes(code)) {
      codes.push(code);
      if (codes.length >= MAX_ERROR_CODES) break;
    }

    let errno: string | undefined;
    try {
      errno = readWhitelistedErrorCode((current as { errno?: unknown }).errno);
    } catch {
    }
    if (errno && !codes.includes(errno)) {
      codes.push(errno);
      if (codes.length >= MAX_ERROR_CODES) break;
    }

    if (item.depth >= MAX_ERROR_DEPTH) continue;

    try {
      const cause = (current as { cause?: unknown }).cause;
      if (
        cause !== null &&
        typeof cause === 'object' &&
        !seen.has(cause) &&
        queue.length < MAX_ERROR_NODES
      ) {
        queue.push({ value: cause, depth: item.depth + 1 });
      }
    } catch {
    }

    let nestedErrors: unknown;
    try {
      nestedErrors = (current as { errors?: unknown }).errors;
    } catch {
      nestedErrors = undefined;
    }

    let isArray = false;
    try {
      isArray = Array.isArray(nestedErrors);
    } catch {
      isArray = false;
    }

    if (isArray) {
      let length = 0;
      try {
        length = Math.min((nestedErrors as unknown[]).length, MAX_AGGREGATE_ERRORS);
      } catch {
        length = 0;
      }
      for (let i = 0; i < length && queue.length < MAX_ERROR_NODES; i += 1) {
        try {
          const child = (nestedErrors as unknown[])[i];
          if (child !== null && typeof child === 'object' && !seen.has(child)) {
            queue.push({ value: child, depth: item.depth + 1 });
          }
        } catch {
        }
      }
    }
  }

  return codes.length > 0 ? codes.join(', ') : 'UNKNOWN';
}

function formatSafeRecoveryDisposeError(error: unknown): string {
  try {
    return `${readSafeErrorCategory(error)} (${readSafeErrorCodes(error)})`;
  } catch {
    return FALLBACK_SAFE_ERROR_SUMMARY;
  }
}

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
  let lastRecoveryDisposeWarnAt: number | null = null;

  function logRecoveryDisposeFailure(userId: string, err: unknown): void {
    try {
      const now = Date.now();
      if (
        lastRecoveryDisposeWarnAt !== null &&
        now >= lastRecoveryDisposeWarnAt &&
        now - lastRecoveryDisposeWarnAt < RECOVERY_DISPOSE_LOG_THROTTLE_MS
      ) {
        return;
      }
      lastRecoveryDisposeWarnAt = now;
      deps.log.warn('[DbClient] dispose during corruption recovery failed', {
        userId,
        error: formatSafeRecoveryDisposeError(err),
      });
    } catch {
    }
  }

  async function dispose(reason: string): Promise<void> {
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
    }
  }

  async function prepareForEnsure(userId: string, recoverCorruption = false, isCurrent = () => true): Promise<void> {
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
      logRecoveryDisposeFailure(userId, err);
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
    await prepareForEnsure(userId);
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
      await dispose('user-switch');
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

  return { prepareForEnsure, ensure, dispose };
}
