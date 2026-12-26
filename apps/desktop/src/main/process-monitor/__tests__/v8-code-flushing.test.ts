import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { enableBaselineCodeFlushing } from '../v8-code-flushing';

const localRequire = createRequire(__filename);

function measure(arch: string) {
  const child = spawnSync(process.execPath, [
    '--max-semi-space-size=1',
    '--require', localRequire.resolve('tsx/cjs'),
    path.join(__dirname, 'v8-code-flushing.fixture.cjs'),
    path.join(__dirname, '..', 'v8-code-flushing.ts'),
    arch,
  ], { encoding: 'utf8' });
  if (child.error) throw child.error;
  expect(child.stderr).toBe('');
  expect(child.status).toBe(0);
  return JSON.parse(child.stdout) as {
    enabled: boolean;
    hotBytes: number;
    idleBytes: number;
    correctBeforeIdle: number;
    correctAfterIdle: number;
    functionCount: number;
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

  it('releases machine code of functions that stopped running and still runs them afterwards', () => {
    const result = measure('arm64');
    expect(result.enabled).toBe(true);
    expect(result.hotBytes).toBeGreaterThan(512 * 1024);
    expect(result.idleBytes).toBeLessThan(result.hotBytes * 0.1);
    expect(result.correctBeforeIdle).toBe(result.functionCount);
    expect(result.correctAfterIdle).toBe(result.functionCount);
  });
});
