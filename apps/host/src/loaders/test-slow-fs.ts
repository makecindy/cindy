import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SLOW_FS_MARK = Symbol.for('cindy.testSlowFs');
export const SLOW_FS_OPS = ['rm', 'rename', 'writeFile', 'unlink', 'copyFile', 'mkdir'] as const;

type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;

const SYNC_WRITES_ONLY = '没有未等待的后台路径，只是同步写累积超时 (no unawaited background path; its synchronous writes add up past its timeout)';
export const SLOW_FS_EXCLUDED_FILES: Readonly<Record<string, string>> = Object.freeze({
  'src/ipc-bindings/batch4d3-install.test.mjs': SYNC_WRITES_ONLY,
  'src/ipc-bindings/batch4d3-uninstall.test.mjs': SYNC_WRITES_ONLY,
  'src/telegram.test.mjs': SYNC_WRITES_ONLY,
});

const hostRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const excludedPaths = new Map(Object.entries(SLOW_FS_EXCLUDED_FILES).map(([file, reason]) => [path.join(hostRoot, file), reason]));

export function slowFsExclusion(entry: string | undefined): string | undefined {
  return entry && path.isAbsolute(entry) ? excludedPaths.get(path.normalize(entry)) : undefined;
}

export function slowFsDelays(seed: number, min: number, max: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    const unit = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    return min + Math.floor(unit * (max - min + 1));
  };
}

function setting(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a whole number of milliseconds, got ${raw}`);
  return value;
}

function install(): void {
  const callbacks = fs as unknown as Record<string, AnyFunction>;
  if (SLOW_FS_MARK in callbacks.rm) return;
  const min = setting('CINDY_TEST_SLOW_FS_MIN_MS', 0);
  const max = setting('CINDY_TEST_SLOW_FS_MAX_MS', 50);
  if (max < min) throw new Error('CINDY_TEST_SLOW_FS_MAX_MS is below CINDY_TEST_SLOW_FS_MIN_MS');
  const seed = setting('CINDY_TEST_SLOW_FS_SEED', 1);
  const draw = slowFsDelays(seed, min, max);
  const first: number[] = [];
  Object.defineProperty(globalThis, SLOW_FS_MARK, { value: { seed, min, max, first } });
  const next = () => {
    const delay = draw();
    if (first.length < 64) first.push(delay);
    return delay;
  };
  const later = globalThis.setTimeout;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const mark = (wrapper: AnyFunction, original: AnyFunction) =>
    Object.defineProperty(wrapper, SLOW_FS_MARK, { value: original });
  const promises = fs.promises as unknown as Record<string, AnyFunction>;
  for (const op of SLOW_FS_OPS) {
    const asyncOp = promises[op];
    promises[op] = mark(async function (this: unknown, ...args: unknown[]) {
      const delay = next();
      try {
        return await asyncOp.apply(this, args);
      } finally {
        await new Promise(resolve => later(resolve, delay));
      }
    }, asyncOp);
    const callbackOp = callbacks[op];
    callbacks[op] = mark(function (this: unknown, ...args: unknown[]) {
      const done = args.at(-1);
      if (typeof done === 'function') {
        const delay = next();
        args[args.length - 1] = function (this: unknown, ...result: unknown[]) {
          later(() => done.apply(this, result), delay);
        };
      }
      return callbackOp.apply(this, args);
    }, callbackOp);
    const syncOp = callbacks[`${op}Sync`];
    callbacks[`${op}Sync`] = mark(function (this: unknown, ...args: unknown[]) {
      const delay = next();
      try {
        return syncOp.apply(this, args);
      } finally {
        if (delay > 0) Atomics.wait(sleeper, 0, 0, delay);
      }
    }, syncOp);
  }
  syncBuiltinESMExports();
}

if (process.env.CINDY_TEST_SLOW_FS === '1') {
  const excluded = slowFsExclusion(process.argv[1]);
  if (excluded) {
    Object.defineProperty(globalThis, SLOW_FS_MARK, { value: { excluded } });
    process.stderr.write(`[test-slow-fs] ${process.argv[1]} keeps the real file system: ${excluded}\n`);
  } else install();
}
