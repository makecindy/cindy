import { unknownWorkerResources, type WorkerResourceObservation } from './workerResources.js';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';

import { createLogger } from '../../logger.js';
import { ensureReady, getDrizzle, getRawDb } from '../index.js';
import type * as schema from '../schema.js';
import { DbErrorBoundary } from './DbErrorBoundary.js';
import type { DbTransport } from './DbTransport.js';
import { UtilityProcessTransport } from './UtilityProcessTransport.js';
import { WorkerThreadTransport } from './WorkerThreadTransport.js';
import { createDrizzleProxy } from './drizzleProxy.js';
import type { DbTxArgsByName, DbTxName, DbTxResultByName } from './tx/types.js';
import type { LocalWorktreeReference } from '../worker/worktreeReferences.js';
import { createDbClientForHandle } from './createDbClientForHandle.js';
import { invalidateAgentSwitchAttributionCache } from '../agentSwitchRows.js';
import { invalidateSessionGetFlight, sqlMayAffectSessionGet } from '../ipc/sessionGetSingleFlight.js';

export interface DbClient {
  /** Main-only optional diagnostics; no owner or database data is returned. */
  sampleWorkerResources?(): Promise<WorkerResourceObservation>;
  /** Optional only for legacy transports; callers must preserve on absence. */
  readLocalWorktreeReferences?(): Promise<LocalWorktreeReference[]>;
  query<T = unknown>(sql: string, params?: unknown[]): Promise<T[]>;
  queryOne<T = unknown>(sql: string, params?: unknown[]): Promise<T | undefined>;
  exec(
    sql: string,
    params?: unknown[],
    preSend?: () => void,
  ): Promise<{ changes: number; lastInsertRowid: number | bigint }>;
  tx<N extends DbTxName>(
    name: N,
    args: DbTxArgsByName[N],
    transferList?: unknown[],
    preSend?: () => void,
  ): Promise<DbTxResultByName[N]>;
  tx<R = unknown>(name: string, args: unknown, transferList?: unknown[], preSend?: () => void): Promise<R>;
  drizzle: BetterSQLite3Database<typeof schema>;
  /** Worker clients can bind a synchronous preSend to a scoped query builder. */
  drizzleWithPreSend?(preSend: () => void): BetterSQLite3Database<typeof schema>;
  readonly vecAvailable: boolean;
  /** Present after this instance has observed reliable SQLite corruption. */
  readonly corruptionError?: Error | null;
  dispose(): Promise<void>;
}

export type DbTransportKind = 'worker-thread' | 'utility-process';

export interface CreateDbClientOptions {
  transport?: DbTransportKind;
  userId?: string;
  dbPath?: string;
  drizzleDir?: string;
  sqliteVecExtPath?: string;
  nativeBinding?: string;
  betterSqliteModulePath?: string;
  workerScriptPath?: string;
  useInlineWorker?: boolean;
  onCorruption?: (error: Error) => void;
}

export async function createDbClient(opts: CreateDbClientOptions = {}): Promise<DbClient> {
  if (process.env.XDT_DB_INPROC === 'true') {
    return createInprocDbClient(opts);
  }

  const kind = resolveTransportKind(opts.transport);
  const boundary = new DbErrorBoundary({ onCorruption: opts.onCorruption });
  const transportOptions = { ...opts, onCorruption: (error: Error) => boundary.observeError(error) };
  let transport = createTransport(kind, transportOptions);
  let disposed = false;
  let unavailableError: Error | null = null;
  const bindTransportEvents = (): void => {
    if (kind === 'utility-process') return;
    transport.on('log', (event) => {
      const logger = createLogger(event.scope || 'DbClient');
      logger[event.level]('[DbClient] worker event', event.payload);
    });
  };
  bindTransportEvents();

  let clientRef: DbClient | undefined;
  const rebindTerminationHandler = (): void => {
    if (kind === 'utility-process') return;
    const observedTransport = transport;
    transport.onTerminated((info) => {
      if (disposed || transport !== observedTransport) return;
      const { shouldRestart } = boundary.onWorkerTerminated(info);
      if (shouldRestart && kind === 'worker-thread') {
        // A restarted worker opens a fresh SQLite connection whose pragma_data_version
        // and temp.history_session_writes reset to 1/0; clear cached revisions on this drizzle proxy.
        invalidateAgentSwitchAttributionCache(clientRef?.drizzle);
        invalidateSessionGetFlight();
        transport = createTransport(kind, transportOptions);
        bindTransportEvents();
        rebindTerminationHandler();
      } else {
        unavailableError = new Error('db worker terminated and auto-restart is exhausted');
      }
    });
  };
  rebindTerminationHandler();

  const client: DbClient = {
    sampleWorkerResources: async () => {
      const sampledTransport = transport as DbTransport & {
        sampleWorkerResources?: () => Promise<WorkerResourceObservation>;
      };
      const stillCurrent = () => !disposed && transport === sampledTransport && !unavailableError;
      if (!stillCurrent() || !sampledTransport.sampleWorkerResources) {
        return { data: unknownWorkerResources('no-worker'), isCurrent: stillCurrent };
      }
      try {
        const observation = await sampledTransport.sampleWorkerResources();
        const valid = () => stillCurrent() && observation.isCurrent();
        return { data: valid() ? observation.data : unknownWorkerResources('stale', observation.data.samplingWallMs), isCurrent: valid };
      } catch {
        return { data: unknownWorkerResources('failed'), isCurrent: stillCurrent };
      }
    },
    readLocalWorktreeReferences: () =>
      withTransport('worktreeReferences', () => transport.send('worktreeReferences')),
    query: (sql, params) =>
      withTransport('query', () => transport.send('query', { sql, params: params ?? [] })),
    queryOne: (sql, params) =>
      withTransport('queryOne', () => transport.send('queryOne', { sql, params: params ?? [] })),
    exec: async (sql, params, preSend) => {
      const affectsSessionGet = sqlMayAffectSessionGet(sql);
      if (affectsSessionGet) invalidateSessionGetFlight();
      try {
        return await withTransport('exec', () => transport.send('exec', { sql, params: params ?? [] }, undefined, preSend));
      } finally {
        if (affectsSessionGet) invalidateSessionGetFlight();
      }
    },
    tx: (async (name: string, args: unknown, transferList?: unknown[], preSend?: () => void) => {
      invalidateSessionGetFlight();
      try {
        return await withTransport('tx', () => transport.send('tx', { name, args }, transferList, preSend));
      } finally {
        invalidateSessionGetFlight();
      }
    }) as DbClient['tx'],
    drizzle: createDrizzleProxy(() => transport) as BetterSQLite3Database<typeof schema>,
    drizzleWithPreSend: (preSend) =>
      createDrizzleProxy({
        send: <R>(op: string, args?: unknown, transferList?: unknown[]) =>
          withTransport(op, () => transport.send<R>(op, args, transferList, preSend)),
      }),
    get corruptionError() { return boundary.failure; },
    get vecAvailable() {
      return (transport as DbTransport & { isVecAvailable?: boolean }).isVecAvailable ?? false;
    },
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      invalidateAgentSwitchAttributionCache(clientRef?.drizzle);
      invalidateSessionGetFlight();
      await boundary.wrap('dispose', () => transport.close());
    },
  };
  clientRef = client;

  async function withTransport<T>(opName: string, fn: () => Promise<T>): Promise<T> {
    if (disposed) throw new Error('DbClient is disposed');
    boundary.assertAvailable();
    if (unavailableError) throw unavailableError;
    return boundary.wrap(opName, fn);
  }

  return client;
}

/**
 * Wrap the already-open Desktop connection. A Node host uses its own
 * connection with `createDbClientForHandle` and never reaches into this
 * module's singleton.
 */
export function createInprocDbClientAfterReady(
  opts: Pick<CreateDbClientOptions, 'nativeBinding' | 'onCorruption'> = {},
): DbClient {
  return createInprocClient(opts);
}

export async function createInprocDbClient(opts: CreateDbClientOptions = {}): Promise<DbClient> {
  if (opts.userId) {
    const ready = await ensureReady(opts.userId);
    if (!ready.ready) {
      throw new Error(`inproc localDb ensureReady failed: ${ready.error.code}: ${ready.error.message}`);
    }
  }

  return createInprocClient(opts);
}

function createInprocClient(
  opts: Pick<CreateDbClientOptions, 'nativeBinding' | 'onCorruption'>,
): DbClient {
  // Lazy getters keep the legacy handle resolution (and its readiness error)
  // identical to the previous inline implementation.
  return createDbClientForHandle({
    get db() {
      return getRawDb();
    },
    get drizzle() {
      return getDrizzle();
    },
    nativeBinding: opts.nativeBinding,
    onCorruption: opts.onCorruption,
  });
}

function resolveTransportKind(explicit?: DbTransportKind): DbTransportKind {
  if (explicit === 'utility-process' || (!explicit && process.env.XDT_DB_TRANSPORT === 'utility-process')) {
    const log = createLogger('DbClient');
    log.warn('utility-process transport not implemented; falling back to worker-thread');
    return 'worker-thread';
  }
  if (explicit) return explicit;
  return 'worker-thread';
}

function createTransport(kind: DbTransportKind, opts: CreateDbClientOptions): DbTransport {
  if (kind === 'utility-process') {
    return new UtilityProcessTransport({ userId: opts.userId });
  }
  return new WorkerThreadTransport({
    userId: opts.userId,
    dbPath: opts.dbPath,
    drizzleDir: opts.drizzleDir,
    sqliteVecExtPath: opts.sqliteVecExtPath,
    nativeBinding: opts.nativeBinding,
    betterSqliteModulePath: opts.betterSqliteModulePath,
    workerScriptPath: opts.workerScriptPath,
    useInlineWorker: opts.useInlineWorker,
    onCorruption: opts.onCorruption,
  });
}
