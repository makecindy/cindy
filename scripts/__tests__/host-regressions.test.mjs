import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { load } from 'js-yaml';
import { tsImport } from 'tsx/esm/api';
import { HOST_SHARD_COUNTS } from '../ci-changes.mjs';

const { HOST_PACKAGE_PR_INPUTS } = await tsImport('../../apps/host/scripts/host-package-inputs.ts', import.meta.url);

test('Host release smoke includes each packaged startup, renderer and realm input in its PR paths', () => {
  const workflow = load(readFileSync(new URL('../../.github/workflows/host-release.yml', import.meta.url), 'utf8'));
  const paths = workflow.on.pull_request.paths;
  assert.ok(paths.every(pattern => !pattern.startsWith('!')), 'Host smoke paths must stay additive');
  for (const input of HOST_PACKAGE_PR_INPUTS) assert.ok(paths.includes(input), `Host smoke is missing PR path: ${input}`);
});

const env = { ...process.env };
delete env.NODE_TEST_CONTEXT;
const ciHostShards = Object.fromEntries(Object.entries(HOST_SHARD_COUNTS)
  .map(([os, count]) => [os.replace('-latest', ''), count]));
const shardArgs = count => Array.from({ length: count }, (_, index) => `${index + 1}/${count}`);
const tableColumn = { linux: 1, darwin: 2, win32: 3 };
const runner = fileURLToPath(new URL('../../apps/host/scripts/test-regressions.ts', import.meta.url));
const shardPlan = fileURLToPath(new URL('../../apps/host/scripts/host-shard-plan.ts', import.meta.url));
const hostScript = name => fileURLToPath(new URL(`../../apps/host/scripts/${name}`, import.meta.url));
const durationsScript = fileURLToPath(new URL('../../apps/host/scripts/regression-durations.ts', import.meta.url));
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
  const count = ciHostShards[{ win32: 'windows', darwin: 'macos' }[process.platform] ?? 'ubuntu'];
  const groups = shardArgs(count).map(shard => selected(cwd, inventory, '--experimental-strip-types', runner, '--test-shard', shard, '--test-reporter=tap'));
  assert.ok(groups.every(files => files.length > 0));
  for (const files of groups) {
    const heavyReviews = files.filter(file => /\/private-review-(cards|run|settlement)\.test\.ts$/.test(file));
    assert.ok(heavyReviews.length <= 1, heavyReviews.join(', '));
  }
  const shards = groups.flat();
  assert.equal(new Set(shards).size, shards.length);
  assert.deepEqual(shards.sort(), full);
});

test('Host shards balance each platform by its own measured weights and assign new files deterministically', t => {
  const cwd = fixture(t);
  const entry = join(cwd, 'test-regressions.mts');
  copyFileSync(runner, entry);
  copyFileSync(shardPlan, join(cwd, 'host-shard-plan.ts'));
  writeFileSync(join(cwd, 'host-regression-durations.tsv'), 'src/b.test.mjs\t8000\t2000\t8000\nsrc/c.test.ts\t9000\t9000\t3000\nsrc/d.test.ts\t500\n');
  writeFileSync(join(cwd, 'host-windows-startup-mutex-tests.txt'), '# listed suites only change the Windows plan\nsrc/a.test.mjs\nsrc/c.test.ts\nsrc/g.test.ts\n');
  for (const file of ['a.test.mjs', 'b.test.mjs', 'c.test.ts', 'd.test.ts', 'e.test.ts', 'f.test.mjs', 'g.test.ts']) {
    writeFileSync(join(cwd, 'src', file), `console.log('FILE src/${file}')`);
  }
  mkdirSync(join(cwd, 'src/node_modules'));
  writeFileSync(join(cwd, 'src/node_modules/ignored.test.mjs'), "console.log('FILE src/node_modules/ignored.test.mjs')");
  const expected = {
    linux: [['src/c.test.ts'], ['src/b.test.mjs'], ['src/a.test.mjs', 'src/d.test.ts', 'src/e.test.ts', 'src/f.test.mjs', 'src/g.test.ts']],
    darwin: [['src/c.test.ts'], ['src/b.test.mjs', 'src/g.test.ts'], ['src/a.test.mjs', 'src/d.test.ts', 'src/e.test.ts', 'src/f.test.mjs']],
    win32: [['src/b.test.mjs'], ['src/c.test.ts'], ['src/a.test.mjs', 'src/d.test.ts', 'src/e.test.ts', 'src/f.test.mjs', 'src/g.test.ts']],
  };
  for (const [platform, shards] of Object.entries(expected)) {
    const preload = join(cwd, `${platform}.mjs`);
    writeFileSync(preload, `Object.defineProperty(process, 'platform', { value: '${platform}' });`);
    shards.forEach((files, index) => {
      const plan = () => selected(cwd, { ...env, NODE_OPTIONS: '--experimental-strip-types' },
        '--import', pathToFileURL(preload).href, entry, '--test-shard', `${index + 1}/3`, '--test-reporter=tap').sort();
      assert.deepEqual(plan(), files, `${platform} ${index + 1}/3`);
      assert.deepEqual(plan(), files, `${platform} ${index + 1}/3`);
    });
  }
});

test('the duration plan simulates each platform with its own weights, test workers and Windows serial batch', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'host-durations-plan-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'scripts'));
  mkdirSync(join(cwd, 'src'));
  const script = join(cwd, 'scripts/regression-durations.ts');
  copyFileSync(durationsScript, script);
  copyFileSync(shardPlan, join(cwd, 'scripts/host-shard-plan.ts'));
  writeFileSync(join(cwd, 'scripts/host-windows-startup-mutex-tests.txt'), 'src/a.test.mjs\nsrc/c.test.ts\nsrc/g.test.ts\n');
  const minutes = [['src/a.test.mjs', 1, 1, 1], ['src/b.test.mjs', 8, 2, 8], ['src/c.test.ts', 9, 9, 3], ['src/d.test.ts', 2],
    ['src/e.test.ts', 3, 3, 3], ['src/f.test.mjs', 4, 4, 4], ['src/g.test.ts', 5, 5, 5]];
  for (const [file] of minutes) writeFileSync(join(cwd, file), '');
  const tsv = join(cwd, 'durations.tsv');
  writeFileSync(tsv, minutes.map(([file, ...values]) => [file, ...values.map(value => value * 60_000)].join('\t')).join('\n') + '\n');
  const result = spawnSync(process.execPath, ['--experimental-strip-types', script, 'plan', tsv, 'ubuntu=2,macos=2,windows=3'], { cwd, encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  const blocks = Object.fromEntries([...result.stdout.matchAll(/^(\w+), (\d+) shards, (\d+) test workers\n((?: {2}.+\n?)+)/gm)].map(match => [
    `${match[1]} ${match[2]}x${match[3]}`,
    [...match[4].matchAll(/^ {2}(\d+)\/\d+\tfiles (\d+)\tsum ([\d.]+)m\twall ([\d.]+)m$/gm)].map(row => row.slice(1).join(' ')),
  ]));
  assert.deepEqual(blocks, {
    'ubuntu 2x3': ['1 1 9.0 9.0', '2 6 23.0 8.0'],
    'macos 2x2': ['1 1 9.0 9.0', '2 6 17.0 9.0'],
    'windows 3x3': ['1 1 8.0 8.0', '2 3 8.0 8.0', '3 3 10.0 7.0'],
  });
});
test('Windows isolates both live termination suites and preserves failures from every batch', t => {
  const cwd = fixture(t);
  const windows = join(cwd, 'windows.mjs');
  writeFileSync(windows, "Object.defineProperty(process, 'platform', { value: 'win32' });");
  mkdirSync(join(cwd, 'src/assembly'));
  const suites = ['ordinary', 'agent-termination-executor', 'wave4-worker-lifecycle'];
  for (const name of suites) {
    writeFileSync(join(cwd, 'src/assembly', name + '.test.ts'), `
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

test('Windows runs each startup-mutex suite once in a serial batch and balances shard wall time including that batch', t => {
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
  const weights = new Map(rows('host-regression-durations.tsv').map(line => line.split('\t')).map(cells => [cells[0], Number(cells[tableColumn.win32] ?? cells[1])]));
  const weight = file => weights.get(file) ?? 1000;
  assert.equal(new Set(listed).size, listed.length);
  for (const file of listed) assert.ok(existsSync(join(cwd, file)), `listed suite is missing: ${file}`);
  const isolated = new Set(['src/assembly/agent-termination-executor.test.ts', 'src/assembly/wave4-worker-lifecycle.test.ts']);
  const ran = [];
  const walls = [];
  for (const shard of shardArgs(ciHostShards.windows)) {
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
    const serial = ({ file, mode }) => isolated.has(file) || mode === '--test-concurrency=1';
    const lanes = [0, 0, 0];
    for (const { file } of files.filter(entry => !serial(entry)).sort((a, b) => weight(b.file) - weight(a.file))) {
      lanes[lanes.indexOf(Math.min(...lanes))] += weight(file);
    }
    walls.push(Math.max(...lanes) + files.filter(serial).reduce((sum, { file }) => sum + weight(file), 0));
  }
  assert.equal(new Set(ran).size, ran.length);
  assert.deepEqual(ran.filter(file => listed.includes(file)).sort(), [...listed].sort());
  const mean = walls.reduce((sum, ms) => sum + ms, 0) / walls.length;
  assert.ok(Math.max(...walls) - Math.min(...walls) <= mean / 10, walls.map(ms => Math.round(ms / 1000)).join(', '));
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
      '2026-12-20T03:00:00.5000000Z Host shard file: src/a.test.mjs',
      '2026-12-20T03:00:00.6000000Z Host shard file: src/b c.test.ts',
      '2026-12-20T03:00:01.0000000Z ok 1 - has \\\\# hash # SKIP',
      '2026-12-20T03:00:01.0000000Z   duration_ms: 1500.5',
      '2026-12-20T03:00:02.0000000Z     ok 1 - nested',
      '2026-12-20T03:00:02.0000000Z       duration_ms: 99',
      '2026-12-20T03:00:02.0000000Z not ok 2 - second',
      '2026-12-20T03:00:02.0000000Z   duration_ms: 250',
      '2026-12-20T03:00:03.0000000Z # duration_ms 1800',
    ].join('\\n'));
  `, { mode: 0o755 });
  const script = durationsScript;
  for (const modern of ['0', '1']) {
    const out = join(cwd, `ci-${modern}.json`);
    const run = spawnSync(process.execPath, ['--experimental-strip-types', script, 'ci', '7', out, 'owner/repo'], {
      cwd, encoding: 'utf8', env: { ...env, FAKE_GH_MODERN: modern, PATH: `${cwd}:${env.PATH}` },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), {
      run: '7', sha: 'abc123',
      jobs: [{ os: 'windows', shard: 1, count: 2, tests: [{ name: 'has # hash', ms: 1500.5 }, { name: 'second', ms: 250 }], batchMs: [1800],
        files: ['src/a.test.mjs', 'src/b c.test.ts'] }],
    });
  }
});
test('duration refresh writes each platform\'s per-file median over several runs and scales new files by that platform', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'host-durations-build-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const host = join(cwd, 'apps/host');
  mkdirSync(join(host, 'scripts'), { recursive: true });
  mkdirSync(join(host, 'src'));
  const script = join(host, 'scripts/regression-durations.ts');
  copyFileSync(durationsScript, script);
  copyFileSync(shardPlan, join(host, 'scripts/host-shard-plan.ts'));
  writeFileSync(join(host, 'scripts/host-regression-durations.tsv'), 'src/a.test.mjs\t5000\nsrc/b.test.mjs\t5000\n');
  for (const file of ['a', 'b', 'n']) writeFileSync(join(host, `src/${file}.test.mjs`), '');
  const gitEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('GIT_')));
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=Host Durations', '-c', 'user.email=host-durations@example.invalid', '-c', 'commit.gpgsign=false', ...args],
      { cwd, encoding: 'utf8', env: gitEnv });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q');
  git('add', '.');
  git('commit', '-q', '-m', 'fixture');
  const sha = git('rev-parse', 'HEAD');
  const local = join(cwd, 'local.json');
  writeFileSync(local, JSON.stringify({ node: 'v22.0.0', platform: 'darwin', concurrency: 1, files: [
    { file: 'src/a.test.mjs', wallMs: 1200, code: 0, tests: [{ name: 'a1', ms: 1000 }] },
    { file: 'src/b.test.mjs', wallMs: 600, code: 0, tests: [{ name: 'b1', ms: 500 }] },
    { file: 'src/n.test.mjs', wallMs: 300, code: 0, tests: [{ name: 'n1', ms: 200 }] },
  ] }));
  const job = (os, a1, b1) => ({ os, shard: 1, count: 1, batchMs: [a1 + b1], tests: [{ name: 'a1', ms: a1 }, { name: 'b1', ms: b1 }] });
  const loggedShards = [
    { os: 'ubuntu', shard: 1, count: 2, batchMs: [500], tests: [{ name: 'b1', ms: 500 }], files: ['src/b.test.mjs'] },
    { os: 'ubuntu', shard: 2, count: 2, batchMs: [1000], tests: [{ name: 'a1', ms: 1000 }], files: ['src/a.test.mjs', 'src/n.test.mjs'] },
  ];
  const runs = [
    [job('ubuntu', 800, 500), job('macos', 2000, 1000), job('windows', 3000, 1500)],
    [job('ubuntu', 1000, 500), job('macos', 9000, 1000), job('windows', 5000, 2500)],
    [...loggedShards, job('macos', 2200, 1100)],
  ].map((jobs, index) => {
    const path = join(cwd, `ci-${index + 1}.json`);
    writeFileSync(path, JSON.stringify({ run: String(index + 1), sha, jobs }));
    return path;
  });
  const out = join(cwd, 'out.tsv');
  const result = spawnSync(process.execPath, ['--experimental-strip-types', script, 'build', local, runs.join(','), out], { cwd, encoding: 'utf8', env: gitEnv });
  assert.equal(result.status, 0, result.stderr);
  const lines = readFileSync(out, 'utf8').trim().split('\n');
  assert.match(lines[0], /^# Columns: test file, then its wall time in ms on the ubuntu, macos, windows CI runners/);
  assert.match(lines[1], /median over client-ci runs 1 \(\w+\), 2 \(\w+\), 3 \(\w+\)/);
  assert.deepEqual(lines.filter(line => !line.startsWith('#')), [
    'src/a.test.mjs\t1200\t2627\t4800',
    'src/b.test.mjs\t600\t1213\t2400',
    'src/n.test.mjs\t300\t640\t1200',
  ]);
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

test('Host targeted mode runs only requested files, keeps Windows serial isolation and fails closed on invalid input', t => {
  const cwd = fixture(t);
  const entry = join(cwd, 'test-regressions.mts');
  copyFileSync(runner, entry);
  copyFileSync(shardPlan, join(cwd, 'host-shard-plan.ts'));
  writeFileSync(join(cwd, 'host-regression-durations.tsv'), 'src/a.test.mjs\t1000\t1000\t1000\n');
  writeFileSync(join(cwd, 'host-windows-startup-mutex-tests.txt'), 'src/mutex.test.ts\n');
  for (const name of ['a.test.mjs', 'b.test.ts', 'mutex.test.ts']) {
    writeFileSync(join(cwd, 'src', name), `console.log('RAN', '${name}');\n`);
  }
  const ok = spawnSync(process.execPath, ['--experimental-strip-types', entry, '--test-files-env', 'XDT_CI_HOST_FILES_JSON', '--test-reporter=tap'], {
    cwd,
    encoding: 'utf8',
    env: { ...env, XDT_CI_HOST_FILES_JSON: JSON.stringify(['apps/host/src/a.test.mjs', 'src/mutex.test.ts']) },
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Host shard file: src\/a\.test\.mjs/);
  assert.match(ok.stdout, /Host shard file: src\/mutex\.test\.ts/);
  assert.doesNotMatch(ok.stdout, /Host shard file: src\/b\.test\.ts/);
  assert.match(ok.stdout, /RAN a\.test\.mjs/);
  assert.match(ok.stdout, /RAN mutex\.test\.ts/);
  assert.doesNotMatch(ok.stdout, /RAN b\.test\.ts/);

  for (const bad of ['', '[]', JSON.stringify(['apps/host/src/missing.test.ts'])]) {
    const failed = spawnSync(process.execPath, ['--experimental-strip-types', entry, '--test-files-env', 'XDT_CI_HOST_FILES_JSON'], {
      cwd,
      encoding: 'utf8',
      env: { ...env, XDT_CI_HOST_FILES_JSON: bad },
    });
    assert.notEqual(failed.status, 0, bad);
  }
});

test('without the bundle variable the runner needs no temp folder, even on Windows without TEMP, TMP or TMPDIR', t => {
  const cwd = fixture(t);
  const windows = join(cwd, 'windows.mjs');
  writeFileSync(windows, "Object.defineProperty(process, 'platform', { value: 'win32' });");
  writeFileSync(join(cwd, 'src/a.test.mjs'), "import test from 'node:test';\ntest('a', () => {});\n");
  const bare = { ...env };
  for (const key of ['TEMP', 'TMP', 'TMPDIR', 'XDT_CI_HOST_TEST_BUNDLE']) delete bare[key];
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--import', pathToFileURL(windows).href,
    runner, '--test-shard', '1/1', '--test-reporter=tap'], { cwd, encoding: 'utf8', env: bare });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^ok 1 - a$/m);
  assert.doesNotMatch(result.stdout + result.stderr, /cindy-host-tests|Host file counts/);
});

test('bundled Host shards share one bundle in a private temp dir that is removed on every exit, keep listed and targeted files on source, fall back to source and print per-file counts', t => {
  const cwd = fixture(t);
  const entry = join(cwd, 'test-regressions.mts');
  copyFileSync(runner, entry);
  copyFileSync(shardPlan, join(cwd, 'host-shard-plan.ts'));
  for (const name of ['host-test-bundle.ts', 'host-test-counts-reporter.ts']) copyFileSync(hostScript(name), join(cwd, name));
  const esbuildPackage = dirname(createRequire(hostScript('host-test-bundle.ts')).resolve('esbuild/package.json'));
  symlinkSync(esbuildPackage, join(cwd, 'node_modules/esbuild'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const name of ['raw-hook.mjs', 'hook-mode.mjs', 'register-raw.mjs']) copyFileSync(fileURLToPath(new URL(`../../apps/host/src/loaders/${name}`, import.meta.url)), join(cwd, 'src/loaders', name));
  mkdirSync(join(cwd, 'apps/desktop'), { recursive: true });
  writeFileSync(join(cwd, 'apps/desktop/region.ts'), 'export const region: string | undefined = import.meta.env.VITE_CINDY_AUTH_REGION;\n');
  const temp = join(cwd, 'temp');
  mkdirSync(temp);
  writeFileSync(join(cwd, 'host-regression-durations.tsv'), '');
  writeFileSync(join(cwd, 'host-windows-startup-mutex-tests.txt'), '');
  writeFileSync(join(cwd, 'host-bundle-plain-tests.txt'), '# kept on source\nsrc/plain.test.mjs\n');
  writeFileSync(join(cwd, 'src/data.txt'), 'fixture data');
  writeFileSync(join(cwd, 'src/shared.ts'), 'export const label: string = "shared";\n');
  writeFileSync(join(cwd, 'src/script-entry.ts'), "console.log('MAIN script ' + import.meta.main);\nif (import.meta.main) { console.log('SCRIPT ENTRY RAN'); process.exitCode = 9; }\nexport const scriptEntry = true;\n");
  writeFileSync(join(cwd, 'src/cases.ts'), "import test from 'node:test';\nexport const registerCase = (name: string) => test(`case from ${name}`, () => {});\n");
  const report = name => `console.log('RAN ${name}', process.argv[1].endsWith('.bundle.mjs') ? 'bundled' : 'source', new URL('./data.txt', import.meta.url).pathname === new URL('./src/data.txt', 'file://' + process.cwd().replaceAll('\\\\', '/') + '/').pathname ? 'meta-ok' : 'meta-moved:' + import.meta.url);\nconsole.log('ENTRY ${name} ' + process.argv[1]);\nconsole.log('RESOLVE ${name} ' + import.meta.resolve('tsx'));\nconsole.log('LITERAL ${name} ' + 'import.meta.url' + ' ' + typeof require);\nimport { registerCase } from './cases.ts';\nregisterCase('${name}');`;
  writeFileSync(join(cwd, 'src/a.test.mjs'), `import test from 'node:test';\nimport { readFileSync } from 'node:fs';\nimport { label } from './shared.ts';\nimport { region } from '../apps/desktop/region.ts';\nimport { scriptEntry } from './script-entry.ts';\nconsole.log('REGION a ' + region + ' MAIN a ' + import.meta.main + ' ' + scriptEntry);\n${report('a')}\ntest('reads its fixture', () => { if (readFileSync(new URL('./data.txt', import.meta.url), 'utf8') !== 'fixture data' || label !== 'shared') throw new Error('moved'); });\ntest('skipped', { skip: true }, () => {});\n`);
  writeFileSync(join(cwd, 'src/b.test.ts'), `import test from 'node:test';\nimport { label } from './shared.ts';\n${report('b')}\ntest('typed', () => { const value: string = label; if (value !== 'shared') throw new Error(value); });\n`);
  writeFileSync(join(cwd, 'src/plain.test.mjs'), `import test from 'node:test';\n${report('plain')}\ntest('plain', () => {});\n`);
  const run = (mode, extra = {}, args = ['--test-shard', '1/1']) => spawnSync(process.execPath, ['--experimental-strip-types', entry, ...args], {
    cwd, encoding: 'utf8',
    env: { ...env, TMPDIR: temp, TEMP: temp, TMP: temp, CINDY_HOST_REGION: 'fixture-region', ...(mode === undefined ? {} : { XDT_CI_HOST_TEST_BUNDLE: mode }), ...extra },
  });
  const counts = output => [...output.matchAll(/^Host file counts: (.+)$/gm)].map(match => match[1].split('\t').join(' '));
  const bundleDir = (output, name) => {
    const path = new RegExp(`ENTRY ${name} (.+)$`, 'm').exec(output)?.[1] ?? '';
    return relative(realpathSync(temp), path).split(/[\\/]/);
  };
  const leftovers = () => readdirSync(temp);
  const line = (output, key) => new RegExp(`${key} (.+)$`, 'm').exec(output)?.[1];

  const bundled = run('1');
  assert.equal(bundled.status, 0, bundled.stdout + bundled.stderr);
  assert.match(bundled.stdout, /Bundled 2 Host test files in \d+ ms; 1 run from source\./);
  assert.match(bundled.stdout, /RAN a bundled meta-ok/);
  assert.match(bundled.stdout, /RAN b bundled meta-ok/);
  assert.match(bundled.stdout, /RAN plain source meta-ok/);
  assert.equal(line(bundled.stdout, 'REGION a'), 'fixture-region MAIN a true true');
  assert.equal(line(bundled.stdout, 'MAIN script'), 'false');
  assert.doesNotMatch(bundled.stdout, /SCRIPT ENTRY RAN/);
  assert.deepEqual(counts(bundled.stdout), [
    'src/a.test.mjs bundled 2 1 0 1 0',
    'src/b.test.ts bundled 1 1 0 0 0',
    'src/plain.test.mjs source 1 1 0 0 0',
    '(other) - 3 3 0 0 0',
  ]);
  for (const name of ['a', 'b', 'plain']) assert.equal(line(bundled.stdout, `LITERAL ${name}`), 'import.meta.url undefined');
  const [first, ...rest] = bundleDir(bundled.stdout, 'a');
  assert.match(first, /^cindy-host-tests-.+/);
  assert.deepEqual(rest, ['bundle', 'src', 'a.test.mjs.bundle.mjs']);
  assert.deepEqual(leftovers(), []);

  const again = run('1');
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.notEqual(bundleDir(again.stdout, 'a')[0], first);
  assert.deepEqual(leftovers(), []);

  const source = run('0');
  assert.equal(source.status, 0, source.stdout + source.stderr);
  assert.equal(line(source.stdout, 'REGION a'), 'fixture-region MAIN a true true');
  assert.equal(line(source.stdout, 'MAIN script'), 'false');
  assert.doesNotMatch(source.stdout, /SCRIPT ENTRY RAN/);
  assert.match(line(source.stdout, 'RESOLVE a'), /^file:.*\/node_modules\/tsx\/index\.mjs$/);
  assert.equal(line(bundled.stdout, 'RESOLVE a'), line(source.stdout, 'RESOLVE a'));
  assert.doesNotMatch(source.stdout, /Bundled/);
  assert.deepEqual(counts(source.stdout), [
    'src/a.test.mjs source 2 1 0 1 0',
    'src/b.test.ts source 1 1 0 0 0',
    'src/plain.test.mjs source 1 1 0 0 0',
    '(other) - 3 3 0 0 0',
  ]);
  assert.equal(line(source.stdout, 'LITERAL a'), 'import.meta.url undefined');

  const unset = run(undefined);
  assert.equal(unset.status, 0, unset.stdout + unset.stderr);
  assert.match(unset.stdout, /RAN a source meta-ok/);
  assert.deepEqual(counts(unset.stdout), []);

  const targeted = run('1', { XDT_CI_HOST_FILES_JSON: JSON.stringify(['src/a.test.mjs', 'src/b.test.ts']) }, ['--test-files-env', 'XDT_CI_HOST_FILES_JSON']);
  assert.equal(targeted.status, 0, targeted.stdout + targeted.stderr);
  assert.match(targeted.stdout, /Targeted Host runs skip bundling; 2 files run from source\./);
  assert.doesNotMatch(targeted.stdout, /Bundled/);
  assert.deepEqual(counts(targeted.stdout), ['src/a.test.mjs source 2 1 0 1 0', 'src/b.test.ts source 1 1 0 0 0', '(other) - 2 2 0 0 0']);
  assert.deepEqual(leftovers(), []);

  writeFileSync(join(cwd, 'src/b.test.ts'), `import test from 'node:test';\n${report('b')}\ntest('typed', () => { throw new Error('broken'); });\n`);
  const failing = run('1');
  assert.equal(failing.status, 1, failing.stdout + failing.stderr);
  assert.deepEqual(counts(failing.stdout).slice(1, 2), ['src/b.test.ts bundled 1 0 1 0 0']);
  assert.deepEqual(leftovers(), []);

  writeFileSync(join(cwd, 'host-test-bundle.ts'), "export async function bundleHostTests() { throw new Error('bundler unavailable'); }\n");
  const summary = join(cwd, 'summary.md');
  const fallback = run('1', { GITHUB_STEP_SUMMARY: summary });
  assert.equal(fallback.status, 1, fallback.stdout + fallback.stderr);
  assert.match(fallback.stderr, /::warning::Bundling Host tests failed, so all 3 files run from source/);
  assert.match(readFileSync(summary, 'utf8'), /Bundling Host tests failed/);
  assert.match(fallback.stdout, /RAN a source meta-ok/);
  assert.deepEqual(counts(fallback.stdout), [
    'src/a.test.mjs source 2 1 0 1 0',
    'src/b.test.ts source 1 0 1 0 0',
    'src/plain.test.mjs source 1 1 0 0 0',
    '(other) - 3 3 0 0 0',
  ]);
  assert.deepEqual(leftovers(), []);
});
