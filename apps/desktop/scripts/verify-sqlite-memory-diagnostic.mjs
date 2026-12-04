// Explicit integration tier: real dbWorker.ts, native SQLite, and Worker heap API.
// Synthetic isolated database only; artifacts can contain heap data, stay outside Git.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire, builtinModules } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { build } from 'esbuild';
import { build as viteBuild } from 'vite';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const [extensionDirectory, directory, nativeBinding] = process.argv.slice(2);
if (![extensionDirectory, directory].every(p => p && path.isAbsolute(p)))
  throw Error('Usage: verify-sqlite-memory-diagnostic.mjs EXTENSION_DIRECTORY NEW_ABSOLUTE_EVIDENCE_DIRECTORY');
if (nativeBinding && !path.isAbsolute(nativeBinding)) throw Error('Native binding must be an absolute path');
const relative = path.relative(repo, directory);
if (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) throw Error('Evidence must remain outside the checkout');
fs.mkdirSync(directory, { recursive: false, mode: 0o700 });
process.env.CINDY_PERFORMANCE_PRIVATE_MEMORY = '1';
const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const dbPath = path.join(directory, 'synthetic.sqlite');
const fixture = new Database(dbPath, nativeBinding ? {nativeBinding} : undefined);
try {
  fixture.exec(`CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE migration_history (seq INTEGER PRIMARY KEY, file_name TEXT NOT NULL, content_hash TEXT NOT NULL, applied_at INTEGER NOT NULL);
    INSERT INTO migration_meta VALUES ('schema_version','0');
    CREATE TABLE memory_fixture (id INTEGER PRIMARY KEY, payload BLOB);`);
} finally { fixture.close(); }
const drizzleDir = path.join(directory, 'empty-migrations');
fs.mkdirSync(drizzleDir);
const workerBundle = path.join(directory, 'dbWorker.cjs');
// Use the actual production worker bundler: esbuild alone misses Vite's
// process.env replacement, which previously disabled the packaged reader.
await viteBuild({root:path.join(repo,'apps/desktop'),configFile:path.join(repo,'apps/desktop/vite.db-worker.config.ts'),
  logLevel:'silent',build:{copyPublicDir:false,emptyOutDir:false,outDir:directory,
    rollupOptions:{input:path.join(repo,'apps/desktop/src/main/localDb/worker/dbWorker.ts'),
      external:[...builtinModules,...builtinModules.map(name=>'node:'+name),'better-sqlite3','sqlite-vec','drizzle-orm/better-sqlite3'],
      output:{entryFileNames:'dbWorker.cjs',format:'cjs',inlineDynamicImports:true}}}});
const mainBundle = path.join(directory, 'capture.cjs');
await build({stdin:{contents:`export * from './apps/desktop/src/main/localDb/client/privateWorkerMemory';
  export * from './apps/desktop/src/main/performance-trace/collection-context';`,resolveDir:repo,loader:'ts'},
  bundle:true,platform:'node',format:'cjs',outfile:mainBundle,logLevel:'silent'});
const {registerPrivateWorkerMemory,captureDbWorkerMemory,setCollectionSink,configureCollectionPolicy} = require(mainBundle);
configureCollectionPolicy({enabled:true});
setCollectionSink(() => {});
const worker = new Worker(workerBundle,{execArgv:[],workerData:{dbPath,drizzleDir,nativeBinding,
  betterSqliteModulePath:require.resolve('better-sqlite3'),privateMemoryDiagnostics:{enabled:true,extensionDirectory}}});
let nextId = 0;
const pending = new Map();
worker.on('message',m => {
  if (!('id' in m)) return;
  const p = pending.get(m.id); pending.delete(m.id);
  if (!p) return;
  clearTimeout(p.timer);
  m.ok ? p.resolve(m.result) : p.reject(Error(m.error.code));
});
const failPending = error => { for (const p of pending.values()) {clearTimeout(p.timer);p.reject(error);} pending.clear(); };
worker.on('error',failPending);
worker.on('exit',() => failPending(Error('worker-exited')));
const send = (op,args) => new Promise((resolve,reject) => {
  const id = ++nextId;
  const timer = setTimeout(() => {pending.delete(id);reject(Error('RPC timeout'));},60_000);
  pending.set(id,{resolve,reject,timer});worker.postMessage({id,op,args});
});
const threadId = worker.threadId;
const unregister = registerPrivateWorkerMemory({worker,generation:'isolated-verification:1',
  isCurrent:() => worker.threadId === threadId,readSqlite:releaseSqlite => send('privateMemoryDiagnostic',{releaseSqlite})});
try {
  await send('exec',{sql:`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<600)
    INSERT INTO memory_fixture(payload) SELECT zeroblob(8192) FROM n`});
  const baseline = await captureDbWorkerMemory({directory:path.join(directory,'loaded'),stage:'loaded'});
  const released = await captureDbWorkerMemory({directory:path.join(directory,'archived-idle'),stage:'archived-idle',releaseSqlite:true});
  assert.equal(baseline.status,'collected');assert.equal(released.status,'collected');
  const sqlite = released.workers[0].sqlite.sqlite;
  assert.equal(sqlite.releaseResult,0);
  assert(sqlite.before.cacheUsedBytes > sqlite.after.cacheUsedBytes,'Native connection cache must drop');
  assert.deepEqual(await send('query',{sql:'SELECT count(*) AS rows FROM memory_fixture'}),[{rows:600}]);
  const result = {schema:'cindy-db-memory-integration-v1',status:'passed',threadId,
    runtime:{node:process.versions.node,electron:process.versions.electron??null,modules:process.versions.modules},
    heapBytes:baseline.workers[0].heap.bytes,cacheBeforeBytes:sqlite.before.cacheUsedBytes,
    cacheAfterBytes:sqlite.after.cacheUsedBytes,rowsAfterRelease:600,libraryStatus:sqlite.after.libraryStatus};
  fs.writeFileSync(path.join(directory,'verification.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log(JSON.stringify(result));
  await send('closeDb');
} finally {unregister();await worker.terminate();setCollectionSink(undefined);}
