import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const spawnScoped = vi.hoisted(() => vi.fn(() => { throw new Error('scoped launcher invoked'); }));
vi.mock('../posix-scoped-process.js', () => ({ spawnPosixScopedProcess: spawnScoped }));

import { configurePreRunPosixLauncher, executePreRunHook } from '../pre-run-hook';

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const payload = { event: 'schedule-pre-run' as const, scheduleId: 's', scheduleName: 's', runId: 'r', firedAt: 1, workingDir: undefined };

afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  configurePreRunPosixLauncher(undefined);
  spawnScoped.mockClear();
});

it('fails closed without a configured POSIX launcher', async () => {
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  const result = await executePreRunHook({ command: 'cindy-node-script "hook.js"', stdinPayload: payload });
  expect(result.status).toBe('failed');
  expect(result.spawnError).toContain('launcher is not configured');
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
