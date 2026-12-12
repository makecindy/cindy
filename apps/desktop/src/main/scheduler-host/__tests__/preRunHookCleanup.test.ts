import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { configurePreRunNodeScriptSpawner, executePreRunHook } from '../pre-run-hook';
import { SchedulerProcessScope, type SchedulerProcessHandle } from '../proc-util';

it.each(['failure', 'open-pipes', 'abort'] as const)('blocks when residual scope cleanup is unconfirmed during %s', async action => {
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), {
    pid: 12345, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const terminate = vi.fn((_done: (confirmed: boolean) => void) => {});
  const handle = { child, scopeEmpty: () => false, terminate } as unknown as SchedulerProcessHandle;
  configurePreRunNodeScriptSpawner(() => handle);
  const scope = new SchedulerProcessScope();
  const controller = new AbortController();
  try {
    const result = scope.run(() => executePreRunHook({ command: 'cindy-node-script "check.cjs"', signal: controller.signal,
      stdinPayload: { event: 'schedule-pre-run', runId: 'run', scheduleId: 'id', scheduleName: 'name', firedAt: 0 } }));
    child.emit('exit', 0, null);
    if (action !== 'open-pipes') child.emit('close', 0, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(terminate).toHaveBeenCalledTimes(1);
    if (action === 'abort') controller.abort();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(result).resolves.toMatchObject(action === 'abort'
      ? { status: 'aborted', decision: 'block' }
      : { status: 'failed', decision: 'block', error: 'pre-run hook process scope release was not confirmed' });
    expect(scope.hasChildren).toBe(true);
    if (action === 'open-pipes') expect(child.stdout.destroyed).toBe(true);
  } finally {
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
    vi.useRealTimers();
  }
});
