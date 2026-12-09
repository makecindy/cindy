import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { once } from 'node:events';
import { access, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { createHostReviewPdf } from './pdf.js';
import { collectRetiredPdfWorkspaces } from './pdf-workspace.js';

const limits = { maxInputBytes: 1024, maxPages: 1, timeoutMs: 5000 };
const oldEnv = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP,
  CINDY_PDF_TEST_SENTINEL: process.env.CINDY_PDF_TEST_SENTINEL };
let sessionDir: string;
let jobs: string;
let supervisor: string;

before(async () => {
  sessionDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'cindy-review-pdf-test-'));
  Object.assign(process.env, { TMPDIR: sessionDir, TEMP: sessionDir, TMP: sessionDir, CINDY_PDF_TEST_SENTINEL: 'not-visible' });
  jobs = path.join(sessionDir, 'cindy-review-pdf-' + (process.getuid?.() ?? 'user'));
  supervisor = path.join(sessionDir, 'review-pdf-supervisor.mjs');
  await build({ entryPoints: {
    'review-pdf-worker': path.resolve(import.meta.dirname, '../../test-support/review/pdf-worker.ts'),
    'review-pdf-supervisor': path.join(import.meta.dirname, 'pdf-supervisor.ts'),
  }, ...(process.env.CINDY_TEST_SLOW_FS === '1' ? {
    inject: [path.resolve(import.meta.dirname, '../../loaders/test-slow-fs.ts')],
    define: { 'process.env.CINDY_TEST_SLOW_FS': '"1"' },
  } : {}), outdir: sessionDir, outExtension: { '.js': '.mjs' }, bundle: true, format: 'esm', platform: 'node', target: 'node22' });
});

after(async () => {
  for (const [key, value] of Object.entries(oldEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (sessionDir) await rm(sessionDir, { recursive: true, force: true });
});

async function observation(mode: string) {
  const deadline = performance.now() + 3500;
  while (performance.now() < deadline) {
    try {
      return JSON.parse(await readFile(path.join(jobs, mode + '.json'), 'utf8')) as
        { cwd: string; pid: number; supervisor: number };
    } catch {
      // real-wait: the isolated worker publishes its observation through the filesystem.
      await delay(20);
    }
  }
  throw new Error('PDF worker did not start: ' + mode);
}

async function assertReleased(mode: string) {
  const observed = await observation(mode);
  await assert.rejects(access(observed.cwd), { code: 'ENOENT' });
  for (const pid of [observed.pid, observed.supervisor]) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

test('admits one snapshot read and one waiter, then reuses the slot after abort and actual closure', async () => {
  const pool = createHostReviewPdf(pathToFileURL(supervisor));
  const first = new AbortController();
  const calls: string[] = [];
  const read = (value: string) => async () => { calls.push(value); return Buffer.from(value); };
  try {
    const abort = assert.rejects(pool.extractor(first.signal)(read('cancel'), 500, limits), /cancelled/);
    await observation('cancel');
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
  const parent = fork(new URL('../../test-support/review/pdf-parent.ts', import.meta.url), [supervisor], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: ['--import', import.meta.resolve('tsx')],
  });
  const closed = once(parent, 'close');
  try {
    const seen = await observation('orphan');
    parent.kill('SIGKILL');
    await closed;
    const deadline = performance.now() + 3000;
    while (performance.now() < deadline) {
      try { process.kill(seen.supervisor, 0); } catch { break; }
      // real-wait: the killed Host cannot forward the supervisor's OS exit event.
      await delay(25);
    }
    await assertReleased('orphan');
    const retired = path.join(jobs, 'job-' + seen.supervisor + '-retired');
    await mkdir(retired);
    const st = await lstat(retired, { bigint: true });
    await writeFile(path.join(retired, 'owner.json'), JSON.stringify({
      pid: seen.supervisor, workerPid: seen.pid, dev: String(st.dev), ino: String(st.ino),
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

test('supervisor loss reaps the blocked parser and its directory before the next snapshot', async () => {
  const entry = path.join(sessionDir, 'loss-supervisor.mjs');
  const trigger = path.join(sessionDir, 'stop-supervisor');
  await build({ entryPoints: [path.join(import.meta.dirname, 'pdf-supervisor.ts')], outfile: entry,
    bundle: true, format: 'esm', platform: 'node', banner: { js: `
      import { existsSync, unlinkSync } from 'node:fs';
      if (!process.argv.includes('--parser')) setInterval(() => {
        if (existsSync(${JSON.stringify(trigger)})) {
          unlinkSync(${JSON.stringify(trigger)});
          process.kill(process.pid, 'SIGKILL');
        }
      }, 15).unref();
    ` } });
  const pool = createHostReviewPdf(pathToFileURL(entry));
  const run = pool.extractor(new AbortController().signal);
  try {
    const first = assert.rejects(run(async () => Buffer.from('lost'), 500, limits));
    const lost = await observation('lost');
    const second = run(async () => {
      const alive = (() => { try { process.kill(lost.pid, 0); return true; } catch { return false; } })();
      const directory = await access(lost.cwd).then(() => true, () => false);
      assert.deepEqual({ alive, directory }, { alive: false, directory: false });
      return Buffer.from('ok');
    }, 500, limits);
    await writeFile(trigger, '');
    await Promise.all([first, second]);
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
