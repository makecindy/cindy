import { Worker } from 'node:worker_threads';
import { trackMemoryWorker } from '../process-monitor/worker-memory.js';
import * as path from 'node:path';

import {
  createLibraryDbCore,
  gateSqlStatement,
  type LibraryDbResult,
  type SqliteDatabaseConstructor,
} from './libraryDbCore.js';

export interface LibrarySqlServiceDeps {
  workerScriptPath(): string;
  betterSqliteModulePath(): string;
  betterSqliteNativeBinding?(): string | undefined;
  createCore?: (DatabaseCtor: SqliteDatabaseConstructor) => ReturnType<typeof createLibraryDbCore>;
  inProcessCtor?: SqliteDatabaseConstructor;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

interface WorkerReply {
  id: number;
  result: LibraryDbResult<Record<string, unknown>>;
}

export class LibrarySqlService {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: LibraryDbResult<Record<string, unknown>>) => void }>();
  private disposed = false;
  private closingWorker: Worker | null = null;
  private readonly core: ReturnType<typeof createLibraryDbCore> | null;

  constructor(private readonly deps: LibrarySqlServiceDeps) {
    this.core = deps.createCore && deps.inProcessCtor ? deps.createCore(deps.inProcessCtor) : null;
  }

  private ensureWorker(): Worker {
    if (this.core) throw new Error('in-process mode has no worker');
    if (!this.worker) {
      const worker = new Worker(this.deps.workerScriptPath(), {
        name: 'cindy-libraryDb',
        workerData: {
          betterSqliteModulePath: this.deps.betterSqliteModulePath(),
          betterSqliteNativeBinding: this.deps.betterSqliteNativeBinding?.(),
        },
      });
      trackMemoryWorker('libraryDb', worker, () => ({ libraryDbRpcInFlight: this.pending.size }));
      this.worker = worker;
      worker.on('message', (reply: WorkerReply) => {
        const entry = this.pending.get(reply.id);
        if (!entry) return;
        this.pending.delete(reply.id);
        entry.resolve(reply.result);
      });
      worker.on('error', (err: Error) => {
        this.deps.log?.warn('library db worker error', { error: err.message });
        this.failAllPending();
      });
      worker.on('exit', (code) => {
        if (!this.disposed) {
          this.deps.log?.warn('library db worker exited unexpectedly; will respawn on next call', { code });
        }
        if (this.worker === worker) this.worker = null;
        this.failAllPending();
      });
    }
    return this.worker;
  }

  private failAllPending(): void {
    for (const [, entry] of this.pending) {
      entry.resolve({ ok: false, code: 'DB_ERROR', message: 'worker 已退出' });
    }
    this.pending.clear();
  }

  private preGate(sql: unknown): { ok: true; sql: string } | { ok: false; code: 'DB_STATEMENT_REJECTED'; message: string } {
    const gate = gateSqlStatement(sql);
    if (!gate.ok) return { ok: false, code: 'DB_STATEMENT_REJECTED', message: gate.reason };
    return { ok: true, sql: sql as string };
  }

  private async call(payload: Record<string, unknown>, signal?: AbortSignal): Promise<LibraryDbResult<Record<string, unknown>>> {
    if (this.disposed || (this.closingWorker && payload.op !== 'closeAllStrict')) {
      return { ok: false, code: 'DB_ERROR', message: '服务已 dispose' };
    }
    if (this.core) {
      return this.callCore(payload);
    }
    signal?.throwIfAborted();
    const worker = this.ensureWorker();
    const id = this.nextId++;
    return new Promise<LibraryDbResult<Record<string, unknown>>>((resolve,reject) => {
      const abort = () => { this.pending.delete(id); reject(signal?.reason); };
      signal?.addEventListener('abort',abort,{ once: true });
      this.pending.set(id, { resolve(result) {
        signal?.removeEventListener('abort',abort);
        resolve(result);
      } });
      try { worker.postMessage({ id, ...payload }); }
      catch (error) { this.pending.delete(id); signal?.removeEventListener('abort',abort); reject(error); }
    });
  }

  private async callCore(payload: Record<string, unknown>): Promise<LibraryDbResult<Record<string, unknown>>> {
    const core = this.core!;
    switch (payload.op as string) {
      case 'open':
        return core.openDatabase(String(payload.dbPath ?? ''));
      case 'close':
        return { ok: true, closed: core.closeDatabase(String(payload.dbPath ?? '')) };
      case 'closeAll':
        core.closeAll();
        return { ok: true, closedAll: true };
      case 'exec':
        return core.execStatement(
          String(payload.dbPath ?? ''),
          String(payload.sql ?? ''),
          payload.params,
          payload.readonlyOnly === true ? { readonlyOnly: true } : undefined,
        );
      case 'batch':
        return core.batch(String(payload.dbPath ?? ''), (payload.statements as Array<{ sql: string; params?: unknown }>) ?? []);
      case 'migrate':
        return core.migrate(
          String(payload.dbPath ?? ''),
          Number(payload.targetVersion ?? 0),
          (payload.steps as Array<{ toVersion: number; sql: string[] }>) ?? [],
        );
      case 'backup':
        return core.backupDatabase(String(payload.dbPath ?? ''), String(payload.destAbs ?? ''));
      case 'check':
        return core.checkDatabase(String(payload.dbPath ?? ''));
      case 'userVersion':
        return { ok: true, version: core.readUserVersion(String(payload.dbPath ?? '')) };
      default:
        return { ok: false, code: 'DB_ERROR', message: `未知 op:${String(payload.op)}` };
    }
  }

  async open(dbPath: string): Promise<LibraryDbResult<{ opened: true }>> {
    return this.call({ op: 'open', dbPath }) as Promise<LibraryDbResult<{ opened: true }>>;
  }

  async exec(
    dbPath: string,
    sql: string,
    params?: unknown,
    options?: { readonlyOnly?: boolean },
  ): Promise<LibraryDbResult<Record<string, unknown>>> {
    const gate = this.preGate(sql);
    if (!gate.ok) {
      return options?.readonlyOnly === true
        ? { ok: false, code: 'DB_WRITE_BLOCKED', message: gate.message }
        : gate;
    }
    return this.call({
      op: 'exec',
      dbPath,
      sql,
      params,
      ...(options?.readonlyOnly === true ? { readonlyOnly: true } : {}),
    });
  }

  async batch(dbPath: string, statements: Array<{ sql: string; params?: unknown }>): Promise<LibraryDbResult<Record<string, unknown>>> {
    for (const st of statements) {
      const gate = this.preGate(st?.sql);
      if (!gate.ok) return gate;
    }
    return this.call({ op: 'batch', dbPath, statements });
  }

  async migrate(
    dbPath: string,
    targetVersion: number,
    steps: Array<{ toVersion: number; sql: string[] }>,
  ): Promise<LibraryDbResult<Record<string, unknown>>> {
    for (const step of steps) {
      for (const sql of step?.sql ?? []) {
        const gate = this.preGate(sql);
        if (!gate.ok) return gate;
      }
    }
    return this.call({ op: 'migrate', dbPath, targetVersion, steps });
  }

  async backup(dbPath: string, destAbs: string): Promise<LibraryDbResult<Record<string, unknown>>> {
    return this.call({ op: 'backup', dbPath, destAbs });
  }

  async check(dbPath: string): Promise<LibraryDbResult<Record<string, unknown>>> {
    return this.call({ op: 'check', dbPath });
  }

  async userVersion(dbPath: string): Promise<LibraryDbResult<Record<string, unknown>>> {
    return this.call({ op: 'userVersion', dbPath });
  }

  async close(dbPath: string): Promise<void> {
    await this.call({ op: 'close', dbPath });
  }

  async disposeStrict(signal?: AbortSignal): Promise<void> {
    if (this.disposed) return;
    if (this.closingWorker && this.worker !== this.closingWorker) throw new Error('Library worker close receipt lost');
    if (this.pending.size) throw new Error('Library database is still busy');
    if (this.core) this.core.closeAllStrict();
    else if (this.worker) {
      const worker = this.worker;
      this.closingWorker = worker;
      const reply = await this.call({ op: 'closeAllStrict' },signal);
      if (!reply.ok || reply.closedAll !== true) throw new Error('Library database close was not confirmed');
      await worker.terminate();
      this.closingWorker = null;
    }
    this.disposed = true;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.core) {
      this.core.closeAll();
      return;
    }
    const worker = this.worker;
    this.worker = null;
    if (!worker) return;
    if (this.pending.size === 0) {
      worker.postMessage({ id: this.nextId++, op: 'closeAll' });
      await worker.terminate().catch(() => {});
      return;
    }
    await worker.terminate().catch(() => {});
    this.failAllPending();
  }
}

export function defaultLibraryDbWorkerPath(): string {
  return path.join(__dirname, 'libraryDbWorker.js');
}
