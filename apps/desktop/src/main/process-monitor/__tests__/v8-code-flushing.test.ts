import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { enableBaselineCodeFlushing } from '../v8-code-flushing';

const localRequire = createRequire(__filename);

function measure(arch: string, launchArgs: string[] = []) {
  const { NODE_V8_COVERAGE: _coverage, NODE_OPTIONS: _options, ...env } = process.env;
  const child = spawnSync(process.execPath, [
    '--max-semi-space-size=1',
    '--require', localRequire.resolve('tsx/cjs'),
    path.join(__dirname, 'v8-code-flushing.fixture.cjs'),
    path.join(__dirname, '..', 'v8-code-flushing.ts'),
    arch,
    ...launchArgs,
  ], { encoding: 'utf8', env });
  if (child.error) throw child.error;
  expect(child.status, child.stderr).toBe(0);
  return JSON.parse(child.stdout) as {
    enabled: boolean;
    hotBytes: number;
    idleBytes: number;
    correctBeforeIdle: number;
    correctAfterIdle: number;
    functionCount: number;
    majorGcCount: number;
  };
}

describe('baseline machine code flushing', () => {
  it('only changes the V8 flag on arm64', () => {
    const setFlags = vi.fn();
    expect(enableBaselineCodeFlushing('x64', ['Cindy'], setFlags)).toBe(false);
    expect(setFlags).not.toHaveBeenCalled();
    expect(enableBaselineCodeFlushing('arm64', ['Cindy'], setFlags)).toBe(true);
    expect(setFlags.mock.calls).toEqual([['--flush-baseline-code']]);
  });

  it.each([
    [['--js-flags=--flush-baseline-code']],
    [['--js-flags=--no-flush-baseline-code']],
    [['--js-flags=--no-flush-baseline-code --abort-on-contradictory-flags']],
    [['--js-flags=--flush-bytecode']],
    [['--js-flags=--no-flush-bytecode']],
    [['--js-flags=--noflush_bytecode']],
    [['--js-flags=-no_flush_baseline_code']],
    [['--js-flags=--expose-gc\t--no-flush_baseline-code']],
    [['--js-flags=--stress-flush-code']],
    [['--js-flags=--flush-code-based-on-time']],
    [['--js-flags=--no-flush_code_based_on_tab_visibility']],
    [['-js-flags=--no-flush-bytecode']],
    [['/js-flags=--no-flush-bytecode']],
    [[' --js-flags=--no-flush-baseline-code']],
    [['--js-flags=--jit-fuzzing']],
    [['--js-flags=--no-flush-bytecode', '--js-flags=--expose-gc']],
    [['--js-flags=--expose-gc', '--js-flags=--no-flush-bytecode']],
  ])('keeps the code flushing choice made at launch: %j', (launchArgs) => {
    const setFlags = vi.fn();
    expect(enableBaselineCodeFlushing('arm64', ['Cindy', ...launchArgs], setFlags)).toBe(false);
    expect(setFlags).not.toHaveBeenCalled();
  });

  it.each([
    [['--js-flags']],
    [['--js-flags', '--no-flush-bytecode']],
    [[' -- ', '--js-flags=--no-flush-bytecode']],
    [['--js-flags=']],
    [['--js-flags=--expose-gc --max-old-space-size=8192']],
    [['--js-flags=--trace-flush-code --bytecode-old-age=3']],
    [['--no-flush-bytecode']],
    [['--other-js-flags=--no-flush-bytecode']],
    [['--', '--js-flags=--no-flush-bytecode']],
  ])('still enables flushing without a launch choice: %j', (launchArgs) => {
    const setFlags = vi.fn();
    expect(enableBaselineCodeFlushing('arm64', ['Cindy', ...launchArgs], setFlags)).toBe(true);
    expect(setFlags.mock.calls).toEqual([['--flush-baseline-code']]);
  });

  it.each([
    { arch: 'arm64', launchArgs: [], flushed: true },
    { arch: 'arm64', launchArgs: ['--js-flags=--no-flush-baseline-code'], flushed: false },
    { arch: 'x64', launchArgs: [], flushed: false },
  ])('releases idle machine code only when enabled ($arch $launchArgs)', ({ arch, launchArgs, flushed }) => {
    const result = measure(arch, launchArgs);
    expect(result.enabled).toBe(flushed);
    expect(result.majorGcCount).toBeGreaterThan(8);
    expect(result.hotBytes).toBeGreaterThan(512 * 1024);
    if (flushed) expect(result.idleBytes).toBeLessThan(result.hotBytes * 0.1);
    else expect(result.idleBytes).toBeGreaterThan(result.hotBytes * 0.8);
    expect(result.correctBeforeIdle).toBe(result.functionCount);
    expect(result.correctAfterIdle).toBe(result.functionCount);
  });
});
