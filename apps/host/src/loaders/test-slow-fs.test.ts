import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SLOW_FS_EXCLUDED_FILES, SLOW_FS_OPS, slowFsDelays } from './test-slow-fs.ts';

const hostRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DELAY_MS = 30;

const PROBE = `
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as named from 'node:fs/promises';
const MARK = Symbol.for('cindy.testSlowFs');
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-slow-fs-')));
const p = name => path.join(dir, name);
const report = { marked: {}, ms: {}, results: {}, errors: {}, same: named.rm === fs.promises.rm };
const record = () => globalThis[MARK] ?? null;
const forms = {
  named: (op, ...args) => named[op](...args),
  promises: (op, ...args) => fs.promises[op](...args),
  callback: (op, ...args) => new Promise((resolve, reject) =>
    fs[op](...args, (error, value) => (error ? reject(error) : resolve(value)))),
  sync: async (op, ...args) => fs[op + 'Sync'](...args),
};
for (const [form, call] of Object.entries(forms)) {
  const steps = [
    ['mkdir', p(form + '-dir/nested'), { recursive: true }],
    ['writeFile', p(form + '-a'), form],
    ['copyFile', p(form + '-a'), p(form + '-b')],
    ['rename', p(form + '-b'), p(form + '-c')],
    ['unlink', p(form + '-c')],
    ['rm', p(form + '-dir'), { recursive: true }],
    ['rm', p(form + '-missing')],
  ];
  for (const [op, ...args] of steps) {
    const key = form + ':' + op + ':' + path.basename(args[0]);
    report.marked[form + ':' + op] = MARK in (form === 'named' ? named[op] : form === 'promises'
      ? fs.promises[op] : form === 'callback' ? fs[op] : fs[op + 'Sync']);
    const start = performance.now();
    try { report.results[key] = await call(op, ...args) ?? null; } catch (error) { report.errors[key] = error.code; }
    report.ms[key] = performance.now() - start;
  }
  report.results[form + ':content'] = fs.readFileSync(p(form + '-a'), 'utf8');
}
// A synchronous argument error still throws from the call itself, before any callback.
try { fs.rename(42, p('x'), () => {}); } catch (error) { report.errors.syncThrow = error.code; }
fs.rmSync(dir, { recursive: true });
process.stdout.write(JSON.stringify({ ...report, record: record() }));
`;

function probe(env: Record<string, string | undefined>, entry?: string) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete childEnv[key];
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--import', './src/loaders/test-slow-fs.ts',
    '--input-type=module', '--eval', PROBE, ...(entry ? [entry] : [])], {
    cwd: hostRoot, env: childEnv, encoding: 'utf8', timeout: 45_000, killSignal: 'SIGKILL',
  });
  assert.equal(child.status, 0, child.stderr);
  return { ...JSON.parse(child.stdout), stderr: child.stderr } as {
    stderr: string;
    marked: Record<string, boolean>; ms: Record<string, number>; same: boolean;
    results: Record<string, unknown>; errors: Record<string, string>;
    record: { seed: number; min: number; max: number; first: number[] } | { excluded: string } | null;
  };
}

test('the delay stream is reproducible for a seed and stays within its bounds', () => {
  const take = (seed: number, min: number, max: number) => {
    const next = slowFsDelays(seed, min, max);
    return Array.from({ length: 2000 }, () => next());
  };
  const first = take(7, 0, 50);
  assert.deepEqual(take(7, 0, 50), first);
  assert.notDeepEqual(take(8, 0, 50), first);
  assert.equal(Math.min(...first), 0);
  assert.equal(Math.max(...first), 50);
  assert.ok(first.every(Number.isInteger));
  assert.deepEqual(new Set(take(3, DELAY_MS, DELAY_MS)), new Set([DELAY_MS]));
});

test('with the switch on, every form completes no earlier than the delay and keeps its result', { timeout: 60_000 }, () => {
  const report = probe({
    CINDY_TEST_SLOW_FS: '1', CINDY_TEST_SLOW_FS_MIN_MS: String(DELAY_MS), CINDY_TEST_SLOW_FS_MAX_MS: String(DELAY_MS),
  });
  assert.equal(report.same, true);
  for (const form of ['named', 'promises', 'callback', 'sync']) {
    for (const op of SLOW_FS_OPS) assert.equal(report.marked[`${form}:${op}`], true, `${form}:${op}`);
    assert.equal(report.results[`${form}:mkdir:nested`], path.join(path.dirname(String(report.results[`${form}:mkdir:nested`])), `${form}-dir`));
    assert.equal(report.results[`${form}:content`], form);
    assert.equal(report.errors[`${form}:rm:${form}-missing`], 'ENOENT');
    assert.deepEqual(Object.keys(report.errors).filter(key => key.startsWith(`${form}:`)), [`${form}:rm:${form}-missing`]);
  }
  for (const [key, ms] of Object.entries(report.ms)) assert.ok(ms >= DELAY_MS - 1, `${key} took ${ms}ms`);
  assert.equal(report.errors.syncThrow, 'ERR_INVALID_ARG_TYPE');
});

test('the wrapped calls draw their delays from the seed in call order, 0 to 50ms by default', { timeout: 60_000 }, () => {
  const report = probe({ CINDY_TEST_SLOW_FS: '1', CINDY_TEST_SLOW_FS_SEED: '11',
    CINDY_TEST_SLOW_FS_MIN_MS: undefined, CINDY_TEST_SLOW_FS_MAX_MS: undefined });
  const record = report.record as { seed: number; min: number; max: number; first: number[] };
  assert.deepEqual({ ...record, first: [] }, { seed: 11, min: 0, max: 50, first: [] });
  assert.ok(record.first.length >= 30, String(record.first.length));
  const next = slowFsDelays(11, 0, 50);
  assert.deepEqual(record.first, record.first.map(() => next()));
});

test('without the switch nothing is wrapped', { timeout: 60_000 }, () => {
  const report = probe({ CINDY_TEST_SLOW_FS: undefined });
  assert.equal(report.record, null);
  assert.equal(Object.values(report.marked).length, 4 * SLOW_FS_OPS.length);
  assert.ok(Object.values(report.marked).every(marked => marked === false));
  assert.equal(report.errors.syncThrow, 'ERR_INVALID_ARG_TYPE');
  assert.equal(report.results['named:content'], 'named');
});

test('a listed file keeps the real file system with the switch on; a file off the list does not', { timeout: 60_000 }, () => {
  const on = { CINDY_TEST_SLOW_FS: '1', CINDY_TEST_SLOW_FS_MIN_MS: String(DELAY_MS), CINDY_TEST_SLOW_FS_MAX_MS: String(DELAY_MS) };
  const listed = Object.keys(SLOW_FS_EXCLUDED_FILES);
  assert.deepEqual(listed.sort(), ['src/ipc-bindings/batch4d3-install.test.mjs',
    'src/ipc-bindings/batch4d3-uninstall.test.mjs', 'src/telegram.test.mjs']);
  for (const file of listed) {
    const report = probe(on, path.join(hostRoot, file));
    assert.deepEqual(report.record, { excluded: SLOW_FS_EXCLUDED_FILES[file] }, file);
    assert.ok(Object.values(report.marked).every(marked => marked === false), file);
    assert.match(report.stderr, new RegExp(`^\\[test-slow-fs\\] .*${path.basename(file).replaceAll('.', '\\.')} keeps the real file system: `));
  }
  for (const entry of [path.join(hostRoot, 'src/ipc-bindings/batch4d3-install-extra.test.mjs'),
    path.join(path.dirname(hostRoot), listed[0]), listed[0]]) {
    const report = probe(on, entry);
    assert.ok(report.record && 'seed' in report.record, entry);
    assert.ok(Object.values(report.marked).every(marked => marked === true), entry);
    assert.equal(report.stderr, '', entry);
  }
});

test('under node --test with several files, each child decides on its own file', { timeout: 120_000 }, t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-slow-fs-runner-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const probeFile = path.join(dir, 'probe.test.mjs');
  fs.writeFileSync(probeFile, `import fs from 'node:fs';\nimport test from 'node:test';\n`
    + `test('slow-fs probe', () => { if (!(Symbol.for('cindy.testSlowFs') in fs.rm)) throw new Error('not slowed'); });\n`);
  const listed = path.join(hostRoot, 'src/ipc-bindings/batch4d3-install.test.mjs');
  const env: NodeJS.ProcessEnv = { ...process.env, CINDY_TEST_SLOW_FS: '1', CINDY_TEST_SLOW_FS_MIN_MS: '0', CINDY_TEST_SLOW_FS_MAX_MS: '0' };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--import', './src/loaders/test-slow-fs.ts',
    '--test', '--test-reporter=tap', '--test-name-pattern=^slow-fs probe$', listed, probeFile], {
    cwd: hostRoot, env,
    encoding: 'utf8', timeout: 110_000, killSignal: 'SIGKILL',
  });
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 0, output);
  assert.match(output, /^ok \d+ - slow-fs probe$/m);
  assert.match(output, /^# fail 0$/m);
  const notices = output.split('\n').filter(line => line.includes('[test-slow-fs]'));
  assert.equal(notices.length, 1, output);
  assert.ok(notices[0].includes(`${listed} keeps the real file system`), notices[0]);
  assert.ok(!output.includes(`${probeFile} keeps the real file system`));
});
