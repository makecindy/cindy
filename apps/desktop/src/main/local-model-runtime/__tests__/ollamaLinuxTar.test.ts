import { afterEach, expect, it, vi } from 'vitest';

// Extraction must only run the system tar at a fixed path, never a PATH lookup.
const access = vi.hoisted(() => vi.fn());
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  access,
}));

import { resolveLinuxTarBin } from '../ollamaInstall.js';

afterEach(() => access.mockReset());

it('uses the first fixed system tar that is executable', async () => {
  access.mockImplementation(async (file: string) => {
    if (file !== '/bin/tar') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });
  await expect(resolveLinuxTarBin()).resolves.toBe('/bin/tar');
});

it('refuses to fall back to a PATH lookup when no system tar exists', async () => {
  access.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
  await expect(resolveLinuxTarBin()).rejects.toThrow('system tar not found');
});
