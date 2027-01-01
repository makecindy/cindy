import { EventEmitter } from 'node:events';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const spawnScoped = vi.hoisted(() => vi.fn(() => { throw new Error('scoped launcher invoked'); }));
const spawnOverride = vi.hoisted(() => ({
  fn: null as null | ((...args: Parameters<typeof import('node:child_process').spawn>) => ReturnType<typeof import('node:child_process').spawn>),
}));
vi.mock('../posix-scoped-process.js', () => ({ spawnPosixScopedProcess: spawnScoped }));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => (spawnOverride.fn ? spawnOverride.fn(...args) : actual.spawn(...args)) };
});

import { configurePreRunPosixLauncher, executePreRunHook } from '../pre-run-hook';

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const payload = { event: 'schedule-pre-run' as const, scheduleId: 's', scheduleName: 's', runId: 'r', firedAt: 1, workingDir: undefined };

afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  configurePreRunPosixLauncher(undefined);
  spawnScoped.mockClear();
  spawnOverride.fn = null;
});

it('falls back to a plain detached shell without a configured POSIX launcher', async () => {
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  const child = Object.assign(new EventEmitter(), {
    pid: 4321,
    stdin: Object.assign(new EventEmitter(), { end: vi.fn() }),
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    exitCode: null,
  });
  spawnOverride.fn = () => {
    queueMicrotask(() => {
      child.emit('exit', 2);
      child.emit('close', 2);
    });
    return child as unknown as ReturnType<typeof import('node:child_process').spawn>;
  };
  const result = await executePreRunHook({ command: 'exit 2', stdinPayload: payload });
  expect(result.status).toBe('skipped');
  expect(result.exitCode).toBe(2);
  expect(result.spawnError).toBeUndefined();
  expect(spawnScoped).not.toHaveBeenCalled();
});

it('passes the configured launcher to the Node hook adapter', async () => {
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  const launcher = path.resolve('launcher');
  configurePreRunPosixLauncher(launcher);
  const result = await executePreRunHook({ command: 'cindy-node-script "hook.js"', stdinPayload: payload });
  expect(result.status).toBe('failed');
  expect(result.spawnError).toContain('scoped launcher invoked');
  expect(spawnScoped).toHaveBeenCalledWith(expect.objectContaining({ file: process.execPath, launcher }));
});
