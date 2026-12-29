import Database from 'better-sqlite3';
import { MessageChannel } from 'node:worker_threads';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';

import { createLogger } from '../../logger.js';
import { ensureReady, getDrizzle, getRawDb } from '../index.js';
import type * as schema from '../schema.js';
import { isSqliteCorruption } from './sqliteCorruption.js';
import { getCurrentDbClientSnapshot } from './current.js';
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

async function sendGuardedGoalEdit(
  transport: DbTransport, args: DbTxArgsByName['goal.edit'], assertCurrent: () => void,
) {
  const { port1, port2 } = new MessageChannel();
  const decision = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  let refusal: unknown;
  port1.once('message', () => {
    let allowed = false;
    try {
      assertCurrent();
      allowed = true;
    } catch (error) {
      refusal = error;
    }
    Atomics.compareExchange(decision, 0, 0, allowed ? 1 : -1);
    Atomics.notify(decision, 0);
  });
  try {
    return await transport.send('tx', {
      name: 'goal.edit', args: { ...args, admission: { port: port2, decision } },
    }, [port2], assertCurrent);
  } catch (error) {
    throw refusal ?? error;
  } finally {
    Atomics.compareExchange(decision, 0, 0, -1);
    Atomics.notify(decision, 0);
    port1.close();
    port2.close();
  }
}

export interface DbClient {
  withMaintenanceRead?<T>(operation: (reportCorruption: () => void) => Promise<T>): Promise<T>;
  withMemberDatabase?<T>(operation: (db: Database.Database) => T): T;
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
  drizzleWithPreSend?(preSend: () => void): BetterSQLite3Database<typeof schema>;
  readonly vecAvailable: boolean;
  readonly corruptionError?: Error | null;
  captureWorkerRestart?(): () => boolean;
  isActiveWorkerFor?(userId: string, dbPath: string): boolean;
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
  optimizeInitialDelayMs?: number;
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
  let disposePromise: Promise<void> | undefined;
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
    withMaintenanceRead: operation => withTransport('maintenanceScan', async () => {
      const reportCorruption = () => {
        if (disposed || boundary.failure) return;
        const error = Object.assign(new Error('database scan detected corruption'), { code: 'SQLITE_CORRUPT' });
        if (transport instanceof WorkerThreadTransport) transport.recordCorruption(error);
        else boundary.observeError(error);
      };
      try {
        return await operation(reportCorruption);
      } catch (error) {
        if (isSqliteCorruption(error)) reportCorruption();
        throw error;
      }
    }),
    withMemberDatabase: operation => {
      if (disposed || unavailableError || !opts.dbPath) throw new Error('Member database unavailable');
      boundary.assertAvailable();
      const db = new Database(opts.dbPath, { fileMustExist: true, timeout: 0, nativeBinding: opts.nativeBinding });
      try { return operation(db); } finally { db.close(); }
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
        if (name === 'goal.edit' && preSend) {
          return await withTransport('tx', () => sendGuardedGoalEdit(transport, args as DbTxArgsByName['goal.edit'], preSend));
        }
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
    captureWorkerRestart() {
      const owner = getCurrentDbClientSnapshot();
      const previous = transport;
      return () => owner?.client === client && owner === getCurrentDbClientSnapshot() &&
        transport !== previous && !disposed && !unavailableError && !boundary.failure;
    },
    isActiveWorkerFor: (userId, dbPath) =>
      kind === 'worker-thread' && !disposed && !unavailableError && !boundary.failure &&
      opts.userId === userId && opts.dbPath === dbPath,
    get vecAvailable() {
      return (transport as DbTransport & { isVecAvailable?: boolean }).isVecAvailable ?? false;
    },
    dispose: () => {
      if (disposePromise) return disposePromise;
      disposed = true;
      invalidateAgentSwitchAttributionCache(clientRef?.drizzle);
      invalidateSessionGetFlight();
      disposePromise = boundary.wrap('dispose', () => transport.close());
      return disposePromise;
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
    optimizeInitialDelayMs: opts.optimizeInitialDelayMs,
    onCorruption: opts.onCorruption,
  });
}
