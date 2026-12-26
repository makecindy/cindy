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
const { planHostShards, readShardSteps } = await tsImport('../../apps/host/scripts/host-shard-plan.ts', import.meta.url);
const stepsFile = 'host-shard-step-durations.tsv';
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
  writeFileSync(join(cwd, stepsFile), 'acceptance\t3\t0\t0\t0\n');
  writeFileSync(join(cwd, 'host-windows-startup-mutex-tests.txt'), '# listed suites only change the Windows plan\nsrc/a.test.mjs\nsrc/c.test.ts\nsrc/g.test.ts\n');
  for (const file of ['a.test.mjs', 'b.test.mjs', 'c.test.ts', 'd.test.ts', 'e.test.ts', 'f.test.mjs', 'g.test.ts']) {
    writeFileSync(join(cwd, 'src', file), `console.log('FILE src/${file}')`);
  }
  mkdirSync(join(cwd, 'src/node_modules'));
  writeFileSync(join(cwd, 'src/node_modules/ignored.test.mjs'), "console.log('FILE src/node_modules/ignored.test.mjs')");
  const expected = {
    linux: [['src/c.test.ts'], ['src/b.test.mjs'], ['src/a.test.mjs', 'src/d.test.ts', 'src/e.test.ts', 'src/f.test.mjs', 'src/g.test.ts']],
    darwin: [['src/c.test.ts'], ['src/b.test.mjs', 'src/f.test.mjs', 'src/g.test.ts'], ['src/a.test.mjs', 'src/d.test.ts', 'src/e.test.ts']],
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
  writeFileSync(join(cwd, 'scripts', stepsFile), 'smoke\t1\t0\t60000\t0\nroute\t1\t0\t60000\t0\n');
  const minutes = [['src/a.test.mjs', 1, 1, 1], ['src/b.test.mjs', 8, 2, 8], ['src/c.test.ts', 9, 9, 3], ['src/d.test.ts', 2],
    ['src/e.test.ts', 3, 3, 3], ['src/f.test.mjs', 4, 4, 4], ['src/g.test.ts', 5, 5, 5]];
  for (const [file] of minutes) writeFileSync(join(cwd, file), '');
  const tsv = join(cwd, 'durations.tsv');
  writeFileSync(tsv, minutes.map(([file, ...values]) => [file, ...values.map(value => value * 60_000)].join('\t')).join('\n') + '\n');
  const result = spawnSync(process.execPath, ['--experimental-strip-types', script, 'plan', tsv, 'ubuntu=2,macos=2,windows=3'], { cwd, encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  const blocks = Object.fromEntries([...result.stdout.matchAll(/^(\w+), (\d+) shards, (\d+) test workers\n((?: {2}.+\n?)+)/gm)].map(match => [
    `${match[1]} ${match[2]}x${match[3]}`,
    [...match[4].matchAll(/^ {2}(\d+)\/\d+\tfiles (\d+)\tsum ([\d.]+)m\twall ([\d.]+)m\twith steps ([\d.]+)m$/gm)].map(row => row.slice(1).join(' ')),
  ]));
  assert.deepEqual(blocks, {
    'ubuntu 2x3': ['1 2 10.0 9.0 9.0', '2 5 22.0 8.0 8.0'],
    'macos 2x2': ['1 4 13.0 7.0 9.0', '2 3 13.0 9.0 9.0'],
    'windows 3x3': ['1 1 8.0 8.0 8.0', '2 3 8.0 8.0 8.0', '3 3 10.0 7.0 7.0'],
  });
});
test('Host shards that run extra CI steps get fewer tests, and the step table matches the workflow', () => {
  const text = readFileSync(join(dirname(runner), stepsFile), 'utf8');
  const rows = text.split(/\r?\n/).filter(line => line && !line.startsWith('#')).map(line => {
    const [name, shard, ...ms] = line.split('\t');
    return { name, shard: Number(shard), ms: ms.map(Number) };
  });
  const platforms = { '1,1,1': '', '1,0,0': "matrix.os == 'ubuntu-latest' && ", '1,1,0': "matrix.os != 'windows-latest' && " };
  const expected = rows.map(({ name, shard, ms }) => [name, `${platforms[ms.map(value => (value > 0 ? 1 : 0))]}matrix.shard == ${shard}`]);
  assert.ok(rows.every(({ ms }) => ms.length === 3 && ms.every(value => Number.isFinite(value) && value >= 0)), text);
  const { steps } = load(readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')).jobs['host-regressions'];
  const afterTests = steps.slice(steps.findIndex(step => step.name === 'Run Host regressions') + 1);
  const quick = ['Prepare channel comparison and report directory', 'Upload current Host channel inventory', 'Link current Host channel inventory'];
  assert.deepEqual(afterTests.map(step => [step.name, step.if]).sort(),
    [...expected, ...quick.map(name => [name, "matrix.os == 'ubuntu-latest' && matrix.shard == 2"])].sort());
  assert.ok(afterTests.every(step => step['continue-on-error'] === undefined));

  const files = Array.from({ length: 40 }, (_, index) => `src/${index}.test.ts`);
  const steps3 = shard => (shard === 2 ? 60_000 : 0);
  const shards = planHostShards(files, () => 15_000, 3, 'ubuntu', new Set(), steps3);
  assert.equal(new Set(shards.flatMap(shard => shard.files)).size, files.length);
  const loads = shards.map((shard, index) => shard.ms / 3 + steps3(index + 1));
  assert.ok(Math.max(...loads) - Math.min(...loads) <= 15_000, loads.join(', '));
});
test('Host shards account for node --test running files by name, so a long file that starts last gets less work ahead of it', t => {
  const cwd = fixture(t);
  const names = ['src/z-long.test.mjs', 'src/B.test.mjs', 'src/a_b.test.mjs', 'src/a-b.test.mjs', 'src/a1.test.mjs'];
  for (const name of names) writeFileSync(join(cwd, name), `console.log('FILE ${name}')`);
  assert.deepEqual(selected(cwd, env, '--test', '--test-concurrency=1', '--test-reporter=tap', ...names), [...names].sort());

  const minutes = new Map([['src/z-long.test.ts', 6], ...Array.from({ length: 48 }, (_, index) => [`src/${String(index).padStart(2, '0')}.test.ts`, 1])]);
  const walls = planHostShards([...minutes.keys()], file => minutes.get(file), 3, 'ubuntu', new Set(), () => 0).map(({ files }) => {
    const lanes = [0, 0, 0];
    for (const file of [...files].sort()) lanes[lanes.indexOf(Math.min(...lanes))] += minutes.get(file);
    return Math.max(...lanes);
  });
  assert.ok(Math.max(...walls) <= 8, walls.join(', '));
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
    for (const file of files.filter(entry => !serial(entry)).map(entry => entry.file).sort()) {
      lanes[lanes.indexOf(Math.min(...lanes))] += weight(file);
    }
    walls.push(Math.max(...lanes) + files.filter(serial).reduce((sum, { file }) => sum + weight(file), 0));
  }
  assert.equal(new Set(ran).size, ran.length);
  assert.deepEqual(ran.filter(file => listed.includes(file)).sort(), [...listed].sort());
  const stepMs = readShardSteps(readFileSync(join(dirname(runner), stepsFile), 'utf8'), 'windows');
  walls.forEach((wall, index) => { walls[index] = wall + stepMs(index + 1); });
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
    else if (endpoint.includes('/runs/7/jobs')) process.stdout.write('11\\tHost regressions (windows-latest, 1/2)\\tsuccess\\n12\\tlint\\tmissing\\n13\\tHost regressions (windows-latest, ' + (process.env.FAKE_SECOND ?? '2/2') + ')\\t' + (process.env.FAKE_STEP ?? 'success') + '\\n');
    else if (modern && !allow) { process.stderr.write('the response contains terminal escape sequences\\n'); process.exit(1); }
    else process.stdout.write([
      '2026-12-20T03:00:00.0000000Z ##[group]Run pnpm --filter @cindy/host test:shard ' + (endpoint.includes('/jobs/11/') ? '1/2' : process.env.FAKE_SECOND ?? '2/2'),
      '2026-12-20T03:00:00.0000000Z \\x1b[36;1mpnpm test\\x1b[0m',
      '2026-12-20T03:00:00.5000000Z Host shard file: src/a.test.mjs',
      '2026-12-20T03:00:00.6000000Z Host shard file: src/b c.test.ts',
      '2026-12-20T03:00:01.0000000Z ok 1 - has \\\\# hash # SKIP',
      '2026-12-20T03:00:01.0000000Z   duration_ms: 1500.5',
      '2026-12-20T03:00:02.0000000Z     ok 1 - nested',
      '2026-12-20T03:00:02.0000000Z       duration_ms: 99',
      '2026-12-20T03:00:02.0000000Z not ok 2 - second',
      '2026-12-20T03:00:02.0000000Z   duration_ms: 250',
      ...(process.env.FAKE_CUT === 'total' ? [] : ['2026-12-20T03:00:03.0000000Z # duration_ms 1800']),
      ...(process.env.FAKE_CUT === 'end' ? [] : ['2026-12-20T03:00:04.0000000Z ##[group]Run pnpm --filter @cindy/host test:companion-integration']),
      '2026-12-20T03:00:05.0000000Z ok 1 - companion',
      '2026-12-20T03:00:05.0000000Z   duration_ms: 49000',
      '2026-12-20T03:00:05.0000000Z # duration_ms 49000',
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
      jobs: [1, 2].map(shard => ({ os: 'windows', shard, count: 2, tests: [{ name: 'has # hash', ms: 1500.5 }, { name: 'second', ms: 250 }], batchMs: [1800],
        files: ['src/a.test.mjs', 'src/b c.test.ts'] })),
    });
  }
  for (const [broken, message] of [[{ FAKE_STEP: 'cancelled' }, /did not finish its tests \(cancelled\)/], [{ FAKE_CUT: 'total' }, /incomplete test log/],
    [{ FAKE_CUT: 'end' }, /incomplete test log/], [{ FAKE_SECOND: '1/2' }, /missing windows Host shards/]]) {
    const run = spawnSync(process.execPath, ['--experimental-strip-types', script, 'ci', '7', join(cwd, 'broken.json'), 'owner/repo'], {
      cwd, encoding: 'utf8', env: { ...env, ...broken, FAKE_GH_MODERN: '1', PATH: `${cwd}:${env.PATH}` },
    });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, message);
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
  const failedLocal = join(cwd, 'failed.json');
  writeFileSync(failedLocal, readFileSync(local, 'utf8').replace('"code":0', '"code":1'));
  const refused = spawnSync(process.execPath, ['--experimental-strip-types', script, 'build', failedLocal, runs.join(','), out], { cwd, encoding: 'utf8', env: gitEnv });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /failed locally.*src\/a\.test\.mjs/);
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
