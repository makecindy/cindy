import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { configurePreRunNodeScriptSpawner, executePreRunHook } from '../pre-run-hook';
import { SchedulerProcessScope } from '../proc-util';

it('blocks within a bounded drain when a hook exits but its pipes never close', async () => {
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: 0, signalCode: null, kill: vi.fn(),
  });
  configurePreRunNodeScriptSpawner(() => child as unknown as ChildProcess);
  try {
    const scope = new SchedulerProcessScope();
    const result = scope.run(() => executePreRunHook({
      command: 'cindy-node-script "check.cjs"',
      stdinPayload: { event: 'schedule-pre-run', runId: 'run', scheduleId: 'id', scheduleName: 'name', firedAt: 0 },
    }));
    expect(scope.hasChildren).toBe(true);
    child.emit('exit', 0, null);
    child.stdout.write('tail');
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toMatchObject({ decision: 'block', exitCode: null, stdout: 'tail' });
    expect(scope.hasChildren).toBe(false);
    expect(child.kill).not.toHaveBeenCalled();
    expect(child.stdin.destroyed).toBe(true);
    expect(child.stdout.destroyed).toBe(true);
    expect(child.stderr.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    vi.useRealTimers();
  }
});

it('checks both fire authority and process scope before spawning a hook', async () => {
  const spawner = vi.fn(() => { throw new Error('unexpected spawn'); });
  configurePreRunNodeScriptSpawner(spawner);
  const scope = new SchedulerProcessScope();
  const input = {
    command: 'cindy-node-script "check.cjs"',
    stdinPayload: { event: 'schedule-pre-run' as const, runId: 'run', scheduleId: 'id', scheduleName: 'name', firedAt: 0 },
  };
  const revoked = new Error('owner changed');
  const assertRevoked = vi.fn().mockImplementationOnce(() => undefined).mockImplementationOnce(() => { throw revoked; });
  await expect(scope.run(() => executePreRunHook({
    ...input,
    assertCurrent: assertRevoked,
  }))).rejects.toBe(revoked);
  expect(assertRevoked).toHaveBeenCalledTimes(2);
  await scope.shutdown();
  const assertCurrent = vi.fn();
  await expect(scope.run(() => executePreRunHook({ ...input, assertCurrent }))).resolves.toMatchObject({
    status: 'failed', decision: 'block', spawnError: 'Scheduler process scope is closed',
  });
  expect(assertCurrent).toHaveBeenCalledTimes(2);
  expect(spawner).not.toHaveBeenCalled();
  expect(scope.hasChildren).toBe(false);
});
