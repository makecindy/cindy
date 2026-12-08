import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SLOW_FS_TIMEOUT_FACTOR } from '../test-support/slow-fs-timeout.ts';
import { SLOW_FS_FD_OPS, SLOW_FS_HANDLE_OPS, SLOW_FS_OPS, slowFsDelays } from './test-slow-fs.ts';

const hostRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DELAY_MS = 30;
const SCALE_REASON = 'probe scenario';
const notices = (stderr: string) => stderr.split(/\r?\n/).filter(line => line.startsWith('[test-slow-fs]'));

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
    ['appendFile', p(form + '-a'), '+'],
    ['cp', p(form + '-a'), p(form + '-d')],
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
  report.results[form + ':cp'] = fs.readFileSync(p(form + '-d'), 'utf8');
}
for (const form of ['callback', 'sync']) {
  const fd = fs.openSync(p(form + '-fd'), 'w');
  const steps = [['write', fd, form], ['writev', fd, [Buffer.from('+'), Buffer.from('!')]], ['fsync', fd]];
  for (const [op, ...args] of steps) {
    const key = form + ':fd-' + op;
    report.marked[key] = MARK in (form === 'callback' ? fs[op] : fs[op + 'Sync']);
    const start = performance.now();
    try { report.results[key] = await forms[form](op, ...args) ?? null; } catch (error) { report.errors[key] = error.code ?? String(error); }
    report.ms[key] = performance.now() - start;
  }
  report.marked[form + ':fd-close'] = MARK in (form === 'callback' ? fs.close : fs.closeSync);
  fs.closeSync(fd);
  report.results[form + ':fd-content'] = fs.readFileSync(p(form + '-fd'), 'utf8');
}
const handle = await fs.promises.open(p('handle'), 'w');
const handleSteps = [['write', 'h'], ['writev', [Buffer.from('v'), Buffer.from('w')]], ['writeFile', 'i'], ['appendFile', 'j'], ['sync'], ['datasync']];
for (const [op, ...args] of handleSteps) {
  const key = 'handle:' + op;
  report.marked[key] = MARK in handle[op];
  const start = performance.now();
  try {
    const value = await handle[op](...args);
    report.results[key] = op === 'write' || op === 'writev' ? value.bytesWritten : value ?? null;
  } catch (error) { report.errors[key] = error.code ?? String(error); }
  report.ms[key] = performance.now() - start;
}
report.marked['handle:close'] = MARK in handle.close;
await handle.close();
report.results['handle:content'] = fs.readFileSync(p('handle'), 'utf8');
for (const [name, chunks] of [['stream', ['stream']], ['stream-batched', ['batch', 'ed']]]) {
  const stream = fs.createWriteStream(p(name));
  const closed = new Promise(resolve => stream.on('close', resolve));
  const start = performance.now();
  await new Promise((resolve, reject) => {
    stream.on('error', reject);
    if (chunks.length > 1) {
      stream.cork();
      stream.write(chunks[0]);
    }
    stream.end(chunks.at(-1), resolve);
  });
  report.ms[name + ':finish'] = performance.now() - start;
  await closed;
  report.results[name + ':content'] = fs.readFileSync(p(name), 'utf8');
}
try { fs.rename(42, p('x'), () => {}); } catch (error) { report.errors.syncThrow = error.code; }
fs.rmSync(dir, { recursive: true });
const { slowFsScaledTimeout } = await import('./src/test-support/slow-fs-timeout.ts');
report.scaled = slowFsScaledTimeout(1000, '${SCALE_REASON}');
process.stdout.write(JSON.stringify({ ...report, record: record() }));
`;

function probe(env: Record<string, string | undefined>) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete childEnv[key];
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--import', './src/loaders/test-slow-fs.ts',
    '--input-type=module', '--eval', PROBE], {
    cwd: hostRoot, env: childEnv, encoding: 'utf8', timeout: 45_000, killSignal: 'SIGKILL',
  });
  assert.equal(child.status, 0, child.stderr);
  return { ...JSON.parse(child.stdout), stderr: child.stderr } as {
    stderr: string; scaled: number;
    marked: Record<string, boolean>; ms: Record<string, number>; same: boolean;
    results: Record<string, unknown>; errors: Record<string, string>;
    record: { seed: number; min: number; max: number; first: number[] } | null;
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

test('with the switch on, every form completes no earlier than the delay and keeps its result, and scaled timeouts say so', { timeout: 60_000 }, () => {
  const report = probe({
    CINDY_TEST_SLOW_FS: '1', CINDY_TEST_SLOW_FS_MIN_MS: String(DELAY_MS), CINDY_TEST_SLOW_FS_MAX_MS: String(DELAY_MS),
  });
  assert.equal(report.same, true);
  for (const form of ['named', 'promises', 'callback', 'sync']) {
    for (const op of SLOW_FS_OPS) assert.equal(report.marked[`${form}:${op}`], true, `${form}:${op}`);
    assert.equal(report.results[`${form}:mkdir:nested`], path.join(path.dirname(String(report.results[`${form}:mkdir:nested`])), `${form}-dir`));
    assert.equal(report.results[`${form}:content`], `${form}+`);
    assert.equal(report.results[`${form}:cp`], `${form}+`);
    assert.equal(report.errors[`${form}:rm:${form}-missing`], 'ENOENT');
    assert.deepEqual(Object.keys(report.errors).filter(key => key.startsWith(`${form}:`)), [`${form}:rm:${form}-missing`]);
  }
  for (const form of ['callback', 'sync']) {
    for (const op of SLOW_FS_FD_OPS) assert.equal(report.marked[`${form}:fd-${op}`], true, `${form}:fd-${op}`);
    assert.equal(report.marked[`${form}:fd-close`], false);
    assert.equal(report.results[`${form}:fd-write`], form.length);
    assert.equal(report.results[`${form}:fd-writev`], 2);
    assert.equal(report.results[`${form}:fd-fsync`], null);
    assert.equal(report.results[`${form}:fd-content`], `${form}+!`);
  }
  for (const op of SLOW_FS_HANDLE_OPS) assert.equal(report.marked[`handle:${op}`], true, `handle:${op}`);
  assert.equal(report.marked['handle:close'], false);
  assert.deepEqual(Object.keys(report.errors).filter(key => key.startsWith('handle:')), []);
  assert.equal(report.results['handle:write'], 1);
  assert.equal(report.results['handle:writev'], 2);
  for (const op of ['writeFile', 'appendFile', 'sync', 'datasync']) assert.equal(report.results[`handle:${op}`], null, op);
  assert.equal(report.results['handle:content'], 'hvwij');
  assert.equal(report.results['stream:content'], 'stream');
  assert.equal(report.results['stream-batched:content'], 'batched');
  assert.ok('stream:finish' in report.ms);
  assert.ok('stream-batched:finish' in report.ms);
  for (const [key, ms] of Object.entries(report.ms)) assert.ok(ms >= DELAY_MS - 1, `${key} took ${ms}ms`);
  assert.equal(report.errors.syncThrow, 'ERR_INVALID_ARG_TYPE');
  assert.equal(report.scaled, 1000 * SLOW_FS_TIMEOUT_FACTOR);
  assert.deepEqual(notices(report.stderr), [`[test-slow-fs] timeout 1000ms -> ${1000 * SLOW_FS_TIMEOUT_FACTOR}ms: ${SCALE_REASON}`]);
});

test('the wrapped calls draw their delays from the seed in call order, 0 to 50ms by default', { timeout: 60_000 }, () => {
  const report = probe({ CINDY_TEST_SLOW_FS: '1', CINDY_TEST_SLOW_FS_SEED: '11',
    CINDY_TEST_SLOW_FS_MIN_MS: undefined, CINDY_TEST_SLOW_FS_MAX_MS: undefined });
  const record = report.record!;
  assert.deepEqual({ ...record, first: [] }, { seed: 11, min: 0, max: 50, first: [] });
  assert.ok(record.first.length >= 30, String(record.first.length));
  const next = slowFsDelays(11, 0, 50);
  assert.deepEqual(record.first, record.first.map(() => next()));
});

test('without the switch nothing is wrapped and timeouts keep their plain value', { timeout: 60_000 }, () => {
  const report = probe({ CINDY_TEST_SLOW_FS: undefined });
  assert.equal(report.record, null);
  assert.equal(Object.values(report.marked).length, 4 * SLOW_FS_OPS.length + 2 * (SLOW_FS_FD_OPS.length + 1) + SLOW_FS_HANDLE_OPS.length + 1);
  assert.ok(Object.values(report.marked).every(marked => marked === false));
  assert.equal(report.errors.syncThrow, 'ERR_INVALID_ARG_TYPE');
  assert.equal(report.results['named:content'], 'named+');
  assert.equal(report.scaled, 1000);
  assert.deepEqual(notices(report.stderr), []);
});
