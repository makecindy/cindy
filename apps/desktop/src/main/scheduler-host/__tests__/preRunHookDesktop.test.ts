import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { executePreRunHook } from '../pre-run-hook';
import '../pre-run-hook.desktop';

const { fork, spawn } = vi.hoisted(() => ({ fork: vi.fn(), spawn: vi.fn() }));
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => '/app' }, utilityProcess: { fork } }));
vi.mock('node:child_process', async importOriginal => ({ ...await importOriginal<typeof import('node:child_process')>(), spawn }));

it.each([
  { spawned: true, code: 2, decision: 'skip', exitCode: 2 },
  { spawned: true, code: 0, decision: 'run', exitCode: 0 },
  { spawned: false, code: 0, decision: 'block', exitCode: null },
])('handles exit $code before ready (spawned=$spawned) and drains late output', async ({ spawned, code, decision, exitCode }) => {
  vi.useFakeTimers();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  const child = Object.assign(new EventEmitter(), {
    pid: 43210, stdout: new PassThrough(), stderr: new PassThrough(), postMessage: vi.fn(), kill: vi.fn(),
  });
  const control = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() });
  const anchor = Object.assign(new EventEmitter(), { pid: 43211, stdio: [null, null, null, control], kill: vi.fn() });
  spawn.mockReturnValue(anchor);
  fork.mockReturnValue(child);
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  try {
    const result = executePreRunHook({
      command: 'cindy-node-script "check.cjs"', timeoutMs: 5000,
      stdinPayload: { event: 'schedule-pre-run', runId: 'run', scheduleId: 'id', scheduleName: 'name', firedAt: 0 },
    });
    expect(fork).toHaveBeenCalled();
    if (spawned) {
      control.emit('data', Buffer.from(`ready ${anchor.pid}\n`));
      child.emit('spawn');
      const start = child.postMessage.mock.calls[0][0];
      child.emit('message', { type: 'group-opened', nonce: start.nonce, pid: child.pid, pgid: anchor.pid });
      child.emit('message', { type: 'group-joined', nonce: start.nonce, pid: child.pid, pgid: anchor.pid });
      expect(child.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'group-allow' }));
    }
    child.emit('exit', code);
    anchor.emit('exit');
    kill.mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
    child.stdout.end('tail');
    child.stderr.end();
    await vi.advanceTimersByTimeAsync(200);
    await expect(result).resolves.toMatchObject({ decision, exitCode, stdout: 'tail', stderr: '' });
    if (spawned) expect(child.kill).not.toHaveBeenCalled();
    else expect(child.kill).toHaveBeenCalled();
  } finally {
    child.stdout.destroy();
    child.stderr.destroy();
    control.destroy();
    kill.mockRestore();
    fork.mockReset();
    spawn.mockReset();
    Object.defineProperty(process, 'platform', platform);
    vi.useRealTimers();
  }
});
