import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ensureWakeWordModel } from '../modelCore.js';
import type { DownloadOptions } from '../../../downloader/types.js';

let root: string;
const download = vi.hoisted(() => vi.fn<(options: DownloadOptions) => Promise<void>>());
vi.mock('../../../downloader/service.js', () => ({ download }));

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'wake-model-'));
  download.mockReset();
});

afterEach(() => fs.rm(root, { recursive: true, force: true }));

it('pins the archive, limits redirects and cleans up incomplete downloads', async () => {
  const controller = new AbortController();
  const onDownload = vi.fn();
  download.mockImplementation(async ({ targetPath }) => {
    await fs.writeFile(targetPath, 'partial');
    throw new Error('offline');
  });
  await expect(ensureWakeWordModel(path.join(root, 'wake-word'), controller.signal, onDownload)).rejects.toThrow('offline');
  expect(onDownload).toHaveBeenCalledOnce();
  const [options] = download.mock.calls[0];
  expect(options.signal).toBe(controller.signal);
  expect(options.expectedSize).toBe(32_885_699);
  expect(options.maxBytes).toBe(options.expectedSize);
  expect(options.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(options.isUrlAllowed?.(options.url)).toBe(true);
  expect(options.isUrlAllowed?.('https://release-assets.githubusercontent.com/asset')).toBe(true);
  expect(options.isUrlAllowed?.('https://release-assets.githubusercontent.com.example.org/asset')).toBe(false);
  expect(options.isUrlAllowed?.('http://release-assets.githubusercontent.com/asset')).toBe(false);
  expect(await fs.readdir(path.join(root, 'wake-word'))).toEqual([]);
});

it('does not publish a corrupt model or remove existing keywords', async () => {
  const dir = path.join(root, 'wake-word');
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'keywords.txt'), 'existing');
  download.mockImplementation(({ targetPath }) => fs.writeFile(targetPath, 'not a tar archive'));
  await expect(ensureWakeWordModel(dir, new AbortController().signal, vi.fn())).rejects.toThrow();
  expect(await fs.readdir(dir)).toEqual(['keywords.txt']);
});

it('does not create a cache or request the archive after cancellation', async () => {
  await expect(ensureWakeWordModel(path.join(root, 'wake-word'), AbortSignal.abort(), vi.fn())).rejects.toThrow();
  expect(download).not.toHaveBeenCalled();
  expect(await fs.readdir(root)).toEqual([]);
});
