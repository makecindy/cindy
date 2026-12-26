import { afterEach, describe, expect, it, vi } from 'vitest';

const { execFileAsync, execFile } = vi.hoisted(() => {
  const execFile = vi.fn();
  const execFileAsync = vi.fn();
  Object.defineProperty(execFile, Symbol.for('nodejs.util.promisify.custom'), {
    value: execFileAsync,
  });
  return { execFile, execFileAsync };
});

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  execFile,
}));

import { NativeInputBridge } from '../platform/nativeInputBridge.js';

describe('Windows daemon helper console isolation', () => {
  afterEach(() => {
    execFileAsync.mockReset();
  });

  it('hides helper consoles when reading lock state and locking the screen on Windows', async () => {
    execFileAsync.mockImplementation(async (_file: string, args: string[]) => ({
      stdout: args.includes('--lock-screen') ? 'locked\n' : 'unlocked\n',
      stderr: '',
    }));

    const bridge = new NativeInputBridge({
      platform: 'win32',
      binaryPath: process.execPath,
      resolveDisplay: async () => null,
    });

    expect(await bridge.readLockState()).toBe('unlocked');
    const controller = new AbortController();
    await expect(bridge.lockScreen(() => true, controller.signal)).resolves.toBeUndefined();

    expect(execFileAsync).toHaveBeenCalledTimes(2);
    for (const call of execFileAsync.mock.calls) {
      expect(call[2]).toEqual(expect.objectContaining({ windowsHide: true }));
    }
  });
});
