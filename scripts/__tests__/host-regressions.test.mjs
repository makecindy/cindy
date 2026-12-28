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
const { hostShardSteps } = await tsImport('../../apps/host/scripts/host-shard-steps.ts', import.meta.url);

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
const durationsScript = fileURLToPath(new URL('../../apps/host/scripts/regression-durations.ts', import.meta.url));
function copyShardPlan(directory, steps = []) {
  copyFileSync(shardPlan, join(directory, 'host-shard-plan.ts'));
  writeFileSync(join(directory, 'host-shard-steps.ts'), `export const hostShardSteps = ${JSON.stringify(steps)};`);
}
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
  copyShardPlan(cwd);
  writeFileSync(join(cwd, 'host-regression-durations.tsv'), 'src/b.test.mjs\t8000\t2000\t8000\nsrc/c.test.ts\t9000\t9000\t3000\nsrc/d.test.ts\t500\n');
  writeFileSync(join(cwd, 'host-windows-startup-mutex-tests.txt'), '# listed suites only change the Windows plan\nsrc/a.test.mjs\nsrc/c.test.ts\nsrc/g.test.ts\n');
  for (const file of ['a.test.mjs', 'b.test.mjs', 'c.test.ts', 'd.test.ts', 'e.test.ts', 'f.test.mjs', 'g.test.ts']) {
    writeFileSync(join(cwd, 'src', file), `console.log('FILE src/${file}')`);
  }
  mkdirSync(join(cwd, 'src/node_modules'));
  writeFileSync(join(cwd, 'src/node_modules/ignored.test.mjs'), "console.log('FILE src/node_modules/ignored.test.mjs')");
  const expected = {
    linux: [['src/c.test.ts'], ['src/a.test.mjs', 'src/e.test.ts', 'src/g.test.ts'], ['src/b.test.mjs', 'src/d.test.ts', 'src/f.test.mjs']],
    darwin: [['src/c.test.ts'], ['src/a.test.mjs', 'src/e.test.ts', 'src/g.test.ts'], ['src/b.test.mjs', 'src/d.test.ts', 'src/f.test.mjs']],
    win32: [['src/b.test.mjs'], ['src/a.test.mjs', 'src/e.test.ts', 'src/g.test.ts'], ['src/c.test.ts', 'src/d.test.ts', 'src/f.test.mjs']],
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

test('a Host shard that runs CI steps after its tests gets fewer tests on the platforms that run them', t => {
  const cwd = fixture(t);
  const entry = join(cwd, 'test-regressions.mts');
  copyFileSync(runner, entry);
  copyShardPlan(cwd, [
    { step: 'first', shard: 2, ms: { ubuntu: 4000, windows: 2000 } },
    { step: 'second', shard: 2, ms: { ubuntu: 2000 } },
  ]);
  writeFileSync(join(cwd, 'host-windows-startup-mutex-tests.txt'), '');
  const files = Array.from({ length: 24 }, (_, index) => `src/${String(index).padStart(2, '0')}.test.mjs`);
  for (const file of files) writeFileSync(join(cwd, file), '');
  writeFileSync(join(cwd, 'host-regression-durations.tsv'), files.map(file => `${file}\t1000\n`).join(''));
  for (const [platform, sizes] of Object.entries({ darwin: [12, 12], linux: [21, 3], win32: [15, 9] })) {
    const preload = join(cwd, `${platform}.mjs`);
    writeFileSync(preload, `Object.defineProperty(process, 'platform', { value: '${platform}' });`);
    const shards = shardArgs(2).map(shard => {
      const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, entry, '--test-shard', shard],
        { cwd, encoding: 'utf8', env: { ...env, NODE_OPTIONS: '--experimental-strip-types' } });
      assert.equal(result.status, 0, result.stderr);
      return [...result.stdout.matchAll(/^Host shard file: (\S+)$/gm)].map(match => match[1]);
    });
    assert.deepEqual(shards.map(shard => shard.length), sizes, platform);
    assert.deepEqual(shards.flat().sort(), files, platform);
  }
});

test('Host shards keep the heaviest files apart and off the shards whose CI steps are already heavy', t => {
  const cwd = fixture(t);
  const entry = join(cwd, 'test-regressions.mts');
  copyFileSync(runner, entry);
  copyShardPlan(cwd, [
    { step: 'heavy', shard: 1, ms: { ubuntu: 3000 } },
    { step: 'light', shard: 2, ms: { ubuntu: 20 } },
  ]);
  writeFileSync(join(cwd, 'host-windows-startup-mutex-tests.txt'), '');
  const heavy = { 'src/x.test.mjs': 5000, 'src/y.test.mjs': 4990, 'src/z.test.mjs': 2500 };
  const light = Array.from({ length: 200 }, (_, index) => `src/${String(index).padStart(3, '0')}.test.mjs`);
  const files = [...light, ...Object.keys(heavy)];
  for (const file of files) writeFileSync(join(cwd, file), '');
  writeFileSync(join(cwd, 'host-regression-durations.tsv'), files.map(file => `${file}\t${heavy[file] ?? 100}\n`).join(''));
  const probe = join(cwd, 'skip.cjs');
  writeFileSync(probe, "if (process.env.NODE_TEST_CONTEXT === 'child-v8') process.exit(0);");
  const plan = platform => {
    const preload = join(cwd, `${platform}.mjs`);
    writeFileSync(preload, `Object.defineProperty(process, 'platform', { value: '${platform}' });`);
    return shardArgs(3).map(shard => {
      const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, entry, '--test-shard', shard],
        { cwd, encoding: 'utf8', env: { ...env, NODE_OPTIONS: `--experimental-strip-types --import=${pathToFileURL(probe).href}` } });
      assert.equal(result.status, 0, result.stderr);
      return [...result.stdout.matchAll(/^Host shard file: (\S+)$/gm)].map(match => match[1]);
    });
  };
  const linux = plan('linux');
  assert.deepEqual(plan('linux'), linux);
  const mac = plan('darwin');
  for (const shards of [linux, mac]) assert.deepEqual(shards.flat().sort(), files);
  const shardOf = (shards, file) => shards.findIndex(shard => shard.includes(file)) + 1;
  assert.deepEqual(['src/x.test.mjs', 'src/y.test.mjs'].map(file => shardOf(linux, file)).sort(), [2, 3]);
  assert.notEqual(shardOf(linux, 'src/z.test.mjs'), 1);
  assert.deepEqual(Object.keys(heavy).map(file => shardOf(mac, file)).sort(), [1, 2, 3]);
});

test('every CI step after the Host tests is listed with its shard and a time on exactly the platforms that run it', () => {
  const { jobs } = load(readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  const { steps } = jobs['host-regressions'];
  const tests = steps.findIndex(step => step.name === 'Run Host regressions');
  assert.ok(tests >= 0);
  const runs = (condition, os, shard) => condition.split('&&').every(term => {
    const match = /^matrix\.(?:shard == (\d+)|os (==|!=) '([a-z]+-latest)')$/.exec(term.trim());
    assert.ok(match, `cannot tell which Host shard runs: ${condition}`);
    return match[1] ? shard === Number(match[1]) : (os === match[3]) === (match[2] === '==');
  });
  const inCi = steps.slice(tests + 1).map(step => {
    assert.ok(step.name && step.if, `a step after the Host tests needs a name and a shard: ${JSON.stringify(step)}`);
    const where = Object.entries(HOST_SHARD_COUNTS).flatMap(([os, count]) => Array.from({ length: count }, (_, index) => index + 1)
      .filter(shard => runs(step.if, os, shard)).map(shard => `${os.replace('-latest', '')} ${shard}`));
    return [step.name, where.sort()];
  });
  const listed = hostShardSteps.map(({ step, shard, ms }) => {
    for (const time of Object.values(ms)) assert.ok(Number.isFinite(time) && time > 0, `${step} needs a time`);
    return [step, Object.keys(ms).map(platform => `${platform} ${shard}`).sort()];
  });
  const byName = ([a], [b]) => a < b ? -1 : a > b ? 1 : 0;
  assert.ok(inCi.every(([name, where]) => where.length > 0), 'a step after the Host tests never runs');
  assert.deepEqual(listed.sort(byName), inCi.sort(byName));
});

test('a Host shard starts its files alphabetically, the order its plan is timed in, however long they are', t => {
  const cwd = fixture(t);
  const entry = join(cwd, 'test-regressions.mts');
  copyFileSync(runner, entry);
  copyShardPlan(cwd);
  writeFileSync(join(cwd, 'host-windows-startup-mutex-tests.txt'), '');
  writeFileSync(join(cwd, 'host-regression-durations.tsv'), 'src/a.test.mjs\t1000\nsrc/b.test.ts\t5000\nsrc/c.test.mjs\t9000\n');
  const journal = join(cwd, 'started.txt');
  for (const file of ['a.test.mjs', 'b.test.ts', 'c.test.mjs']) {
    writeFileSync(join(cwd, 'src', file), `(await import('node:fs')).appendFileSync(${JSON.stringify(journal)}, '${file} ');`);
  }
  const result = spawnSync(process.execPath, ['--experimental-strip-types', entry, '--test-shard', '1/1', '--test-concurrency=1'], { cwd, encoding: 'utf8', env: { ...env, NODE_OPTIONS: '--experimental-strip-types' } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual([...result.stdout.matchAll(/^Host shard file: src\/(\S+)$/gm)].map(match => match[1]), ['c.test.mjs', 'b.test.ts', 'a.test.mjs']);
  assert.equal(readFileSync(journal, 'utf8'), 'a.test.mjs b.test.ts c.test.mjs ');
});

test('the duration plan simulates each platform with its own weights, test workers and Windows serial batch', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'host-durations-plan-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'scripts'));
  mkdirSync(join(cwd, 'src'));
  const script = join(cwd, 'scripts/regression-durations.ts');
  copyFileSync(durationsScript, script);
  copyShardPlan(join(cwd, 'scripts'));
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
    'ubuntu 2x3': ['1 2 10.0 9.0', '2 5 22.0 8.0'],
    'macos 2x2': ['1 3 12.0 9.0', '2 4 14.0 8.0'],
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
  const typical = [...weights.values()].sort((a, b) => a - b)[weights.size >> 1];
  const weight = file => weights.get(file) ?? typical;
  assert.equal(new Set(listed).size, listed.length);
  for (const file of listed) assert.ok(existsSync(join(cwd, file)), `listed suite is missing: ${file}`);
  const isolated = new Set(['src/assembly/agent-termination-executor.test.ts', 'src/assembly/wave4-worker-lifecycle.test.ts']);
  const ran = [];
  const walls = [];
  const splittable = [];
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
    for (const { file } of files.filter(entry => !serial(entry)).sort((a, b) => a.file < b.file ? -1 : 1)) {
      lanes[lanes.indexOf(Math.min(...lanes))] += weight(file);
    }
    const steps = hostShardSteps.filter(step => `${step.shard}/${ciHostShards.windows}` === shard);
    walls.push(Math.max(...lanes) + files.filter(serial).reduce((sum, { file }) => sum + weight(file), 0)
      + steps.reduce((sum, { ms }) => sum + (ms.windows ?? 0), 0));
    if (files.length > 1) splittable.push(walls.at(-1));
  }
  assert.equal(new Set(ran).size, ran.length);
  assert.deepEqual(ran.filter(file => listed.includes(file)).sort(), [...listed].sort());
  const mean = walls.reduce((sum, ms) => sum + ms, 0) / walls.length;
  const seconds = walls.map(ms => Math.round(ms / 1000)).join(', ');
  assert.ok(Math.max(...splittable) - Math.min(...splittable) <= mean / 10, seconds);
  assert.equal(Math.min(...walls), Math.min(...splittable), seconds);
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
  writeFileSync(gh, `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$0.cjs" "$@"\n`, { mode: 0o755 });
  writeFileSync(`${gh}.cjs`, `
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
      '2026-12-20T03:00:00.7000000Z Host shard file: src/untimed.test.ts',
      '2026-12-20T03:00:02.0000000Z   duration_ms: 250',
      '2026-12-20T03:00:03.0000000Z # duration_ms 1800',
      '2026-12-20T03:00:04.0000000Z Host shard file ms: src/a.test.mjs\\t1500',
      '2026-12-20T03:00:04.0000000Z Host shard file ms: src/b c.test.ts\\t700',
      '2026-12-20T03:00:04.0000000Z Host shard file ms: src/b c.test.ts\\t250',
      '2026-12-20T03:00:04.0000000Z Host shard file ms: src/untimed.test.ts',
      '2026-12-20T03:00:04.0000000Z Host shard file ms: src/untimed.test.ts\\tsoon',
    ].join('\\n'));
  `);
  const script = durationsScript;
  for (const modern of ['0', '1']) {
    const out = join(cwd, `ci-${modern}.json`);
    const run = spawnSync(process.execPath, ['--experimental-strip-types', script, 'ci', '7', out, 'owner/repo'], {
      cwd, encoding: 'utf8', env: { ...env, FAKE_GH_MODERN: modern, PATH: cwd },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), {
      run: '7', sha: 'abc123',
      jobs: [{ os: 'windows', shard: 1, count: 2, batchMs: [1800], files: ['src/a.test.mjs', 'src/b c.test.ts', 'src/untimed.test.ts'],
        fileMs: { 'src/a.test.mjs': 1500, 'src/b c.test.ts': 700 } }],
    });
  }
});
test('duration refresh writes the per-file median of the times CI logged and names the files that have none', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'host-durations-build-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'scripts'));
  mkdirSync(join(cwd, 'src'));
  const script = join(cwd, 'scripts/regression-durations.ts');
  copyFileSync(durationsScript, script);
  copyShardPlan(join(cwd, 'scripts'));
  for (const file of ['a', 'b', 'c', 'n']) writeFileSync(join(cwd, `src/${file}.test.mjs`), '');
  const job = (os, a, b, c) => ({ os, shard: 1, count: 1, batchMs: [1],
    fileMs: { 'src/a.test.mjs': a, 'src/b.test.mjs': b, ...(c ? { 'src/c.test.mjs': c } : {}), 'src/gone.test.mjs': 9 } });
  const record = (name, jobs) => {
    const path = join(cwd, `${name}.json`);
    writeFileSync(path, JSON.stringify({ run: name, sha: 'abc123', jobs }));
    return path;
  };
  const runs = [
    record('1', [job('ubuntu', 1000, 500, 100), job('macos', 2000, 1000), job('windows', 3000, 1500, 700)]),
    record('2', [job('ubuntu', 1200, 500, 300), job('macos', 9000, 1000), job('windows', 5000, 2500, 700)]),
    record('3', [job('ubuntu', 1100, 800, 200), job('macos', 2200, 1200), job('windows', 4000, 2000, 700)]),
  ];
  const out = join(cwd, 'out.tsv');
  const build = paths => spawnSync(process.execPath, ['--experimental-strip-types', script, 'build', paths.join(','), out], { cwd, encoding: 'utf8', env });
  const result = build(runs);
  assert.equal(result.status, 0, result.stderr);
  const lines = readFileSync(out, 'utf8').trim().split('\n');
  assert.match(lines[1], /in client-ci runs 1 \(abc123\), 2 \(abc123\), 3 \(abc123\)/);
  assert.deepEqual(lines.filter(line => !line.startsWith('#')), [
    'src/a.test.mjs\t1100\t2200\t4000',
    'src/b.test.mjs\t500\t1000\t2000',
    'src/c.test.mjs\t200\t1000\t700',
  ]);
  assert.match(result.stdout, /^ubuntu: 3\/4 files timed; without a time: src\/n\.test\.mjs$/m);
  assert.match(result.stdout, /^macos: 2\/4 files timed; without a time: src\/c\.test\.mjs, src\/n\.test\.mjs$/m);
  const untimed = build([record('4', [job('ubuntu', 1, 1), job('macos', 1, 1), { os: 'windows', shard: 1, count: 1, batchMs: [1] }])]);
  assert.notEqual(untimed.status, 0);
  assert.match(untimed.stderr, /no "Host shard file ms:" lines for windows/);
});

test('CI logs each Host test file\'s time once, startup included, and never changes the result', t => {
  const cwd = fixture(t);
  copyFileSync(new URL('../../apps/host/src/loaders/test-file-timing.mjs', import.meta.url), join(cwd, 'src/loaders/test-file-timing.mjs'));
  writeFileSync(join(cwd, 'src/loaders/test-region.mjs'), "await new Promise(done => setTimeout(done, 300));\nawait import('./test-file-timing.mjs');");
  writeFileSync(join(cwd, 'src/again.test.mjs'), `
    import { spawnSync } from 'node:child_process';
    if (!process.env.AGAIN) spawnSync(process.execPath, [...process.execArgv, process.argv[1]], { env: { ...process.env, AGAIN: '1' } });
  `);
  writeFileSync(join(cwd, 'src/ok.test.mjs'), '');
  writeFileSync(join(cwd, 'src/killed.test.mjs'), "process.kill(process.pid, 'SIGKILL');");
  const temp = join(cwd, 'runner-temp');
  mkdirSync(temp);
  const { RUNNER_TEMP: _, ...local } = env;
  const run = (files, extra) => {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', runner, '--test-files-env', 'FILES'],
      { cwd, encoding: 'utf8', env: { ...local, ...extra, FILES: JSON.stringify(files) } });
    const times = [...result.stdout.matchAll(/^Host shard file ms: (.*)$/gm)].map(match => match[1].split('\t'));
    return { status: result.status, names: times.map(([file]) => file), ms: times.map(([, ms]) => Number(ms)), stdout: result.stdout };
  };
  const passing = ['src/again.test.mjs', 'src/ok.test.mjs'];
  const quiet = run(passing, {});
  assert.equal(quiet.status, 0, quiet.stdout);
  assert.doesNotMatch(quiet.stdout, /file ms|file times/);
  const timed = run(passing, { RUNNER_TEMP: temp });
  assert.equal(timed.status, 0, timed.stdout);
  assert.deepEqual(timed.names, passing);
  assert.ok(timed.ms.every(ms => ms >= 300 && ms < 60_000), timed.ms.join(', '));
  assert.ok(timed.ms[0] >= 600, timed.ms.join(', '));
  const failing = run([...passing, 'src/killed.test.mjs'], { RUNNER_TEMP: temp });
  assert.equal(failing.status, 1, failing.stdout);
  assert.deepEqual(failing.names, passing);
  const unwritable = run(passing, { RUNNER_TEMP: join(cwd, 'missing') });
  assert.equal(unwritable.status, 0, unwritable.stdout);
  assert.deepEqual(unwritable.names, []);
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
  copyShardPlan(cwd);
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
