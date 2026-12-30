import { EventEmitter } from 'node:events';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  spawn: vi.fn(),
}));

vi.mock('node:child_process', () => ({ spawn: h.spawn }));

import { runShellCommand } from '../shellCommandExecutor.js';

function makeUnresponsiveChild() {
  return Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(() => true),
  });
}

describe('runShellCommand timeout recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    h.spawn.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('settles after the kill grace period when the child never emits close', async () => {
    const child = makeUnresponsiveChild();
    h.spawn.mockReturnValue(child);

    const result = runShellCommand({ cmdLine: 'hang', cwd: '/tmp' });
    await vi.advanceTimersByTimeAsync(35_000);

    await expect(result).resolves.toMatchObject({
      exitCode: -1,
      timedOut: true,
      cmdLine: 'hang',
      cwd: '/tmp',
    });
    expect(child.kill).toHaveBeenNthCalledWith(1, 'SIGTERM');
    expect(child.kill).toHaveBeenNthCalledWith(2, 'SIGKILL');
  });
});
