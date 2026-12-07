/*
 * 测试价值
 * 生产入口是 Host 测试命令的 --import 预加载：子进程按真实命令行加载 tsx 与本层，再用命名导入、
 * fs.promises、回调与同步四种写法调用文件操作。
 * 依据：慢文件系统档要让 Windows 上才出现的「前台返回后后台副作用才落地」在 macOS 上复现，
 * 前提是每种写法都真的变慢、语义不变，且不开开关时完全不生效。
 * 覆盖缺口：此前没有任何手段在本机放慢文件操作。
 * 最小失败输入：漏调 syncBuiltinESMExports（命名导入不变慢）；回调形态先等再执行（调用顺序与
 * 同步参数错误变了）；未开开关也包装；种子不固定。
 * 计时只断言下界（固定延迟 30ms，Atomics.wait 与定时器都不会早于它），不做上界或睡眠等待。
 * tier: 真实子进程与临时目录，无窗口，无网络。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SLOW_FS_OPS, slowFsDelays } from './test-slow-fs.ts';

const hostRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DELAY_MS = 30;

// Runs in the child: every form of every wrapped operation, timed, with results and error codes.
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

function probe(env: Record<string, string | undefined>) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete childEnv[key];
  const out = execFileSync(process.execPath, ['--import', 'tsx', '--import', './src/loaders/test-slow-fs.ts',
    '--input-type=module', '--eval', PROBE], {
    cwd: hostRoot, env: childEnv, encoding: 'utf8', timeout: 45_000, killSignal: 'SIGKILL',
  });
  return JSON.parse(out) as {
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
  const record = report.record!;
  assert.deepEqual({ ...record, first: [] }, { seed: 11, min: 0, max: 50, first: [] });
  // 28 probe calls plus the argument error and the final cleanup, each drawing once.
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
