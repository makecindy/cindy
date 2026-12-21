import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { load } from 'js-yaml';
import { tsImport } from 'tsx/esm/api';

const { HOST_PACKAGE_PR_INPUTS } = await tsImport('../../apps/host/scripts/host-package-inputs.ts', import.meta.url);

test('Host release smoke includes each packaged startup, renderer and realm input in its PR paths', () => {
  const workflow = load(readFileSync(new URL('../../.github/workflows/host-release.yml', import.meta.url), 'utf8'));
  const paths = workflow.on.pull_request.paths;
  assert.ok(paths.every(pattern => !pattern.startsWith('!')), 'Host smoke paths must stay additive');
  for (const input of HOST_PACKAGE_PR_INPUTS) assert.ok(paths.includes(input), `Host smoke is missing PR path: ${input}`);
});

const env = { ...process.env };
delete env.NODE_TEST_CONTEXT;
const runner = fileURLToPath(new URL('../../apps/host/scripts/test-regressions.ts', import.meta.url));
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'host-regressions-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'src/loaders'), { recursive: true });
  mkdirSync(join(cwd, 'node_modules/tsx'), { recursive: true });
  writeFileSync(join(cwd, 'node_modules/tsx/package.json'), '{"exports":"./index.mjs"}');
  writeFileSync(join(cwd, 'node_modules/tsx/index.mjs'), '');
  for (const name of ['test-region', 'register-raw']) writeFileSync(join(cwd, `src/loaders/${name}.mjs`), '');
  return cwd;
}
function selected(cwd, childEnv, ...args) {
  const result = spawnSync(process.execPath, args, { cwd, env: childEnv, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return [...result.stdout.matchAll(/^# FILE (.+)$/gm)].map(match => match[1]);
}

test('Host shards cover each file in the real unsharded suite exactly once', t => {
  const probe = join(fixture(t), 'inventory.cjs');
  writeFileSync(probe, `
    if (process.env.NODE_TEST_CONTEXT === 'child-v8') {
      const { relative, sep } = require('node:path');
      require('node:fs').writeSync(1, 'FILE ' + relative(process.cwd(), process.argv[1]).split(sep).join('/') + '\\n');
      process.exit(0);
    }
  `);
  const cwd = resolve(dirname(runner), '..');
  const inventory = { ...env, NODE_OPTIONS: `--import=${pathToFileURL(probe).href}` };
  const full = selected(cwd, inventory, '--test', '--test-reporter=tap', 'src/**/*.test.mjs', 'src/**/*.test.ts').sort();
  const groups = ['1/8', '2/8', '3/8', '4/8', '5/8', '6/8', '7/8', '8/8'].map(shard => selected(cwd, inventory, '--experimental-strip-types', runner, '--test-shard', shard, '--test-reporter=tap'));
  assert.ok(groups.every(files => files.length > 0));
  for (const files of groups) {
    const heavyReviews = files.filter(file => /\/private-review-(cards|run|settlement)\.test\.ts$/.test(file));
    assert.ok(heavyReviews.length <= 1, heavyReviews.join(', '));
  }
  const shards = groups.flat();
  assert.equal(new Set(shards).size, shards.length);
  assert.deepEqual(shards.sort(), full);
});

test('Host shards use measured weights and assign new files deterministically on each platform', t => {
  const cwd = fixture(t);
  const entry = join(cwd, 'test-regressions.mts');
  copyFileSync(runner, entry);
  writeFileSync(join(cwd, 'host-regression-durations.tsv'), 'src/b.test.mjs\t8000\nsrc/c.test.ts\t9000\n');
  writeFileSync(join(cwd, 'host-windows-startup-mutex-tests.txt'), '# listed suites only change the Windows plan\nsrc/a.test.mjs\nsrc/c.test.ts\nsrc/g.test.ts\n');
  for (const file of ['a.test.mjs', 'b.test.mjs', 'c.test.ts', 'd.test.ts', 'e.test.ts', 'f.test.mjs', 'g.test.ts']) {
    writeFileSync(join(cwd, 'src', file), `console.log('FILE src/${file}')`);
  }
  mkdirSync(join(cwd, 'src/node_modules'));
  writeFileSync(join(cwd, 'src/node_modules/ignored.test.mjs'), "console.log('FILE src/node_modules/ignored.test.mjs')");
  const expected = {
    linux: [['src/c.test.ts'], ['src/b.test.mjs'], ['src/a.test.mjs', 'src/g.test.ts'], ['src/d.test.ts'], ['src/e.test.ts'], ['src/f.test.mjs']],
    win32: [['src/c.test.ts'], ['src/a.test.mjs', 'src/f.test.mjs'], ['src/g.test.ts'], ['src/b.test.mjs'], ['src/d.test.ts'], ['src/e.test.ts']],
  };
  for (const [platform, shards] of Object.entries(expected)) {
    const preload = join(cwd, `${platform}.mjs`);
    writeFileSync(preload, `Object.defineProperty(process, 'platform', { value: '${platform}' });`);
    shards.forEach((files, index) => {
      const plan = () => selected(cwd, { ...env, NODE_OPTIONS: '--experimental-strip-types' },
        '--import', pathToFileURL(preload).href, entry, '--test-shard', `${index + 1}/6`, '--test-reporter=tap').sort();
      assert.deepEqual(plan(), files, `${platform} ${index + 1}/6`);
      assert.deepEqual(plan(), files, `${platform} ${index + 1}/6`);
    });
  }
});

test('the duration plan reports every Windows shard from the Windows assignment', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'host-durations-plan-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'scripts'));
  mkdirSync(join(cwd, 'src'));
  const script = join(cwd, 'scripts/regression-durations.ts');
  copyFileSync(fileURLToPath(new URL('../../apps/host/scripts/regression-durations.ts', import.meta.url)), script);
  writeFileSync(join(cwd, 'scripts/host-windows-startup-mutex-tests.txt'), 'src/a.test.mjs\nsrc/c.test.ts\nsrc/g.test.ts\n');
  const minutes = [['src/a.test.mjs', 1], ['src/b.test.mjs', 8], ['src/c.test.ts', 9], ['src/d.test.ts', 2], ['src/e.test.ts', 3], ['src/f.test.mjs', 4], ['src/g.test.ts', 5]];
  for (const [file] of minutes) writeFileSync(join(cwd, file), '');
  const tsv = join(cwd, 'durations.tsv');
  writeFileSync(tsv, minutes.map(([file, value]) => `${file}\t${value * 60_000}`).join('\n') + '\n');
  const result = spawnSync(process.execPath, ['--experimental-strip-types', script, 'plan', tsv, '6'], { cwd, encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  const rows = [...result.stdout.matchAll(/^ {2}(\d)\/6\tfiles (\d+)\tsum ([\d.]+)m\twindows: files (\d+)\tsum ([\d.]+)m\twall ([\d.]+)m$/gm)]
    .map(match => match.slice(1).join(' '));
  assert.deepEqual(rows, [
    '1 1 9.0 1 9.0 9.0',
    '2 1 8.0 1 5.0 5.0',
    '3 1 5.0 2 3.0 3.0',
    '4 1 4.0 1 8.0 8.0',
    '5 1 3.0 1 4.0 4.0',
    '6 2 3.0 1 3.0 3.0',
  ]);
});
test('Windows isolates Host startup and live termination suites and preserves failures from every batch', t => {
  const cwd = fixture(t);
  const windows = join(cwd, 'windows.mjs');
  writeFileSync(windows, "Object.defineProperty(process, 'platform', { value: 'win32' });");
  mkdirSync(join(cwd, 'src/assembly'));
  const suites = ['ordinary', 'archived-input', 'startup-account', 'agent-termination-executor', 'wave4-worker-lifecycle'];
  for (const name of suites) {
    const file = name === 'archived-input' || name === 'startup-account' ? `src/${name}.test.mjs` : `src/assembly/${name}.test.ts`;
    writeFileSync(join(cwd, file), `
      console.log('BATCH', '${name}', process.ppid);
      if (process.env.FAIL_BATCH === '${name}') process.exitCode = 1;
    `);
  }
  for (const failure of ['', ...suites]) {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--import', pathToFileURL(windows).href,
      runner, '--test-shard', '1/1', '--test-reporter=tap'], {
      cwd, encoding: 'utf8', env: { ...env, FAIL_BATCH: failure },
    });
    assert.equal(result.status, failure ? 1 : 0, result.stderr);
    const batches = [...result.stdout.matchAll(/^# BATCH (\S+) (\d+)$/gm)];
    assert.equal(batches[0]?.[1], 'ordinary');
    assert.deepEqual(batches.map(match => match[1]).sort(), [...suites].sort());
    assert.equal(new Set(batches.map(match => match[2])).size, suites.length);
  }
});

test('Windows runs each startup-mutex suite once in a serial batch and spreads them evenly across shards', t => {
  const work = fixture(t);
  const windows = join(work, 'windows-batches.mjs');
  writeFileSync(windows, `
    import { writeSync } from 'node:fs';
    import { createRequire, syncBuiltinESMExports } from 'node:module';
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const childProcess = createRequire(import.meta.url)('node:child_process');
    const spawn = childProcess.spawn;
    childProcess.spawn = (command, args, options) => {
      const child = spawn(command, args, options);
      writeSync(1, 'BATCH ' + child.pid + ' ' + (args.find(arg => arg.startsWith('--test-concurrency=')) ?? 'parallel') + '\\n');
      return child;
    };
    syncBuiltinESMExports();
  `);
  const probe = join(work, 'files.cjs');
  writeFileSync(probe, `
    if (process.env.NODE_TEST_CONTEXT === 'child-v8') {
      const { relative, sep } = require('node:path');
      require('node:fs').writeSync(1, 'FILE ' + relative(process.cwd(), process.argv[1]).split(sep).join('/') + ' ' + process.ppid + '\\n');
      process.exit(0);
    }
  `);
  const cwd = resolve(dirname(runner), '..');
  const rows = name => readFileSync(join(dirname(runner), name), 'utf8').split(/\r?\n/).filter(line => line && !line.startsWith('#'));
  const listed = rows('host-windows-startup-mutex-tests.txt');
  const weights = new Map(rows('host-regression-durations.tsv').map(line => [line.split('\t')[0], Number(line.split('\t')[1])]));
  const weight = file => weights.get(file) ?? 1000;
  assert.equal(new Set(listed).size, listed.length);
  for (const file of listed) assert.ok(existsSync(join(cwd, file)), `listed suite is missing: ${file}`);
  const isolated = new Set(['src/assembly/agent-termination-executor.test.ts', 'src/assembly/wave4-worker-lifecycle.test.ts']);
  const ran = [];
  const listedPerShard = [];
  for (const shard of ['1/8', '2/8', '3/8', '4/8', '5/8', '6/8', '7/8', '8/8']) {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--import', pathToFileURL(windows).href,
      runner, '--test-shard', shard, '--test-reporter=tap'], {
      cwd, encoding: 'utf8', env: { ...env, NODE_OPTIONS: `--import=${pathToFileURL(probe).href}` },
    });
    assert.equal(result.status, 0, result.stderr);
    const modes = new Map([...result.stdout.matchAll(/^BATCH (\d+) (\S+)$/gm)].map(match => [match[1], match[2]]));
    const files = [...result.stdout.matchAll(/^# FILE (\S+) (\d+)$/gm)].map(match => ({ file: match[1], mode: modes.get(match[2]) }));
    for (const { file, mode } of files) {
      if (isolated.has(file)) continue;
      assert.equal(mode, listed.includes(file) ? '--test-concurrency=1' : 'parallel', `${shard} ${file}`);
    }
    ran.push(...files.map(({ file }) => file));
    listedPerShard.push(files.filter(({ file }) => listed.includes(file)).reduce((sum, { file }) => sum + weight(file), 0));
  }
  assert.equal(new Set(ran).size, ran.length);
  assert.deepEqual(ran.filter(file => listed.includes(file)).sort(), [...listed].sort());
  assert.ok(Math.max(...listedPerShard) - Math.min(...listedPerShard) <= Math.max(...listed.map(weight)), listedPerShard.join(', '));
});

test('Host shard wrapper propagates SIGINT and SIGTERM in both directions', {
  skip: process.platform === 'win32', timeout: 10_000,
}, async t => {
  const cwd = fixture(t);
  writeFileSync(join(cwd, 'src/held.test.mjs'), '');
  const latch = join(cwd, 'signal-latch.cjs');
  writeFileSync(latch, `
    if (process.execArgv.includes('--test')) {
      require('node:fs').writeSync(1, 'READY ' + process.pid + '\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
      process.exit(23);
    }
  `);
  const signalEnv = { ...env, NODE_OPTIONS: `--require="${latch}"` };
  for (const signal of ['SIGINT', 'SIGTERM']) {
    for (const destination of ['wrapper', 'runner']) {
      const wrapper = spawn(process.execPath, ['--experimental-strip-types', runner, '--test-shard', '1/1'], { cwd, env: signalEnv, stdio: ['ignore', 'pipe', 'inherit'] });
      const exited = once(wrapper, 'exit');
      const output = createInterface({ input: wrapper.stdout });
      t.after(() => { wrapper.kill(); output.close(); });
      let runnerPid = 0;
      for await (const line of output) {
        if (!line.startsWith('READY ')) continue;
        runnerPid = Number(line.slice('READY '.length));
        break;
      }
      assert.ok(runnerPid > 0);
      t.after(() => { try { process.kill(runnerPid, 'SIGKILL'); } catch { } });
      process.kill(destination === 'wrapper' ? wrapper.pid : runnerPid, signal);
      assert.deepEqual(await exited, [null, signal], destination);
      assert.throws(() => process.kill(runnerPid, 0), { code: 'ESRCH' });
    }
  }
});
test('duration refresh reads CI logs with GitHub CLIs that do and do not know --allow-escape-sequences', {
  skip: process.platform === 'win32',
}, t => {
  const cwd = mkdtempSync(join(tmpdir(), 'host-durations-gh-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const gh = join(cwd, 'gh');
  writeFileSync(gh, `#!${process.execPath}
    const args = process.argv.slice(2);
    const modern = process.env.FAKE_GH_MODERN === '1';
    const allow = args.includes('--allow-escape-sequences');
    if (allow && !modern) { process.stderr.write('unknown flag: --allow-escape-sequences\\n'); process.exit(1); }
    if (args[1] === '--help') {
      process.stdout.write('Usage: gh api <endpoint> [flags]\\n' + (modern ? '      --allow-escape-sequences   Allow printing terminal escape sequences\\n' : ''));
      process.exit(0);
    }
    const endpoint = args.find(arg => arg.startsWith('repos/'));
    if (endpoint.endsWith('/runs/7')) process.stdout.write('abc123\\n');
    else if (endpoint.includes('/runs/7/jobs')) process.stdout.write('11\\tHost regressions (windows-latest, 1/2)\\tsuccess\\n12\\tlint\\tsuccess\\n');
    else if (modern && !allow) { process.stderr.write('the response contains terminal escape sequences\\n'); process.exit(1); }
    else process.stdout.write([
      '2026-12-20T03:00:00.0000000Z \\x1b[36;1mpnpm test\\x1b[0m',
      '2026-12-20T03:00:01.0000000Z ok 1 - has \\\\# hash # SKIP',
      '2026-12-20T03:00:01.0000000Z   duration_ms: 1500.5',
      '2026-12-20T03:00:02.0000000Z     ok 1 - nested',
      '2026-12-20T03:00:02.0000000Z       duration_ms: 99',
      '2026-12-20T03:00:02.0000000Z not ok 2 - second',
      '2026-12-20T03:00:02.0000000Z   duration_ms: 250',
      '2026-12-20T03:00:03.0000000Z # duration_ms 1800',
    ].join('\\n'));
  `, { mode: 0o755 });
  const script = fileURLToPath(new URL('../../apps/host/scripts/regression-durations.ts', import.meta.url));
  for (const modern of ['0', '1']) {
    const out = join(cwd, `ci-${modern}.json`);
    const run = spawnSync(process.execPath, ['--experimental-strip-types', script, 'ci', '7', out, 'owner/repo'], {
      cwd, encoding: 'utf8', env: { ...env, FAKE_GH_MODERN: modern, PATH: `${cwd}:${env.PATH}` },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), {
      run: '7', sha: 'abc123',
      jobs: [{ os: 'windows', shard: 1, count: 2, tests: [{ name: 'has # hash', ms: 1500.5 }, { name: 'second', ms: 250 }], batchMs: [1800] }],
    });
  }
});
test('slow Host shards annotate CI without failing the test job', t => {
  const cwd = fixture(t);
  writeFileSync(join(cwd, 'src/fast.test.mjs'), '');
  const summary = join(cwd, 'summary.md');
  const clock = join(cwd, 'clock.mjs');
  writeFileSync(clock, `
    const now = performance.now.bind(performance);
    const schedule = setTimeout;
    globalThis.setTimeout = (fn, delay) => schedule(() => {
      Object.defineProperty(performance, 'now', { value: () => now() + 721000 });
      fn();
    }, delay === 720000 ? 1 : delay);
  `);
  const run = spawnSync(process.execPath, ['--experimental-strip-types', '--import', pathToFileURL(clock).href, runner, '--test-shard', '1/1'],
    { cwd, encoding: 'utf8', env: { ...env, GITHUB_STEP_SUMMARY: summary } });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /::warning::Host regressions shard 1\/1 has run for 72[1-9]s. Consider adding a shard/);
  assert.match(readFileSync(summary, 'utf8'), /🟨 \*\*Host regressions shard 1\/1/);
});
