import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { enableBaselineCodeFlushing } from '../v8-code-flushing';

const localRequire = createRequire(__filename);

function measure(arch: string) {
  const { NODE_V8_COVERAGE: _coverage, NODE_OPTIONS: _options, ...env } = process.env;
  const child = spawnSync(process.execPath, [
    '--max-semi-space-size=1',
    '--require', localRequire.resolve('tsx/cjs'),
    path.join(__dirname, 'v8-code-flushing.fixture.cjs'),
    path.join(__dirname, '..', 'v8-code-flushing.ts'),
    arch,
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
    expect(enableBaselineCodeFlushing('x64', setFlags)).toBe(false);
    expect(setFlags).not.toHaveBeenCalled();
    expect(enableBaselineCodeFlushing('arm64', setFlags)).toBe(true);
    expect(setFlags.mock.calls).toEqual([['--flush-baseline-code']]);
  });

  it.each([
    { arch: 'arm64', flushed: true },
    { arch: 'x64', flushed: false },
  ])('releases idle machine code only when enabled ($arch)', ({ arch, flushed }) => {
    const result = measure(arch);
    expect(result.enabled).toBe(flushed);
    expect(result.majorGcCount).toBeGreaterThan(8);
    expect(result.hotBytes).toBeGreaterThan(512 * 1024);
    if (flushed) expect(result.idleBytes).toBeLessThan(result.hotBytes * 0.1);
    else expect(result.idleBytes).toBeGreaterThan(result.hotBytes * 0.8);
    expect(result.correctBeforeIdle).toBe(result.functionCount);
    expect(result.correctAfterIdle).toBe(result.functionCount);
  });
});
