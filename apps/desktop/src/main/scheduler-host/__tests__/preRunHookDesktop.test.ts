import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { executePreRunHook } from '../pre-run-hook';
import '../pre-run-hook.desktop';

const { fork } = vi.hoisted(() => ({ fork: vi.fn() }));
vi.mock('electron', () => ({ utilityProcess: { fork } }));

it.each([
  { spawned: true, code: 2, decision: 'skip', exitCode: 2 },
  { spawned: true, code: 0, decision: 'run', exitCode: 0 },
  { spawned: false, code: 0, decision: 'block', exitCode: null },
])('handles exit $code before ready (spawned=$spawned) and drains late output', async ({ spawned, code, decision, exitCode }) => {
  vi.useFakeTimers();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), postMessage: vi.fn(), kill: vi.fn(),
  });
  fork.mockReturnValue(child);
  try {
    const result = executePreRunHook({
      command: 'cindy-node-script "check.cjs"', timeoutMs: 5000,
      stdinPayload: { event: 'schedule-pre-run', runId: 'run', scheduleId: 'id', scheduleName: 'name', firedAt: 0 },
    });
    expect(fork).toHaveBeenCalled();
    if (spawned) child.emit('spawn');
    child.emit('exit', code);
    child.stdout.end('tail');
    child.stderr.end();
    await vi.advanceTimersByTimeAsync(200);
    await expect(result).resolves.toMatchObject({ decision, exitCode, stdout: 'tail', stderr: '' });
    expect(child.kill).not.toHaveBeenCalled();
  } finally {
    child.stdout.destroy();
    child.stderr.destroy();
    Object.defineProperty(process, 'platform', platform);
    vi.useRealTimers();
  }
});
