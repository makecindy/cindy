import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { once } from 'node:events';
import { access, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { createHostReviewPdf } from './pdf.js';
import { readPdfParserState, sampleWindowsPdfParser } from './pdf-process.js';
import { collectRetiredPdfWorkspaces } from './pdf-workspace.js';

const limits = { maxInputBytes: 1024, maxPages: 1, timeoutMs: 5000 };
const oldEnv = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP,
  CINDY_PDF_TEST_SENTINEL: process.env.CINDY_PDF_TEST_SENTINEL };
let sessionDir: string;
let jobs: string;
let supervisor: string;
const linkedModules: string[] = [];

function supervisorOptions() {
  return process.env.CINDY_TEST_SLOW_FS === '1' ? {
    inject: [path.resolve(import.meta.dirname, '../../loaders/test-slow-fs.ts')],
    define: { 'process.env.CINDY_TEST_SLOW_FS': '"1"',
      'process.env.CINDY_TEST_SLOW_FS_SEED': JSON.stringify(process.env.CINDY_TEST_SLOW_FS_SEED ?? '1') },
  } : {};
}

before(async () => {
  sessionDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'cindy-review-pdf-test-'));
  if (process.platform === 'win32') {
    const req = createRequire(import.meta.url);
    const linkDir = async (name: string, target: string) => {
      const dest = path.join(sessionDir, 'node_modules', ...name.split('/'));
      await mkdir(path.dirname(dest), { recursive: true });
      await symlink(target, dest, 'junction');
      linkedModules.push(dest);
    };
    const koffiDir = path.dirname(req.resolve('koffi'));
    await linkDir('koffi', koffiDir);
    const bindingName = `@koromix/koffi-win32-${process.arch}`;
    const koffiReq = createRequire(path.join(koffiDir, 'package.json'));
    const bindingDir = path.dirname(koffiReq.resolve(bindingName));
    await linkDir(bindingName, bindingDir);
  }
  Object.assign(process.env, { TMPDIR: sessionDir, TEMP: sessionDir, TMP: sessionDir, CINDY_PDF_TEST_SENTINEL: 'not-visible' });
  jobs = path.join(sessionDir, 'cindy-review-pdf-' + (process.getuid?.() ?? 'user'));
  supervisor = path.join(sessionDir, 'review-pdf-supervisor.mjs');
  await build({ entryPoints: {
    'review-pdf-worker': path.resolve(import.meta.dirname, '../../test-support/review/pdf-worker.ts'),
    'review-pdf-supervisor': path.join(import.meta.dirname, 'pdf-supervisor.ts'),
  }, ...supervisorOptions(), outdir: sessionDir, outExtension: { '.js': '.mjs' }, bundle: true, format: 'esm', platform: 'node', target: 'node22' });
  await build({ entryPoints: [path.resolve(import.meta.dirname, '../../test-support/review/pdf-parent.ts')],
    outfile: path.join(sessionDir, 'pdf-parent.mjs'), ...supervisorOptions(), bundle: true, format: 'esm', platform: 'node', target: 'node22' });
});

after(async () => {
  for (const [key, value] of Object.entries(oldEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  for (const link of linkedModules.splice(0)) {
    await unlink(link).catch(() => {});
  }
  if (sessionDir) await rm(sessionDir, { recursive: true, force: true });
});

// The isolated worker publishes its observation through the filesystem, so this is a real wait. Process start-up time
// is not under the test's control (a cold Windows runner can take several seconds), so the wait is bounded by an explicit
// signal rather than a short fixed time: `ended` is the job that must still be running when the worker starts. If that job
// settles first, the wait stops at once and reports why. The cap only guards a job that never settles.
async function observation(mode: string, ended?: Promise<unknown>, capMs = 20_000) {
  const deadline = performance.now() + capMs;
  const gone = ended?.then(
    () => { throw new Error('PDF job ended before its worker was observed: ' + mode); },
    error => { throw new Error('PDF job failed before its worker was observed: ' + mode + ': ' + (error as Error).message); },
  );
  void gone?.catch(() => {});
  while (performance.now() < deadline) {
    try {
      return JSON.parse(await readFile(path.join(jobs, mode + '.json'), 'utf8')) as
        { cwd: string; pid: number; supervisor: number };
    } catch {
      // real-wait: poll the filesystem, but stop early when the job has already ended.
      await Promise.race([delay(20), gone]);
    }
  }
  throw new Error('PDF worker did not start: ' + mode);
}

async function assertReleased(mode: string) {
  const observed = await observation(mode);
  await assert.rejects(access(observed.cwd), { code: 'ENOENT' });
  for (const pid of [observed.pid, observed.supervisor]) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

function processIdentity(pid: number) {
  try { process.kill(pid, 0); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return null;
    throw error;
  }
  if (process.platform === 'win32') return { started: String(pid), status: 'present' };
  try {
    const value = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'stat='], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 500,
    }).trim();
    const status = value.split(/\s+/).at(-1)!;
    return { started: value.slice(0, -status.length).trim(), status };
  } catch (error) {
    if ((error as { status?: number }).status === 1) return null;
    throw error;
  }
}

async function eventually(check: () => Promise<boolean> | boolean, description: string) {
  const deadline = performance.now() + 4_000;
  do {
    if (await check()) return;
    // real-wait: OS process closure and filesystem visibility cannot use a fake clock.
    await delay(20);
  } while (performance.now() < deadline);
  assert.fail(description);
}

async function workspaceMissing(cwd: string) {
  return access(cwd).then(() => false, error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  });
}

async function orphanReclaimed(cwd: string) {
  return workspaceMissing(cwd).catch(error => {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw error;
  });
}

test('admits one snapshot read and one waiter, then reuses the slot after abort and actual closure', async () => {
  const pool = createHostReviewPdf(pathToFileURL(supervisor));
  const first = new AbortController();
  const calls: string[] = [];
  const read = (value: string) => async () => { calls.push(value); return Buffer.from(value); };
  try {
    const abort = assert.rejects(pool.extractor(first.signal)(read('cancel'), 500, limits), /cancelled/);
    await observation('cancel', abort);
    const next = pool.extractor(new AbortController().signal)(async () => {
      await assertReleased('cancel');
      return read('ok')();
    }, 500, limits);
    await assert.rejects(pool.extractor(first.signal)(read('excess'), 500, limits), /busy/);
    assert.deepEqual(calls, ['cancel']);
    first.abort();
    await abort;
    assert.deepEqual((await next).sections, ['ok']);
    await assertReleased('ok');
    assert.deepEqual(calls, ['cancel', 'ok']);
  } finally { await pool.dispose(); }
});

for (const [mode, error] of [['time', /timed out/], ['memory', /memory limit/], ['crash', /exited/], ['invalid', /Invalid/]] as const) {
  test('reclaims a PDF worker after ' + mode, async () => {
    const pool = createHostReviewPdf(pathToFileURL(supervisor));
    try {
      await assert.rejects(pool.extractor(new AbortController().signal)(async () => Buffer.from(mode), 500,
        { ...limits, timeoutMs: mode === 'time' ? 2500 : 5000 }), error);
      await assertReleased(mode);
    } finally { await pool.dispose(); }
  });
}

test('a blocked PDF worker is reaped when its Host is killed', async () => {
  const entry = path.join(sessionDir, 'orphan-supervisor.mjs');
  const journal = path.join(sessionDir, 'orphan-removal.ndjson');
  await build({ entryPoints: [path.join(import.meta.dirname, 'pdf-supervisor.ts')], outfile: entry,
    ...supervisorOptions(), bundle: true, format: 'esm', platform: 'node', banner: { js: [
      'import { appendFileSync, promises as orphanFs } from "node:fs";',
      'import { join as orphanJoin } from "node:path";',
      'import { syncBuiltinESMExports as syncOrphan } from "node:module";',
      'const orphanRm = orphanFs.rm;',
      'let orphanAttempt = 0;',
      'orphanFs.rm = async (cwd, options) => {',
      '  const { workerPid } = JSON.parse(await orphanFs.readFile(orphanJoin(cwd, "owner.json"), "utf8"));',
      '  try { process.kill(workerPid, 0); throw new Error("removed before child exit"); }',
      '  catch (error) { if (error.code !== "ESRCH") throw error; }',
      '  const stage = ["EACCES", "EBUSY", "removed"][orphanAttempt++];',
      '  appendFileSync(' + JSON.stringify(journal) + ', JSON.stringify(stage) + "\\n");',
      '  if (stage !== "removed") throw Object.assign(new Error(stage), { code: stage });',
      '  await orphanRm(cwd, options);',
      '};',
      'syncOrphan();',
    ].join('\n') } });
  const parent = fork(path.join(sessionDir, 'pdf-parent.mjs'), [entry], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: [],
  });
  const closed = once(parent, 'close');
  let stderr = '';
  parent.stderr!.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-4000); });
  const exitedBeforeObservation = closed.then(([code, signal]) => {
    throw new Error(`PDF fixture parent exited before worker readiness (${code ?? signal}): ${stderr}`);
  });
  void exitedBeforeObservation.catch(() => {});
  try {
    const [ready] = await Promise.race([once(parent, 'message', { signal: AbortSignal.timeout(10_000) }), exitedBeforeObservation]);
    assert.deepEqual(ready, { ready: true });
    const seen = await observation('orphan', exitedBeforeObservation);
    parent.kill('SIGKILL');
    await closed;
    await eventually(async () => (await orphanReclaimed(seen.cwd)) && !processIdentity(seen.pid) && !processIdentity(seen.supervisor),
      'orphan PDF workspace and processes were not reclaimed');
    const attempts = (await readFile(journal, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(attempts, ['EACCES', 'EBUSY', 'removed']);
    const retired = path.join(jobs, 'job-' + seen.supervisor + '-retired');
    await mkdir(retired);
    const st = await lstat(retired, { bigint: true });
    await writeFile(path.join(retired, 'cleanup-failed.json'), JSON.stringify({
      pid: seen.supervisor, workerPid: seen.pid, dev: String(st.dev), ino: String(st.ino), cleanupError: 'EACCES',
    }));
    const unknown = path.join(jobs, 'job-' + seen.supervisor + '-unknown');
    await mkdir(unknown);
    await collectRetiredPdfWorkspaces();
    assert.ok((await readdir(jobs)).includes(path.basename(unknown)));
    await assert.rejects(access(retired), { code: 'ENOENT' });
  } finally { if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL'); await closed; }
});

test('failed initial RSS lookup returns no worker bytes and leaves the slot reusable', async () => {
  const entry = path.join(sessionDir, 'no-rss.mjs');
  await build({ entryPoints: [path.join(import.meta.dirname, 'pdf-supervisor.ts')], outfile: entry,
    bundle: true, format: 'esm', platform: 'node', define: { 'process.platform': '"unsupported"' } });
  const pool = createHostReviewPdf(pathToFileURL(entry));
  try {
    for (let i = 0; i < 2; i++) {
      await assert.rejects(pool.extractor(new AbortController().signal)(async () => Buffer.from('no-rss'), 500, limits),
        /memory is unavailable/);
      await assert.rejects(access(path.join(jobs, 'no-rss.json')), { code: 'ENOENT' });
      assert.deepEqual((await readdir(jobs)).filter(name => name.startsWith('job-') && !name.endsWith('-unknown')), []);
    }
  } finally { await pool.dispose(); }
});

test('Linux RSS sampling rechecks a missing reading before reporting a live worker failure', { skip: process.platform !== 'linux' }, async () => {
  const entry = path.join(sessionDir, 'linux-sample-supervisor.mjs');
  const fixture = path.join(sessionDir, 'linux-sample');
  await build({ entryPoints: [path.join(import.meta.dirname, 'pdf-supervisor.ts')], outfile: entry,
    bundle: true, format: 'esm', platform: 'node', banner: { js: `
      import { promises as sampleFs, readFileSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const readSampleFile = sampleFs.readFile.bind(sampleFs);
      let exitStat;
      sampleFs.readFile = async (file, ...args) => {
        if (file === exitStat?.file) return exitStat.stat;
        if (typeof file !== 'string' || !file.startsWith('/proc/') || !file.endsWith('/status')) return readSampleFile(file, ...args);
        const row = readFileSync(${JSON.stringify(fixture)}, 'utf8');
        if (row === 'exiting' || row === 'zombie') {
          const pid = Number(file.split('/')[2]);
          const statFile = '/proc/' + pid + '/stat';
          const stat = readFileSync(statFile, 'utf8');
          const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
          if (Number(fields[1]) !== process.pid) throw new Error('Expected the fixture parser');
          fields[0] = row === 'exiting' ? 'R' : 'Z';
          fields[6] = row === 'exiting' ? '4' : '0';
          exitStat = { file: statFile, stat: pid + ' (node) ' + fields.join(' ') };
          setImmediate(() => process.kill(pid, 'SIGKILL'));
        }
        return 'State:\\tR (running)\\n' + (exitStat || row === 'missing' ? '' : 'VmRSS:\\t' + row + ' kB\\n');
      };
      syncBuiltinESMExports();
    ` } });
  const pool = createHostReviewPdf(pathToFileURL(entry));
  const run = pool.extractor(new AbortController().signal);
  try {
    for (const row of ['exiting', 'zombie']) {
      await writeFile(fixture, row);
      await assert.rejects(run(async () => Buffer.from('ok'), 500, limits), /PDF worker exited/, row);
    }
    for (const row of ['missing', 'invalid', '0', '262145']) {
      await writeFile(fixture, row);
      await assert.rejects(run(async () => Buffer.from('ok'), 500, limits), /memory limit or invalid reading/, row);
    }
    await writeFile(fixture, '262144');
    assert.deepEqual((await run(async () => Buffer.from('ok'), 500, limits)).sections, ['ok']);
  } finally { await pool.dispose(); }
});

test('macOS RSS sampling preserves worker exit and rejects unusable live samples', { skip: process.platform !== 'darwin' }, async () => {
  const entry = path.join(sessionDir, 'sample-supervisor.mjs');
  const fixture = path.join(sessionDir, 'ps-sample');
  await build({ entryPoints: [path.join(import.meta.dirname, 'pdf-supervisor.ts')], outfile: entry,
    bundle: true, format: 'esm', platform: 'node', banner: { js: `
      import cp from 'node:child_process';
      import { readFileSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { promisify as wrap } from 'node:util';
      const realExec = wrap(cp.execFile);
      cp.execFile = Object.assign(cp.execFile.bind(cp), { [wrap.custom]: async (file, args, options) => {
        if (file !== '/bin/ps' || !args.at(-1).includes('rss=')) return realExec(file, args, options);
        const row = readFileSync(${JSON.stringify(fixture)}, 'utf8');
        if (row === 'EACCES') throw Object.assign(new Error(row), { code: row });
        if (row === 'reaped') {
          const pid = Number(args[1]);
          const { promise, reject } = Promise.withResolvers();
          const emit = cp.ChildProcess.prototype.emit;
          cp.ChildProcess.prototype.emit = function(event, ...values) {
            if (this.pid === pid && event === 'exit') reject(new Error('ps: process gone'));
            if (this.pid === pid && event === 'close') {
              setImmediate(() => emit.call(this, event, ...values));
              return true;
            }
            return emit.call(this, event, ...values);
          };
          process.kill(pid, 'SIGKILL');
          return promise;
        }
        if (row.startsWith('Z') || row.startsWith('?')) setImmediate(() => process.kill(Number(args[1]), 'SIGKILL'));
        return { stdout: args.at(-1) === 'rss=' ? row.split(/\\s+/).at(-1) : row };
      } });
      syncBuiltinESMExports();
    ` } });
  const pool = createHostReviewPdf(pathToFileURL(entry));
  const run = pool.extractor(new AbortController().signal);
  try {
    for (const [row, error] of [
      ['Z 0', /PDF worker exited/], ['Z+ 0', /PDF worker exited/], ['?E 0', /PDF worker exited/],
      ['? 0', /PDF worker exited/], ['? 51552', /PDF worker exited/],
      ['S 0', /memory limit or invalid reading/], ['R 262145', /memory limit or invalid reading/],
      ['D 262145', /memory limit or invalid reading/],
      ['S', /memory limit or invalid reading/],
      ['EACCES', /memory is unavailable/], ['reaped', /PDF worker exited/],
    ] as const) {
      await writeFile(fixture, row);
      await assert.rejects(run(async () => Buffer.from('ok'), 500, limits), error, row);
    }
    for (const row of ['S+ 262144', 'D 262144', 'D+ 262144', 'DN 262144']) {
      await writeFile(fixture, row);
      assert.deepEqual((await run(async () => Buffer.from('ok'), 500, limits)).sections, ['ok'], row);
    }
  } finally { await pool.dispose(); }
});

test('queue timeout and shutdown release waiters before reading their snapshots', async () => {
  const pool = createHostReviewPdf(pathToFileURL(supervisor));
  const { promise, resolve } = Promise.withResolvers<Uint8Array>();
  const run = pool.extractor(new AbortController().signal);
  const first = assert.rejects(run(() => promise, 500, limits), /abort/i);
  try {
    await assert.rejects(run(async () => assert.fail('read timed-out waiter'), 500, limits), /queue timed out/);
    const cancelled = assert.rejects(run(async () => assert.fail('read cancelled waiter'), 500, limits), /cancelled/);
    const stopped = pool.dispose();
    resolve(Buffer.from('ok'));
    await Promise.all([first, cancelled, stopped]);
    await assert.rejects(run(async () => assert.fail('started after shutdown'), 500, limits), /abort/i);
  } finally { resolve(Buffer.from('ok')); await pool.dispose(); }
});

test('supervisor loss waits for the original parser to stop before admitting the next snapshot', async t => {
  const entry = path.join(sessionDir, 'loss-supervisor.mjs');
  const trigger = path.join(sessionDir, 'stop-supervisor');
  const held = path.join(sessionDir, 'parser-still-running');
  const release = path.join(sessionDir, 'release-parser');
  const holdParser = process.platform !== 'win32';
  await build({ entryPoints: [path.join(import.meta.dirname, 'pdf-supervisor.ts')], outfile: entry,
    ...supervisorOptions(), bundle: true, format: 'esm', platform: 'node', banner: { js: [
      'import { closeSync, existsSync, unlinkSync, writeFileSync } from "node:fs";',
      'if (process.argv.includes("--parser")) {',
      '  if (' + holdParser + ' && !existsSync(' + JSON.stringify(release) + ')) {',
      '    const kill = process.kill.bind(process);',
      '    process.kill = (pid, signal) => pid === process.pid && signal === "SIGKILL" ? true : kill(pid, signal);',
      '    process.prependOnceListener("disconnect", () => {',
      '      closeSync(2);',
      '      writeFileSync(' + JSON.stringify(held) + ', "");',
      '      setInterval(() => { if (existsSync(' + JSON.stringify(release) + ')) kill(process.pid, "SIGKILL"); }, 10);',
      '    });',
      '  }',
      '} else setInterval(() => {',
      '  if (existsSync(' + JSON.stringify(trigger) + ')) {',
      '    unlinkSync(' + JSON.stringify(trigger) + ');',
      '    process.kill(process.pid, "SIGKILL");',
      '  }',
      '}, 15).unref();',
    ].join('\n') } });
  const pool = createHostReviewPdf(pathToFileURL(entry));
  const run = pool.extractor(new AbortController().signal);
  try {
    const first = assert.rejects(run(async () => Buffer.from('lost'), 500, limits));
    const lost = await observation('lost', first);
    const original = processIdentity(lost.pid);
    assert.ok(original && !original.status.startsWith('Z'));
    const checked = Promise.withResolvers<void>();
    const kill = process.kill.bind(process);
    t.mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals | number) => {
      const result = kill(pid, signal);
      if (pid === lost.pid && signal === 0) checked.resolve();
      return result;
    });
    const second = run(async () => {
      const current = processIdentity(lost.pid);
      assert.ok(!current || current.started !== original.started || current.status.startsWith('Z'),
        'original PDF parser still runnable at snapshot admission: ' + JSON.stringify(current));
      assert.equal(await workspaceMissing(lost.cwd), true);
      return Buffer.from('ok');
    }, 500, limits);
    const completed = Promise.all([first, second]);
    void completed.catch(() => {});
    await writeFile(trigger, '');
    if (holdParser) {
      await eventually(async () => !await workspaceMissing(held), 'parser did not hold after closing stderr');
      await Promise.race([checked.promise, completed.then(() => assert.fail('admitted before checking parser'))]);
      assert.equal(await workspaceMissing(lost.cwd), false);
      await writeFile(release, '');
    }
    await completed;
    await eventually(() => !processIdentity(lost.pid), 'original PDF parser remained unreaped');
  } finally {
    await writeFile(release, '');
    await pool.dispose();
  }
});

test('a live replacement with the retired parser PID does not hold the PDF slot', async () => {
  let reusedPid: number | undefined;
  let replacementQueries = 0;
  let snapshots = 0;
  const pool = createHostReviewPdf(pathToFileURL(supervisor), async pid => {
    if (reusedPid === undefined) {
      const original = await observation('ok');
      assert.equal(pid, original.pid);
      const state = await readPdfParserState(pid);
      assert.ok(state === 'gone' || state?.stopped);
      assert.equal(await workspaceMissing(original.cwd), true);
      reusedPid = pid;
    }
    if (pid !== reusedPid) return readPdfParserState(pid);
    replacementQueries++;
    return { creationId: 'replacement-instance', stopped: false };
  });
  const run = pool.extractor(new AbortController().signal);
  const read = async () => { snapshots++; return Buffer.from('ok'); };
  try {
    assert.deepEqual((await run(read, 500, limits)).sections, ['ok']);
    assert.deepEqual((await run(read, 500, limits)).sections, ['ok']);
    assert.equal(snapshots, 2);
    assert.ok(replacementQueries >= 1);
  } finally { await pool.dispose(); }
});

test('cancel releases a hung snapshot and shutdown discards a late read', async () => {
  const pool = createHostReviewPdf(pathToFileURL(supervisor));
  const first = new AbortController();
  const entered = Promise.withResolvers<void>();
  const late = Promise.withResolvers<Uint8Array>();
  let readSignal: AbortSignal | undefined;
  const reading = assert.rejects(pool.extractor(first.signal)(async (signal?: AbortSignal) => {
    readSignal = signal;
    entered.resolve();
    return late.promise;
  }, 500, limits), /abort|cancel/i);
  try {
    await entered.promise;
    const nextEntered = Promise.withResolvers<void>();
    const stopRead = assert.rejects(pool.extractor(new AbortController().signal)(async () => {
      nextEntered.resolve();
      return late.promise;
    }, 500, limits), /abort|cancel/i);
    first.abort();
    const guard = AbortSignal.timeout(1500);
    await Promise.race([nextEntered.promise, once(guard, 'abort').then(() => assert.fail('waiter still blocked by read'))]);
    assert.equal(readSignal?.aborted, true);
    await Promise.race([Promise.all([reading, stopRead, pool.dispose()]),
      once(guard, 'abort').then(() => assert.fail('shutdown still blocked by read'))]);
  } finally {
    late.resolve(Buffer.from('stale'));
    await pool.dispose();
  }
  await assert.rejects(access(path.join(jobs, 'stale.json')), { code: 'ENOENT' });
});

test('initial cleanup retries in the same service after the temp root is repaired', async () => {
  const temp = await mkdtemp(path.join(sessionDir, 'repair-'));
  const root = path.join(temp, path.basename(jobs));
  const pool = createHostReviewPdf(pathToFileURL(supervisor));
  const run = pool.extractor(new AbortController().signal);
  Object.assign(process.env, { TMPDIR: temp, TEMP: temp, TMP: temp });
  try {
    await writeFile(root, 'fixture');
    await assert.rejects(run(async () => assert.fail('read before cleanup'), 500, limits), { code: 'EEXIST' });
    await rm(root);
    assert.deepEqual((await run(async () => Buffer.from('ok'), 500, limits)).sections, ['ok']);
  } finally {
    Object.assign(process.env, { TMPDIR: sessionDir, TEMP: sessionDir, TMP: sessionDir });
    await pool.dispose();
  }
});

test('failed job directory removal blocks snapshot delivery until the directory can be reclaimed', async t => {
  const entry = path.join(sessionDir, 'cleanup-supervisor.mjs');
  await build({ entryPoints: [path.join(import.meta.dirname, 'pdf-supervisor.ts')], outfile: entry,
    bundle: true, format: 'esm', platform: 'node', banner: { js: `
      import { promises as fixtureFs } from 'node:fs';
      import { syncBuiltinESMExports as syncFixture } from 'node:module';
      fixtureFs.rm = async () => { throw new Error('fixture removal denied'); };
      syncFixture();
    ` } });
  const original = fs.rm.bind(fs);
  const fail = t.mock.method(fs, 'rm', async (...args: Parameters<typeof fs.rm>) => {
    if (String(args[0]).startsWith(path.join(jobs, 'job-'))) throw new Error('fixture removal denied');
    return original(...args);
  });
  syncBuiltinESMExports();
  const pool = createHostReviewPdf(pathToFileURL(entry));
  const run = pool.extractor(new AbortController().signal);
  try {
    await assert.rejects(run(async () => Buffer.from('ok'), 500, limits), /removal denied|cleanup failed/);
    const seen = await observation('ok');
    const diagnostic = JSON.parse(await readFile(path.join(seen.cwd, 'cleanup-failed.json'), 'utf8'));
    assert.equal(diagnostic.workerPid, seen.pid);
    assert.equal(diagnostic.cleanupError, 'PDF_WORKSPACE_CLEANUP_FAILED');
    let read = false;
    await assert.rejects(run(async () => { read = true; return Buffer.from('ok'); }, 500, limits));
    assert.equal(read, false);
    fail.mock.restore();
    syncBuiltinESMExports();
    await assert.rejects(run(async () => {
      await assert.rejects(access(seen.cwd), { code: 'ENOENT' });
      read = true;
      return Buffer.from('ok');
    }, 500, limits), /cleanup failed/);
    assert.equal(read, true);
  } finally {
    fail.mock.restore();
    syncBuiltinESMExports();
    await pool.dispose();
  }
});

test('Host shutdown has a deadline even if a filesystem operation never settles', async t => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = fs.readdir.bind(fs);
  const pending = t.mock.method(fs, 'readdir', async (...args: Parameters<typeof fs.readdir>) => {
    if (args[0] === jobs) {
      entered.resolve();
      await release.promise;
    }
    return original(...args);
  });
  syncBuiltinESMExports();
  const pool = createHostReviewPdf(pathToFileURL(supervisor));
  const first = assert.rejects(pool.extractor(new AbortController().signal)(
    async () => assert.fail('read after shutdown'), 500, limits), /abort/i);
  try {
    await entered.promise;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const closed = pool.dispose();
    t.mock.timers.tick(6_000);
    await Promise.race([closed, new Promise<void>((_, reject) => setImmediate(() => reject(new Error('unbounded shutdown'))))]);
  } finally {
    t.mock.timers.reset();
    release.resolve();
    pending.mock.restore();
    syncBuiltinESMExports();
    await first;
  }
});

test('Windows native PDF parser probe reads creation identity and working set without PowerShell', { skip: process.platform !== 'win32' }, async () => {
  const state = await readPdfParserState(process.pid);
  assert.ok(state && state !== 'gone');
  assert.equal(state.stopped, false);
  assert.match(state.creationId, /^\d{1,19}$/);
  const sample = sampleWindowsPdfParser(process.pid);
  assert.ok(typeof sample === 'object');
  assert.equal(sample.creationId, state.creationId);
  assert.ok(Number.isSafeInteger(sample.workingSetBytes) && sample.workingSetBytes > 0);
  assert.equal(await readPdfParserState(99_999_999), 'gone');
  assert.equal(sampleWindowsPdfParser(99_999_999), 'exited');
});
