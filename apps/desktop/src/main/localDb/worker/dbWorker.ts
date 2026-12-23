import { createRequire } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';
import type Database from 'better-sqlite3';

import { isSqliteCorruption, createCorruptDbUnavailableError } from '../client/sqliteCorruption.js';
import { tx } from './opHandlers/tx.js';
import { assertMemberFence } from '../../device-link/memberWriteFence.js';
import { admitWorkerTransaction, startDbRequest } from '../client/DbTransport.js';
import type { RpcRequest, RpcResponse, WorkerEvent } from '../client/DbTransport.js';
import { dispatch, serializeWorkerError } from './dispatcher.js';
import { clearStatementCache } from './statementCache.js';
import { readLocalWorktreeReferences } from './worktreeReferences.js';
import {
  createReadOnlyWorkerDatabase,
  createWorkerDatabase,
  createWorkerOptimizeController,
  createWorkerWalCheckpointController,
  type DatabaseConstructor,
  type DbWorkerRuntimeOptions,
  type WorkerOptimizeController,
  type WorkerWalCheckpointController,
} from './runtime.js';

interface DbWorkerStartupOptions extends DbWorkerRuntimeOptions {
  betterSqliteModulePath?: string;
  corruptionFlag?: Int32Array;
}

const workerPort = parentPort;
if (!workerPort) throw new Error('db worker must be spawned via worker_threads');
const activeWorkerPort = workerPort;

const moduleRequire = createRequire(import.meta.url);
const startupOptions = (workerData ?? {}) as DbWorkerStartupOptions;
const isReadOnlyWorker = startupOptions.readonly === true;
const READONLY_ALLOWED_OPS = new Set(['query', 'queryOne', 'rawAll', 'rawGet', 'closeDb']);
const DatabaseCtor = loadDatabaseConstructor(startupOptions.betterSqliteModulePath);

let db: Database.Database | null = null;
let optimizeController: WorkerOptimizeController | null = null;
let walCheckpointController: WorkerWalCheckpointController | null = null;
let corruptionError: unknown = null;
let initError: { code: string; message: string; stack?: string } | null = null;

setDatabase(startupOptions);

const admittedWorkerTransaction = () => {};

activeWorkerPort.on('message', async (req: RpcRequest) => {
  const startedAt = performance.timeOrigin + performance.now();
  const timing = () => ({ startedAt, finishedAt: performance.timeOrigin + performance.now() });
  try {
    if (startupOptions.corruptionFlag && Atomics.load(startupOptions.corruptionFlag, 0)) {
      corruptionError ??= new Error('database corruption reported by another connection');
    }
    startDbRequest(req.startState);
    if (isReadOnlyWorker) {
      if (req.memberAdmission || req.memberFence || !READONLY_ALLOWED_OPS.has(req.op)) {
        throw Object.assign(new Error(`readonly db worker rejected op: ${req.op}`), {
          code: 'READONLY_OP_FORBIDDEN',
        });
      }
    }
    const state = req.memberAdmission;
    const result = state ? requireReadyDb().transaction(() => {
      if (corruptionError) throw createCorruptDbUnavailableError(corruptionError);
      admitWorkerTransaction(state, () => activeWorkerPort.postMessage({ memberAdmission: req.id }));
      if (req.memberFence) assertMemberFence(requireReadyDb(), req.memberFence);
      const result = tx(requireReadyDb(), req.args, admittedWorkerTransaction);
      admitWorkerTransaction(state, () => activeWorkerPort.postMessage({ memberAdmission: req.id, committing: true }));
      return result;
    }).immediate() : await dispatchRequest(req);
    if (!isReadOnlyWorker && (state || isMutatingWorkerOp(req.op))) {
      walCheckpointController?.notifyWrite();
    }
    activeWorkerPort.postMessage({ id: req.id, ok: true, result, timing: timing() } satisfies RpcResponse);
  } catch (err) {
    if (isSqliteCorruption(err)) {
      corruptionError = err;
      if (startupOptions.corruptionFlag) {
        Atomics.store(startupOptions.corruptionFlag, 0, 1);
      }
      optimizeController?.stop();
      walCheckpointController?.stop();
    }
    activeWorkerPort.postMessage({
      id: req.id,
      ok: false,
      error: serializeWorkerError(err),
      timing: timing(),
    } satisfies RpcResponse);
  }
});

function loadDatabaseConstructor(modulePath: string | undefined): DatabaseConstructor {
  const mod = moduleRequire(modulePath || 'better-sqlite3') as
    | DatabaseConstructor
    | { default?: DatabaseConstructor };
  if (typeof mod === 'function') return mod;
  if (typeof mod.default === 'function') return mod.default;
  throw new Error('better-sqlite3 module did not export a Database constructor');
}

function setDatabase(opts: DbWorkerStartupOptions): void {
  optimizeController?.stop();
  optimizeController = null;
  walCheckpointController?.stop();
  walCheckpointController = null;
  try {
    if (opts.readonly === true) {
      db = createReadOnlyWorkerDatabase(DatabaseCtor, opts, {
        postLog: (payload) => postEvent('log', payload),
      });
      initError = null;
      return;
    }
    db = createWorkerDatabase(DatabaseCtor, opts, {
      postLog: (payload) => postEvent('log', payload),
      postVecStatus: (payload) => postEvent('vec-status', payload),
    });
    initError = null;
    if (typeof opts.dbPath === 'string' && opts.dbPath && opts.dbPath !== ':memory:') {
      const isCorrupt = () => corruptionError !== null ||
        Boolean(startupOptions.corruptionFlag && Atomics.load(startupOptions.corruptionFlag, 0));
      const onBackgroundCorruption = (err: unknown) => {
        if (corruptionError) return;
        corruptionError = err;
        if (startupOptions.corruptionFlag) {
          Atomics.store(startupOptions.corruptionFlag, 0, 1);
        }
        optimizeController?.stop();
        walCheckpointController?.stop();
        postEvent('corruption', serializeWorkerError(err));
      };
      optimizeController = createWorkerOptimizeController(
        db,
        { postLog: (payload) => postEvent('log', payload) },
        {
          initialDelayMs: opts.optimizeInitialDelayMs,
          isCorrupt,
          onCorruption: onBackgroundCorruption,
        },
      );
      optimizeController.start();
      walCheckpointController = createWorkerWalCheckpointController(
        db,
        { postLog: (payload) => postEvent('log', payload) },
        {
          idleDelayMs: opts.walCheckpointIdleDelayMs,
          isCorrupt,
          onCorruption: onBackgroundCorruption,
        },
      );
    }
  } catch (err) {
    initError = serializeWorkerError(err);
    db = null;
    postEvent('log', {
      level: opts.readonly === true ? 'warn' : 'error',
      scope: 'db-worker',
      payload: {
        event: 'dbWorker.init.failed',
        ...(opts.readonly === true ? { readonly: true } : {}),
        userId: opts.userId,
        dbPath: opts.dbPath,
        error: initError.message,
        code: initError.code,
      },
    });
  }
}

async function dispatchRequest(req: RpcRequest): Promise<unknown> {
  if (corruptionError && req.op !== 'closeDb') throw createCorruptDbUnavailableError(corruptionError);
  const readyDb = requireReadyDb();
  if (req.op === 'worktreeReferences') {
    return readLocalWorktreeReferences(readyDb, DatabaseCtor, startupOptions.nativeBinding);
  }
  if (req.op === 'echoTransfer') {
    const { buffer } = (req.args ?? {}) as { buffer?: { byteLength?: number } };
    return { byteLength: typeof buffer?.byteLength === 'number' ? buffer.byteLength : 0 };
  }
  if (req.op === 'sleep') {
    const { ms } = (req.args ?? {}) as { ms?: unknown };
    const durationMs = Number(ms) || 0;
    await new Promise((resolve) => setTimeout(resolve, durationMs));
    return { slept: durationMs };
  }
  if (req.op === 'closeDb') {
    const controller = optimizeController;
    optimizeController = null;
    walCheckpointController?.stop();
    walCheckpointController = null;
    const hadCorruptionBeforeClose = corruptionError !== null;
    if (hadCorruptionBeforeClose) {
      controller?.stop();
    } else {
      controller?.runBeforeClose();
    }
    clearStatementCache(readyDb);
    let result: unknown;
    try {
      result = await dispatch(req.op, req.args, readyDb);
    } finally {
      db = null;
    }
    if (!hadCorruptionBeforeClose && corruptionError) {
      throw corruptionError;
    }
    return result;
  }
  return dispatch(req.op, req.args, readyDb);
}

function isMutatingWorkerOp(op: string): boolean {
  return op === 'run' || op === 'exec' || op === 'tx';
}

function requireReadyDb(): Database.Database {
  if (db) return db;
  if (isReadOnlyWorker && initError && !isSqliteCorruption(initError) && initError.code !== 'READONLY_NON_WAL') {
    const err = new Error(`readonly db worker init failed (${initError.code}): ${initError.message}`) as
      Error & { code?: string };
    err.code = 'INIT_FAILED';
    throw err;
  }
  const err = new Error(initError ? initError.message : 'db worker is not initialized') as
    Error & { code?: string };
  err.code = initError ? initError.code : 'INIT_FAILED';
  throw err;
}

function postEvent<T extends WorkerEvent['event']>(
  event: T,
  payload: Extract<WorkerEvent, { event: T }>['payload'],
): void {
  activeWorkerPort.postMessage({ event, payload } as WorkerEvent);
}
