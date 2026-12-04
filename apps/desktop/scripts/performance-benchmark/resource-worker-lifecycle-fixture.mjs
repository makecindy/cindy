/** Windows-only isolated Electron production-module lifecycle test, not full Desktop/account auth. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { cp, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { launch } from './resource-stability.mjs';
import { verifyLifecycleReceipts } from './resource-worker-lifecycle-verify.mjs';
const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const require = createRequire(import.meta.url), raw = path.resolve(repo, '../../outputs/cindy-performance-benchmark');
const [outArg, bundleArg, ...extra] = process.argv.slice(2);
assert(outArg && bundleArg && !extra.length, 'Expected NEW_DIRECTORY SYNTHETIC_BUNDLE');
assert.equal(process.platform, 'win32', 'Windows-only fixture');
const inside = p => { const r = path.relative(raw, p); return r && !r.startsWith('..') && !path.isAbsolute(r); };
const out = path.resolve(outArg), oldBundle = await realpath(bundleArg);
assert(inside(out) && inside(oldBundle)); assert.equal((await realpath(path.dirname(out))).toLowerCase(), path.dirname(out).toLowerCase());
await mkdir(out); const runtime = path.join(out, 'runtime'); await mkdir(runtime); await mkdir(path.join(runtime, 'trace'));
const bundle = path.join(runtime, 'bundle'); await cp(oldBundle, bundle, { recursive: true, errorOnExist: true, force: false });
const hash = async file => createHash('sha256').update(await readFile(file)).digest('hex');
const save = (name, value) => writeFile(path.join(out, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const adapter = path.join(runtime, 'lifecycle.cjs'), workerScript = path.join(runtime, 'dbWorker.cjs');
const stub = { name: 'unused-inproc-and-logger-boundary', setup(b) {
  b.onResolve({ filter: /^\.\.\/index\.js$/ }, args => args.importer.replaceAll('\\', '/').endsWith('/client/DbClient.ts') ? { path: 'unused-inproc', namespace: 'fixture' } : null);
  b.onResolve({ filter: /^(?:\.\.\/)+logger(?:\.js)?$/ }, () => ({ path: 'logger', namespace: 'fixture' }));
  b.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ loader: 'js', contents: args.path === 'logger' ?
    'const logger={info(){},warn(){},error(){},debug(){},trace(){},fatal(){},child(){return logger}};export const createLogger=()=>logger;export const maskPath=()=>"[fixture]";' :
    'export function ensureReady(){throw Error("inproc-not-permitted")};export const getRawDb=ensureReady,getDrizzle=ensureReady;' }));
  b.onResolve({ filter: /^better-sqlite3$/ }, () => ({ path: require.resolve('better-sqlite3'), external: true }));
  b.onResolve({ filter: /^drizzle-orm\/better-sqlite3$/ }, () => ({ path: require.resolve('drizzle-orm/better-sqlite3'), external: true }));
} };
const buildOptions = { bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent', metafile: true,
  external: ['electron', 'sqlite-vec'], plugins: [stub],
  define: { 'import.meta.url': '__observationModuleUrl', MAIN_WINDOW_VITE_DEV_SERVER_URL: 'undefined' },
  banner: { js: 'const __observationModuleUrl=require("node:url").pathToFileURL(__filename).href;' } };
let app, inputs = [];
const fingerprint = async () => Object.fromEntries(await Promise.all(inputs.map(async file => [path.relative(repo, file).replaceAll('\\', '/'), await hash(file)])));
const report = { schema: 'cindy-worker-lifecycle-functional-v1', sampleClass: 'module-functional', passed: false,
  scope: 'isolated Electron Main + real file DBWorker + production DbClient/current/capture/controller',
  substitutions: ['unused inproc DB import throws', 'logger is no-op', 'only diagnostic result delivery is delayed by fixture'],
  excluded: ['complete Desktop bootstrap', 'real account/auth switch', 'user database/profile', 'model', 'formal benchmark'],
  attempts: { syntheticOwnerSwitch: 0, workerRestart: 0, stopPending: 0 }, modelRequestsIssued: 0 };
try {
  report.stage = 'build';
  const exports = {
    DbClient: ['createDbClient'], current: ['setCurrentDbClient', 'clearCurrentDbClient', 'getCurrentDbClientSnapshot'],
    WorkerThreadTransport: ['WorkerThreadTransport'],
  };
  let source = '';
  for (const [name, names] of Object.entries(exports)) source += `export {${names.join(',')}} from ${JSON.stringify(path.join(repo, 'apps/desktop/src/main/localDb/client', name + '.ts'))};\n`;
  source += `export {resolveBetterSqliteNativeBinding} from ${JSON.stringify(path.join(repo, 'apps/desktop/src/main/localDb/betterSqliteFactory.ts'))};\n`;
  source += `export {sampleCurrentDatabaseWorker,beginNativeTrace} from ${JSON.stringify(path.join(repo, 'apps/desktop/src/main/performance-trace/capture.ts'))};\n`;
  source += `export {PerformanceTraceController} from ${JSON.stringify(path.join(repo, 'apps/desktop/src/main/performance-trace/controller.ts'))};`;
  const a = await build({ ...buildOptions, stdin: { contents: source, resolveDir: repo, sourcefile: 'synthetic-lifecycle.ts', loader: 'ts' }, outfile: adapter });
  const b = await build({ ...buildOptions, entryPoints: [path.join(repo, 'apps/desktop/src/main/localDb/worker/dbWorker.ts')], outfile: workerScript });
  inputs = [...new Set([...Object.keys(a.metafile.inputs), ...Object.keys(b.metafile.inputs)].filter(f => !f.startsWith('fixture:') && !f.includes('synthetic-lifecycle')).map(f => path.resolve(repo, f)))];
  inputs.push(fileURLToPath(import.meta.url), fileURLToPath(new URL('./resource-worker-lifecycle-verify.mjs', import.meta.url)));
  async function addBundle(dir) { for (const item of await readdir(dir, { withFileTypes: true })) { assert(!item.isSymbolicLink()); const p = path.join(dir, item.name); if (item.isDirectory()) await addBundle(p); else inputs.push(p); } }
  await addBundle(bundle); report.sourceBefore = await fingerprint(); report.build = { adapterSha256: await hash(adapter), workerSha256: await hash(workerScript) };
  report.stage = 'launch'; app = await launch(bundle, runtime); report.launcherPid = app.process().pid;
  const identity = await app.evaluate(({ app }) => ({ pid: process.pid, userData: app.getPath('userData') }));
  assert.equal(await realpath(identity.userData), await realpath(path.join(runtime, 'profile'))); report.mainIdentity = identity;
  const page = await app.firstWindow(); await page.goto('http://cindy-ui.test/soak.html'); await page.waitForFunction(() => window.__uiPage?.ready);
  report.stage = 'lifecycle'; report.receipts = await app.evaluate(async ({ BrowserWindow }, args) => {
    const api = process.mainModule.require(args.adapter), clients = [], workers = new Set(), events = [];
    const nativeRead = api.WorkerThreadTransport.prototype.sampleWorkerResources;
    api.WorkerThreadTransport.prototype.sampleWorkerResources = function() {
      const w = Reflect.get(this, 'worker');
      if (w && !workers.has(w)) { workers.add(w); const id = w.threadId; events.push({ type: 'worker-observed', threadId: id }); w.once('exit', code => events.push({ type: 'worker-exit', threadId: id, code })); }
      return nativeRead.call(this);
    };
    const result = { queries: { attempted: 0, completed: 0 }, workerEvents: events, ownerSwitch: null, restart: null, stopPending: null };
    const attempts = { syntheticOwnerSwitch: 0, workerRestart: 0, stopPending: 0 };
    globalThis.__cindyWorkerLifecycle = { result, attempts };
    const deadline = async work => { let timer; try { return await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('fixture-deadline')), 12000); })]); } finally { clearTimeout(timer); } };
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const binding = api.resolveBetterSqliteNativeBinding({}, process.versions, { roots: [args.repo] });
    async function create() { const c = await api.createDbClient({ transport: 'worker-thread', workerScriptPath: args.workerScript,
      dbPath: ':memory:', betterSqliteModulePath: args.sqliteModule, ...(binding ? { nativeBinding: binding } : {}) }); clients.push(c); await query(c); return c; }
    async function query(c) { result.queries.attempted++; const row = await deadline(c.queryOne('SELECT 42 AS marker')); if (row?.marker !== 42) throw Error('fixture-query'); result.queries.completed++; }
    function gate(c) {
      const original = c.sampleWorkerResources; let release, entered;
      const enteredPromise = new Promise(resolve => { entered = resolve; }); const pending = new Promise(resolve => { release = resolve; });
      c.sampleWorkerResources = async () => { c.sampleWorkerResources = original; const o = await original.call(c); entered(); await pending; return o; };
      return { entered: enteredPromise, release: () => release() };
    }
    const projection = o => ({ sample: o.sample, current: o.isCurrent() });
    try {
      const a = await create(), b = await create();
      api.setCurrentDbClient(a, 'synthetic-owner-a'); const initial = projection(await api.sampleCurrentDatabaseWorker());
      attempts.syntheticOwnerSwitch++;
      const g = gate(a), oldRead = api.sampleCurrentDatabaseWorker(); await deadline(g.entered);
      api.setCurrentDbClient(b, 'synthetic-owner-b'); g.release();
      const stale = projection(await deadline(oldRead)), current = projection(await api.sampleCurrentDatabaseWorker());
      api.clearCurrentDbClient(a); const staleClearPreservedCurrent = api.getCurrentDbClientSnapshot()?.client === b;
      result.ownerSwitch = { attempted: 1, staleRejected: stale.sample.reason === 'stale' && !stale.current,
        before: initial, stale, after: current, staleClearPreservedCurrent, realAccountAuthSwitch: false };
      const oldThread = current.sample.threadId, oldWorker = [...workers].find(w => w.threadId === oldThread);
      if (!oldWorker) throw Error('fixture-worker-ref');
      attempts.workerRestart++; const r = gate(b), oldGeneration = api.sampleCurrentDatabaseWorker(); await deadline(r.entered);
      await deadline(oldWorker.terminate()); r.release(); const staleGeneration = projection(await deadline(oldGeneration));
      await query(b); const fresh = projection(await api.sampleCurrentDatabaseWorker());
      result.restart = { attempted: 1, oldThread, newThread: fresh.sample.threadId,
        staleRejected: staleGeneration.sample.reason === 'stale' && !staleGeneration.current,
        old: staleGeneration, fresh, sameClientEpoch: current.sample.clientEpoch === fresh.sample.clientEpoch };
      const source = BrowserWindow.getAllWindows()[0].webContents; const saved = []; let stoppingPhase;
      const controller = new api.PerformanceTraceController({ now: Date.now, owner: () => 'synthetic-stable:1', reportId: () => 'ABCD-EFGH',
        environment: () => ({ appVersion: 'fixture', platform: process.platform, arch: process.arch }),
        begin: async (_id, startedAt, isCurrent) => { const capture = await api.beginNativeTrace({ dir: args.traceDir, source, startedAt, isCurrent,
          onSample: s => controller.sample(s), onEvent: e => controller.events(e), onStop: async () => {} });
          return { stop: options => { stoppingPhase = controller.snapshot().phase; return capture.stop(options); } }; },
        save: async report => saved.push({ partial: report.partial, resourceCapture: report.resourceCapture, coverage: report.coverage,
          samples: report.samples.map(s => ({ at: s.at, resourceQuality: s.resourceQuality, databaseWorker: s.databaseWorker })) }),
        upload: async () => { throw Error('upload-not-permitted'); }, reveal: async () => {}, changed: () => {},
      });
      attempts.stopPending++; await controller.start();
      await deadline((async () => { while (!(Reflect.get(controller, 'report')?.samples.length > 0)) await sleep(10); })());
      const pending = gate(b); await deadline(pending.entered);
      await deadline(controller.stop()); const savedBytes = JSON.stringify(saved); pending.release(); await sleep(350);
      result.stopPending = { attempted: 1, stoppingPhase, saved: saved[0], savedReports: saved.length,
        noLateWrite: JSON.stringify(saved) === savedBytes, clientStillCurrent: api.getCurrentDbClientSnapshot()?.client === b };
      await controller.close();
    } finally {
      api.clearCurrentDbClient(); await Promise.all(clients.map(c => c.dispose()));
      api.WorkerThreadTransport.prototype.sampleWorkerResources = nativeRead;
    }
    return { ...result, allWorkerExitsObserved: [...workers].every(w => w.threadId < 0), versions: { electron: process.versions.electron, node: process.versions.node } };
  }, { adapter, workerScript, sqliteModule: require.resolve('better-sqlite3'), repo, traceDir: path.join(runtime, 'trace') });
  Object.assign(report.attempts, { syntheticOwnerSwitch: 1, workerRestart: 1, stopPending: 1 });
  for (const name of ['ownerSwitch', 'restart', 'stopPending']) await save(name + '.json', report.receipts[name]);
  verifyLifecycleReceipts(report); report.passed = true;
} catch (error) {
  report.failure = 'fixture-build-or-lifecycle-failed'; report.failureKind = error.name;
  report.failureDiagnostic = String(error.message).replaceAll(repo, '[repo]').slice(0, 1200);
  if (report.stage === 'build') report.buildDiagnostics = error.errors?.map(e => ({ text: e.text, file: e.location?.file ?? null })) ?? [];
  if (app) {
    const progress = await app.evaluate(() => globalThis.__cindyWorkerLifecycle ?? null).catch(() => null);
    if (progress) { report.receipts = progress.result; report.attempts = progress.attempts; }
  }
}
finally {
  if (app) { await app.close().then(() => { report.closed = true; }, () => { report.closed = false; }); }
  if (report.mainIdentity) {
    const absent = () => { try { process.kill(report.mainIdentity.pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; } };
    const stop = performance.now() + 5000; while (!absent() && performance.now() < stop) await new Promise(resolve => setTimeout(resolve, 25)); report.mainExited = absent();
  }
  if (inputs.length) { report.sourceAfter = await fingerprint(); report.sourcesStable = JSON.stringify(report.sourceBefore) === JSON.stringify(report.sourceAfter); }
  report.passed &&= !!report.closed && !!report.mainExited && !!report.sourcesStable;
  await save('report.json', report);
}
console.log(JSON.stringify({ passed: report.passed, attempts: report.attempts, closed: report.closed, mainExited: report.mainExited, failure: report.failure }));
if (!report.passed) process.exitCode = 1;
