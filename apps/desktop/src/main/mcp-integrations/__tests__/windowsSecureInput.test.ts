import { beforeEach, describe, expect, it, vi } from 'vitest';
import { probeWindowsInputTarget } from '../windowsSecureInput.js';

const execute = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async () => {
  const { promisify } = await import('node:util');
  return { execFile: Object.assign(vi.fn(), { [promisify.custom]: execute }) };
});

describe('Windows input target probe', () => {
  beforeEach(() => { execute.mockReset(); });

  it.each([0, -1, 1.5, NaN, Infinity, 2 ** 32])('rejects invalid process and window identifiers (%s)', async id => {
    expect(await probeWindowsInputTarget(id, 7)).toBe('unavailable');
    expect(await probeWindowsInputTarget(1, id)).toBe('unavailable');
    expect(execute).not.toHaveBeenCalled();
  });

  it('accepts only a complete verdict from a successful bounded probe', async () => {
    execute.mockResolvedValueOnce({ stdout: 'password\r\n' })
      .mockResolvedValueOnce({ stdout: 'ordinary\r\n' })
      .mockResolvedValueOnce({ stdout: 'ordinary\r\npassword' })
      .mockRejectedValueOnce(Object.assign(new Error('timeout'), { stdout: 'ordinary' }));
    const signal = new AbortController().signal;
    expect(await probeWindowsInputTarget(123, 7, signal)).toBe('password');
    expect(execute).toHaveBeenCalledWith(expect.stringMatching(/powershell\.exe$/i),
      ['-NoProfile', '-NonInteractive', '-Command', expect.stringContaining('$targetPid = 123\n$window = [IntPtr]7\n')],
      expect.objectContaining({ signal, windowsHide: true, timeout: 3000 }));
    expect(await probeWindowsInputTarget(123, 7)).toBe('ordinary');
    expect(await probeWindowsInputTarget(123, 7)).toBe('unavailable');
    expect(await probeWindowsInputTarget(123, 7)).toBe('unavailable');
  });
});
