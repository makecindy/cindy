import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { captureProjectRoot, scanProjectAtResources, scanWorkspaceFileResources } from './palette-scanner.js';
import { WorkspaceDirectoryCache } from './workspace-directory-cache.js';

it('reuses the scan prefix when a breadth-first search outgrows the directory cache', async ({ onTestFinished }) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-dir-overflow-')));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const library = path.join(root, 'Library');
  const src = path.join(root, 'src');
  await fs.mkdir(src);
  await fs.mkdir(path.join(library, 'a'), { recursive: true });
  await fs.writeFile(path.join(src, 'answer.ts'), '');
  let now = 0;
  const cached = { key: root, directories: new WorkspaceDirectoryCache(() => now, 4) };
  const scan = (query: string) => scanWorkspaceFileResources(root, 10, { cached, query });
  const read = vi.spyOn(fs, 'readdir');
  onTestFinished(() => read.mockRestore());
  await scan('absent');
  expect(read).toHaveBeenCalledTimes(4);
  read.mockClear();
  expect((await scan('answer')).items.map(item => item.relPath)).toEqual(['src/answer.ts']);
  expect(read).not.toHaveBeenCalled();

  await fs.mkdir(path.join(library, 'b'));
  await fs.writeFile(path.join(library, 'b', 'answer.txt'), '');
  now = 10_000;
  const expected = await scanWorkspaceFileResources(root, 10, { query: 'answer' });
  expect(expected.items.map(item => item.relPath)).toEqual(['src/answer.ts', 'Library/b/answer.txt']);
  await scan('absent');
  read.mockClear();
  expect(await scan('answer')).toEqual(expected);
  expect(read.mock.calls.map(([dir]) => dir)).toEqual([path.join(library, 'a'), path.join(library, 'b')]);
});

it('shares overflow reads within one root and retries a failed page without evicting the prefix', async () => {
  const directories = new WorkspaceDirectoryCache(() => 0, 2);
  const read = vi.fn(async () => []);
  await directories.read('one', 'root', read).entries;
  await directories.read('one', 'a', read).entries;
  const pending = Promise.withResolvers<never>();
  const first = directories.read('one', 'b', () => pending.promise);
  expect(directories.read('one', 'b', read).entries).toBe(first.entries);
  expect(directories.read('two', 'b', read).entries).not.toBe(first.entries);
  pending.reject(new Error('unavailable'));
  await expect(first.entries).rejects.toThrow('unavailable');
  expect(directories.read('one', 'b', read).reused).toBe(false);
  expect(directories.read('one', 'root', read).reused).toBe(true);
  expect(read).toHaveBeenCalledTimes(4);
});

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

it('checks listing permission once per matched cached ancestor, even above a freshly read page', async ({ onTestFinished }) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-dir-access-')));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const parent = path.join(root, 'restricted');
  const nested = path.join(parent, 'nested');
  await fs.mkdir(nested, { recursive: true });
  for (const name of ['match-a', 'match-b']) await fs.writeFile(path.join(nested, name), '');
  const cached = { key: root, directories: new WorkspaceDirectoryCache() };
  const scan = (hot: boolean) => scanWorkspaceFileResources(root, 20, { query: 'match', cached: hot ? cached : undefined });
  expect((await scan(true)).items).toHaveLength(2);
  cached.directories.invalidate(root, nested);
  const denied = Object.assign(new Error('Directory listing denied'), { code: 'EACCES' });
  const originalOpen = fs.opendir;
  const open = vi.spyOn(fs, 'opendir').mockImplementation(async (dir, options) => {
    if (dir === parent) throw denied;
    return originalOpen(dir, options);
  });
  const originalRead = fs.readdir;
  const read = vi.spyOn(fs, 'readdir').mockImplementation(async (dir, options) => {
    if (dir === parent) throw denied;
    return originalRead(dir, options);
  });
  onTestFinished(() => { open.mockRestore(); read.mockRestore(); });
  expect(await fs.realpath(path.join(nested, 'match-a'))).toBe(path.join(nested, 'match-a'));
  const hot = await scan(true);
  expect(open.mock.calls.filter(([dir]) => dir === parent)).toHaveLength(1);
  expect(hot.items).toEqual([]);
  expect(hot).toEqual(await scan(false));
  expect((await scanWorkspaceFileResources(root, 20, { cached, query: 'restricted' })).items.map(item => item.relPath)).toEqual(['restricted']);
});

it('refreshes a changed file or directory without repeatedly falling back to a full traversal', async ({ onTestFinished }) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-dir-types-')));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const changed = path.join(root, 'match');
  const stable = path.join(root, 'stable');
  await fs.mkdir(stable);
  await fs.writeFile(path.join(stable, 'match-too'), '');
  await fs.writeFile(changed, '');
  const cached = { key: root, directories: new WorkspaceDirectoryCache() };
  const scan = (hot: boolean, cap = 20) => scanWorkspaceFileResources(root, cap, { cached: hot ? cached : undefined, query: 'match' });
  await scan(true);
  const read = vi.spyOn(fs, 'readdir');
  onTestFinished(() => read.mockRestore());
  for (const type of ['dir', 'file']) {
    await fs.rm(changed, { recursive: true });
    if (type === 'dir') {
      await fs.mkdir(changed);
      await fs.writeFile(path.join(changed, 'inside'), '');
    } else await fs.writeFile(changed, '');
    const expected = await scan(false);
    expect(expected.items[0]).toMatchObject({ type, relPath: 'match' });
    expect(await scan(true)).toEqual(expected);
    read.mockClear();
    expect(await scan(true)).toEqual(expected);
    expect(read.mock.calls.map(([dir]) => dir)).not.toContain(stable);
    read.mockClear();
    expect(await scan(true)).toEqual(expected);
    expect(read).not.toHaveBeenCalled();
    const capped = await scan(false, 1);
    expect(capped.truncated).toBe(true);
    expect(await scan(true, 1)).toEqual(capped);
  }
});

it('shares a pending page without sharing either panel’s abort signal', async ({ onTestFinished }) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-dir-shared-')));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'answer'), '');
  const cached = { key: root, directories: new WorkspaceDirectoryCache() };
  const expected = await scanWorkspaceFileResources(root);
  const started = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  const shared = Promise.withResolvers<void>();
  const originalRead = fs.readdir;
  const read = vi.spyOn(fs, 'readdir').mockImplementation(async (dir, options) => {
    started.resolve();
    await resumed.promise;
    return originalRead(dir, options);
  });
  const originalPage = cached.directories.read.bind(cached.directories);
  vi.spyOn(cached.directories, 'read').mockImplementation((...args) => {
    const page = originalPage(...args);
    if (page.reused) shared.resolve();
    return page;
  });
  onTestFinished(() => read.mockRestore());
  const first = new AbortController();
  const aborted = expect(scanWorkspaceFileResources(root, 20, { cached, signal: first.signal })).rejects.toMatchObject({ name: 'AbortError' });
  await started.promise;
  const other = scanWorkspaceFileResources(root, 20, { cached, signal: new AbortController().signal });
  await shared.promise;
  first.abort();
  resumed.resolve();
  await aborted;
  expect(await other).toEqual(expected);
  expect(read).toHaveBeenCalledTimes(1);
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
