import { afterEach, expect, it, vi } from 'vitest';
import { retrySharedTaskHost } from '../retrySharedTaskHost';

afterEach(() => vi.unstubAllGlobals());

it.each([
  ['electronAPI is missing', undefined],
  ['sharedTask is missing', {}],
  ['the command is rejected', { sharedTask: { account: () => Promise.reject(new Error('offline')) } }],
])('never rejects when %s', async (_name, electronAPI) => {
  vi.stubGlobal('window', { electronAPI });
  await expect(retrySharedTaskHost('share')).resolves.toBeUndefined();
  await expect(retrySharedTaskHost()).resolves.toBeUndefined();
});
