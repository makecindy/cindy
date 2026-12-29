import { createRequire } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';

import {
  createLibraryDbCore,
  type LibraryDbResult,
  type SqliteDatabaseConstructor,
} from './libraryDbCore.js';

interface LibraryDbWorkerStartup {
  betterSqliteModulePath?: string;
  betterSqliteNativeBinding?: string;
}

const workerPort = parentPort;
if (!workerPort) throw new Error('library db worker must be spawned via worker_threads');
const activePort = workerPort;

const startup = (workerData ?? {}) as LibraryDbWorkerStartup;
const moduleRequire = createRequire(import.meta.url);

function loadDatabaseConstructor(modulePath: string | undefined): SqliteDatabaseConstructor {
  const mod = moduleRequire(modulePath || 'better-sqlite3') as
    | SqliteDatabaseConstructor
    | { default?: SqliteDatabaseConstructor };
  if (typeof mod === 'function') return mod;
  if (typeof mod.default === 'function') return mod.default;
  throw new Error('better-sqlite3 module did not export a Database constructor');
}

const core = createLibraryDbCore({
  DatabaseCtor: loadDatabaseConstructor(startup.betterSqliteModulePath),
  nativeBinding: startup.betterSqliteNativeBinding,
  onLog: () => {
  },
});

interface WorkerRequest {
  id: number;
  op: 'open' | 'close' | 'closeAll' | 'closeAllStrict' | 'exec' | 'batch' | 'migrate' | 'backup' | 'check' | 'userVersion';
  dbPath?: string;
  sql?: string;
  params?: unknown;
  readonlyOnly?: boolean;
  statements?: Array<{ sql: string; params?: unknown }>;
  targetVersion?: number;
  steps?: Array<{ toVersion: number; sql: string[] }>;
  destAbs?: string;
}

activePort.on('message', async (req: WorkerRequest) => {
  let result: LibraryDbResult<Record<string, unknown>>;
  try {
    switch (req.op) {
      case 'open':
        result = await core.openDatabase(req.dbPath ?? '');
        break;
      case 'close':
        result = { ok: true, closed: core.closeDatabase(req.dbPath ?? '') };
        break;
      case 'closeAllStrict':
        core.closeAllStrict();
        result = { ok: true, closedAll: true };
        break;
      case 'closeAll':
        core.closeAll();
        result = { ok: true, closedAll: true };
        break;
      case 'exec':
        result = core.execStatement(
          req.dbPath ?? '',
          req.sql ?? '',
          req.params,
          req.readonlyOnly === true ? { readonlyOnly: true } : undefined,
        );
        break;
      case 'batch':
        result = core.batch(req.dbPath ?? '', req.statements ?? []);
        break;
      case 'migrate':
        result = core.migrate(req.dbPath ?? '', req.targetVersion ?? 0, req.steps ?? []);
        break;
      case 'backup':
        result = await core.backupDatabase(req.dbPath ?? '', req.destAbs ?? '');
        break;
      case 'check':
        result = core.checkDatabase(req.dbPath ?? '');
        break;
      case 'userVersion':
        result = { ok: true, version: core.readUserVersion(req.dbPath ?? '') };
        break;
      default:
        result = { ok: false, code: 'DB_ERROR', message: `未知 op:${String(req.op)}` };
    }
  } catch (err) {
    result = { ok: false, code: 'DB_ERROR', message: err instanceof Error ? err.message : String(err) };
  }
  activePort.postMessage({ id: req.id, result });
});
