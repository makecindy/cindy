import { expect, it, vi } from 'vitest';
import { createWindowsOutboxHandle } from '../windowsOutboxHandle.js';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn }) }));

it('keeps each native open error private while throttling repeated diagnostics', () => {
  for (const [handle, win32Code, exclusive] of [[-1, 5, false], [-1n, 32, true]] as const) {
    const api = { open: vi.fn(() => handle), lastError: vi.fn(() => win32Code) };
    const failure = () => createWindowsOutboxHandle(api, 'private-queue', exclusive);
    expect(failure).toThrow(expect.objectContaining({
      code: 'PRECONDITION_FAILED',
      message: '[PRECONDITION_FAILED] Outbox identity changed',
      cause: { stage: 'CreateFileW', win32Code },
    }));
    expect(api.lastError).toHaveBeenCalledTimes(1);
    expect(api.open.mock.invocationCallOrder[0]).toBeLessThan(api.lastError.mock.invocationCallOrder[0]);
  }
  expect(warn.mock.calls).toEqual([['Windows outbox file operation failed', { stage: 'CreateFileW', win32Code: 5 }]]);
});

it('does not query stale Windows errors on a successful open', () => {
  const api = { open: vi.fn(() => 42n), lastError: vi.fn(() => { throw new Error('unexpected last error'); }) };
  expect(createWindowsOutboxHandle(api, 'queue', true)).toBe(42n);
  expect(api.open).toHaveBeenCalledWith(expect.any(String), 0x40000080, 7, null, 1, 0x00200000, 0);
  expect(api.lastError).not.toHaveBeenCalled();
});
