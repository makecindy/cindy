// #14794, unit tier. Node child_process tests cannot model an Electron utility
// process that exits before the final stdout chunk and never ends its stderr.
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { executePreRunHook } from '../pre-run-hook';
import '../pre-run-hook.desktop';

const { fork } = vi.hoisted(() => ({ fork: vi.fn() }));
vi.mock('electron', () => ({ utilityProcess: { fork } }));

it('uses the real exit decision and drains late output even without stderr EOF', async () => {
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), postMessage: vi.fn(), kill: vi.fn(),
  });
  fork.mockReturnValue(child);
  try {
    const result = executePreRunHook({
      command: 'cindy-node-script "check.cjs"', timeoutMs: 5000,
      stdinPayload: { event: 'schedule-pre-run', runId: 'run', scheduleId: 'id', scheduleName: 'name', firedAt: 0 },
    });
    child.emit('message', { type: 'ready' });
    child.emit('exit', 2);
    child.stdout.end('tail');
    await vi.advanceTimersByTimeAsync(200);
    await expect(result).resolves.toMatchObject({ decision: 'skip', exitCode: 2, stdout: 'tail', stderr: '' });
    expect(child.kill).not.toHaveBeenCalled();
  } finally {
    child.stdout.destroy();
    child.stderr.destroy();
    vi.useRealTimers();
  }
});
