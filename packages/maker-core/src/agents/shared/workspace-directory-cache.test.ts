import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { captureProjectRoot, scanProjectAtResources, scanWorkspaceFileResources } from './palette-scanner.js';
import { WorkspaceDirectoryCache } from './workspace-directory-cache.js';

it('reuses ordered directory pages across caps and queries without hiding rare files after expiry', async ({ onTestFinished }) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-dir-pages-')));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'nested'));
  await fs.writeFile(path.join(root, 'nested', 'rare.txt'), '');
  await fs.writeFile(path.join(root, '.hidden'), '');
  let now = 0;
  const cached = { key: root, directories: new WorkspaceDirectoryCache(() => now) };
  const queries = ['', 'r', 'rare', 'missing'];
  const expected = await Promise.all(queries.map(query => scanWorkspaceFileResources(root, 1, { query })));
  const read = vi.spyOn(fs, 'readdir');
  onTestFinished(() => read.mockRestore());
  const results = await Promise.all(queries.map(query => scanWorkspaceFileResources(root, 1, { query, cached })));
  expect(results).toEqual(expected);
  expect(read).toHaveBeenCalledTimes(2);
  await fs.writeFile(path.join(root, 'new.txt'), '');
  expect((await scanWorkspaceFileResources(root, 10, { cached, query: 'new' })).items).toEqual([]);
  now = 10_000;
  expect((await scanWorkspaceFileResources(root, 10, { cached, query: 'new' })).items.map(item => item.name)).toEqual(['new.txt']);
});

it('evicts the least recently read workspace without timers', async () => {
  const directories = new WorkspaceDirectoryCache();
  const read = vi.fn(async () => []);
  for (const root of ['a', 'b', 'c', 'd', 'e', 'f', 'a', 'g', 'b']) await directories.read(root, root, read).entries;
  expect(read).toHaveBeenCalledTimes(8);
});

it('does not return cached paths through a replaced directory', async ({ onTestFinished }) => {
  const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-dir-replaced-')));
  onTestFinished(() => fs.rm(temporary, { recursive: true, force: true }));
  const project = path.join(temporary, 'project');
  const nested = path.join(project, 'nested');
  const outside = path.join(temporary, 'outside');
  await fs.mkdir(nested, { recursive: true });
  await fs.writeFile(path.join(nested, 'answer.txt'), '');
  const root = await captureProjectRoot(project);
  const scan = () => scanProjectAtResources(root, false, 20, 'answer', () => {});
  expect((await scan()).items.map(item => item.name)).toEqual(['answer.txt']);
  await fs.rename(nested, outside);
  await fs.symlink(outside, nested, process.platform === 'win32' ? 'junction' : 'dir');
  expect((await scan()).items).toEqual([]);
});

it('stops at a directory boundary without returning or caching partial search results', async ({ onTestFinished }) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-dir-abort-'));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'nested'));
  await fs.writeFile(path.join(root, 'nested', 'answer'), '');
  const controller = new AbortController();
  const visited: string[] = [];
  const assertDirectory = async (dir: string) => { visited.push(dir); controller.abort(); };
  await expect(scanWorkspaceFileResources(root, 20, { signal: controller.signal, assertDirectory })).rejects.toMatchObject({ name: 'AbortError' });
  expect(visited).toEqual([root]);
  expect((await scanWorkspaceFileResources(root, 20, { query: 'answer' })).items.map(item => item.name)).toEqual(['answer']);
});
