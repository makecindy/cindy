import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { NativeInputBridge } from '../platform/nativeInputBridge.js';

const execute = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', () => ({
  execFile: Object.assign(vi.fn(), { [promisify.custom]: execute }),
  spawn: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  execute.mockReset();
});

function fixture() {
  const bridge = new NativeInputBridge({
    platform: 'win32',
    resolveDisplay: async () => null,
  });
  vi.spyOn(bridge, 'getBinaryPath').mockReturnValue('memory-only');
  const response = Promise.withResolvers<{ stdout: string }>();
  execute.mockReturnValueOnce(response.promise);
  const abort = new AbortController();
  const current = vi.fn(() => true);
  const request = () => bridge.lockScreen(current, abort.signal);
  return { abort, current, request, response };
}

it.each(['revoked', 'aborted'] as const)('rejects a late Windows lock reply when %s', async (reason) => {
  const { current, abort, request, response } = fixture();
  const pending = request();
  expect(execute).toHaveBeenCalledWith('memory-only', ['--lock-screen'], expect.objectContaining({
    signal: abort.signal,
    timeout: 7000,
  }));
  if (reason === 'aborted') abort.abort();
  else current.mockReturnValue(false);
  response.resolve({ stdout: 'locked\n' });
  await expect(pending).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  expect(execute).toHaveBeenCalledOnce();
});

it.each([{ code: 2 }, { killed: true }])('rejects buffered lock output after a Windows helper failure %o', async (failure) => {
  const { request, response } = fixture();
  const pending = request();
  response.reject(Object.assign(new Error('failed'), failure, { stdout: 'locked\n' }));
  await expect(pending).rejects.toThrow('DESKTOP_LOCK_FAILED');
  expect(execute).toHaveBeenCalledOnce();
});

it('accepts an exact Windows lock confirmation for the current lease', async () => {
  const { request, response } = fixture();
  const pending = request();
  response.resolve({ stdout: 'locked\r\n' });
  await expect(pending).resolves.toBeUndefined();
  expect(execute).toHaveBeenCalledOnce();
});

it('rejects a cancelled Windows lock before launch', async () => {
  const { request, abort } = fixture();
  abort.abort();
  await expect(request()).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  expect(execute).not.toHaveBeenCalled();
});
