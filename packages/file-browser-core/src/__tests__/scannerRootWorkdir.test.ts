import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFile, deleteEntry, isContainedPath, listDir, readFile, writeFile } from '../scanner';

let tempDir: string;
let workdir: string;

beforeEach(async () => {
  tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-scanner-root-')));
  workdir = path.join(tempDir, 'work');
  await fs.mkdir(path.join(workdir, 'nested', 'deep'), { recursive: true });
  await fs.writeFile(path.join(workdir, 'root.txt'), 'root content\n');
  await fs.writeFile(path.join(workdir, 'nested', 'deep', 'file.txt'), 'deep content\n');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe('scanner path containment', () => {
  it.each([
    ['D:\\', 'D:\\'],
    ['D:\\', 'D:\\file.txt'],
    ['D:\\', 'D:\\dir\\nested.txt'],
    ['D:\\', 'D:\\..foo'],
    ['d:\\a', 'D:\\a\\b'],
    ['D:\\a\\', 'D:\\a\\b'],
    ['\\\\server\\share', '\\\\server\\share\\dir'],
    ['\\\\server\\share\\', '\\\\server\\share\\dir'],
    ['\\\\server\\share', '\\\\server\\share'],
    ['\\\\server\\share\\', '\\\\server\\share'],
  ])('accepts win32 %s containing %s', (parent, child) => {
    expect(isContainedPath(parent, child, path.win32)).toBe(true);
  });

  it.each([
    ['D:\\a\\b', 'D:\\a'],
    ['D:\\a', 'D:\\ab'],
    ['D:\\', 'E:\\dir'],
    ['D:\\', '\\\\server\\share\\file'],
    ['\\\\server\\share1', '\\\\server\\share2\\file'],
    ['R:\\Repo', 'R:\\repo\\sub'],
    ['R:\\Repo', 'R:\\repo'],
    ['R:\\repo', 'R:\\Repo\\sub'],
  ])('rejects win32 %s containing %s', (parent, child) => {
    expect(isContainedPath(parent, child, path.win32)).toBe(false);
  });

  it('applies posix root and sibling semantics', () => {
    expect(isContainedPath('/', '/dir/nested.txt', path.posix)).toBe(true);
    expect(isContainedPath('/', '/..foo', path.posix)).toBe(true);
    expect(isContainedPath('/a/b', '/a', path.posix)).toBe(false);
    expect(isContainedPath('/a', '/ab', path.posix)).toBe(false);
  });
});

describe('scanner at the filesystem root', () => {
  it('lists, reads and writes nested paths when the workdir is the host root', async () => {
    const root = path.parse(workdir).root;
    const rel = path.relative(root, workdir).split(path.sep).join('/');

    expect((await listDir(root, `${rel}/nested`)).map((entry) => entry.relPath)).toEqual([
      `${rel}/nested/deep`,
    ]);
    expect((await readFile(root, `${rel}/nested/deep/file.txt`)).content).toBe('deep content\n');
    await createFile(root, `${rel}/nested/created.txt`);
    await writeFile(root, `${rel}/nested/created.txt`, 'created content\n');
    expect(await fs.readFile(path.join(workdir, 'nested', 'created.txt'), 'utf8')).toBe(
      'created content\n',
    );
  });

  it('keeps the symlink fence when realpath returns a root ending with a separator', async () => {
    const sibling = `${workdir}-sibling`;
    await fs.mkdir(sibling);
    await fs.writeFile(path.join(sibling, 'secret.txt'), 'secret\n');
    await fs.symlink(sibling, path.join(workdir, 'escape'), 'junction');
    const actualRealpath = fs.realpath.bind(fs) as (target: string) => Promise<string>;
    vi.spyOn(fs, 'realpath').mockImplementation((async (target: string) => {
      const real = await actualRealpath(target);
      return real === workdir ? `${workdir}${path.sep}` : real;
    }) as typeof fs.realpath);

    expect((await listDir(workdir, 'nested')).map((entry) => entry.relPath)).toEqual([
      'nested/deep',
    ]);
    expect((await readFile(workdir, 'root.txt')).content).toBe('root content\n');
    await createFile(workdir, 'nested/created.txt');
    await expect(listDir(workdir, 'escape')).rejects.toThrow('path escapes workdir via symlink');
    await expect(readFile(workdir, 'escape/secret.txt')).rejects.toThrow(
      'path escapes workdir via symlink',
    );
    await expect(createFile(workdir, 'escape/created.txt')).rejects.toThrow(
      'path escapes workdir via symlink',
    );
    expect(await fs.readdir(sibling)).toEqual(['secret.txt']);
  });

  it('rejects parent traversal and sibling prefixes from a normal workdir', async () => {
    const sibling = `${workdir}-sibling`;
    await fs.mkdir(sibling);
    await fs.writeFile(path.join(sibling, 'secret.txt'), 'secret\n');

    await expect(listDir(workdir, '..')).rejects.toThrow('path escapes workdir');
    await expect(readFile(workdir, '../work-sibling/secret.txt')).rejects.toThrow(
      'path escapes workdir',
    );
  });

  it('rejects deleting a path that resolves to the workdir root', async () => {
    await expect(deleteEntry(workdir, 'nested/..')).rejects.toThrow('cannot delete workdir root');
    expect(await fs.readdir(workdir)).toEqual(expect.arrayContaining(['nested', 'root.txt']));
  });

  it('deletes a link that points at the workdir root and keeps the root contents', async () => {
    const link = path.join(workdir, 'root-link');
    await fs.symlink(workdir, link, 'junction');
    await deleteEntry(workdir, 'root-link');
    await expect(fs.lstat(link)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(workdir, 'root.txt'), 'utf8')).toBe('root content\n');
    expect(await fs.readFile(path.join(workdir, 'nested', 'deep', 'file.txt'), 'utf8')).toBe(
      'deep content\n',
    );
  });

  it.skipIf(process.platform !== 'win32')(
    'rejects deleting a drive root through a parent segment without touching the filesystem',
    async () => {
      const realpathSpy = vi
        .spyOn(fs, 'realpath')
        .mockRejectedValue(new Error('unexpected filesystem access'));
      const rmSpy = vi.spyOn(fs, 'rm').mockResolvedValue(undefined);
      await expect(deleteEntry('Q:\\', 'a/..')).rejects.toThrow('cannot delete workdir root');
      expect(realpathSpy).not.toHaveBeenCalled();
      expect(rmSpy).not.toHaveBeenCalled();
    },
  );
});
