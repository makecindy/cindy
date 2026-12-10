import { realpath } from 'node:fs/promises';
import { win32 } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createPluginAssets } from '../pluginAssets.js';
import { readBoundedFileNoFollow } from '../../utils/readBoundedFile.js';

vi.mock('node:path', async (original) => {
  const path = await original<typeof import('node:path')>();
  return { ...path, default: path.win32 };
});
vi.mock('node:fs/promises', () => ({
  realpath: vi.fn(),
  lstat: async () => ({ size: 2 }),
}));
vi.mock('../../cindy-brain/ghostContentTree.js', () => ({
  resolveGhostContentPath: async (parent: string, file: string) => win32.join(parent, file),
}));
vi.mock('../../utils/readBoundedFile.js', () => ({
  readBoundedFileNoFollow: vi.fn(async () => null),
}));

it('keeps the declared directory as the read boundary when Windows resolves different casing', async () => {
  const parent = win32.normalize('C:/installed');
  const directory = win32.join(parent, 'plugin');
  const boundary = win32.join(directory, 'web');
  vi.mocked(realpath).mockResolvedValueOnce(parent).mockResolvedValueOnce(win32.join(directory, 'Web'));
  const assets = createPluginAssets(directory, 'web', 'web/page.html', 0, async () => {});
  await assets.read('data.json', new Request('cindy-mcp-app://test-view/__cindy/assets/data.json'));
  expect(readBoundedFileNoFollow).toHaveBeenCalledWith(win32.join(boundary, 'data.json'), 2,
    expect.objectContaining({ containWithin: boundary }));
});
